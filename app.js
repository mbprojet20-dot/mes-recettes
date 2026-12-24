import {SUPABASE_URL, SUPABASE_KEY} from "./config.js";
// Mes recettes : appli autonome (stockage sur le téléphone, lecture par Claude avec la clé de l'utilisateur)
const CATS = ["Entrées","Plats","Poissons","Viandes","Garnitures","Sauces & fonds","Desserts","Pâtisserie","Boulangerie","Bases","Autres"];
const MODEL = "claude-opus-5-5";
const APP_VERSION = "1.12 (24/12)"; // à changer à chaque mise à jour, avec VERSION dans sw.js
const PRICE = {in: 4, out: 20, cacheW: 5, cacheR: 0.2}; // dollars par million de tokens (Claude Opus 5.5)
const $ = id => document.getElementById(id);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

/* ---------- stockage IndexedDB ---------- */
let idb;
function openDb() {
  return new Promise((ok, ko) => {
    const r = indexedDB.open("mes-recettes", 1);
    r.onupgradeneeded = () => { const d = r.result; d.createObjectStore("recettes", {keyPath: "id"}); d.createObjectStore("photos"); d.createObjectStore("reglages"); };
    r.onsuccess = () => ok(r.result); r.onerror = () => ko(r.error);
  });
}
function tx(store, mode, fn) {
  return new Promise((ok, ko) => {
    const t = idb.transaction(store, mode); const s = t.objectStore(store); const res = fn(s);
    t.oncomplete = () => ok(res?.result); t.onerror = () => ko(t.error);
  });
}
const dbAll = () => tx("recettes", "readonly", s => s.getAll());
// Les versions "Raw" n'enregistrent que sur le téléphone ; les autres notent aussi la modification à envoyer au compte en ligne.
const dbPutRaw = r => tx("recettes", "readwrite", s => s.put(r));
const dbDelRaw = id => tx("recettes", "readwrite", s => s.delete(id));
const photoGet = id => tx("photos", "readonly", s => s.get(id));
const photoPutRaw = (id, b) => tx("photos", "readwrite", s => s.put(b, id));
const photoDelRaw = id => tx("photos", "readwrite", s => s.delete(id));
const setGet = k => tx("reglages", "readonly", s => s.get(k));
const setPutRaw = (k, v) => tx("reglages", "readwrite", s => s.put(v, k));
const dbPut = async r => { await dbPutRaw(r); mark("r:" + r.id); };
const dbDel = async id => { await dbDelRaw(id); mark("r:" + id); };
const photoPut = async (id, b) => { await photoPutRaw(id, b); mark("p:" + id); };
const photoDel = async id => { await photoDelRaw(id); mark("p:" + id); };
const setPut = async (k, v) => { await setPutRaw(k, v); if (k === "mercuriale" || k === "apiKey") mark("profil"); };
const photoAny = async k => (await photoGet(k).catch(() => null)) || await photoCloud(k);

