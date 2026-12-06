/* PiloteFret — « Proposer le planning du jour » : une course le matin, une l'après-midi par chauffeur,
   la 2e rechargée près de l'endroit où il a vidé le matin. Le logiciel propose, l'exploitant valide ou modifie.
   Rien n'est envoyé aux chauffeurs par ce module : les courses validées passent en « Planifiée ». — Tonton Business */
(function(){
"use strict";

/* ================= MOTEUR (sans écran, testable seul) ================= */
const COEF_ROUTE = 1.3;                       // vol d'oiseau × 1,3 ≈ distance par la route
const toMin = t => { if(!t || !/^\d{1,2}:\d{2}/.test(t)) return null; const [h,m]=String(t).split(":").map(Number); return h*60+m; };
const hhmm = m => m==null ? "--:--" : String(Math.floor(m/60)%24).padStart(2,"0")+":"+String(Math.round(m%60)).padStart(2,"0");
const dep = cp => { const s=String(cp||"").trim(); return /^\d{5}$/.test(s) ? (/^9[78]/.test(s)?s.slice(0,3):s.slice(0,2)) : ""; };
function kmVol(a,b){ if(!a||!b) return null; const R=6371, r=x=>x*Math.PI/180, [lo1,la1]=a, [lo2,la2]=b;
  const h=Math.sin(r(la2-la1)/2)**2+Math.cos(r(la1))*Math.cos(r(la2))*Math.sin(r(lo2-lo1)/2)**2; return 2*R*Math.asin(Math.sqrt(h)); }
const kmRoute = (a,b) => { const d=kmVol(a,b); return d==null ? null : Math.round(d*COEF_ROUTE); };

/* capacités par défaut selon le type (modifiables sur chaque véhicule) */
function capDefaut(type){ const t=String(type||"").toLowerCase();
  if(/tracteur|semi/.test(t)) return {pal:33, m:13.6, kg:24000};
  if(/porteur/.test(t) && /19/.test(t)) return {pal:18, m:7.5, kg:9000};
  if(/porteur/.test(t) && /14/.test(t)) return {pal:15, m:6.2, kg:6500};
  if(/porteur/.test(t) && /12/.test(t)) return {pal:12, m:5.0, kg:5000};
  if(/porteur/.test(t)) return {pal:18, m:7.5, kg:9000};
  if(/expert|vul|vl\b|20\s*m|utilitaire|fourgon/.test(t)) return /expert/.test(t) ? {pal:2, m:1.2, kg:800} : {pal:6, m:2.4, kg:1000};
  return null; }
/* capacité réelle d'un ensemble : la remorque pour un tracteur, sinon le véhicule */
function capEnsemble(cam, rem){
  const tract = cam && /tracteur|semi/i.test(cam.type||"");
  const src = tract ? rem : cam;
  const def = tract ? capDefaut("semi") : capDefaut(cam && cam.type);
  const num = v => v==null || v==="" ? null : Number(v);
  const pal = num(src&&src.capPalettes) ?? (def&&def.pal) ?? null, m = num(src&&src.capMetres) ?? (def&&def.m) ?? null, kg = num(src&&src.poidsMax) ?? (def&&def.kg) ?? null;
  const cote = src && src.chargementCote!=null ? !!src.chargementCote : (cam && cam.chargementCote!=null ? !!cam.chargementCote : null);
  if(!cam) return {pal:null, m:null, kg:null, cote:null, defaut:false, inconnu:true, sansVehicule:true};
  return {pal, m, kg, cote, defaut: !(src && (src.capPalettes!=null || src.capMetres!=null || src.poidsMax!=null)), inconnu: pal==null && m==null && kg==null, sansRemorque: tract && !rem}; }
const RE_COTE = /(chargement|d[ée]chargement)?\s*(par\s+le\s+c[ôo]t[ée]|lat[ée]ral|b[âa]ch[ée]|tautliner|savoyarde)/i;
const coteExige = c => c.chargementCote===true || RE_COTE.test([c.instructions,c.marchandise].filter(Boolean).join(" "));

/* le véhicule peut-il prendre la course ? → "" si oui, sinon la raison */
function horsCapacite(c, cap){
  const n=v=>v==null||v===""?0:Number(v)||0;
  if(cap.sansRemorque) return "tracteur sans remorque habituelle";
  if(cap.pal!=null && n(c.palettes)>cap.pal) return `${n(c.palettes)} palettes pour ${cap.pal} places`;
  if(cap.m!=null && n(c.metres)>cap.m) return `${n(c.metres)} m de plancher pour ${cap.m} m`;
  if(cap.kg!=null && n(c.poids)>cap.kg) return `${n(c.poids).toLocaleString("fr-FR")} kg pour ${cap.kg.toLocaleString("fr-FR")} kg maximum`;
  if(coteExige(c) && cap.cote===false) return "chargement par le côté exigé, impossible avec ce véhicule";
  return ""; }

/* horaires d'une course : début de chargement, fin de déchargement */
function horaires(c, o){
  const e0=toMin(c.enlHeure), e1=toMin(c.enlHeureFin), l0=toMin(c.livHeure), l1=toMin(c.livHeureFin);
  const route = c._kmCourse!=null ? c._kmCourse/o.vitesse*60 : 60;
  const debut = e0 ?? o.debutDefaut;
  const arrLiv = Math.max(debut + o.tChg + route, l0 ?? 0);
  return { debut, limiteEnl: e1 ?? (e0!=null ? e0 + o.tolerance : 24*60), arrLiv, fin: arrLiv + o.tDechg, retard: l1!=null && arrLiv>l1 ? Math.round(arrLiv-l1) : 0, route }; }

/**
 * planifier({courses, chauffeurs, params}) → proposition
 *  courses : à planifier ce jour, avec enlGps/livGps ([lon,lat]) si trouvés
 *  chauffeurs : [{id, nom, cam, rem, cap, fixes:[courses déjà affectées ce jour]}]
 */
function planifier({courses, chauffeurs, params}){
  const o = Object.assign({rayon:30, rayonMax:50, midi:12*60, tChg:45, tDechg:45, vitesse:60, tolerance:30, debutDefaut:8*60}, params||{});
  const nonPlacees=[], alertes=[];
  const pool=[];
  courses.forEach(c=>{
    if(!c.enlGps || !c.livGps){ nonPlacees.push({c, why:`adresse ${!c.enlGps?"d'enlèvement":"de livraison"} introuvable : vérifiez-la`}); return; }
    c._kmCourse = kmRoute(c.enlGps, c.livGps);
    const h = horaires(c,o);
    const multi = c.livDate && c.enlDate && c.livDate>c.enlDate;
    pool.push({c, h, slot: h.debut < o.midi ? "matin" : "apm", multi, sansHeure: toMin(c.enlHeure)==null, cote: coteExige(c)}); });
  // ce que chaque chauffeur a déjà (affecté à la main ou verrouillé)
  const D = chauffeurs.map(k=>{ const d={k, matin:null, apm:null, fixeM:false, fixeA:false, notes:[]};
    (k.fixes||[]).forEach(c=>{ c._kmCourse=kmRoute(c.enlGps,c.livGps); const h=horaires(c,o); const it={c,h,fixe:true,multi:!!(c.livDate&&c.enlDate&&c.livDate>c.enlDate)||!c.livGps}; if(h.debut<o.midi && !d.matin){ d.matin=it; d.fixeM=true; } else if(!d.apm){ d.apm=it; d.fixeA=true; } else if(!d.matin){ d.matin=it; d.fixeM=true; } });
    if(k.cap.sansVehicule) d.notes.push("pas de véhicule habituel : aucune course proposée (à renseigner dans Conducteurs & véhicules)");
    else if(k.cap.inconnu) d.notes.push("capacité du véhicule inconnue : à renseigner (Conducteurs & véhicules)");
    return d; });
  const libre = new Set(pool);
  const peut = (d,it) => d.k.cap.sansVehicule ? false : !d.k.cap.inconnu ? !horsCapacite(it.c,d.k.cap) : !it.cote;
  // la 2e course est-elle faisable après la 1re ? → {km, arrivee} ou null
  function enchaine(m, a, rayon){
    if(m.multi) return null;
    const km = kmRoute(m.c.livGps, a.c.enlGps); if(km==null || km>rayon) return null;
    const arrivee = m.h.fin + km/o.vitesse*60;
    if(arrivee > a.h.limiteEnl) return null;
    return {km, arrivee}; }
  const prendre = (d, slot, it, lien) => { d[slot]=Object.assign({},it,{lien}); libre.delete(it); };

  for(const rayon of [o.rayon, o.rayonMax]){
    // 1. chauffeurs qui ont déjà leur course du matin : 2e course la plus proche de là où il vide
    D.filter(d=>d.matin && !d.apm).forEach(d=>{
      const best=[...libre].filter(a=>a.slot==="apm" && peut(d,a)).map(a=>({a,e:enchaine(d.matin,a,rayon)})).filter(x=>x.e).sort((x,y)=>x.e.km-y.e.km)[0];
      if(best) prendre(d,"apm",best.a,Object.assign(best.e,{elargi:rayon>o.rayon})); });
    // 2. chauffeurs qui ont déjà leur course de l'après-midi : une course du matin qui vide près de son rechargement
    D.filter(d=>d.apm && !d.matin).forEach(d=>{
      const best=[...libre].filter(m=>m.slot==="matin" && peut(d,m)).map(m=>({m,e:enchaine(m,d.apm,rayon)})).filter(x=>x.e).sort((x,y)=>x.e.km-y.e.km)[0];
      if(best){ prendre(d,"matin",best.m,null); d.apm.lien=Object.assign(best.e,{elargi:rayon>o.rayon}); } });
    // 3. paires matin + après-midi pour les chauffeurs encore libres, les plus courts km à vide d'abord
    const paires=[]; const L=[...libre];
    L.filter(m=>m.slot==="matin").forEach(m=>L.filter(a=>a.slot==="apm").forEach(a=>{ const e=enchaine(m,a,rayon); if(e) paires.push({m,a,e}); }));
    paires.sort((x,y)=>x.e.km-y.e.km);
    for(const p of paires){
      if(!libre.has(p.m) || !libre.has(p.a)) continue;
      const cands = D.filter(d=>!d.matin && !d.apm && peut(d,p.m) && peut(d,p.a))
        .sort((x,y)=>(x.k.cap.pal??99)-(y.k.cap.pal??99)); // le plus petit véhicule qui suffit
      if(!cands.length) continue;
      const d=cands[0]; prendre(d,"matin",p.m,null); prendre(d,"apm",p.a,Object.assign(p.e,{elargi:rayon>o.rayon})); }
  }
  // 4. courses restantes : seules, sur un chauffeur libre (le plus petit véhicule qui suffit)
  [...libre].sort((x,y)=>x.h.debut-y.h.debut).forEach(it=>{
    const slot=it.slot;
    const cands = D.filter(d=>!d[slot] && peut(d,it) && (slot==="matin" ? !d.apm : !d.matin)).sort((x,y)=>(x.k.cap.pal??99)-(y.k.cap.pal??99));
    if(cands.length){ prendre(cands[0],slot,it,null); return; }
    // raison précise
    const okVeh = D.filter(d=>peut(d,it));
    let why;
    if(!D.length) why="aucun chauffeur disponible ce jour";
    else if(!okVeh.length){ const r=D.map(d=>d.k.cap.inconnu?"":horsCapacite(it.c,d.k.cap)).filter(Boolean); why = it.cote && D.every(d=>d.k.cap.cote===false||d.k.cap.inconnu) ? "chargement par le côté exigé : aucun véhicule disponible ne le permet" : "aucun véhicule assez grand ("+(r[0]||"capacité dépassée")+")"; }
    else if(D.some(d=>!d[slot])){ const d=D.find(d=>!d[slot] && !d.k.cap.inconnu && horsCapacite(it.c,d.k.cap)) || D.find(d=>!d[slot] && !d.k.cap.sansVehicule) || D.find(d=>!d[slot]);
      why = `les chauffeurs encore libres ${slot==="matin"?"le matin":"l'après-midi"} n'ont pas le bon véhicule (${d.k.nom} : ${d.k.cap.sansVehicule?"pas de véhicule":d.k.cap.inconnu?"capacité inconnue":horsCapacite(it.c,d.k.cap)||"horaires incompatibles avec son autre course"})`; }
    else { const proche = D.filter(d=>d[slot==="matin"?"apm":"matin"] && peut(d,it)).map(d=>slot==="apm"? {km:kmRoute(d.matin.c.livGps,it.c.enlGps), nom:d.k.nom} : {km:kmRoute(it.c.livGps,d.apm.c.enlGps), nom:d.k.nom}).filter(x=>x.km!=null).sort((x,y)=>x.km-y.km)[0];
      why = `tous les chauffeurs ont déjà leur course ${slot==="matin"?"du matin":"de l'après-midi"}` + (proche && slot==="apm" ? ` ; le plus proche, ${proche.nom}, est à ≈ ${proche.km} km` + (proche.km<=o.rayonMax?" mais n'arrive pas à l'heure":"") : ""); }
    nonPlacees.push({c:it.c, why}); });
  // 5. alertes par chauffeur
  D.forEach(d=>{
    [d.matin,d.apm].forEach(it=>{ if(!it || it.fixe) return;
      if(it.sansHeure) d.notes.push(`${it.c.donneur||"course"} : heure d'enlèvement manquante, supposée ${hhmm(o.debutDefaut)}`);
      if(it.h.retard) d.notes.push(`${it.c.donneur||"course"} : arrivée estimée ${hhmm(it.h.arrLiv)}, après le créneau de livraison (${it.h.retard} min de retard)`);
      if(it.multi) d.notes.push(`${it.c.donneur||"course"} : livraison un autre jour, pas de 2e course possible`);
      if(it.cote && d.k.cap.cote==null) d.notes.push(`${it.c.donneur||"course"} : chargement par le côté exigé, à vérifier sur le véhicule`); });
    if(d.matin && !d.apm && !d.matin.multi) d.notes.push(`pas de 2e course possible l'après-midi depuis ${d.matin.c.livVille||"la livraison"} (rien à moins de ${o.rayonMax} km qui rentre dans le véhicule et à l'heure)`);
    if(d.apm && d.apm.lien && d.apm.lien.elargi) d.notes.push(`2e course à ${d.apm.lien.km} km : rayon élargi au-delà de ${o.rayon} km`); });
  const lignes = D.filter(d=>(d.matin&&!d.matin.fixe)||(d.apm&&!d.apm.fixe));
  const kmVide = D.reduce((s,d)=>s+(d.apm&&d.apm.lien?d.apm.lien.km:0),0);
  return { params:o, chauffeurs:D, lignes, nonPlacees, alertes,
    stats:{ capDefaut:D.filter(d=>d.k.cap.defaut && !d.k.cap.inconnu).map(d=>d.k.nom), courses:courses.length, placees:courses.length-nonPlacees.length, chauffeurs:lignes.length, paires:D.filter(d=>d.matin&&d.apm&&d.apm.lien).length, kmVide } }; }

const MOTEUR = { planifier, capDefaut, capEnsemble, horsCapacite, coteExige, kmRoute, dep, hhmm, toMin };
if(typeof module!=="undefined" && module.exports){ module.exports=MOTEUR; return; }
window.PF_PLAN = MOTEUR;

/* ================= ÉCRANS ================= */
const T = window.TP; if(!T) return;
const { S, sb, $, esc, toast, openModal, closeModal } = T;

/* --- capacité affichée dans « Conducteurs & véhicules » --- */
T.capCell = (table, k) => {
  const tract = table==="camions" && /tracteur|semi/i.test(k.type||"");
  if(tract) return `<span class="muted" style="font-size:12px">celle de la remorque</span>`;
  const def = table==="remorques" ? capDefaut("semi") : capDefaut(k.type);
  const pal = k.capPalettes ?? (def&&def.pal), m = k.capMetres ?? (def&&def.m), kg = k.poidsMax ?? (def&&def.kg);
  const txt = pal==null && m==null ? "À renseigner" : [pal!=null&&pal+" pal.", m!=null&&String(m).replace(".",",")+" m", kg!=null&&(kg/1000).toLocaleString("fr-FR")+" t"].filter(Boolean).join(" · ");
  const perso = k.capPalettes!=null || k.capMetres!=null || k.poidsMax!=null;
  return `<button type="button" class="linkbtn" data-capedit="${esc(table)}:${esc(k.id)}" style="font-size:13px;text-align:left">${esc(txt)}${k.chargementCote===true?" · côté":k.chargementCote===false?" · pas par le côté":""}${perso?"":` <span class="muted">(défaut)</span>`}</button>`; };
function capModal(table,id){
  const k=(table==="camions"?S.camions:S.remorques).find(x=>x.id===id); if(!k) return;
  const def = table==="remorques" ? capDefaut("semi") : capDefaut(k.type) || {};
  const v=x=>x==null?"":esc(String(x));
  openModal(`<h2>Capacité — ${esc(k.immat||"")}</h2>
  <p class="muted" style="margin:0">Sert à la proposition de planning. Laissez vide pour garder la valeur par défaut${def.pal?` (${def.pal} palettes, ${String(def.m).replace(".",",")} m, ${def.kg.toLocaleString("fr-FR")} kg)`:""}.</p>
  <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px">
    <label class="fld">Palettes<input id="cp_pal" type="number" min="0" max="99" inputmode="numeric" value="${v(k.capPalettes)}" placeholder="${v(def.pal)}"></label>
    <label class="fld">Mètres de plancher<input id="cp_m" type="number" step="0.1" min="0" max="30" inputmode="decimal" value="${v(k.capMetres)}" placeholder="${v(def.m)}"></label>
    <label class="fld">Poids maximal (kg)<input id="cp_kg" type="number" min="0" max="60000" inputmode="numeric" value="${v(k.poidsMax)}" placeholder="${v(def.kg)}"></label>
    <label class="fld">Chargement par le côté<select id="cp_cote"><option value="">Non précisé</option><option value="1" ${k.chargementCote===true?"selected":""}>Oui (tautliner, bâché…)</option><option value="0" ${k.chargementCote===false?"selected":""}>Non (fourgon…)</option></select></label></div>
  <div class="row-btns"><button type="button" class="btn btn-ghost" data-act="close">Annuler</button><button type="button" class="btn btn-accent" data-capsave="${esc(table)}:${esc(id)}">Enregistrer</button></div>`); }
async function capSave(table,id){
  const n=(s,max)=>{ const x=$(s).value.trim().replace(",","."); if(x==="") return null; const v=Number(x); return isFinite(v)&&v>=0&&v<=max?v:NaN; };
  const p={cap_palettes:n("#cp_pal",99), cap_metres:n("#cp_m",30), poids_max:n("#cp_kg",60000)};
  if(Object.values(p).some(Number.isNaN)){ toast("Valeur incorrecte."); return; }
  if(p.cap_palettes!=null) p.cap_palettes=Math.round(p.cap_palettes); if(p.poids_max!=null) p.poids_max=Math.round(p.poids_max);
  const c=$("#cp_cote").value; p.chargement_cote = c==="" ? null : c==="1";
  const r=await sb.from(table).update(p).eq("id",id);
  if(r.error){ toast(/column|schema cache/i.test(r.error.message||"")?"Capacités pas encore disponibles sur cet espace.":T.errMsg(r.error)); return; }
  closeModal(); toast("Capacité enregistrée"); T.scheduleReload(); }

/* --- position GPS des adresses (gardée en mémoire sur ce navigateur) --- */
const GEO_KEY="pfGeo1"; let geoCache={}; try{ geoCache=JSON.parse(localStorage.getItem(GEO_KEY)||"{}"); }catch(e){}
const geoK=(a,cp,v)=>[a,cp,v].map(x=>String(x||"").trim().toLowerCase()).join("|");
async function gps(a,cp,v){ const key=geoK(a,cp,v); if(key==="||") return null; if(key in geoCache) return geoCache[key];
  if(!(T.geo && T.geo.geocoder)) return null;
  let pt=null; try{ pt=await T.geo.geocoder(a,cp,v); }catch(e){ return null; }
  geoCache[key]=pt||null; try{ const ks=Object.keys(geoCache); if(ks.length>3000) ks.slice(0,1000).forEach(k=>delete geoCache[k]); localStorage.setItem(GEO_KEY,JSON.stringify(geoCache)); }catch(e){}
  return pt; }

/* --- bouton dans la barre du planning --- */
T.planBtn = () => T.isStaff() ? `<button type="button" class="btn btn-ghost" data-plan="ouvrir">Proposer le planning</button>` : "";
const P = { rayon:30, rayonMax:50, midi:"12:00", tChg:45 };
try{ Object.assign(P, JSON.parse(localStorage.getItem("pfPlanParams")||"{}")); }catch(e){}
const jourCourses = () => S.courses.filter(c=>c.enlDate===S.date && c.statut!=="annulee");
const aPlanifier = () => jourCourses().filter(c=>c.statut==="a_planifier" && !c.conducteurId && !c.sousTraitantId);
function chauffeursDispo(){ return T.activeConds().filter(k=>!T.isRepos(k,S.date)); }

function ecranReglages(){
  const L=aPlanifier(), K=chauffeursDispo();
  if(!L.length){ toast("Aucune course « À planifier » ce jour."); return; }
  const deja=id=>jourCourses().filter(c=>c.conducteurId===id && c.statut!=="a_planifier").length;
  openModal(`<h2>Proposer le planning — ${esc(T.frDate(S.date))}</h2>
  <p style="margin:0"><b>${L.length}</b> course(s) à planifier. Le logiciel donne à chaque chauffeur <b>une course le matin</b> et <b>une l'après-midi</b>, rechargée près de l'endroit où il a vidé. <b>Rien n'est envoyé aux chauffeurs</b> : vous validez ou modifiez d'abord.</p>
  <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px">
    <label class="fld">Rayon pour la 2e course (km)<input id="pp_r" type="number" min="5" max="300" value="${esc(P.rayon)}"></label>
    <label class="fld">Si rien : élargir jusqu'à (km)<input id="pp_r2" type="number" min="5" max="500" value="${esc(P.rayonMax)}"></label>
    <label class="fld">Fin du matin<input id="pp_midi" type="time" value="${esc(P.midi)}"></label>
    <label class="fld">Chargement / déchargement (min)<input id="pp_t" type="number" min="0" max="240" value="${esc(P.tChg)}"></label></div>
  <p class="muted" style="margin:0;font-size:13px">Distances estimées à vol d'oiseau × 1,3 (≈ la route). Vitesse moyenne 60 km/h.</p>
  <fieldset><legend>Chauffeurs à utiliser (${K.length})</legend><div style="display:flex;flex-wrap:wrap;gap:6px 18px">
    ${K.map(k=>`<label style="display:flex;gap:6px;align-items:center"><input type="checkbox" class="pp_k" value="${esc(k.id)}" ${deja(k.id)>=2?"":"checked"}>${esc(k.nom)} <span class="muted" style="font-size:12px">${esc(T.camById(k.camionId)?.immat||"sans véhicule")}${deja(k.id)?` · déjà ${deja(k.id)} course(s)`:""}</span></label>`).join("")||`<span class="muted">Aucun chauffeur disponible ce jour.</span>`}</div></fieldset>
  <div class="row-btns"><button type="button" class="btn btn-ghost" data-act="close">Annuler</button><button type="button" class="btn btn-accent" data-plan="calculer">Calculer la proposition</button></div>`); }

async function calculer(){
  const num=(s,d)=>{ const v=Number($(s).value); return isFinite(v)&&v>0?v:d; };
  P.rayon=num("#pp_r",30); P.rayonMax=Math.max(P.rayon,num("#pp_r2",50)); P.midi=$("#pp_midi").value||"12:00"; P.tChg=Number($("#pp_t").value)>=0?Number($("#pp_t").value):45;
  try{ localStorage.setItem("pfPlanParams",JSON.stringify(P)); }catch(e){}
  const ids=[...document.querySelectorAll(".pp_k:checked")].map(i=>i.value);
  if(!ids.length){ toast("Choisissez au moins un chauffeur."); return; }
  const L=aPlanifier().map(c=>Object.assign({},c));
  const fixes=jourCourses().filter(c=>c.conducteurId && c.statut!=="a_planifier").map(c=>Object.assign({},c));
  const todo=L.concat(fixes);
  openModal(`<h2>Calcul en cours…</h2><p id="ppMsg">Recherche des adresses (0 / ${todo.length})</p>`);
  let n=0; for(const c of todo){ c.enlGps=await gps(c.enlAdresse,c.enlCp,c.enlVille); c.livGps=await gps(c.livAdresse,c.livCp,c.livVille); n++; const m=$("#ppMsg"); if(m) m.textContent=`Recherche des adresses (${n} / ${todo.length})`; }
  const chauffeurs=ids.map(id=>{ const k=T.condById(id); const cam=T.camById(k.camionId), rem=cam&&T.isTracteur(cam.id)?T.remById(cam.remorqueId):null;
    return {id, nom:k.nom, cam, rem, cap:capEnsemble(cam,rem), fixes:fixes.filter(c=>c.conducteurId===id).sort((a,b)=>(toMin(a.enlHeure)??0)-(toMin(b.enlHeure)??0))}; });
  const res=planifier({courses:L, chauffeurs, params:{rayon:P.rayon, rayonMax:P.rayonMax, midi:toMin(P.midi)??720, tChg:P.tChg, tDechg:P.tChg}});
  S.planProp={res, date:S.date, choix:{}};
  res.chauffeurs.forEach(d=>["matin","apm"].forEach(s=>{ const it=d[s]; if(it && !it.fixe) S.planProp.choix[it.c.id]=d.k.id; }));
  ecranProposition(); }

function ligneCourse(it, slot){
  const c=it.c, n=x=>x?esc(String(x)):"";
  const qte=[c.palettes&&c.palettes+" pal.",c.metres&&String(c.metres).replace(".",",")+" m",c.poids&&Number(c.poids).toLocaleString("fr-FR")+" kg"].filter(Boolean).join(" · ");
  const sel = it.fixe ? `<span class="pill">déjà affectée</span>` : `<select class="pp_sel" data-cid="${esc(c.id)}" aria-label="Chauffeur pour cette course" style="max-width:170px"><option value="">Ne pas affecter</option>${S.planProp.res.chauffeurs.map(d=>`<option value="${esc(d.k.id)}" ${S.planProp.choix[c.id]===d.k.id?"selected":""}>${esc(d.k.nom)}</option>`).join("")}</select>`;
  return `<div style="display:flex;gap:10px;align-items:flex-start;justify-content:space-between;flex-wrap:wrap;padding:8px 10px;border:1px solid var(--line,#e3e6eb);border-radius:10px;${it.fixe?"opacity:.75":""}">
    <div style="display:flex;flex-direction:column;gap:2px;min-width:0;flex:1">
      <span><b>${slot==="matin"?"Matin":"Après-midi"}</b> · ${n(c.donneur)||"Sans client"}${c.ref?` <span class="muted">· Réf. ${n(c.ref)}</span>`:""}</span>
      <span>↑ ${n(c.enlHeure)||"--:--"} ${n(c.enlVille)} <b>(${esc(dep(c.enlCp)||"?")})</b> → ↓ ${n(c.livHeure)||"--:--"} ${n(c.livVille)} <b>(${esc(dep(c.livCp)||"?")})</b>${c._kmCourse!=null?` <span class="muted">· ≈ ${c._kmCourse} km</span>`:""}</span>
      ${qte?`<span class="muted" style="font-size:13px">${esc(qte)}${it.cote?" · par le côté":""}</span>`:""}</div>${sel}</div>`; }

function ecranProposition(){
  const pr=S.planProp; if(!pr) return; const r=pr.res;
  const cartes=r.chauffeurs.filter(d=>d.matin||d.apm).map(d=>{ const k=d.k, cap=k.cap;
    const capTxt=cap.inconnu?"capacité inconnue":[cap.pal!=null&&cap.pal+" pal.",cap.m!=null&&String(cap.m).replace(".",",")+" m"].filter(Boolean).join(" · ");
    const vide = d.matin && d.apm && d.apm.lien ? `<div style="padding:2px 12px;font-size:13px;color:${d.apm.lien.elargi?"var(--warn,#B25E09)":"var(--ok,#1E7B4F)"}">↳ ${esc(d.matin.c.livVille||"")} → ${esc(d.apm.c.enlVille||"")} : <b>≈ ${d.apm.lien.km} km à vide</b>, sur place vers ${hhmm(d.apm.lien.arrivee)}</div>` : "";
    return `<div class="panel" style="padding:12px;display:flex;flex-direction:column;gap:6px">
      <div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap"><b style="font-size:16px">${esc(k.nom)}</b><span class="muted" style="font-size:13px">${esc([k.cam&&k.cam.immat,k.rem&&k.rem.immat].filter(Boolean).join(" + ")||"sans véhicule")} · ${esc(capTxt)}</span></div>
      ${d.matin?ligneCourse(d.matin,"matin"):`<span class="muted" style="font-size:13px">Matin : libre</span>`}${vide}
      ${d.apm?ligneCourse(d.apm,"apm"):`<span class="muted" style="font-size:13px">Après-midi : libre</span>`}
      ${d.notes.length?`<ul style="margin:2px 0 0;padding-left:18px;font-size:13px;color:var(--warn,#B25E09)">${d.notes.map(x=>`<li>${esc(x)}</li>`).join("")}</ul>`:""}</div>`; }).join("");
  const libres=r.chauffeurs.filter(d=>!d.matin&&!d.apm).map(d=>d.k.nom);
  const np=r.nonPlacees.map(x=>`<li><b>${esc(x.c.donneur||"Sans client")}</b> ${esc(x.c.enlVille||"")} (${esc(dep(x.c.enlCp)||"?")}) → ${esc(x.c.livVille||"")} (${esc(dep(x.c.livCp)||"?")})${x.c.palettes?` · ${esc(x.c.palettes)} pal.`:""} : ${esc(x.why)}</li>`).join("");
  openModal(`<h2>Proposition de planning — ${esc(T.frDate(pr.date))}</h2>
  <div class="kpis" style="margin:0">
    <div class="kpi"><small>Courses placées</small><b class="num">${r.stats.placees} / ${r.stats.courses}</b></div>
    <div class="kpi"><small>Chauffeurs utilisés</small><b class="num">${r.stats.chauffeurs}</b></div>
    <div class="kpi"><small>Matin + après-midi</small><b class="num">${r.stats.paires}</b></div>
    <div class="kpi"><small>Km à vide entre 2 courses</small><b class="num">≈ ${r.stats.kmVide}</b></div></div>
  ${np?`<div class="alert"><b>${r.nonPlacees.length} course(s) non placée(s)</b><ul style="margin:4px 0 0;padding-left:18px">${np}</ul></div>`:""}
  <div style="display:flex;flex-direction:column;gap:10px">${cartes||`<p class="muted">Aucune course n'a pu être placée.</p>`}</div>
  ${r.stats.capDefaut.length?`<p class="muted" style="margin:0;font-size:13px">Capacité par défaut du type de véhicule utilisée pour : ${esc(r.stats.capDefaut.join(", "))}. À préciser dans <a href="#parametres">Conducteurs & véhicules</a> (colonne Capacité).</p>`:""}
  ${libres.length?`<p class="muted" style="margin:0;font-size:13px">Chauffeurs sans course : ${esc(libres.join(", "))}</p>`:""}
  <p class="muted" style="margin:0;font-size:13px">Pour modifier : changez le chauffeur d'une course dans sa liste, ou choisissez « Ne pas affecter ». Après validation, les courses sont <b>planifiées mais pas envoyées</b> : vous pourrez encore les déplacer dans le planning, puis cliquer sur « Tout envoyer ».</p>
  <div class="row-btns"><button type="button" class="btn btn-ghost" data-plan="refuser">Refuser</button><button type="button" class="btn btn-ghost" data-plan="ouvrir">Changer les réglages</button><button type="button" class="btn btn-accent" data-plan="valider">Valider la proposition</button></div>`);
  document.querySelectorAll(".pp_sel").forEach(s=>s.addEventListener("change",()=>{ S.planProp.choix[s.dataset.cid]=s.value||null; })); }

async function valider(){
  const pr=S.planProp; if(!pr) return;
  const btn=document.querySelector('[data-plan="valider"]'); if(btn) btn.disabled=true;
  let ok=0, ko=0, saute=0;
  for(const [cid,kid] of Object.entries(pr.choix)){ if(!kid) continue;
    const c=S.courses.find(x=>x.id===cid);
    if(!c || c.statut!=="a_planifier" || c.conducteurId){ saute++; continue; } // modifiée entre-temps par quelqu'un d'autre : on n'y touche pas
    const k=T.condById(kid), cam=T.camById(k&&k.camionId);
    const patch={conducteurId:kid, camionId:cam?cam.id:null, remorqueId:cam&&T.isTracteur(cam.id)?(cam.remorqueId||null):null, statut:"planifiee"};
    if(await T.patchCourse(cid,patch)) ok++; else ko++; }
  S.planProp=null; closeModal();
  toast(`${ok} course(s) planifiée(s)${ko?` · ${ko} en échec`:""}${saute?` · ${saute} déjà modifiée(s) entre-temps, laissée(s) telle(s) quelle(s)`:""}. Vérifiez puis cliquez sur « Tout envoyer ».`); }

document.addEventListener("click",e=>{
  const b=e.target.closest("[data-plan],[data-capedit],[data-capsave]"); if(!b) return;
  if(b.dataset.capedit){ const [t,id]=b.dataset.capedit.split(":"); capModal(t,id); return; }
  if(b.dataset.capsave){ const [t,id]=b.dataset.capsave.split(":"); capSave(t,id); return; }
  const a=b.dataset.plan;
  if(a==="ouvrir") ecranReglages();
  else if(a==="calculer") calculer().catch(err=>{ console.warn(err); openModal(`<h2>Calcul impossible</h2><p>${esc(T.errMsg(err))}</p><div class="row-btns"><button type="button" class="btn btn-ghost" data-act="close">Fermer</button></div>`); });
  else if(a==="refuser"){ S.planProp=null; closeModal(); toast("Proposition refusée : rien n'a été modifié."); }
  else if(a==="valider") valider();
});
})();