/* ---------- état ---------- */
let recettes = [], apiKey = "";
let st = {view: "liste", id: null, cat: "Toutes", q: "", cv: {}, draft: null, queue: []};
let importMsg = null, photoUrl = null;
let conso = {mois: "", cout: 0, n: 0, total: 0, nTotal: 0, dernier: null};
const moisCourant = () => { const d = new Date(); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0"); };
const usd = v => v.toLocaleString("fr-FR", {minimumFractionDigits: v < 1 ? 3 : 2, maximumFractionDigits: v < 1 ? 3 : 2}) + " $";
async function compter(usage, quoi) {
  if (!usage) return 0;
  const c = ((usage.input_tokens || 0) * PRICE.in + (usage.output_tokens || 0) * PRICE.out
    + (usage.cache_creation_input_tokens || 0) * PRICE.cacheW + (usage.cache_read_input_tokens || 0) * PRICE.cacheR) / 1e6;
  if (conso.mois !== moisCourant()) { conso.mois = moisCourant(); conso.cout = 0; conso.n = 0; }
  conso.cout += c; conso.n++; conso.total += c; conso.nTotal++; conso.dernier = {c, quoi, d: Date.now()};
  await setPut("conso", conso).catch(() => {}); return c;
}
function consoLigne() {
  if (conso.mois !== moisCourant()) return `Ce mois-ci : 0 $ (aucune lecture)`;
  return `Ce mois-ci : ${usd(conso.cout)} pour ${conso.n} lecture${conso.n > 1 ? "s" : ""}` + (conso.dernier ? ` · dernière : ${usd(conso.dernier.c)}` : "");
}

/* ---------- quantités ---------- */
function num(v) { if (v == null || v === "") return null; const s = String(v).trim().replace(",", ".");
  const f = s.match(/^(\d+)\s*\/\s*(\d+)$/); if (f) return +f[1] / +f[2];
  const m = s.match(/^(\d+)\s+(\d+)\s*\/\s*(\d+)$/); if (m) return +m[1] + +m[2] / +m[3];
  const n = parseFloat(s); return isFinite(n) ? n : null; }
function fmtQ(q, u) { u = (u || "").trim(); const ul = u.toLowerCase();
  if (ul === "g" && q >= 1000) { q /= 1000; u = "kg"; } else if (ul === "ml" && q >= 1000) { q /= 1000; u = "l"; }
  else if (ul === "cl" && q >= 100) { q /= 100; u = "l"; } else if (ul === "kg" && q < 1) { q *= 1000; u = "g"; }
  else if (ul === "l" && q < 1) { q *= 100; u = "cl"; }
  const d = q >= 100 ? 0 : q >= 10 ? 1 : 2; return Number(q.toFixed(d)).toLocaleString("fr-FR") + (u ? " " + u : ""); }

/* ---------- rendu ---------- */
function render() {
  const a = $("app");
  if (CLOUD && !cloudUser) { $("retour").hidden = true; $("reglages").hidden = true; $("titre").textContent = "Mes recettes"; a.innerHTML = vCloudLogin(); return; }
  if (!CLOUD && lock && !unlocked) { $("retour").hidden = true; $("reglages").hidden = true; $("titre").textContent = "Mes recettes"; a.innerHTML = vLogin(); return; } $("retour").hidden = st.view === "liste"; $("reglages").hidden = st.view !== "liste";
  const titles = {liste: "Mes recettes", fiche: "Recette", edit: "Vérifier la recette", reglages: "Réglages", travail: "Fiche technique", conv: "Convertisseur"};
  $("titre").textContent = titles[st.view];
  a.innerHTML = st.view === "conv" ? vConv() : st.view === "travail" ? vTravail() : st.view === "fiche" ? vFiche() : st.view === "edit" ? vEdit() : st.view === "reglages" ? vReglages() : vListe();
  if (st.view === "fiche") showPhoto(st.id);
  micUI();
}
function vListe() {
  const q = st.q.toLowerCase(); const used = CATS.filter(c => recettes.some(r => r.cat === c));
  const l = recettes.filter(r => (st.cat === "Toutes" || r.cat === st.cat) && (!q || (r.titre + " " + (r.ings || []).map(i => i.nom).join(" ")).toLowerCase().includes(q)))
    .sort((a, b) => a.titre.localeCompare(b.titre, "fr"));
  return `${!apiKey ? `<div class="msg err">Pour lire les photos et les fichiers, ajoute d'abord ta clé dans <a href="#" data-a="reglages">Réglages</a>.</div>` : ""}
  ${apiKey ? `<p class="tag conso" style="margin:0 0 10px"><a href="#" data-a="reglages">${esc(consoLigne())}</a></p>` : ""}
  <div class="big"><button class="pri" data-a="photo">Photo d'une recette</button><button data-a="doc">Importer un fichier</button></div>
  <div class="row" style="margin-top:10px"><button class="ghost" data-a="gal">Photos de la galerie</button><button class="ghost" data-a="new">Écrire une recette</button><button class="ghost" data-a="conv">Convertisseur</button></div>
  ${importMsg ? `<div class="msg ${importMsg.err ? "err" : ""}">${importMsg.busy ? '<div class="busy"><div class="spin"></div>' : ""}<span>${esc(importMsg.t)}</span>${importMsg.busy ? "</div>" : ""}${importMsg.detail ? `<br><small class="tag">Détail : ${esc(importMsg.detail)}</small>` : ""}</div>` : ""}
  ${recettes.length ? `<label for="q">Rechercher une recette ou un ingrédient</label><div class="row" style="flex-wrap:nowrap"><input id="q" type="search" value="${esc(st.q)}" placeholder="ex. sauce, saumon…" style="flex:1"><button class="mic" id="micQ" data-a="micq" data-on="false" ${SR ? "" : "hidden"} aria-label="Rechercher à la voix">Voix</button></div>
  <div class="chips">${["Toutes", ...used].map(c => `<button data-cat="${esc(c)}" aria-pressed="${st.cat === c}">${esc(c)}</button>`).join("")}</div>
  <ul class="list">${l.map(r => `<li><button data-open="${esc(r.id)}"><b>${esc(r.titre)}</b><span class="tag">${esc(r.cat)} · ${esc(r.portions)} couv.</span></button></li>`).join("") || '<li class="tag">Aucune recette trouvée.</li>'}</ul>
  <p class="tag" style="margin-top:16px">${recettes.length} recette${recettes.length > 1 ? "s" : ""}</p>`
  : `<div class="empty"><h2>Aucune recette pour l'instant</h2><p>Prends en photo une page de ton cahier, ou importe un PDF, un Word ou un Excel. La recette est lue et rangée toute seule, puis tu la vérifies.</p></div>`}`;
}
function vFiche() {
  const r = recettes.find(x => x.id === st.id); if (!r) { st.view = "liste"; return vListe(); }
  const n = st.cv[r.id] ?? r.portions; const k = n / (r.portions || 1);
  return `<div class="fiche"><img id="platImg" class="photo" alt="Photo du plat" hidden style="margin:0 0 12px"><span class="tag">${esc(r.cat)}</span><h2>${esc(r.titre)}</h2>
  <div class="couverts"><button data-a="moins" aria-label="Moins">−</button><input id="cv" type="number" inputmode="numeric" min="1" value="${n}" aria-label="Nombre de couverts"><button data-a="plus" aria-label="Plus">+</button><span>couverts<br><small>recette de base : ${esc(r.portions)}</small></span>
  <div class="q">${[10, 20, 30, 50, 100].map(v => `<button data-cv="${v}">${v}</button>`).join("")}<button data-cv="${r.portions}">Base</button></div></div>
  <table><tbody>${(r.ings || []).map(i => `<tr><td class="qt">${esc(i.q == null ? (i.u || "") : fmtQ(i.q * k, i.u))}</td><td>${esc(i.nom)}</td></tr>`).join("")}</tbody></table>
  ${r.etapes?.length ? `<section><h3>Étapes</h3><ol class="et">${r.etapes.map(e => `<li>${esc(e)}</li>`).join("")}</ol></section>` : ""}
  <section><h3>Notes</h3>${(r.notes || []).map((x, i) => `<div class="note">${esc(x.t)}<small>${esc(new Date(x.d).toLocaleString("fr-FR", {dateStyle: "short", timeStyle: "short"}))} · <a href="#" data-dn="${i}">supprimer</a></small></div>`).join("")}
  <label for="nn">Nouvelle note</label><textarea id="nn" placeholder="Écris ou dicte une note…"></textarea>
  <div class="row" style="margin-top:8px"><button class="mic" id="mic" data-a="mic" data-on="false" hidden>Dicter</button><button class="ghost" data-a="fix" id="fix" hidden>Corriger le texte</button><button class="pri" data-a="addnote">Ajouter la note</button></div></section>
  <details id="ph" hidden><summary>Voir la photo d'origine</summary><img id="phImg" class="photo" alt="Photo d'origine de la recette"></details>
  <div class="row" style="margin-top:24px"><button class="pri" data-a="travail">Fiche de travail</button><button data-a="pdf" id="pdfBtn">Partager en PDF</button><button data-a="plat">${r.plat ? "Changer la photo du plat" : "Ajouter une photo du plat"}</button>${r.plat ? `<button class="ghost" data-a="rmplat">Retirer la photo</button>` : ""}</div>
  <div class="row" style="margin-top:10px"><button data-a="edit">Modifier</button><button class="ghost" data-a="del" id="del">Supprimer</button></div></div>`;
}
function vEdit() {
  const d = st.draft;
  return `${d.src ? `<div class="msg">Lu automatiquement. Vérifie surtout les quantités, puis enregistre.${st.queue.length ? ` Encore ${st.queue.length} recette${st.queue.length > 1 ? "s" : ""} trouvée${st.queue.length > 1 ? "s" : ""} après celle-ci.` : ""}</div>` : ""}
  <label for="eT">Nom de la recette</label><input id="eT" value="${esc(d.titre)}">
  <div class="row"><div style="flex:2"><label for="eC">Catégorie</label><select id="eC">${CATS.map(c => `<option ${c === d.cat ? "selected" : ""}>${c}</option>`).join("")}</select></div>
  <div style="flex:1"><label for="eP">Couverts de base</label><input id="eP" type="number" inputmode="numeric" min="1" value="${esc(d.portions)}"></div></div>
  <label>Ingrédients (quantité, unité, produit)</label><div id="ings">${d.ings.map((i, n) => `<div class="ing"><input data-i="${n}" data-f="q" inputmode="decimal" value="${esc(i.q ?? "")}" aria-label="Quantité"><input data-i="${n}" data-f="u" value="${esc(i.u)}" aria-label="Unité"><input data-i="${n}" data-f="nom" value="${esc(i.nom)}" aria-label="Produit"><button data-rmi="${n}" aria-label="Retirer">✕</button></div>`).join("")}</div>
  <button class="ghost" data-a="addi">Ajouter un ingrédient</button>
  <label for="eE">Étapes (une par ligne)</label><textarea id="eE" style="min-height:180px">${esc(d.etapes.join("\n"))}</textarea>
  ${d.photoTmp ? `<details open><summary>Photo d'origine</summary><img class="photo" src="${d.photoTmp}" alt="Photo d'origine"></details>` : ""}
  <div class="bar row"><button class="pri" data-a="save">Enregistrer</button><button class="ghost" data-a="cancel">${st.queue.length ? "Passer" : "Annuler"}</button></div>`;
}
function vReglages() {
  return `<h2 style="font-size:26px">Clé Claude</h2>
  <p>La lecture des photos, des fichiers et la correction des notes passent par Claude. Il faut une clé personnelle, qui reste uniquement sur ce téléphone.</p>
  <ol class="help"><li>Va sur <a href="https://platform.claude.com" target="_blank" rel="noopener">platform.claude.com</a> et crée un compte.</li><li>Dans « Billing », ajoute un peu de crédit (5 € suffisent pour des centaines de recettes).</li><li>Dans « API keys », crée une clé et colle-la ici.</li></ol>
  <label for="key">Clé (commence par sk-ant-)</label><input id="key" type="password" autocomplete="off" value="${esc(apiKey)}" placeholder="sk-ant-…">
  <div class="row" style="margin-top:10px"><button class="pri" data-a="savekey">Enregistrer la clé</button><button class="ghost" data-a="testkey">Tester</button></div>
  <div id="keyMsg"></div>
  ${apiKey ? `<h2 style="font-size:22px;margin-top:24px">Installer la clé sur un autre téléphone</h2>
  <p>Crée un lien et envoie-le en message privé. Il suffit de l'ouvrir dans Chrome sur l'autre téléphone pour que la clé y soit enregistrée. Ne le publie nulle part : quiconque a ce lien peut utiliser ton crédit.</p>
  <div class="row"><button data-a="sharekey">Partager le lien</button><button class="ghost" data-a="copykey">Copier le lien</button></div><div id="shareMsg"></div>` : ""}
  ${CLOUD ? vCompte() : vLockSettings()}
  <h2 style="font-size:26px;margin-top:30px">Consommation</h2>
  ${conso.mois === moisCourant() ? `<div class="couverts" style="display:block"><div style="font-size:34px;font-weight:700">${esc(usd(conso.cout))}</div><div>ce mois-ci, pour ${conso.n} lecture${conso.n > 1 ? "s" : ""}${conso.n ? ` (en moyenne ${esc(usd(conso.cout / conso.n))})` : ""}</div></div>` : `<p>Aucune lecture ce mois-ci.</p>`}
  <p class="tag">Depuis l'installation : ${esc(usd(conso.total))} pour ${conso.nTotal} lecture${conso.nTotal > 1 ? "s" : ""}${conso.dernier ? ` · dernière : ${esc(usd(conso.dernier.c))} (${esc(conso.dernier.quoi)}, ${esc(new Date(conso.dernier.d).toLocaleString("fr-FR", {dateStyle: "short", timeStyle: "short"}))})` : ""}.</p>
  <p class="tag">Calculé sur ce téléphone, au tarif de Claude (montants en dollars, facturés en dollars). Le total de tous les téléphones et le solde restant sont sur <a href="https://platform.claude.com/usage" target="_blank" rel="noopener">platform.claude.com</a>.</p>
  <h2 style="font-size:26px;margin-top:30px">Sauvegarde</h2>
  <p>Les recettes sont gardées sur ce téléphone. Fais une sauvegarde de temps en temps (par exemple dans Google Drive) pour ne rien perdre si tu changes de téléphone.</p>
  <div class="row"><button data-a="export">Télécharger une sauvegarde</button><button class="ghost" data-a="import">Restaurer une sauvegarde</button></div>
  <p class="tag" style="margin-top:24px">Version de l'appli : <b>${APP_VERSION}</b></p>
  <p class="tag">Pour installer l'appli : menu ⋮ de Chrome, puis « Ajouter à l'écran d'accueil » ou « Installer l'application ».</p>`;
}
let platUrl = null;
async function showPlat(id) {
  const r = recettes.find(x => x.id === id); if (!r?.plat) return;
  const b = await photoAny("plat:" + id); if (!b || st.id !== id || !$("platImg")) return;
  if (platUrl) URL.revokeObjectURL(platUrl); platUrl = URL.createObjectURL(b); $("platImg").src = platUrl; $("platImg").hidden = false;
}
async function showPhoto(id) {
  showPlat(id);
  const r = recettes.find(x => x.id === id); if (!r?.photo) return;
  const b = await photoAny(id); if (!b || st.id !== id || !$("ph")) return;
  if (photoUrl) URL.revokeObjectURL(photoUrl); photoUrl = URL.createObjectURL(b);
  $("phImg").src = photoUrl; $("ph").hidden = false;
}

/* ---------- brouillon ---------- */
const blank = () => ({id: uid(), titre: "", cat: "Plats", portions: 4, ings: [{q: null, u: "", nom: ""}], etapes: [], notes: []});
function readDraft() {
  const d = st.draft; if (!$("eT")) return d;
  d.titre = $("eT").value.trim(); d.cat = $("eC").value; d.portions = Math.max(1, num($("eP").value) || 1);
  document.querySelectorAll("#ings input").forEach(e => { const i = +e.dataset.i, f = e.dataset.f; d.ings[i][f] = f === "q" ? num(e.value) : e.value; });
  d.etapes = $("eE").value.split("\n").map(s => s.trim()).filter(Boolean); return d;
}
function nextInQueue() { if (st.queue.length) { st.draft = st.queue.shift(); st.view = "edit"; } else { st.draft = null; } }

/* ---------- événements ---------- */
let delArm = false;
document.addEventListener("click", async e => {
  const b = e.target.closest("button,a[data-dn],a[data-a]"); if (!b) return;
  if (b.tagName === "A") e.preventDefault();
  const a = b.dataset.a;
  if (b.dataset.dn != null) { const r = recettes.find(x => x.id === st.id); r.notes.splice(+b.dataset.dn, 1); await save(r); return; }
  if (b.dataset.open) { st.view = "fiche"; st.id = b.dataset.open; render(); scrollTo(0, 0); return; }
  if (b.dataset.cat) { st.cat = b.dataset.cat; render(); return; }
  if (b.dataset.cv) { st.cv[st.id] = +b.dataset.cv; render(); return; }
  if (b.dataset.rmi != null) { readDraft(); st.draft.ings.splice(+b.dataset.rmi, 1); render(); return; }
  if (b.id === "retour" && st.view === "conv") { st.view = "liste"; render(); return; }
  if (b.id === "retour" && st.view === "travail") { st.view = "fiche"; render(); scrollTo(0, 0); return; }
  if (b.id === "retour") { stopMic(); st.view = st.view === "edit" && recettes.some(r => r.id === st.draft?.id) ? "fiche" : "liste"; if (st.view === "liste") { st.draft = null; st.queue = []; } render(); return; }
  if (b.id === "reglages") { st.view = "reglages"; render(); return; }
  if (b.id === "toastBtn") { undo?.(); hideToast(); return; }
  const r = recettes.find(x => x.id === st.id);
  switch (a) {
    case "reglages": st.view = "reglages"; render(); break;
    case "photo": $("fPhoto").click(); break;
    case "gal": $("fGal").click(); break;
    case "doc": $("fDoc").click(); break;
    case "new": st.draft = blank(); st.view = "edit"; render(); break;
    case "moins": case "plus": st.cv[r.id] = Math.max(1, (st.cv[r.id] ?? r.portions) + (a === "plus" ? 1 : -1)); render(); break;
    case "edit": st.draft = structuredClone(r); st.view = "edit"; render(); break;
    case "del":
      if (!delArm) { delArm = true; b.textContent = "Confirmer la suppression"; b.classList.add("pri");
        setTimeout(() => { delArm = false; const d = $("del"); if (d) { d.textContent = "Supprimer"; d.classList.remove("pri"); } }, 4000); }
      else { delArm = false; const copy = structuredClone(r); const ph = r.photo ? await photoGet(r.id).catch(() => null) : null;
        const pl = r.plat ? await photoGet("plat:" + r.id).catch(() => null) : null;
        recettes = recettes.filter(x => x.id !== r.id); await dbDel(r.id); if (ph) await photoDel(r.id); if (pl) await photoDel("plat:" + r.id);
        st.view = "liste"; render(); toast("Recette supprimée.", async () => { if (ph) await photoPut(copy.id, ph); if (pl) await photoPut("plat:" + copy.id, pl); await save(copy); }); }
      break;
    case "addi": readDraft(); st.draft.ings.push({q: null, u: "", nom: ""}); render(); document.querySelector(`#ings [data-i="${st.draft.ings.length - 1}"]`)?.focus(); break;
    case "save": {
      const d = readDraft(); if (!d.titre) { $("eT").focus(); toast("Donne un nom à la recette."); break; }
      d.ings = d.ings.filter(i => i.nom.trim() || i.q != null);
      if (d.photoBlob) { await photoPut(d.id, d.photoBlob); d.photo = true; }
      if (d.photoTmp) URL.revokeObjectURL(d.photoTmp);
      delete d.src; delete d.photoBlob; delete d.photoTmp; d.notes ||= [];
      await save(d, false); st.id = d.id; st.view = "fiche"; nextInQueue(); render(); scrollTo(0, 0);
      toast("Recette enregistrée."); break;
    }
    case "cancel": if (st.draft?.photoTmp && !st.queue.some(q => q.photoTmp === st.draft.photoTmp)) URL.revokeObjectURL(st.draft.photoTmp);
      st.view = recettes.some(x => x.id === st.draft?.id) ? "fiche" : "liste"; nextInQueue(); render(); break;
    case "addnote": { stopMic(); const t = $("nn").value.trim(); if (!t) break; r.notes ||= []; r.notes.push({t, d: Date.now()}); await save(r); break; }
    case "mic": toggleMic(); break;
    case "fix": fixNote(b); break;
    case "savekey": apiKey = $("key").value.trim(); await setPut("apiKey", apiKey); $("keyMsg").innerHTML = `<div class="msg">Clé enregistrée sur ce téléphone.</div>`; break;
    case "testkey": testKey(b); break;
    case "sharekey": { const link = keyLink(); if (navigator.share) navigator.share({title: "Mes recettes", text: "Ouvre ce lien dans Chrome pour installer l'appli de recettes :", url: link}).catch(() => {}); else copyLink(link); break; }
    case "copykey": copyLink(keyLink()); break;
    case "micq": micSearch(b); break;
    case "conv": st.view = "conv"; render(); scrollTo(0, 0); break;
    case "travail": st.view = "travail"; render(); scrollTo(0, 0); break;
    case "ficheia": ficheIA(r, b); break;
    case "fichepdf": ficheTechPdf(r, b); break;
    case "plat": $("fPlat").click(); break;
    case "rmplat": await photoDel("plat:" + r.id).catch(() => {}); delete r.plat; await save(r); break;
    case "pdf": sharePdf(r, b); break;
    case "sync": sync(true); break;
    case "cloudout": cloudLogout(b); break;
    case "logout": unlocked = false; lock.until = 0; await setPut("lock", lock); apiKey = ""; st.view = "liste"; render(); break;
    case "removelock": lock = null; await setPut("lock", null); render(); toast("Protection retirée."); break;
    case "resetlock": if (b.dataset.sure) { lock = null; unlocked = true; apiKey = ""; await setPut("lock", null); await setPut("apiKey", ""); render(); toast("Protection retirée. Remets la clé dans Réglages."); }
      else { b.dataset.sure = "1"; b.textContent = "Confirmer : effacer la clé"; b.classList.add("pri"); } break;
    case "export": exportBackup(); break;
    case "import": $("fBackup").click(); break;
  }
});
document.addEventListener("change", async e => {
  if (st.view !== "travail") return; const t = e.target, r = recettes.find(x => x.id === st.id); if (!r) return;
  const f = ficheDe(r);
  if (t.dataset.px != null) { const i = r.ings[+t.dataset.px], bq = versBase(i.q ?? 0, i.u); const v = num(t.value);
    if (bq) { const k = normNom(i.nom); if (v == null) delete merc[k]; else merc[k] = {p: v, u: bq.b}; await setPut("mercuriale", merc).catch(() => {}); } }
  else if (t.dataset.al != null) { const a = t.dataset.al; f.allerg = t.checked ? [...new Set([...f.allerg, a])] : f.allerg.filter(x => x !== a); }
  else if (t.dataset.ff) { f[t.dataset.ff] = t.type === "number" || t.tagName === "SELECT" ? (num(t.value) ?? f[t.dataset.ff]) : t.value; }
  else return;
  r.fiche = f; const y = scrollY; await save(r); scrollTo(0, y);
});
document.addEventListener("input", e => { if (["cvV", "cvU", "cvP", "cvD"].includes(e.target.id)) majConv(); });
document.addEventListener("change", e => { if (["cvU", "cvP"].includes(e.target.id)) majConv(); });
document.addEventListener("input", e => {
  if (e.target.id === "q") { st.q = e.target.value; const p = e.target.selectionStart; render(); $("q").focus(); $("q").setSelectionRange(p, p); }
  if (e.target.id === "cv") { const n = num(e.target.value); if (n && n > 0) { st.cv[st.id] = n; const y = scrollY; render(); const c = $("cv"); c.focus(); scrollTo(0, y); } }
  if (e.target.id === "nn") micUI();
});
async function save(r, rerender = true) {
  r.maj = Date.now(); const i = recettes.findIndex(x => x.id === r.id); if (i < 0) recettes.push(r); else recettes[i] = r;
  try { await dbPut(r); } catch { toast("Échec de l'enregistrement. Le téléphone est peut-être plein."); }
  if (rerender) render();
}
let undo = null, tt;
function toast(t, u) { undo = u || null; $("toastTxt").textContent = t; $("toastBtn").hidden = !u; $("toast").hidden = false; clearTimeout(tt); tt = setTimeout(hideToast, 6000); }
function hideToast() { $("toast").hidden = true; undo = null; }

/* ---------- dictée (reconnaissance vocale de Chrome) ---------- */
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
let rec = null, listening = false, base = "";
function micUI() {
  const m = $("mic"); if (m) { m.hidden = !SR; m.dataset.on = listening; m.textContent = listening ? "Arrêter la dictée" : "Dicter"; }
  const f = $("fix"); if (f) f.hidden = !apiKey || !$("nn")?.value.trim();
}
function toggleMic() {
  if (!SR) return; if (listening) { stopMic(); return; }
  base = $("nn").value; if (base && !/\s$/.test(base)) base += " ";
  rec = new SR(); rec.lang = "fr-FR"; rec.continuous = true; rec.interimResults = true; rec.maxAlternatives = 1;
  let finals = "";
  rec.onresult = ev => { let interim = ""; for (let i = ev.resultIndex; i < ev.results.length; i++) { const t = ev.results[i][0].transcript;
      if (ev.results[i].isFinal) finals += t.trim() + " "; else interim += t; }
    const n = $("nn"); if (n) n.value = base + finals + interim; };
  rec.onend = () => { if (listening) { base = ($("nn")?.value || "").replace(/\s*$/, " "); finals = ""; try { rec.start(); } catch { listening = false; micUI(); } } else micUI(); };
  rec.onerror = ev => { if (ev.error === "not-allowed" || ev.error === "service-not-allowed") { listening = false; toast("Autorise le micro pour Chrome dans les réglages du téléphone."); micUI(); } };
  try { rec.start(); listening = true; } catch { listening = false; }
  micUI();
}
function micSearch(b) {
  if (!SR) return; if (b.dataset.on === "true") { try { recQ?.stop(); } catch {} return; }
  stopMic(); recQ = new SR(); recQ.lang = "fr-FR"; recQ.continuous = false; recQ.interimResults = true;
  recQ.onresult = ev => { const t = [...ev.results].map(r => r[0].transcript).join("").trim().replace(/[.!?]$/, ""); const q = $("q"); if (q) q.value = t;
    if (ev.results[ev.results.length - 1].isFinal) { st.q = t; render(); } };
  recQ.onend = () => { const m = $("micQ"); if (m) { m.dataset.on = "false"; m.textContent = "Voix"; } };
  recQ.onerror = ev => { if (ev.error === "not-allowed" || ev.error === "service-not-allowed") toast("Autorise le micro pour Chrome dans les réglages du téléphone."); };
  try { recQ.start(); b.dataset.on = "true"; b.textContent = "J'écoute…"; } catch {}
}
let recQ = null;
function stopMic() { listening = false; try { rec?.stop(); } catch {} micUI(); }

/* ---------- Claude ---------- */
let AnthropicCls = null, lastCost = 0;
async function client() {
  if (!apiKey) throw {fr: "Ajoute d'abord ta clé dans Réglages."};
  if (!navigator.onLine) throw {fr: "Pas de connexion internet. La lecture automatique a besoin du réseau."};
  AnthropicCls ||= (await import("./vendor/anthropic.js")).default;
  return new AnthropicCls({apiKey, dangerouslyAllowBrowser: true, maxRetries: 2});
}
function errFr(err) {
  if (err?.fr) return err.fr; const s = err?.status, m = String(err?.message || "");
  if (s === 401) return "La clé n'est pas valide. Vérifie-la dans Réglages.";
  if (s === 402 || /credit balance/i.test(m)) return "Plus de crédit sur le compte Claude. Ajoute du crédit sur platform.claude.com.";
  if (s === 429) return "Trop de demandes d'un coup. Réessaie dans une minute.";
  if (s === 413) return "Fichier trop gros. Essaie avec moins de pages.";
  if (s === 529 || s >= 500) return "Le service Claude est momentanément surchargé ou indisponible. Réessaie dans quelques minutes.";
  if (/usage limits?|spend(ing)? limit/i.test(m)) {
    const d = m.match(/(\d{4}-\d{2}-\d{2})(?:\s*at\s*(\d{2}:\d{2}))?/); let quand = "";
    if (d) { const t = new Date(d[1] + "T" + (d[2] || "00:00") + ":00Z"); if (!isNaN(t)) quand = " Les lectures reprendront le " + t.toLocaleString("fr-FR", {dateStyle: "long", timeStyle: "short"}) + "."; }
    return "La limite de dépense de ton compte Claude est atteinte." + quand + " Pour lire avant, augmente la limite sur platform.claude.com, dans Settings > Limits.";
  }
  if (s === 400) return "Claude a refusé la demande (photo ou fichier non accepté).";
  if (err?.name === "APIConnectionTimeoutError" || /timed? ?out/i.test(m)) return "La lecture a pris trop de temps. Réessaie, si possible avec une photo plus nette.";
  if (err?.name === "APIConnectionError" || /fetch|network|connection|load failed/i.test(m)) return "La connexion a été coupée pendant la lecture. Garde l'appli ouverte et l'écran allumé jusqu'à la fin, puis réessaie.";
  if (err instanceof SyntaxError) return "La réponse de Claude était incomplète. Réessaie.";
  return "La lecture a échoué. Réessaie.";
}
// détail technique affiché en petit sous le message, pour pouvoir diagnostiquer
function errDetail(err) {
  if (!err || err.fr) return err?.detail || "";
  const m = String(err.message || err.name || err).replace(/\s+/g, " ").slice(0, 220);
  return [err.status, err.name && err.name !== "Error" ? err.name : "", m].filter(Boolean).join(" · ");
}
async function ask(content, schema, effort = "high", quoi = "lecture") {
  let wl = null; try { wl = await navigator.wakeLock?.request("screen"); } catch {}
  try { return await askOnce(content, schema, effort, quoi); }
  catch (err) {
    if (err?.name === "APIConnectionError" || err?.name === "APIConnectionTimeoutError") return await askOnce(content, schema, effort, quoi);
    throw err;
  } finally { try { await wl?.release(); } catch {} }
}
async function askOnce(content, schema, effort, quoi) {
  const c = await client();
  const params = {model: MODEL, max_tokens: 16000, output_config: {effort, format: {type: "json_schema", schema}}, messages: [{role: "user", content}]};
  let res;
  try { res = await c.beta.messages.create({...params, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default"}); }
  catch (err) { if (err?.status === 400 && /fallback/i.test(err?.message || "")) res = await c.messages.create(params); else throw err; }
  lastCost = await compter(res.usage, quoi);
  if (res.stop_reason === "refusal") throw {fr: "Claude n'a pas pu lire ce document. Essaie avec une autre photo."};
  if (res.stop_reason === "max_tokens") throw {fr: "Le document est trop long pour être lu d'un coup. Essaie page par page."};
  const txt = res.content.filter(b => b.type === "text").map(b => b.text).join("");
  return JSON.parse(txt);
}
const RECIPE_SCHEMA = {type: "object", additionalProperties: false, required: ["recettes"], properties: {recettes: {type: "array", items: {
  type: "object", additionalProperties: false, required: ["titre", "categorie", "portions", "ingredients", "etapes", "remarques"],
  properties: {titre: {type: "string"}, categorie: {type: "string", enum: CATS}, portions: {type: "integer"},
    ingredients: {type: "array", items: {type: "object", additionalProperties: false, required: ["quantite", "unite", "nom"],
      properties: {quantite: {type: "string"}, unite: {type: "string"}, nom: {type: "string"}}}},
    etapes: {type: "array", items: {type: "string"}}, remarques: {type: "string"}}}}}};
const PROMPT = `Tu transcris des recettes de cuisine professionnelle d'un chef de restaurant, le plus souvent écrites à la main en français dans un cahier, avec des abréviations de cuisine (cs = cuillère à soupe, cc = cuillère à café, qs = quantité suffisante, pincée, botte, gousse, feuille de gélatine…).

Règles :
- Transcris fidèlement, sans rien inventer ni « améliorer ». Si un mot ou un chiffre est illisible, écris [illisible] à sa place plutôt que de deviner.
- Pour chaque ingrédient : "quantite" contient seulement le nombre tel qu'écrit (par exemple "250", "1,5", "1/2"), ou "" s'il n'y en a pas ; "unite" l'unité (g, kg, ml, cl, l, pièce, cs, cc, botte, pincée…) ou "" ; "nom" le produit avec sa précision (par exemple "beurre doux en dés").
- "portions" est le nombre de couverts ou de personnes indiqué ; mets 4 s'il n'est pas indiqué, et signale-le dans "remarques".
- "etapes" reprend la méthode, une étape par élément, dans l'ordre.
- "remarques" contient les annotations en marge, les astuces, les températures ou temps à retenir, et tout doute de lecture ; "" sinon.
- Si la page contient plusieurs recettes distinctes, renvoie-les toutes dans "recettes". S'il n'y a aucune recette, renvoie une liste vide.`;

function toDrafts(j, src, photoBlob) {
  return (j.recettes || []).map((x, n) => {
    const d = blank(); d.titre = x.titre || "Recette sans nom"; d.cat = CATS.includes(x.categorie) ? x.categorie : "Autres";
    d.portions = Math.max(1, +x.portions || 4);
    d.ings = (x.ingredients || []).map(i => ({q: num(i.quantite), u: i.unite || "", nom: i.nom || ""})); if (!d.ings.length) d.ings = [{q: null, u: "", nom: ""}];
    d.etapes = (x.etapes || []).filter(Boolean); if (x.remarques) d.notes = [{t: x.remarques, d: Date.now()}]; d.src = src;
    if (photoBlob) { d.photoBlob = photoBlob; d.photoTmp = URL.createObjectURL(photoBlob); }
    return d;
  });
}
function openDrafts(list) {
  if (!list.length) { setMsg("Aucune recette trouvée dans ce document.", false, true); return; }
  setMsg(null); toast(`Lecture terminée · coût : ${usd(lastCost)}`); st.queue = list.slice(1); st.draft = list[0]; st.view = "edit"; render(); scrollTo(0, 0);
}
function setMsg(t, busy, err, detail) { importMsg = t ? {t, busy, err, detail} : null; if (st.view === "liste") render(); }
const b64 = blob => new Promise((ok, ko) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(",")[1]); r.onerror = ko; r.readAsDataURL(blob); });
function drawTo(src, w, h) {
  const c = document.createElement("canvas"); c.width = w; c.height = h; c.getContext("2d").drawImage(src, 0, 0, w, h);
  return new Promise(ok => c.toBlob(b => { c.width = c.height = 0; ok(b); }, "image/jpeg", .88));
}
async function shrinkOnce(blob, max) {
  // 1) createImageBitmap : décode sans bloquer et gère mieux les très grandes photos d'iPhone
  if (window.createImageBitmap) {
    try { const bm = await createImageBitmap(blob); const s = Math.min(1, max / Math.max(bm.width, bm.height));
      const out = await drawTo(bm, Math.round(bm.width * s), Math.round(bm.height * s)); bm.close?.(); if (out) return out; } catch {}
  }
  // 2) méthode classique
  const u = URL.createObjectURL(blob);
  try { const img = await new Promise((ok, ko) => { const i = new Image(); i.onload = () => ok(i); i.onerror = ko; i.src = u; });
    const s = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
    return await drawTo(img, Math.round(img.naturalWidth * s), Math.round(img.naturalHeight * s)); }
  catch { return null; } finally { URL.revokeObjectURL(u); }
}
async function shrink(blob, max = 2000) {
  for (const m of [max, 1600, 1200]) { const b = await shrinkOnce(blob, Math.min(m, max)); if (b && b.size > 1000) return b; }
  // dernier recours : envoyer la photo telle quelle si Claude accepte son format et qu'elle n'est pas trop lourde
  if (/^image\/(jpeg|png|webp|gif)$/.test(blob.type) && blob.size < 4.5e6) return blob;
  throw {fr: /hei[cf]/i.test(blob.type || blob.name || "")
    ? "Cette photo est au format HEIC, que le téléphone n'arrive pas à convertir. Sur iPhone : Réglages > Appareil photo > Formats > « Le plus compatible », puis reprends la photo."
    : "Impossible d'ouvrir cette photo. Réessaie avec une autre photo, ou reprends-la avec l'appareil photo.", detail: `${blob.type || "type inconnu"} · ${Math.round(blob.size / 1024)} Ko`};
}
async function onPhotos(files) {
  files = [...files]; if (!files.length) return;
  setMsg(`Lecture de ${files.length > 1 ? files.length + " photos" : "la photo"}… (environ 20 à 40 secondes). Garde l'appli ouverte.`, true);
  try {
    const imgs = await Promise.all(files.map(f => shrink(f)));
    const content = [];
    for (const [i, im] of imgs.entries()) { if (imgs.length > 1) content.push({type: "text", text: `Page ${i + 1} :`}); content.push({type: "image", source: {type: "base64", media_type: /^image\/(png|webp|gif)$/.test(im.type) ? im.type : "image/jpeg", data: await b64(im)}}); }
    content.push({type: "text", text: PROMPT + (imgs.length > 1 ? "\n\nCes photos sont des pages successives : une recette peut continuer d'une page à l'autre." : "")});
    const j = await ask(content, RECIPE_SCHEMA);
    openDrafts(toDrafts(j, "photo", imgs[0]));
  } catch (err) { console.error(err); setMsg(errFr(err), false, true, errDetail(err)); }
}
const libs = {};
const lib = src => libs[src] ??= new Promise((ok, ko) => { const s = document.createElement("script"); s.src = src; s.onload = ok; s.onerror = () => { delete libs[src]; ko({fr: "Impossible de charger le lecteur de fichiers. Vérifie la connexion."}); }; document.head.appendChild(s); });
async function onDoc(f) {
  if (!f) return; const n = f.name.toLowerCase(); setMsg(`Lecture de « ${f.name} »… (environ 20 à 40 secondes)`, true);
  try {
    let content;
    if (n.endsWith(".pdf")) { if (f.size > 25e6) throw {fr: "PDF trop gros (plus de 25 Mo). Coupe-le en plusieurs fichiers."};
      content = [{type: "document", source: {type: "base64", media_type: "application/pdf", data: await b64(f)}}, {type: "text", text: PROMPT}]; }
    else {
      const buf = await f.arrayBuffer(); let text;
      if (n.endsWith(".docx")) { await lib("vendor/mammoth.browser.min.js"); text = (await mammoth.extractRawText({arrayBuffer: buf})).value; }
      else if (/\.(xlsx?|csv)$/.test(n)) { await lib("vendor/xlsx.full.min.js"); const wb = XLSX.read(buf); text = wb.SheetNames.map(s => "Feuille " + s + " :\n" + XLSX.utils.sheet_to_csv(wb.Sheets[s])).join("\n\n"); }
      else if (n.endsWith(".doc")) throw {fr: "Les anciens fichiers .doc ne sont pas lus. Enregistre-le en .docx ou en PDF."};
      else text = new TextDecoder().decode(buf);
      if (!text.trim()) throw {fr: "Ce fichier semble vide."};
      content = [{type: "text", text: PROMPT + "\n\nContenu du document :\n<document>\n" + text + "\n</document>"}];
    }
    openDrafts(toDrafts(await ask(content, RECIPE_SCHEMA), "fichier"));
  } catch (err) { console.error(err); setMsg(errFr(err), false, true, errDetail(err)); }
}
async function fixNote(b) {
  const t = $("nn").value.trim(); if (!t) return; stopMic(); b.disabled = true; b.textContent = "Correction…";
  try {
    const r = recettes.find(x => x.id === st.id);
    const j = await ask([{type: "text", text: `Voici une note dictée à voix haute par un chef, à propos de sa recette « ${r?.titre || ""} ». La reconnaissance vocale a pu mal comprendre des termes de cuisine. Corrige uniquement les erreurs de reconnaissance, l'orthographe et la ponctuation ; garde exactement le sens et le style, n'ajoute rien.\n\nIngrédients de la recette, pour t'aider : ${(r?.ings || []).map(i => i.nom).join(", ")}\n\nNote :\n${t}`}],
      {type: "object", additionalProperties: false, required: ["texte"], properties: {texte: {type: "string"}}}, "low", "correction");
    if ($("nn")) $("nn").value = j.texte;
  } catch (err) { toast(errFr(err)); }
  b.disabled = false; b.textContent = "Corriger le texte";
}
async function testKey(b) {
  apiKey = $("key").value.trim(); b.disabled = true; $("keyMsg").innerHTML = `<div class="msg busy"><div class="spin"></div>Test en cours…</div>`;
  try { const c = await client(); const t = await c.messages.create({model: MODEL, max_tokens: 16, output_config: {effort: "low"}, messages: [{role: "user", content: "Réponds OK."}]}); await compter(t.usage, "test");
    await setPut("apiKey", apiKey); $("keyMsg").innerHTML = `<div class="msg">La clé fonctionne et elle est enregistrée.</div>`; }
  catch (err) { $("keyMsg").innerHTML = `<div class="msg err">${esc(errFr(err))}${errDetail(err) ? `<br><small class="tag">Détail : ${esc(errDetail(err))}</small>` : ""}</div>`; }
  b.disabled = false;
}

/* ---------- connexion (identifiant + mot de passe, vérifiés sur le téléphone) ---------- */
let lock = null, unlocked = false;
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
async function hashPwd(id, pwd, salt) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(id.trim().toLowerCase() + "\n" + pwd), "PBKDF2", false, ["deriveBits"]);
  return hex(await crypto.subtle.deriveBits({name: "PBKDF2", hash: "SHA-256", salt: new TextEncoder().encode(salt), iterations: 300000}, k, 256));
}
function vLogin() {
  return `<div style="max-width:420px;margin:30px auto"><h2 style="font-size:30px">Connexion</h2>
  <form id="loginF"><label for="lId">Identifiant</label><input id="lId" autocomplete="username" autocapitalize="none" required>
  <label for="lPw">Mot de passe</label><input id="lPw" type="password" autocomplete="current-password" required>
  <label style="display:flex;gap:10px;align-items:center;color:var(--ink)"><input id="lRem" type="checkbox" style="width:24px;min-height:24px"> Rester connecté 30 jours sur ce téléphone</label>
  <button class="pri" style="width:100%;margin-top:14px">Se connecter</button></form><div id="lMsg"></div>
  <details><summary>Mot de passe oublié ?</summary><p>Tu peux retirer la protection. Les recettes sont gardées, mais la clé Claude est effacée de ce téléphone : il faudra la remettre (ou rouvrir le lien de partage).</p><button class="ghost" data-a="resetlock" id="resetlock">Retirer la protection et effacer la clé</button></details></div>`;
}
document.addEventListener("submit", async e => {
  e.preventDefault();
  if (e.target.id === "loginF") {
    const h = await hashPwd($("lId").value, $("lPw").value, lock.salt);
    if (h !== lock.hash) { $("lMsg").innerHTML = `<div class="msg err">Identifiant ou mot de passe incorrect.</div>`; $("lPw").value = ""; return; }
    unlocked = true; if ($("lRem").checked) { lock.until = Date.now() + 30 * 864e5; await setPut("lock", lock); }
    apiKey = (await setGet("apiKey")) || ""; render();
  }
  if (e.target.id === "lockF") {
    const id = $("nId").value.trim(), p1 = $("nPw").value, p2 = $("nPw2").value;
    if (!id || p1.length < 6) { $("lockMsg").innerHTML = `<div class="msg err">Choisis un identifiant et un mot de passe d'au moins 6 caractères.</div>`; return; }
    if (p1 !== p2) { $("lockMsg").innerHTML = `<div class="msg err">Les deux mots de passe ne sont pas identiques.</div>`; return; }
    const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
    lock = {salt, hash: await hashPwd(id, p1, salt), until: 0}; await setPut("lock", lock);
    render(); toast("Protection activée. L'identifiant sera demandé à chaque ouverture.");
  }
});
function vLockSettings() {
  return `<h2 style="font-size:26px;margin-top:30px">Protection</h2>
  ${lock ? `<p>L'appli demande un identifiant et un mot de passe à chaque ouverture sur ce téléphone.</p>
    <div class="row"><button data-a="logout">Se déconnecter maintenant</button><button class="ghost" data-a="removelock">Retirer la protection</button></div>`
  : `<p>Demande un identifiant et un mot de passe à chaque ouverture de l'appli sur ce téléphone.</p>
    <form id="lockF"><label for="nId">Identifiant</label><input id="nId" autocomplete="username" autocapitalize="none">
    <label for="nPw">Mot de passe (6 caractères minimum)</label><input id="nPw" type="password" autocomplete="new-password">
    <label for="nPw2">Répète le mot de passe</label><input id="nPw2" type="password" autocomplete="new-password">
    <button class="pri" style="margin-top:12px">Activer la protection</button></form><div id="lockMsg"></div>`}`;
}

/* ---------- comptes en ligne (Supabase) ---------- */
const CLOUD = !!(SUPABASE_URL && SUPABASE_KEY);
let sb = null, cloudUser = null, cloudErr = false, dirty = new Set(), syncing = false, syncTimer = null, etat = {t: "", d: 0}, recovery = false;
function mark(k) { if (!CLOUD || !cloudUser) return; dirty.add(k); setPutRaw("dirty", [...dirty]).catch(() => {}); clearTimeout(syncTimer); syncTimer = setTimeout(sync, 2000); }
async function cloudInit() {
  await lib("vendor/supabase.js");
  sb = supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {auth: {persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, storageKey: "mes-recettes-auth"}});
  sb.auth.onAuthStateChange(ev => { if (ev === "PASSWORD_RECOVERY") { recovery = true; st.view = "reglages"; setTimeout(render, 0); } });
  const {data} = await sb.auth.getSession(); const u = data.session?.user || null;
  dirty = new Set((await setGet("dirty")) || []);
  if (u && (await setGet("cloudUser")) === u.id) cloudUser = u; else if (u) await onLogin(u);
  addEventListener("online", () => sync());
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") sync(); });
  setInterval(() => { if (document.visibilityState === "visible") sync(); }, 60000);
}
async function onLogin(u) {
  const last = await setGet("cloudUser");
  if (last && last !== u.id) { // autre personne sur ce téléphone : on vide les données locales de la précédente
    await tx("recettes", "readwrite", s => s.clear()); await tx("photos", "readwrite", s => s.clear());
    for (const k of ["mercuriale", "apiKey", "lastPull", "dirty"]) await setPutRaw(k, undefined);
    recettes = []; merc = {}; apiKey = ""; dirty = new Set();
  } else if (!last) { // première connexion sur ce téléphone : on envoie les recettes déjà présentes
    for (const r of recettes) { dirty.add("r:" + r.id); if (r.photo) dirty.add("p:" + r.id); if (r.plat) dirty.add("p:plat:" + r.id); }
    if (Object.keys(merc).length || apiKey) dirty.add("profil");
  }
  cloudUser = u; await setPutRaw("cloudUser", u.id); await setPutRaw("dirty", [...dirty]);
}
const photoPath = k => cloudUser.id + "/" + k.replace(":", "_") + ".jpg";
async function photoCloud(k) {
  if (!CLOUD || !cloudUser || !navigator.onLine) return null;
  try { const {data, error} = await sb.storage.from("photos").download(photoPath(k)); if (error || !data) return null; await photoPutRaw(k, data); return data; } catch { return null; }
}
async function pullProfil() {
  const {data, error} = await sb.from("profils").select("mercuriale,cle_api").eq("user_id", cloudUser.id).maybeSingle(); if (error) throw error;
  if (dirty.has("profil")) return;
  if (!data) { if (Object.keys(merc).length || apiKey) mark("profil"); return; }
  merc = data.mercuriale || {}; await setPutRaw("mercuriale", merc);
  if (data.cle_api && data.cle_api !== apiKey) { apiKey = data.cle_api; await setPutRaw("apiKey", apiKey); }
  else if (!data.cle_api && apiKey) mark("profil");
}
async function sync(manuel) {
  if (!CLOUD || !cloudUser || syncing) return;
  if (!navigator.onLine) { etat = {t: "offline", d: Date.now()}; majEtat(); return; }
  syncing = true; etat = {t: "busy", d: Date.now()}; majEtat(); let change = false;
  try {
    for (const k of [...dirty]) {
      if (k === "profil") { const {error} = await sb.from("profils").upsert({user_id: cloudUser.id, mercuriale: merc, cle_api: apiKey, maj: Date.now()}); if (error) throw error; }
      else if (k.startsWith("r:")) { const id = k.slice(2), r = recettes.find(x => x.id === id);
        const row = r ? {user_id: cloudUser.id, id, data: r, maj: r.maj || Date.now(), supprime: false} : {user_id: cloudUser.id, id, data: {}, maj: Date.now(), supprime: true};
        const {error} = await sb.from("recettes").upsert(row); if (error) throw error; }
      else if (k.startsWith("p:")) { const key = k.slice(2), blob = await photoGet(key).catch(() => null);
        const {error} = blob ? await sb.storage.from("photos").upload(photoPath(key), blob, {upsert: true, contentType: "image/jpeg"}) : await sb.storage.from("photos").remove([photoPath(key)]);
        if (error) throw error; }
      dirty.delete(k); await setPutRaw("dirty", [...dirty]);
    }
    let since = (await setGet("lastPull")) || "1970-01-01T00:00:00Z";
    for (;;) {
      const {data, error} = await sb.from("recettes").select("id,data,maj,supprime,modifie").gt("modifie", since).order("modifie").limit(500); if (error) throw error;
      for (const row of data) {
        since = row.modifie; if (dirty.has("r:" + row.id)) continue;
        const loc = recettes.find(x => x.id === row.id);
        if (row.supprime) { if (loc) { recettes = recettes.filter(x => x.id !== row.id); await dbDelRaw(row.id); change = true; }
          await photoDelRaw(row.id).catch(() => {}); await photoDelRaw("plat:" + row.id).catch(() => {}); }
        else if (!loc || (loc.maj || 0) < row.maj) { const r = {...row.data, id: row.id};
          recettes = loc ? recettes.map(x => x.id === row.id ? r : x) : [...recettes, r]; await dbPutRaw(r); change = true;
          for (const pk of [row.id, "plat:" + row.id]) if (!dirty.has("p:" + pk)) await photoDelRaw(pk).catch(() => {}); }
      }
      await setPutRaw("lastPull", since); if (data.length < 500) break;
    }
    await pullProfil();
    etat = {t: dirty.size ? "pending" : "ok", d: Date.now()};
    if (manuel) toast("Synchronisation terminée.");
  } catch (e) {
    etat = {t: "err", d: Date.now(), m: String(e?.message || e)};
    if (/JWT|expired|not authenticated|401/i.test(etat.m)) { const {data} = await sb.auth.getSession(); if (!data.session) { cloudUser = null; render(); } }
    if (manuel) toast("La synchronisation a échoué. Réessaie plus tard.");
  }
  syncing = false; majEtat();
  if (change && (st.view === "liste" || (st.view === "fiche" && document.activeElement?.id !== "nn"))) render();
}
function etatTxt() {
  if (!cloudUser) return "";
  const n = dirty.size, h = etat.d ? new Date(etat.d).toLocaleTimeString("fr-FR", {hour: "2-digit", minute: "2-digit"}) : "";
  if (etat.t === "busy") return "Synchronisation…";
  if (etat.t === "offline") return n ? `Hors ligne : ${n} modification${n > 1 ? "s" : ""} en attente` : "Hors ligne : tout est enregistré sur le téléphone";
  if (etat.t === "err") return n ? `Pas encore synchronisé (${n} en attente), nouvel essai automatique` : "Synchronisation impossible pour l'instant";
  if (n) return `${n} modification${n > 1 ? "s" : ""} en attente`;
  return etat.d ? `Synchronisé à ${h}` : "Connecté";
}
function majEtat() { const e = $("syncEtat"); if (e) e.textContent = etatTxt(); }
function vCloudLogin() {
  return `<div style="max-width:420px;margin:30px auto"><h2 style="font-size:30px">Connexion</h2>
  ${cloudErr ? `<div class="msg err">Impossible de joindre le serveur. Vérifie la connexion internet puis recharge l'appli.</div>` : ""}
  <form id="cloudF"><label for="cId">Identifiant (adresse e-mail)</label><input id="cId" type="email" autocomplete="username" autocapitalize="none" required>
  <label for="cPw">Mot de passe</label><input id="cPw" type="password" autocomplete="current-password" required>
  <button class="pri" style="width:100%;margin-top:14px" id="cBtn">Se connecter</button></form><div id="cMsg"></div>
  <details><summary>Mot de passe oublié ?</summary><p>Entre ton adresse e-mail ci-dessus puis appuie ici : tu recevras un lien pour choisir un nouveau mot de passe.</p><button class="ghost" data-a="cloudreset">Recevoir le lien</button></details>
  <p class="tag" style="margin-top:20px">Pas de compte ? Demande à Mael de t'en créer un.</p></div>`;
}
function vCompte() {
  return `<h2 style="font-size:26px;margin-top:30px">Compte</h2>
  <p>Connecté avec <b>${esc(cloudUser?.email || "")}</b>. Tes recettes, photos et prix sont sauvegardés en ligne : tu les retrouves sur n'importe quel téléphone en te connectant.</p>
  <p class="tag" id="syncEtat">${esc(etatTxt())}</p>
  ${recovery ? `<div class="msg">Choisis ton nouveau mot de passe ci-dessous.</div>` : ""}
  <form id="pwF"><label for="npw">${recovery ? "Nouveau mot de passe" : "Changer de mot de passe"}</label><div class="row" style="flex-wrap:nowrap"><input id="npw" type="password" autocomplete="new-password" minlength="8" placeholder="8 caractères minimum" style="flex:1"><button class="ghost">Valider</button></div></form>
  <div class="row" style="margin-top:12px"><button data-a="sync">Synchroniser maintenant</button><button class="ghost" data-a="cloudout" id="cloudout">Se déconnecter</button></div>`;
}
document.addEventListener("submit", async e => {
  if (e.target.id === "cloudF") { e.preventDefault(); const btn = $("cBtn"); btn.disabled = true; $("cMsg").innerHTML = "";
    try { if (!sb) await cloudInit();
      const {data, error} = await sb.auth.signInWithPassword({email: $("cId").value.trim(), password: $("cPw").value});
      if (error) throw error; cloudErr = false; await onLogin(data.user); st.view = "liste"; render(); toast("Connexion réussie. Récupération des recettes…"); await sync(); }
    catch (err) { const m = String(err?.message || ""); $("cMsg").innerHTML = `<div class="msg err">${/invalid login|credentials/i.test(m) ? "Identifiant ou mot de passe incorrect." : /fetch|network/i.test(m) ? "Pas de connexion au serveur. Vérifie internet." : "Connexion impossible : " + esc(m)}</div>`; btn.disabled = false; }
  }
  if (e.target.id === "pwF") { e.preventDefault(); const p = $("npw").value;
    if (p.length < 8) { toast("8 caractères minimum."); return; }
    const {error} = await sb.auth.updateUser({password: p}); if (error) toast("Échec : " + error.message); else { recovery = false; $("npw").value = ""; render(); toast("Mot de passe changé."); } }
});
document.addEventListener("click", async e => {
  const b = e.target.closest('[data-a="cloudreset"]'); if (!b) return;
  const email = $("cId")?.value.trim(); if (!email) { toast("Entre d'abord ton adresse e-mail."); $("cId")?.focus(); return; }
  try { if (!sb) await cloudInit(); const {error} = await sb.auth.resetPasswordForEmail(email, {redirectTo: location.origin + location.pathname}); if (error) throw error;
    toast("Si ce compte existe, un e-mail vient d'être envoyé."); } catch { toast("Envoi impossible pour l'instant."); }
});
async function cloudLogout(b) {
  if (dirty.size && !b.dataset.sure) { await sync(); if (dirty.size) { b.dataset.sure = "1"; b.classList.add("pri"); b.textContent = `Se déconnecter quand même (${dirty.size} modification${dirty.size > 1 ? "s" : ""} non envoyée${dirty.size > 1 ? "s" : ""})`; return; } }
  await sb.auth.signOut().catch(() => {}); cloudUser = null; st.view = "liste"; render();
}

/* ---------- lien avec clé (la clé reste dans la partie # du lien, jamais envoyée au serveur) ---------- */
function keyLink() { return location.origin + location.pathname + "#cle=" + encodeURIComponent(apiKey); }
async function copyLink(link) {
  try { await navigator.clipboard.writeText(link); $("shareMsg").innerHTML = `<div class="msg">Lien copié. Colle-le dans un message privé.</div>`; }
  catch { $("shareMsg").innerHTML = `<div class="msg">Copie ce lien :</div><input readonly value="${esc(link)}" onclick="this.select()">`; }
}
async function keyFromLink() {
  const m = location.hash.match(/^#cle=(.+)$/); if (!m) return;
  history.replaceState(null, "", location.pathname);
  const k = decodeURIComponent(m[1]).trim(); if (!/^sk-ant-/.test(k)) return;
  await setPut("apiKey", k); if (unlocked) apiKey = k; toast("Clé installée. Tout est prêt.");
}

/* ---------- convertisseur d'unités ---------- */
// masse volumique moyenne en g par ml (valeurs indicatives de cuisine)
const DENS = [["Eau", 1], ["Lait entier", 1.03], ["Crème liquide", 1.0], ["Huile", 0.92], ["Beurre fondu", 0.91], ["Œufs battus", 1.03], ["Vin", 0.99], ["Jus de fruits", 1.04],
  ["Miel", 1.42], ["Sirop de glucose", 1.4], ["Farine", 0.55], ["Sucre semoule", 0.85], ["Sucre glace", 0.56], ["Cassonade", 0.8], ["Sel fin", 1.2], ["Fécule de maïs", 0.55],
  ["Cacao en poudre", 0.45], ["Poudre d'amande", 0.45], ["Riz cru", 0.85], ["Semoule", 0.7], ["Autre (je règle moi-même)", 0]];
const UNITS = {mg: ["m", 0.001], g: ["m", 1], kg: ["m", 1000], ml: ["v", 1], cl: ["v", 10], dl: ["v", 100], l: ["v", 1000], cc: ["v", 5], cs: ["v", 15]};
const ULAB = {mg: "mg", g: "g", kg: "kg", ml: "ml", cl: "cl", dl: "dl", l: "l", cc: "cuillère à café (5 ml)", cs: "cuillère à soupe (15 ml)"};
let cvState = {v: "1", u: "l", p: 0, d: "1"};
const nfr = (x, d = 3) => Number(x.toPrecision(d >= 3 && x >= 1000 ? 6 : 4)).toLocaleString("fr-FR", {maximumFractionDigits: x < 1 ? 3 : x < 100 ? 2 : 0});
function vConv() {
  const c = cvState;
  return `<div class="row" style="flex-wrap:nowrap"><div style="flex:1"><label for="cvV">Quantité</label><input id="cvV" inputmode="decimal" value="${esc(c.v)}" style="font-size:24px;font-weight:700"></div>
  <div style="flex:1"><label for="cvU">Unité</label><select id="cvU" style="font-size:20px">${Object.keys(UNITS).map(u => `<option value="${u}" ${u === c.u ? "selected" : ""}>${esc(ULAB[u])}</option>`).join("")}</select></div></div>
  <label for="cvP">Produit (pour passer des litres aux grammes)</label><select id="cvP">${DENS.map(([n], i) => `<option value="${i}" ${i === +c.p ? "selected" : ""}>${esc(n)}</option>`).join("")}</select>
  <div id="cvDw" ${DENS[c.p][1] ? "hidden" : ""}><label for="cvD">Poids d'un litre de ce produit (en kg)</label><input id="cvD" inputmode="decimal" value="${esc(c.d)}"></div>
  <div id="cvR">${convRes()}</div>
  <section><h3>Repères</h3><table><tbody>
  <tr><td class="qt">1 œuf</td><td>environ 50 g sans coquille (jaune 20 g, blanc 30 g)</td></tr>
  <tr><td class="qt">1 cs</td><td>15 ml, soit environ 15 g d'eau, 9 g de farine, 13 g de sucre</td></tr>
  <tr><td class="qt">1 cc</td><td>5 ml, soit environ 5 g d'eau, 3 g de farine, 6 g de sel</td></tr>
  <tr><td class="qt">1 verre</td><td>environ 20 cl</td></tr>
  <tr><td class="qt">1 pincée</td><td>environ 0,5 g</td></tr>
  <tr><td class="qt">1 feuille de gélatine</td><td>2 g</td></tr></tbody></table>
  <p class="tag">Les passages entre volume et poids utilisent des valeurs moyennes : elles changent un peu selon le produit (tassé ou non, température).</p></section>`;
}
function convRes() {
  const c = cvState, q = num(c.v), [kind, f] = UNITS[c.u] || ["v", 1];
  const dens = DENS[c.p]?.[1] || num(c.d) || 0;
  if (q == null) return `<p class="tag" style="margin-top:14px">Entre une quantité.</p>`;
  const ml = kind === "v" ? q * f : (dens ? q * f / dens : null), g = kind === "m" ? q * f : (dens ? q * f * dens : null);
  const ligne = (val, lab) => `<div><span>${esc(lab)}</span><b>${esc(nfr(val))}</b></div>`;
  const vol = ml == null ? "" : [ligne(ml, "ml"), ligne(ml / 10, "cl"), ligne(ml / 100, "dl"), ligne(ml / 1000, "litres"), ligne(ml / 15, "cuillères à soupe"), ligne(ml / 5, "cuillères à café")].join("");
  const mas = g == null ? "" : [ligne(g, "grammes"), ligne(g / 1000, "kg")].join("");
  const prod = DENS[c.p][1] ? DENS[c.p][0].toLowerCase() : "ce produit";
  return `<h3 style="font-size:22px;margin:18px 0 6px">${esc(nfr(q))} ${esc(c.u)} ${/^[aeiouyhéèœ]/i.test(prod) ? "d'" : "de "}${esc(prod)} =</h3>
  ${kind === "m" ? `<div class="tot">${mas}</div><div class="tot">${vol}</div>` : `<div class="tot">${vol}</div><div class="tot">${mas}</div>`}
  ${(ml == null || g == null) ? `<p class="tag">Choisis un produit pour avoir aussi l'équivalent en ${kind === "m" ? "volume" : "poids"}.</p>` : ""}`;
}
function majConv() {
  cvState = {v: $("cvV").value, u: $("cvU").value, p: +$("cvP").value, d: $("cvD")?.value || cvState.d};
  $("cvDw").hidden = !!DENS[cvState.p][1]; $("cvR").innerHTML = convRes();
}

/* ---------- fiche de travail (fiche technique) ---------- */
const ALLERG = ["Gluten", "Crustacés", "Œufs", "Poissons", "Arachides", "Soja", "Lait", "Fruits à coque", "Céleri", "Moutarde", "Sésame", "Sulfites", "Lupin", "Mollusques"];
let merc = {};
const normNom = n => String(n || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
function versBase(q, u) {
  const ul = String(u || "").toLowerCase().trim().replace(/\.$/, "");
  const t = {g: [1e-3, "kg"], gr: [1e-3, "kg"], kg: [1, "kg"], mg: [1e-6, "kg"], ml: [1e-3, "l"], cl: [1e-2, "l"], dl: [0.1, "l"], l: [1, "l"], litre: [1, "l"], litres: [1, "l"],
    cs: [0.015, "l"], "c. à s": [0.015, "l"], cc: [0.005, "l"], "c. à c": [0.005, "l"], "": [1, "pièce"], p: [1, "pièce"], pc: [1, "pièce"], pce: [1, "pièce"], "pièce": [1, "pièce"], "pièces": [1, "pièce"],
    u: [1, "pièce"], gousse: [1, "pièce"], gousses: [1, "pièce"], feuille: [1, "pièce"], feuilles: [1, "pièce"], botte: [1, "botte"], bottes: [1, "botte"]}[ul];
  return t ? {v: q * t[0], b: t[1]} : null;
}
const ficheDe = r => ({coef: 3.5, tva: 10, allerg: [], tPrep: "", tCuis: "", materiel: "", conservation: "", dressage: "", ...(r.fiche || {})});
const eur = v => v.toLocaleString("fr-FR", {style: "currency", currency: "EUR"});
function calcFiche(r) {
  const n = st.cv[r.id] ?? r.portions, k = n / (r.portions || 1), f = ficheDe(r);
  let total = 0, manque = 0;
  const lignes = (r.ings || []).map((i, idx) => {
    const qs = i.q == null ? null : i.q * k, bq = qs == null ? null : versBase(qs, i.u), m = merc[normNom(i.nom)];
    const cout = bq && m && m.u === bq.b ? bq.v * m.p : null; if (cout != null) total += cout; else if (qs != null && bq) manque++;
    return {idx, i, qte: qs == null ? (i.u || "") : fmtQ(qs, i.u), unitePrix: bq?.b || null, prix: m && bq && m.u === bq.b ? m.p : null, cout};
  });
  const portion = total / n, ht = portion * f.coef, ttc = ht * (1 + f.tva / 100);
  return {n, f, lignes, total, manque, portion, ht, ttc, ratio: ht ? portion / ht * 100 : 0};
}
function vTravail() {
  const r = recettes.find(x => x.id === st.id); if (!r) { st.view = "liste"; return vListe(); }
  const c = calcFiche(r), f = c.f;
  return `<div class="fiche"><span class="tag">${esc(r.cat)} · fiche technique</span><h2>${esc(r.titre)}</h2>
  <div class="couverts"><button data-a="moins" aria-label="Moins">−</button><input id="cv" type="number" inputmode="numeric" min="1" value="${c.n}" aria-label="Nombre de couverts"><button data-a="plus" aria-label="Plus">+</button><span>couverts<br><small>recette de base : ${esc(r.portions)}</small></span>
  <div class="q">${[10, 20, 30, 50, 100].map(v => `<button data-cv="${v}">${v}</button>`).join("")}<button data-cv="${r.portions}">Base</button></div></div>
  <h3 style="font-size:22px;margin:18px 0 4px">Produits et coûts</h3><p class="tag" style="margin:0 0 8px">Entre le prix d'achat HT une seule fois : il est réutilisé dans toutes les recettes.</p>
  <div class="scroll"><table class="ft"><thead><tr><th>Produit</th><th>Quantité</th><th>Prix d'achat</th><th>Coût</th></tr></thead><tbody>
  ${c.lignes.map(l => `<tr><td>${esc(l.i.nom)}</td><td class="qt">${esc(l.qte)}</td><td>${l.unitePrix ? `<div class="px"><input data-px="${l.idx}" inputmode="decimal" value="${l.prix == null ? "" : esc(String(l.prix).replace(".", ","))}" placeholder="0,00" aria-label="Prix de ${esc(l.i.nom)}"><span>€/${esc(l.unitePrix)}</span></div>` : `<span class="tag">—</span>`}</td><td class="qt">${l.cout == null ? "" : esc(eur(l.cout))}</td></tr>`).join("")}
  </tbody></table></div>
  ${c.manque ? `<p class="tag">${c.manque} produit${c.manque > 1 ? "s" : ""} sans prix : le coût est incomplet.</p>` : ""}
  <div class="tot"><div><span>Coût matière total</span><b>${esc(eur(c.total))}</b></div><div><span>Coût par portion</span><b>${esc(eur(c.portion))}</b></div>
  <div><span>Prix de vente HT conseillé</span><b>${esc(eur(c.ht))}</b></div><div><span>Prix de vente TTC</span><b class="acc">${esc(eur(c.ttc))}</b></div><div><span>Ratio matière</span><b>${c.ht ? c.ratio.toLocaleString("fr-FR", {maximumFractionDigits: 1}) + " %" : "—"}</b></div></div>
  <div class="row"><div style="flex:1"><label for="fCoef">Coefficient</label><input id="fCoef" data-ff="coef" type="number" inputmode="decimal" step="0.1" min="1" value="${esc(f.coef)}"></div>
  <div style="flex:1"><label for="fTva">TVA</label><select id="fTva" data-ff="tva">${[[10, "10 % (sur place)"], [5.5, "5,5 % (à emporter)"], [20, "20 % (alcool)"]].map(([v, l]) => `<option value="${v}" ${+f.tva === v ? "selected" : ""}>${l}</option>`).join("")}</select></div></div>
  <section><h3>Infos de production</h3>
  ${apiKey ? `<button class="ghost" data-a="ficheia" id="iaBtn">Remplir avec Claude (allergènes, temps, matériel…)</button>` : ""}
  <div class="row"><div style="flex:1"><label for="fPrep">Temps de préparation</label><input id="fPrep" data-ff="tPrep" value="${esc(f.tPrep)}" placeholder="ex. 30 min"></div><div style="flex:1"><label for="fCuis">Temps de cuisson</label><input id="fCuis" data-ff="tCuis" value="${esc(f.tCuis)}" placeholder="ex. 1 h à 95 °C"></div></div>
  <label for="fMat">Matériel</label><textarea id="fMat" data-ff="materiel" style="min-height:70px">${esc(f.materiel)}</textarea>
  <label for="fDre">Dressage</label><textarea id="fDre" data-ff="dressage" style="min-height:70px">${esc(f.dressage)}</textarea>
  <label for="fCons">Conservation</label><input id="fCons" data-ff="conservation" value="${esc(f.conservation)}" placeholder="ex. 48 h au froid positif, filmé">
  <label>Allergènes</label><div class="al">${ALLERG.map(a => `<label><input type="checkbox" data-al="${esc(a)}" ${f.allerg.includes(a) ? "checked" : ""}> ${esc(a)}</label>`).join("")}</div></section>
  ${r.etapes?.length ? `<section><h3>Méthode</h3><ol class="et">${r.etapes.map(e => `<li>${esc(e)}</li>`).join("")}</ol></section>` : ""}
  <div class="row" style="margin-top:24px"><button class="pri" data-a="fichepdf">Fiche technique en PDF</button></div></div>`;
}
async function ficheIA(r, b) {
  b.disabled = true; const old = b.textContent; b.textContent = "Claude réfléchit…";
  try {
    const j = await ask([{type: "text", text: `Tu aides un chef de restaurant à remplir la fiche technique de sa recette. Réponds en français, de façon brève et professionnelle (style fiche technique). Ne modifie pas la recette.
Allergènes : coche uniquement ceux réellement présents d'après les ingrédients (liste réglementaire européenne).
Temps : estime-les d'après la méthode si rien n'est indiqué. Matériel : liste courte du matériel de cuisine pro nécessaire. Dressage : une ou deux phrases. Conservation : durée et mode conseillés.

Recette « ${r.titre} » pour ${r.portions} couverts.
Ingrédients : ${(r.ings || []).map(i => [i.q, i.u, i.nom].filter(x => x != null && x !== "").join(" ")).join(" ; ")}
Méthode : ${(r.etapes || []).join(" / ")}
Notes : ${(r.notes || []).map(n => n.t).join(" / ")}`}],
      {type: "object", additionalProperties: false, required: ["allergenes", "temps_preparation", "temps_cuisson", "materiel", "dressage", "conservation"],
        properties: {allergenes: {type: "array", items: {type: "string", enum: ALLERG}}, temps_preparation: {type: "string"}, temps_cuisson: {type: "string"}, materiel: {type: "string"}, dressage: {type: "string"}, conservation: {type: "string"}}}, "medium", "fiche technique");
    const f = ficheDe(r);
    f.allerg = [...new Set([...f.allerg, ...(j.allergenes || [])])];
    f.tPrep ||= j.temps_preparation; f.tCuis ||= j.temps_cuisson; f.materiel ||= j.materiel; f.dressage ||= j.dressage; f.conservation ||= j.conservation;
    r.fiche = f; await save(r); toast(`Fiche complétée (${usd(lastCost)}). Vérifie surtout les allergènes.`);
  } catch (err) { toast(errFr(err)); const bb = $("iaBtn"); if (bb) { bb.disabled = false; bb.textContent = old; } }
}
async function partager(doc, name, title) {
  const file = new File([doc.output("blob")], name, {type: "application/pdf"});
  if (navigator.canShare?.({files: [file]})) { await navigator.share({files: [file], title}).catch(() => {}); }
  else { const a = document.createElement("a"); a.href = URL.createObjectURL(file); a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000); toast("PDF téléchargé."); }
}
const nomFichier = (t, suffixe = "") => (t.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").toLowerCase() || "recette") + suffixe + ".pdf";
async function ficheTechPdf(r, b) {
  b.disabled = true; const old = b.textContent; b.textContent = "Création du PDF…";
  try {
    await lib("vendor/jspdf.umd.min.js"); const {jsPDF} = window.jspdf;
    const doc = new jsPDF({unit: "mm", format: "a4"}); const W = 210, M = 14, CW = W - 2 * M; let y = 0;
    const c = calcFiche(r), f = c.f;
    const page = h => { if (y + h > 297 - M) { doc.addPage(); y = M; } };
    doc.setFillColor(34, 39, 45); doc.rect(0, 0, W, 30, "F"); doc.setTextColor(255); doc.setFont("helvetica", "bold"); doc.setFontSize(20);
    doc.text(pdfTxt(doc.splitTextToSize(r.titre, CW - 50)[0]), M, 14); doc.setFontSize(10); doc.setFont("helvetica", "normal");
    doc.text(pdfTxt(`FICHE TECHNIQUE · ${r.cat}`), M, 22); doc.text(pdfTxt(`${c.n} couverts`), W - M, 14, {align: "right"});
    doc.text(new Date().toLocaleDateString("fr-FR"), W - M, 22, {align: "right"}); y = 40; doc.setTextColor(20);
    // tableau
    const cols = [M, M + 92, M + 128, M + 158]; const head = ["Produit", "Quantité", "Prix d'achat HT", "Coût"];
    doc.setFillColor(243, 244, 246); doc.rect(M, y - 5, CW, 8, "F"); doc.setFont("helvetica", "bold"); doc.setFontSize(10);
    head.forEach((h, i) => doc.text(pdfTxt(h), i === 0 ? cols[0] + 2 : (i === 3 ? W - M : cols[i]), y, i === 3 ? {align: "right"} : {})); y += 8;
    doc.setFont("helvetica", "normal");
    for (const l of c.lignes) { const ls = doc.splitTextToSize(pdfTxt(l.i.nom), 88); page(ls.length * 5 + 3);
      doc.text(ls, cols[0] + 2, y); doc.setFont("helvetica", "bold"); doc.text(pdfTxt(l.qte), cols[1], y); doc.setFont("helvetica", "normal");
      if (l.prix != null) doc.text(pdfTxt(`${eur(l.prix)} / ${l.unitePrix}`), cols[2], y);
      if (l.cout != null) doc.text(pdfTxt(eur(l.cout)), W - M, y, {align: "right"});
      y += ls.length * 5 + 1; doc.setDrawColor(227, 229, 232); doc.line(M, y - 2, W - M, y - 2); y += 2; }
    // totaux
    y += 4; page(40); const tot = [["Coût matière total", eur(c.total)], ["Coût par portion", eur(c.portion)], [`Prix de vente HT (coef. ${String(f.coef).replace(".", ",")})`, eur(c.ht)], [`Prix de vente TTC (TVA ${String(f.tva).replace(".", ",")} %)`, eur(c.ttc)], ["Ratio matière", c.ht ? c.ratio.toLocaleString("fr-FR", {maximumFractionDigits: 1}) + " %" : "-"]];
    doc.setFontSize(11); for (const [k, v] of tot) { doc.text(pdfTxt(k), M + 92, y); doc.setFont("helvetica", "bold"); doc.text(pdfTxt(v), W - M, y, {align: "right"}); doc.setFont("helvetica", "normal"); y += 6; }
    if (c.manque) { doc.setFontSize(9); doc.setTextColor(120); doc.text(pdfTxt(`${c.manque} produit(s) sans prix : coût incomplet.`), M + 92, y); doc.setTextColor(20); y += 5; }
    // infos
    const bloc = (titre, txt) => { if (!txt) return; y += 4; page(14); doc.setFont("helvetica", "bold"); doc.setFontSize(12); doc.text(pdfTxt(titre), M, y); y += 6;
      doc.setFont("helvetica", "normal"); doc.setFontSize(10.5); const ls = doc.splitTextToSize(pdfTxt(txt), CW); page(ls.length * 5); doc.text(ls, M, y); y += ls.length * 5; };
    bloc("Temps", [f.tPrep && "Préparation : " + f.tPrep, f.tCuis && "Cuisson : " + f.tCuis].filter(Boolean).join("    "));
    bloc("Allergènes", f.allerg.length ? f.allerg.join(", ") : "Aucun renseigné");
    bloc("Matériel", f.materiel);
    if (r.etapes?.length) { y += 4; page(14); doc.setFont("helvetica", "bold"); doc.setFontSize(12); doc.text("Méthode", M, y); y += 6; doc.setFontSize(10.5);
      r.etapes.forEach((e, i) => { const ls = doc.splitTextToSize(pdfTxt(e), CW - 8); page(ls.length * 5 + 2); doc.setFont("helvetica", "bold"); doc.text(i + 1 + ".", M, y);
        doc.setFont("helvetica", "normal"); doc.text(ls, M + 8, y); y += ls.length * 5 + 2; }); }
    bloc("Dressage", f.dressage); bloc("Conservation", f.conservation);
    await partager(doc, nomFichier(r.titre, "-fiche-technique"), r.titre);
  } catch { toast("Impossible de créer le PDF."); }
  b.disabled = false; b.textContent = old;
}

/* ---------- partage en PDF ---------- */
const pdfTxt = t => String(t ?? "").replace(/œ/g, "oe").replace(/Œ/g, "OE").replace(/[’‘]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, "-").replace(/…/g, "...").replace(/ /g, " ");
async function sharePdf(r, b) {
  b.disabled = true; const old = b.textContent; b.textContent = "Création du PDF…";
  try {
    await lib("vendor/jspdf.umd.min.js"); const {jsPDF} = window.jspdf;
    const doc = new jsPDF({unit: "mm", format: "a4"}); const W = 210, M = 16, CW = W - 2 * M; let y = M;
    const page = h => { if (y + h > 297 - M) { doc.addPage(); y = M; } };
    const n = st.cv[r.id] ?? r.portions, k = n / (r.portions || 1);
    if (r.plat) { const p = await photoAny("plat:" + r.id);
      if (p) { const url = "data:image/jpeg;base64," + await b64(p); const im = await new Promise((ok, ko) => { const i = new Image(); i.onload = () => ok(i); i.onerror = ko; i.src = url; });
        const h = Math.min(90, CW * im.height / im.width), w = h * im.width / im.height; doc.addImage(url, "JPEG", M + (CW - w) / 2, y, w, h); y += h + 8; } }
    doc.setTextColor(120); doc.setFontSize(11); doc.text(pdfTxt(r.cat), M, y); y += 11;
    doc.setTextColor(20); doc.setFont("helvetica", "bold"); doc.setFontSize(24);
    for (const l of doc.splitTextToSize(pdfTxt(r.titre), CW)) { page(10); doc.text(l, M, y); y += 10; }
    doc.setFontSize(13); doc.setTextColor(226, 72, 45); doc.text(pdfTxt(`Pour ${n.toLocaleString("fr-FR")} couverts`), M, y); y += 10;
    doc.setTextColor(20); doc.setFontSize(16); doc.text("Ingrédients", M, y); y += 8;
    doc.setFontSize(12);
    for (const i of r.ings || []) { const q = i.q == null ? (i.u || "") : fmtQ(i.q * k, i.u); const ls = doc.splitTextToSize(pdfTxt(i.nom), CW - 40);
      page(ls.length * 6 + 2); doc.setFont("helvetica", "bold"); doc.text(pdfTxt(q), M + 34, y, {align: "right"});
      doc.setFont("helvetica", "normal"); doc.text(ls, M + 40, y); y += ls.length * 6 + 1.5; }
    if (r.etapes?.length) { y += 6; page(14); doc.setFont("helvetica", "bold"); doc.setFontSize(16); doc.text("Étapes", M, y); y += 8; doc.setFontSize(12);
      r.etapes.forEach((e, i) => { const ls = doc.splitTextToSize(pdfTxt(e), CW - 8); page(ls.length * 6 + 3);
        doc.setFont("helvetica", "bold"); doc.text(i + 1 + ".", M, y); doc.setFont("helvetica", "normal"); doc.text(ls, M + 8, y); y += ls.length * 6 + 3; }); }
    if (r.notes?.length) { y += 4; page(14); doc.setFont("helvetica", "bold"); doc.setFontSize(16); doc.text("Notes", M, y); y += 8; doc.setFontSize(11); doc.setFont("helvetica", "normal");
      for (const nt of r.notes) { const ls = doc.splitTextToSize(pdfTxt(nt.t), CW); page(ls.length * 5.5 + 3); doc.text(ls, M, y); y += ls.length * 5.5 + 3; } }
    const name = (r.titre.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").toLowerCase() || "recette") + ".pdf";
    const file = new File([doc.output("blob")], name, {type: "application/pdf"});
    if (navigator.canShare?.({files: [file]})) { await navigator.share({files: [file], title: r.titre}).catch(() => {}); }
    else { const a = document.createElement("a"); a.href = URL.createObjectURL(file); a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000); toast("PDF téléchargé."); }
  } catch { toast("Impossible de créer le PDF."); }
  b.disabled = false; b.textContent = old;
}

/* ---------- sauvegarde ---------- */
async function exportBackup() {
  const photos = {};
  for (const r of recettes) {
    if (r.photo) { const p = await photoAny(r.id); if (p) photos[r.id] = await b64(p); }
    if (r.plat) { const p = await photoAny("plat:" + r.id); if (p) photos["plat:" + r.id] = await b64(p); } }
  const blob = new Blob([JSON.stringify({app: "mes-recettes", version: 1, date: new Date().toISOString(), recettes, photos})], {type: "application/json"});
  const a = document.createElement("a"); a.href = URL.createObjectURL(blob);
  const d = new Date(); a.download = `recettes-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}.json`;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  toast(`Sauvegarde de ${recettes.length} recettes téléchargée.`);
}
async function importBackup(f) {
  if (!f) return;
  try { const j = JSON.parse(await f.text()); if (j.app !== "mes-recettes" || !Array.isArray(j.recettes)) throw 0;
    let n = 0; for (const r of j.recettes) { if (!r?.id || !r.titre) continue;
      for (const key of [r.id, "plat:" + r.id]) if (j.photos?.[key]) { const bin = atob(j.photos[key]); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); await photoPut(key, new Blob([u], {type: "image/jpeg"})); }
      await dbPut(r); n++; }
    recettes = await dbAll(); render(); toast(`${n} recettes restaurées.`); }
  catch { toast("Ce fichier n'est pas une sauvegarde de l'appli."); }
}

/* ---------- démarrage ---------- */
$("fPhoto").addEventListener("change", e => { onPhotos(e.target.files); e.target.value = ""; });
$("fGal").addEventListener("change", e => { onPhotos(e.target.files); e.target.value = ""; });
$("fDoc").addEventListener("change", e => { onDoc(e.target.files[0]); e.target.value = ""; });
$("fPlat").addEventListener("change", async e => {
  const f = e.target.files[0]; e.target.value = ""; const r = recettes.find(x => x.id === st.id); if (!f || !r) return;
  try { await photoPut("plat:" + r.id, await shrink(f, 1600)); r.plat = true; await save(r); toast("Photo du plat ajoutée."); }
  catch { toast("Impossible d'ouvrir cette photo."); }
});
$("fBackup").addEventListener("change", e => { importBackup(e.target.files[0]); e.target.value = ""; });
try {
  idb = await openDb(); recettes = await dbAll(); lock = CLOUD ? null : (await setGet("lock")) || null; unlocked = !lock || lock.until > Date.now();
  apiKey = unlocked ? (await setGet("apiKey")) || "" : ""; merc = (await setGet("mercuriale")) || {}; conso = {...conso, ...((await setGet("conso")) || {})}; await keyFromLink();
  navigator.storage?.persist?.().catch(() => {});
} catch { $("app").innerHTML = `<div class="msg err">Impossible d'ouvrir le stockage du téléphone. Vérifie que Chrome n'est pas en navigation privée.</div>`; throw new Error("idb"); }
if (CLOUD) { try { await cloudInit(); } catch { cloudErr = true; } }
render();
if (CLOUD && cloudUser) sync();
if ("serviceWorker" in navigator) {
  const hadController = !!navigator.serviceWorker.controller; let reloaded = false;
  navigator.serviceWorker.register("sw.js", {updateViaCache: "none"}).then(r => r.update()).catch(() => {});
  // une nouvelle version vient de s'installer : on recharge une fois pour l'utiliser, sauf si quelque chose est en cours de saisie
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!hadController || reloaded || st.view === "edit" || importMsg?.busy || document.activeElement?.matches?.("input,textarea")) return;
    reloaded = true; location.reload();
  });
}
