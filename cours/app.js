import {SUPABASE_URL, SUPABASE_KEY} from "../config.js";
// Mes cours : carnet de cours autonome (stockage sur le téléphone, lecture par Claude avec la clé de l'utilisateur).
// Appli séparée des recettes : base locale, table en ligne, connexion et cache à part.
const THEMES = ["Biomètre", "Radiesthésie et pendule", "Chakras", "Méridiens", "Corps subtils", "Magnétisme et soins", "Géobiologie", "Pierres et cristaux", "Plantes", "Protocoles", "Autres"];
const MODEL = "claude-opus-5-6";
const APP_VERSION = "1.0 (24/12)"; // à changer à chaque mise à jour, avec VERSION dans sw.js
const PRICE = {in: 4, out: 20, cacheW: 5, cacheR: 0.2}; // dollars par million de tokens (Claude Opus 5.6)
const MAX_PAGES = 20;
const $ = id => document.getElementById(id);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const norm = s => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
const s = (n, mot) => `${n} ${mot}${n > 1 ? "s" : ""}`;

/* ---------- stockage IndexedDB ---------- */
let idb;
function openDb() {
  return new Promise((ok, ko) => {
    const r = indexedDB.open("mes-cours", 1);
    r.onupgradeneeded = () => { const d = r.result; d.createObjectStore("cours", {keyPath: "id"}); d.createObjectStore("photos"); d.createObjectStore("reglages"); };
    r.onsuccess = () => ok(r.result); r.onerror = () => ko(r.error);
  });
}
function tx(store, mode, fn) {
  return new Promise((ok, ko) => {
    const t = idb.transaction(store, mode); const res = fn(t.objectStore(store));
    t.oncomplete = () => ok(res?.result); t.onerror = () => ko(t.error); t.onabort = () => ko(t.error);
  });
}
const dbAll = () => tx("cours", "readonly", o => o.getAll());
// Les versions "Raw" n'enregistrent que sur le téléphone ; les autres notent aussi la modification à envoyer au compte en ligne.
const dbPutRaw = c => tx("cours", "readwrite", o => o.put(c));
const dbDelRaw = id => tx("cours", "readwrite", o => o.delete(id));
const photoGet = k => tx("photos", "readonly", o => o.get(k));
const photoPutRaw = (k, b) => tx("photos", "readwrite", o => o.put(b, k));
const photoDelRaw = k => tx("photos", "readwrite", o => o.delete(k));
const setGet = k => tx("reglages", "readonly", o => o.get(k));
const setPutRaw = (k, v) => tx("reglages", "readwrite", o => o.put(v, k));
// c.esp = compte à qui appartient le cours (le sien, ou celui de la personne qui partage ses cours)
const dbPut = async c => { await dbPutRaw(c); mark("c:" + c.id, c.esp); };
const dbDel = async c => { await dbDelRaw(c.id); mark("c:" + c.id, c.esp); };
const photoPut = async (c, k, b) => { await photoPutRaw(k, b); mark("p:" + k, c.esp); };
const photoDel = async (c, k) => { await photoDelRaw(k); mark("p:" + k, c.esp); };
const setPut = async (k, v) => { await setPutRaw(k, v); if (k === "apiKey") mark("profil"); };
// photos des pages et document d'origine (PDF ou Word)
const fichiers = c => [...(c.pages || []), ...(c.doc ? [c.doc.k] : [])];
const photoAny = async (c, k) => (await photoGet(k).catch(() => null)) || await photoCloud(c, k);

/* ---------- état ---------- */
let cours = [], apiKey = "";
// pages : photos en attente de lecture ; cible : cours auquel les ajouter (null = nouveau cours)
let st = {view: "liste", id: null, theme: "Tous", q: "", draft: null, queue: [], pages: [], cible: null};
let msg = null;
let conso = {mois: "", cout: 0, n: 0, total: 0, nTotal: 0, dernier: null};
const lire = id => cours.find(x => x.id === id);
const themes = () => [...THEMES.slice(0, -1), ...[...new Set(cours.map(c => c.theme))].filter(t => t && !THEMES.includes(t)).sort((a, b) => a.localeCompare(b, "fr")), "Autres"];
const moisCourant = () => { const d = new Date(); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0"); };
const usd = v => v.toLocaleString("fr-FR", {minimumFractionDigits: v < 1 ? 3 : 2, maximumFractionDigits: v < 1 ? 3 : 2}) + " $";
const quand = d => new Date(d).toLocaleString("fr-FR", {dateStyle: "short", timeStyle: "short"});
async function compter(usage, quoi) {
  if (!usage) return 0;
  const c = ((usage.input_tokens || 0) * PRICE.in + (usage.output_tokens || 0) * PRICE.out
    + (usage.cache_creation_input_tokens || 0) * PRICE.cacheW + (usage.cache_read_input_tokens || 0) * PRICE.cacheR) / 1e6;
  if (conso.mois !== moisCourant()) { conso.mois = moisCourant(); conso.cout = 0; conso.n = 0; }
  conso.cout += c; conso.n++; conso.total += c; conso.nTotal++; conso.dernier = {c, quoi, d: Date.now()};
  await setPut("conso", conso).catch(() => {}); return c;
}

/* ---------- photos à l'écran ---------- */
let urls = [];
const urlDe = b => { const u = URL.createObjectURL(b); urls.push(u); return u; };
async function montrerPages() {
  for (const im of document.querySelectorAll("img[data-ph]")) {
    const b = await photoAny(st.view === "edit" ? st.draft : lire(st.id) || {}, im.dataset.ph); if (!im.isConnected) return;
    if (b) im.src = urlDe(b); else im.alt = "Photo pas encore disponible sur ce téléphone";
  }
}
const vignette = (i, src, bouton) => `<figure><button class="im" data-loupe aria-label="Voir la page ${i + 1} en grand"><img ${src} alt="Page ${i + 1}"></button><figcaption><span>Page ${i + 1}</span>${bouton}</figcaption></figure>`;

/* ---------- rendu ---------- */
const TITRES = {liste: "Mes cours", fiche: "Cours", edit: "Vérifier le cours", reglages: "Réglages", pages: "Pages du cours", doc: "Document"};
function render() {
  fermerDoc();
  for (const u of urls) URL.revokeObjectURL(u); urls = [];
  $("retour").hidden = st.view === "liste"; $("reglages").hidden = st.view !== "liste";
  $("app").innerHTML = ({fiche: vFiche, edit: vEdit, reglages: vReglages, pages: vPages, doc: vDoc}[st.view] || vListe)();
  $("titre").textContent = TITRES[st.view];
  montrerPages(); micUI(); if (st.view === "doc") afficherDoc();
}
function vMsg() {
  if (!msg) return "";
  return `<div class="msg ${msg.err ? "err" : ""}" role="status">${msg.busy ? '<div class="busy"><div class="spin"></div>' : ""}<span id="msgT">${esc(msg.t)}</span>${msg.busy ? "</div>" : ""}${msg.detail ? `<br><small class="tag">Détail : ${esc(msg.detail)}</small>` : ""}</div>`;
}
function setMsg(t, busy, err, detail) { msg = t ? {t, busy, err, detail} : null; if (st.view === "liste" || st.view === "pages") render(); }
function trouves() {
  const mots = norm(st.q).split(/\s+/).filter(Boolean);
  return cours.filter(c => (st.theme === "Tous" || c.theme === st.theme) && (!mots.length || (t => mots.every(m => t.includes(m)))(
    norm([c.titre, c.theme, c.texte, c.doc?.nom, ...(c.points || []), ...(c.sections || []).flatMap(x => [x.t, x.x]), ...(c.notes || []).map(n => n.t)].join(" ")))))
    .sort((a, b) => a.titre.localeCompare(b.titre, "fr", {numeric: true}));
}
const vCartes = () => trouves().map(c => `<li><button data-open="${esc(c.id)}"><b>${esc(c.titre)}</b><span class="tag">${esc(c.theme)}</span></button></li>`).join("") || '<li class="tag">Aucun cours trouvé.</li>';
function vListe() {
  const pris = themes().filter(t => cours.some(c => c.theme === t)), dis = msg?.busy ? "disabled" : "";
  return `${!apiKey ? `<div class="msg">Pour lire les photos et résumer les documents, ajoute la clé dans <a href="#" data-a="reglages">Réglages</a>.</div>` : ""}
  ${st.pages.length && !msg?.busy ? `<div class="msg"><a href="#" data-a="pages">${s(st.pages.length, "page")} en attente de lecture</a></div>` : ""}
  <div class="big"><button class="pri" data-a="doc" ${dis}>Importer PDF ou Word</button><button data-a="photo" ${dis}>Photo d'un cours</button></div>
  <div class="row" style="margin-top:10px"><button class="ghost" data-a="gal" ${dis}>Photos de la galerie</button><button class="ghost" data-a="new" ${dis}>Écrire un cours</button></div>
  ${vMsg()}
  ${cours.length ? `<label for="q">Rechercher un mot dans tous les cours</label><div class="row" style="flex-wrap:nowrap"><input id="q" type="search" value="${esc(st.q)}" placeholder="ex. chakra, pendule…" style="flex:1"><button class="mic" id="micQ" data-a="micq" data-on="false" ${SR ? "" : "hidden"} aria-label="Rechercher à la voix">Voix</button></div>
  <div class="chips">${["Tous", ...pris].map(t => `<button data-theme="${esc(t)}" aria-pressed="${st.theme === t}">${esc(t)}</button>`).join("")}</div>
  <ul class="list" id="cartes">${vCartes()}</ul><p class="tag" style="margin-top:16px">${cours.length} cours</p>`
  : `<div class="empty"><h2>Aucun cours pour l'instant</h2><p>Importe tes PDF et tes Word, plusieurs à la fois si tu veux : ils sont rangés par thème et gardés tels quels. Tu peux aussi prendre un cahier en photo.</p></div>`}`;
}
function vPages() {
  const c = lire(st.cible), n = st.pages.length, busy = msg?.busy;
  return `<p>${c ? `Pages à ajouter à « ${esc(c.titre)} ».` : "Ajoute toutes les pages du même cours, dans l'ordre, puis lance la lecture."}</p>
  <div class="pages">${st.pages.map((b, i) => vignette(i, `src="${urlDe(b)}"`, busy ? "" : `<button data-rmp="${i}" aria-label="Retirer la page ${i + 1}">Retirer</button>`)).join("")}</div>
  ${busy ? "" : `<div class="row"><button data-a="photo">Ajouter une page</button><button class="ghost" data-a="gal">Depuis la galerie</button></div>`}
  ${vMsg()}
  ${busy || !n ? "" : `<div class="bar row"><button class="pri" data-a="lire">Lire ${n > 1 ? `les ${n} pages` : "la page"}</button><button class="ghost" data-a="sanslire">Garder les photos sans les lire</button></div>`}`;
}
function vFiche() {
  const c = lire(st.id); if (!c) { st.view = "liste"; return vListe(); }
  return `<div class="fiche"><span class="tag">${esc(c.theme)}</span><h2>${esc(c.titre)}</h2>
  ${c.doc ? `<button class="pri" data-a="ouvrirdoc" style="width:100%;margin-top:14px;min-height:60px">Lire le document</button><p class="tag" style="margin:6px 0 0;overflow-wrap:anywhere">${esc(c.doc.nom)}${c.doc.np ? ` · ${s(c.doc.np, "page")}` : ""}</p>` : ""}
  ${c.texte && !c.points?.length && apiKey ? `<button class="ghost" data-a="resumer" style="margin-top:12px">Résumer et ranger avec Claude</button>` : ""}
  ${c.points?.length ? `<div class="ret"><h3>À retenir</h3><ul>${c.points.map(p => `<li>${esc(p)}</li>`).join("")}</ul></div>` : ""}
  ${(c.sections || []).map(x => `<section>${x.t ? `<h3>${esc(x.t)}</h3>` : ""}<p class="txt">${esc(x.x)}</p></section>`).join("")}
  ${c.pages?.length ? `<section><h3>Pages d'origine</h3><div class="pages">${c.pages.map((k, i) => vignette(i, `data-ph="${esc(k)}"`, "")).join("")}</div></section>` : ""}
  <section><h3>Notes</h3>${(c.notes || []).map((x, i) => `<div class="note">${esc(x.t)}<small>${esc(quand(x.d))} · <a href="#" data-dn="${i}">supprimer</a></small></div>`).join("")}
  <label for="nn">Nouvelle note</label><textarea id="nn" placeholder="Écris ou dicte une note…"></textarea>
  <div class="row" style="margin-top:8px"><button class="mic" id="mic" data-a="mic" data-on="false" hidden>Dicter</button><button class="ghost" data-a="fix" id="fix" hidden>Corriger le texte</button><button class="pri" data-a="addnote">Ajouter la note</button></div></section>
  <div class="row" style="margin-top:28px">${c.doc ? `<button data-a="envoyer">Envoyer le document</button>` : `<button data-a="pdf">Partager en PDF</button>`}<button data-a="pluspages">Ajouter des pages</button><button data-a="edit">Modifier</button><button class="ghost" data-a="del" id="del">Supprimer</button></div></div>`;
}
function vEdit() {
  const d = st.draft, ths = themes(); if (d.theme && !ths.includes(d.theme)) ths.push(d.theme);
  return `${d.lu ? `<div class="msg">Lu automatiquement. Compare avec les pages d'origine, surtout les chiffres, puis enregistre.${st.queue.length ? ` Encore ${st.queue.length} cours après celui-ci.` : ""}</div>` : ""}
  <label for="eT">Titre du cours</label><input id="eT" value="${esc(d.titre)}">
  <label for="eC">Thème</label><select id="eC">${ths.map(t => `<option ${t === d.theme ? "selected" : ""}>${esc(t)}</option>`).join("")}<option value="+">Nouveau thème…</option></select>
  <div id="eNw" hidden><label for="eN">Nom du nouveau thème</label><input id="eN"></div>
  <label for="eP">À retenir (une idée par ligne)</label><textarea id="eP">${esc((d.points || []).join("\n"))}</textarea>
  ${d.doc || d.docBlob ? `<p class="tag">Le document d'origine reste joint au cours.</p>` : ""}
  <div id="secs">${d.sections.map((x, n) => `<div class="sec"><label for="s${n}t">Partie ${n + 1} : titre</label><input id="s${n}t" data-s="${n}" data-f="t" value="${esc(x.t)}"><label for="s${n}x">Texte</label><textarea id="s${n}x" data-s="${n}" data-f="x" rows="${Math.min(16, Math.max(5, Math.ceil(x.x.length / 38) + x.x.split("\n").length))}">${esc(x.x)}</textarea>${d.sections.length > 1 || d.doc ? `<button class="ghost" data-rms="${n}" style="margin-top:8px">Retirer cette partie</button>` : ""}</div>`).join("")}</div>
  <button class="ghost" data-a="adds">Ajouter une partie</button>
  ${d.pages.length + d.neuves.length ? `<section><h3>Pages d'origine</h3><div class="pages">${[...d.pages.map(k => `data-ph="${esc(k)}"`), ...d.neuves.map(b => `src="${urlDe(b)}"`)].map((a, i) => vignette(i, a, `<button data-rmo="${i}" aria-label="Retirer la page ${i + 1}">Retirer</button>`)).join("")}</div></section>` : ""}
  <div class="bar row"><button class="pri" data-a="save">Enregistrer</button><button class="ghost" data-a="cancel" id="cancel">${st.queue.length ? "Passer" : "Annuler"}</button></div>`;
}
function vReglages() {
  return `${CLOUD ? vCompte() : ""}
  <h2 style="font-size:26px;margin-top:30px">Clé Claude</h2>
  <p>La lecture des photos et des fichiers passe par Claude et demande une clé. Colle ici la clé, ou le lien de partage de l'appli de recettes.</p>
  <label for="key">Clé ou lien</label><input id="key" type="password" autocomplete="off" value="${esc(apiKey)}" placeholder="sk-ant-…">
  <div class="row" style="margin-top:10px"><button class="pri" data-a="savekey">Enregistrer la clé</button><button class="ghost" data-a="testkey">Tester</button></div>
  <div id="keyMsg"></div>
  ${apiKey ? `<details><summary>Installer la clé sur un autre téléphone</summary><p>Envoie ce lien en message privé. Quiconque a ce lien peut utiliser le crédit de la clé.</p>
  <div class="row"><button data-a="sharekey">Partager le lien</button><button class="ghost" data-a="copykey">Copier le lien</button></div><div id="shareMsg"></div></details>` : ""}
  <h2 style="font-size:26px;margin-top:30px">Consommation</h2>
  ${conso.mois === moisCourant() ? `<p><span class="somme">${esc(usd(conso.cout))}</span><br>ce mois-ci, pour ${s(conso.n, "lecture")}</p>` : `<p>Aucune lecture ce mois-ci.</p>`}
  <p class="tag">Depuis l'installation : ${esc(usd(conso.total))} pour ${s(conso.nTotal, "lecture")}. Calculé sur ce téléphone seulement ; le total du compte est sur <a href="https://platform.claude.com/usage" target="_blank" rel="noopener">platform.claude.com</a>.</p>
  <h2 style="font-size:26px;margin-top:30px">Sauvegarde</h2>
  <p>Télécharge de temps en temps une copie de tous les cours et de leurs photos.</p>
  <div class="row"><button data-a="export">Télécharger une sauvegarde</button><button class="ghost" data-a="import">Restaurer une sauvegarde</button></div>
  <p class="tag" style="margin-top:24px">Pour installer l'appli : sur iPhone, ouvre-la dans Safari, bouton Partager, puis « Sur l'écran d'accueil ». Sur Android, menu ⋮ de Chrome, puis « Ajouter à l'écran d'accueil ».</p>
  <p class="tag">Version de l'appli : <b>${APP_VERSION}</b></p>`;
}

/* ---------- brouillon ---------- */
const vide = () => ({id: uid(), titre: "", theme: st.theme === "Tous" ? "Autres" : st.theme, points: [], sections: [{t: "", x: ""}], notes: [], pages: [], neuves: []});
function lireDraft() {
  const d = st.draft; if (!$("eT")) return d;
  d.titre = $("eT").value.trim(); d.theme = $("eC").value === "+" ? $("eN").value.trim() || "Autres" : $("eC").value;
  d.points = $("eP").value.split("\n").map(x => x.trim()).filter(Boolean);
  document.querySelectorAll("#secs [data-s]").forEach(e => { d.sections[+e.dataset.s][e.dataset.f] = e.value; });
  return d;
}
function ouvrirDrafts(l) { st.queue = l.slice(1); st.draft = l[0]; st.view = "edit"; render(); scrollTo(0, 0); }
function suite() { if (st.queue.length) { st.draft = st.queue.shift(); st.view = "edit"; } else st.draft = null; }
const redessiner = () => { const y = scrollY; render(); scrollTo(0, y); };

/* ---------- événements ---------- */
let delArm = false, annArm = false;
document.addEventListener("click", async e => {
  const b = e.target.closest("button,a[data-dn],a[data-a]"); if (!b) return;
  if (b.tagName === "A") e.preventDefault();
  const a = b.dataset.a, c = lire(st.id);
  if (b.dataset.loupe != null) { const im = b.querySelector("img"); if (!im.src) return; $("loupeImg").src = im.src; $("loupe").className = ""; $("loupe").showModal(); return; }
  if (b.id === "loupeX") { $("loupe").close(); return; }
  if (b.dataset.dn != null) { c.notes.splice(+b.dataset.dn, 1); await save(c); redessiner(); return; }
  if (b.dataset.open) { st.view = "fiche"; st.id = b.dataset.open; render(); scrollTo(0, 0); return; }
  if (b.dataset.theme) { st.theme = b.dataset.theme; render(); return; }
  if (b.dataset.rmp != null) { st.pages.splice(+b.dataset.rmp, 1); if (!st.pages.length) msg = null; redessiner(); return; }
  if (b.dataset.rms != null) { lireDraft(); st.draft.sections.splice(+b.dataset.rms, 1); redessiner(); return; }
  if (b.dataset.rmo != null) { const d = lireDraft(), i = +b.dataset.rmo; if (i < d.pages.length) d.pages.splice(i, 1); else d.neuves.splice(i - d.pages.length, 1); redessiner(); return; }
  if (b.id === "retour") { retour(); return; }
  if (b.id === "reglages") { st.view = "reglages"; render(); scrollTo(0, 0); return; }
  if (b.id === "toastBtn") { undo?.(); hideToast(); return; }
  switch (a) {
    case "reglages": st.view = "reglages"; render(); scrollTo(0, 0); break;
    case "pages": st.view = "pages"; render(); break;
    case "photo": if (st.view === "liste" && !st.pages.length) st.cible = null; $("fPhoto").click(); break;
    case "gal": if (st.view === "liste" && !st.pages.length) st.cible = null; $("fGal").click(); break;
    case "pluspages": st.pages = []; st.cible = c.id; msg = null; st.view = "pages"; render(); scrollTo(0, 0); break;
    case "lire": lirePages(); break;
    case "sanslire": garderPhotos(); break;
    case "doc": $("fDoc").click(); break;
    case "new": msg = null; ouvrirDrafts([vide()]); break;
    case "edit": ouvrirDrafts([{...structuredClone(c), neuves: []}]); break;
    case "adds": lireDraft(); st.draft.sections.push({t: "", x: ""}); redessiner(); $(`s${st.draft.sections.length - 1}t`).focus(); break;
    case "save": {
      const d = lireDraft(); if (!d.titre) { $("eT").focus(); toast("Donne un titre au cours."); break; }
      b.disabled = true;
      const {neuves, lu, docBlob, ...n} = d, avant = lire(n.id)?.pages || []; n.pages = [...n.pages]; situer(n);
      n.sections = n.sections.filter(x => x.t.trim() || x.x.trim());
      try { for (const im of neuves) { const k = n.id + ":" + uid(); await photoPut(n, k, im); n.pages.push(k); } if (docBlob) await joindre(n, docBlob); }
      catch { toast("Échec de l'enregistrement. Le téléphone est peut-être plein."); b.disabled = false; break; }
      if (!await save(n)) { b.disabled = false; break; }
      for (const k of avant) if (!n.pages.includes(k)) await photoDel(n, k).catch(() => {});
      st.id = n.id; st.view = "fiche"; suite(); render(); scrollTo(0, 0); toast("Cours enregistré."); break;
    }
    case "cancel": if (st.draft.lu && !annArm) { annArm = true; b.textContent = "Confirmer : ne pas garder"; setTimeout(() => { annArm = false; if ($("cancel")) $("cancel").textContent = st.queue.length ? "Passer" : "Annuler"; }, 4000); break; }
      annArm = false; st.view = lire(st.draft.id) ? "fiche" : "liste"; suite(); render(); scrollTo(0, 0); break;
    case "del":
      if (!delArm) { delArm = true; b.textContent = "Confirmer la suppression"; b.classList.add("pri");
        setTimeout(() => { delArm = false; const d = $("del"); if (d) { d.textContent = "Supprimer"; d.classList.remove("pri"); } }, 4000); break; }
      delArm = false; await supprimer(c); break;
    case "addnote": { stopMic(); const t = $("nn").value.trim(); if (!t) break; (c.notes ||= []).push({t, d: Date.now()}); await save(c); redessiner(); break; }
    case "mic": toggleMic(); break;
    case "fix": fixNote(b, c); break;
    case "micq": micSearch(b); break;
    case "pdf": sharePdf(c, b); break;
    case "ouvrirdoc": st.view = "doc"; render(); scrollTo(0, 0); break;
    case "envoyer": envoyerDoc(c); break;
    case "resumer": resumer(c, b); break;
    case "partager": partagerAvec(b); break;
    case "unshare": retirerPartage(b); break;
    case "savekey": await prendreCle(); render(); toast(apiKey ? "Clé enregistrée." : "Clé retirée."); break;
    case "testkey": testKey(b); break;
    case "sharekey": if (navigator.share) navigator.share({title: "Mes cours", text: "Ouvre ce lien pour installer l'appli des cours :", url: keyLink()}).catch(() => {}); else copyLink(keyLink()); break;
    case "copykey": copyLink(keyLink()); break;
    case "sync": sync(true); break;
    case "cloudout": cloudLogout(b); break;
    case "cloudreset": cloudReset(); break;
    case "export": exportBackup(b); break;
    case "import": $("fBackup").click(); break;
  }
});
$("loupeImg").addEventListener("click", () => $("loupe").classList.toggle("zoom"));
function retour() {
  stopMic();
  if (st.view === "edit") { if (st.draft.lu) { $("cancel").click(); $("cancel")?.scrollIntoView(); return; } st.view = lire(st.draft.id) ? "fiche" : "liste"; st.draft = null; st.queue = []; }
  else if (st.view === "pages") { st.view = st.cible && !msg?.busy ? "fiche" : "liste"; if (st.cible && !msg?.busy) { st.id = st.cible; st.pages = []; st.cible = null; msg = null; } }
  else st.view = st.view === "doc" ? "fiche" : "liste";
  render(); scrollTo(0, 0);
}
document.addEventListener("input", e => {
  if (e.target.id === "q") { st.q = e.target.value; $("cartes").innerHTML = vCartes(); }
  if (e.target.id === "nn") micUI();
  if (e.target.id === "eC") { $("eNw").hidden = e.target.value !== "+"; if (e.target.value === "+") $("eN").focus(); }
});
async function save(c) {
  situer(c); c.maj = Date.now();
  try { await dbPut(c); } catch { toast("Échec de l'enregistrement. Le téléphone est peut-être plein."); return false; }
  const i = cours.findIndex(x => x.id === c.id); if (i < 0) cours.push(c); else cours[i] = c; return true;
}
async function supprimer(c) {
  const copie = structuredClone(c), ph = [];
  for (const k of fichiers(c)) ph.push([k, await photoAny(c, k)]);
  cours = cours.filter(x => x.id !== c.id); await dbDel(c); for (const [k] of ph) await photoDel(c, k).catch(() => {});
  if (!cours.some(x => x.theme === st.theme)) st.theme = "Tous";
  st.view = "liste"; render();
  toast("Cours supprimé.", async () => { for (const [k, b] of ph) if (b) await photoPut(copie, k, b); await save(copie); render(); });
}
let undo = null, tt;
function toast(t, u) { undo = u || null; $("toastTxt").textContent = t; $("toastBtn").hidden = !u; $("toast").hidden = false; clearTimeout(tt); tt = setTimeout(hideToast, u ? 10000 : 6000); }
function hideToast() { $("toast").hidden = true; undo = null; }

/* ---------- pages photographiées ---------- */
async function ajouterPhotos(files) {
  files = [...files]; if (!files.length) return;
  st.view = "pages"; setMsg("Préparation des photos…", true);
  try {
    for (const f of files) { if (st.pages.length >= MAX_PAGES) throw {fr: `${MAX_PAGES} pages au maximum par lecture. Lis celles-ci, puis utilise « Ajouter des pages » dans le cours.`}; st.pages.push(await shrink(f)); }
    setMsg(null);
  } catch (err) { setMsg(errFr(err), false, true, errDetail(err)); }
}
function garderPhotos() {
  const base = lire(st.cible), d = base ? {...structuredClone(base), neuves: []} : vide();
  d.neuves = st.pages; st.pages = []; st.cible = null; msg = null; ouvrirDrafts([d]);
}
async function lirePages() {
  const imgs = [...st.pages], base = lire(st.cible);
  setMsg(`Lecture de ${s(imgs.length, "page")}… Garde l'appli ouverte, cela peut prendre une minute ou plus.`, true);
  try {
    const content = [];
    for (const [i, im] of imgs.entries()) content.push({type: "text", text: `Page ${i + 1} :`}, {type: "image", source: {type: "base64", media_type: /^image\/(png|webp|gif)$/.test(im.type) ? im.type : "image/jpeg", data: await b64(im)}});
    content.push({type: "text", text: PROMPT + `\n\nCes photos sont des pages successives, le plus souvent d'un seul cours : ne le découpe en plusieurs cours que si les pages traitent clairement de cours séparés.` + (base ? `\n\nCes pages sont la suite du cours « ${base.titre} » : renvoie un seul cours.` : "")});
    const l = (await ask(content, schema())).cours || [];
    if (!l.length) throw {fr: "Aucun cours trouvé sur ces photos. Reprends-les de plus près, avec plus de lumière."};
    let drafts;
    if (base) { const d = {...structuredClone(base), neuves: imgs, lu: true}; for (const x of l) { d.points = [...(d.points || []), ...x.a_retenir]; d.sections.push(...parties(x)); if (x.remarques) (d.notes ||= []).push({t: x.remarques, d: Date.now()}); } drafts = [d]; }
    else {
      drafts = l.map(x => versDraft(x)); const vus = new Set();
      l.forEach((x, n) => { for (const p of l.length > 1 ? new Set(x.pages) : imgs.keys()) { const i = l.length > 1 ? p - 1 : p; if (imgs[i]) { drafts[n].neuves.push(imgs[i]); vus.add(i); } } });
      imgs.forEach((im, i) => { if (!vus.has(i)) drafts[0].neuves.push(im); }); // aucune photo n'est perdue
    }
    st.pages = []; st.cible = null; msg = null; toast(`Lecture terminée · coût : ${usd(lastCost)}`); ouvrirDrafts(drafts);
  } catch (err) { console.error(err); st.view = "pages"; setMsg(errFr(err), false, true, errDetail(err)); }
}

/* ---------- dictée (reconnaissance vocale du téléphone) ---------- */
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
  rec.onerror = ev => { if (ev.error === "not-allowed" || ev.error === "service-not-allowed") { listening = false; toast("Le micro est bloqué. Autorise-le dans les réglages du téléphone, ou utilise le micro du clavier."); micUI(); } };
  try { rec.start(); listening = true; } catch { listening = false; }
  micUI();
}
function micSearch(b) {
  if (!SR) return; if (b.dataset.on === "true") { try { recQ?.stop(); } catch {} return; }
  stopMic(); recQ = new SR(); recQ.lang = "fr-FR"; recQ.continuous = false; recQ.interimResults = true;
  recQ.onresult = ev => { const t = [...ev.results].map(r => r[0].transcript).join("").trim().replace(/[.!?]$/, ""); const q = $("q"); if (q) q.value = t;
    if (ev.results[ev.results.length - 1].isFinal) { st.q = t; render(); } };
  recQ.onend = () => { const m = $("micQ"); if (m) { m.dataset.on = "false"; m.textContent = "Voix"; } };
  recQ.onerror = ev => { if (ev.error === "not-allowed" || ev.error === "service-not-allowed") toast("Le micro est bloqué. Autorise-le dans les réglages du téléphone, ou utilise le micro du clavier."); };
  try { recQ.start(); b.dataset.on = "true"; b.textContent = "J'écoute…"; } catch {}
}
let recQ = null;
function stopMic() { listening = false; try { rec?.stop(); } catch {} micUI(); }

/* ---------- Claude ---------- */
let AnthropicCls = null, lastCost = 0;
async function client() {
  if (!apiKey) throw {fr: "Ajoute d'abord ta clé dans Réglages."};
  if (!navigator.onLine) throw {fr: "Pas de connexion internet. La lecture automatique a besoin du réseau."};
  AnthropicCls ||= (await import("../vendor/anthropic.js")).default;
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
const libs = {};
const lib = src => libs[src] ??= new Promise((ok, ko) => { const s = document.createElement("script"); s.src = src; s.onload = ok; s.onerror = () => { delete libs[src]; ko({fr: "Impossible de charger le lecteur de fichiers. Vérifie la connexion."}); }; document.head.appendChild(s); });

/* ---------- demande à Claude (en continu, car un long cours prend plusieurs minutes) ---------- */
async function askOnce(content, schema, effort, quoi) {
  const c = await client();
  const res = await c.beta.messages.stream({model: MODEL, max_tokens: 64000, output_config: {effort, format: {type: "json_schema", schema}}, messages: [{role: "user", content}],
    betas: ["server-side-fallback-2026-07-01"], fallbacks: "default"}).finalMessage();
  lastCost = await compter(res.usage, quoi);
  if (res.stop_reason === "refusal") throw {fr: "Claude n'a pas pu lire ce document."};
  if (res.stop_reason === "max_tokens") throw {fr: "Le document est trop long pour être lu d'un coup. Essaie avec moins de pages."};
  if (res.stop_reason === "schema_enforcement_failed") throw {fr: "La réponse de Claude était incomplète. Réessaie."};
  return JSON.parse(res.content.filter(b => b.type === "text").map(b => b.text).join(""));
}
const schema = () => ({type: "object", additionalProperties: false, required: ["cours"], properties: {cours: {type: "array", items: {
  type: "object", additionalProperties: false, required: ["titre", "theme", "pages", "parties", "a_retenir", "remarques"],
  properties: {titre: {type: "string"}, theme: {type: "string", enum: themes()}, pages: {type: "array", items: {type: "integer"}},
    parties: {type: "array", items: {type: "object", additionalProperties: false, required: ["titre", "texte"], properties: {titre: {type: "string"}, texte: {type: "string"}}}},
    a_retenir: {type: "array", items: {type: "string"}}, remarques: {type: "string"}}}}}});
const CONTEXTE = "Ces documents sont les cours personnels d'une personne qui étudie l'énergétique (biomètre et échelle de Bovis, radiesthésie, pendule, chakras, méridiens, géobiologie…).";
const FIDELE = "Reste fidèle au cours : n'ajoute aucune information extérieure, ne corrige pas les idées, ne donne pas d'avis et n'ajoute pas d'avertissement.";
const RETENIR = `"a_retenir" : 3 à 8 phrases courtes avec l'essentiel, tirées uniquement du cours.`;
const PROMPT = `${CONTEXTE} Transcris-les.

Règles :
- ${FIDELE}
- Recopie exactement les chiffres, les unités et les noms propres. Si un mot ou un chiffre est illisible, écris [illisible] à sa place plutôt que de deviner.
- "parties" reprend tout le texte, dans l'ordre, découpé selon les titres du cours. "titre" est le titre écrit dans le cours, ou "" s'il n'y en a pas. Dans "texte", va à la ligne entre les paragraphes et commence chaque élément de liste par « - ». Développe seulement les abréviations évidentes.
- À la place d'un dessin, d'un schéma ou d'une planche, écris [Schéma page N : description en une phrase] et recopie ses légendes. Écris un tableau ligne par ligne.
- "pages" : numéros des pages où se trouve ce cours, en comptant à partir de 1.
- ${RETENIR}
- "remarques" : annotations en marge et doutes de lecture ; "" sinon.
- S'il n'y a aucun cours, renvoie une liste vide.`;
const parties = x => (x.parties || []).filter(p => p.titre || p.texte).map(p => ({t: p.titre, x: p.texte}));
function versDraft(x) {
  const d = {...vide(), titre: x.titre || "Cours sans titre", theme: x.theme || "Autres", points: x.a_retenir || [], sections: parties(x), lu: true};
  if (!d.sections.length) d.sections = [{t: "", x: ""}];
  if (x.remarques) d.notes = [{t: x.remarques, d: Date.now()}];
  return d;
}

/* ---------- documents PDF et Word : gardés tels quels, texte extrait sur le téléphone (gratuit) ---------- */
const MAX_TEXTE = 200000, MAX_SCAN = 30; // caractères envoyés pour le résumé ; pages d'un PDF scanné transcrites d'un coup
let pdfjs = null;
async function ouvrirPdf(blob) {
  if (!pdfjs) { pdfjs = await import("./vendor/pdf.js"); pdfjs.GlobalWorkerOptions.workerSrc = new URL("vendor/pdf.worker.js", location.href).href; }
  return pdfjs.getDocument({data: new Uint8Array(await blob.arrayBuffer()), isEvalSupported: false}).promise;
}
async function extraire(f, type) {
  if (type === "docx") { await lib("../vendor/mammoth.browser.min.js"); return {texte: (await mammoth.extractRawText({arrayBuffer: await f.arrayBuffer()})).value.trim(), np: 0}; }
  const pdf = await ouvrirPdf(f);
  try {
    const l = [];
    for (let i = 1; i <= pdf.numPages; i++) { const p = await pdf.getPage(i); l.push((await p.getTextContent()).items.map(x => (x.str || "") + (x.hasEOL ? "\n" : "")).join("")); p.cleanup(); }
    return {texte: l.join("\n\n").trim(), np: pdf.numPages};
  } finally { pdf.loadingTask.destroy(); }
}
async function classer(texte, nom) {
  const coupe = texte.length > MAX_TEXTE;
  const j = await ask([{type: "text", text: `${CONTEXTE}\n\nVoici le texte d'un document${coupe ? " (le début seulement, car il est très long)" : ""}. Donne son titre, le thème où le ranger et ce qu'il faut en retenir.\n${FIDELE}\n- "titre" : le titre du document, sinon un titre court et clair.\n- ${RETENIR}\n\nNom du fichier : ${nom}\n<document>\n${texte.slice(0, MAX_TEXTE)}\n</document>`}],
    {type: "object", additionalProperties: false, required: ["titre", "theme", "a_retenir"], properties: {titre: {type: "string"}, theme: {type: "string", enum: themes()}, a_retenir: {type: "array", items: {type: "string"}}}}, "medium", "résumé");
  if (coupe) j.a_retenir.push("(Résumé fait sur le début du document, qui est très long.)");
  return j;
}
async function joindre(c, blob) { await photoPut(c, c.doc.k, blob); }
async function onDocs(files) {
  files = [...files]; if (!files.length || msg?.busy) return;
  const faits = [], brouillons = [], soucis = []; let sansIA = !apiKey, erreurIA = null, cout = 0;
  for (const [i, f] of files.entries()) {
    const n = f.name.toLowerCase(), type = n.endsWith(".pdf") ? "pdf" : n.endsWith(".docx") ? "docx" : n.endsWith(".txt") ? "txt" : null, nom = f.name.replace(/\.[^.]+$/, "").replace(/[_]+/g, " ").trim();
    const etape = t => setMsg(`${files.length > 1 ? `Document ${i + 1} sur ${files.length} : ` : ""}« ${f.name} »… ${t}`, true);
    if (!type) { soucis.push(n.endsWith(".doc") ? `« ${f.name} » : ancien format Word. Enregistre-le en .docx ou en PDF.` : `« ${f.name} » : ce type de fichier n'est pas lu.`); continue; }
    if (cours.some(c => c.doc && c.doc.nom === f.name && c.doc.taille === f.size)) { soucis.push(`« ${f.name} » est déjà dans les cours.`); continue; }
    if (f.size > 45e6) { soucis.push(`« ${f.name} » est trop gros (plus de 45 Mo).`); continue; }
    etape("Ouverture.");
    try {
      const c = {...vide(), titre: nom || "Cours sans titre", sections: []}; delete c.neuves;
      let blob = null;
      if (type === "txt") c.sections = [{t: "", x: (await f.text()).trim()}];
      else {
        const x = await extraire(f, type); c.texte = x.texte; blob = new Blob([await f.arrayBuffer()], {type: type === "pdf" ? "application/pdf" : "application/vnd.openxmlformats-officedocument.wordprocessingml.document"});
        c.doc = {k: c.id + ":doc", nom: f.name, type, taille: f.size, np: x.np};
      }
      const texte = c.texte ?? c.sections[0].x, scan = type === "pdf" && texte.length < 40 * c.doc.np;
      if (!sansIA) try {
        if (scan && c.doc.np <= MAX_SCAN && f.size < 22e6) {
          etape("PDF scanné : lecture des pages. Garde l'appli ouverte, cela peut prendre quelques minutes.");
          const l = (await ask([{type: "document", source: {type: "base64", media_type: "application/pdf", data: await b64(blob)}}, {type: "text", text: PROMPT + "\n\nC'est un seul document : renvoie un seul cours."}], schema())).cours || [];
          cout += lastCost;
          if (l.length) { const d = versDraft(l[0]); for (const y of l.slice(1)) d.sections.push(...parties(y)); brouillons.push({...d, id: c.id, doc: c.doc, texte: c.texte, docBlob: blob}); continue; }
        } else if (texte && !scan) {
          etape("Rangement et résumé."); const j = await classer(texte, f.name); cout += lastCost;
          c.titre = j.titre || c.titre; c.theme = j.theme; c.points = j.a_retenir;
        }
      } catch (err) { console.error(err); sansIA = true; erreurIA = err; } // le document est gardé quand même
      if (scan) soucis.push(`« ${f.name} » est un PDF scanné, gardé sans être lu${c.doc.np > MAX_SCAN ? ` (plus de ${MAX_SCAN} pages)` : ""} : la recherche ne trouve que son titre.`);
      situer(c); if (blob) await joindre(c, blob);
      if (!await save(c)) throw {fr: "le téléphone est peut-être plein."};
      faits.push(c);
    } catch (err) { console.error(err); soucis.push(`« ${f.name} » n'a pas pu être ouvert : ${err?.fr || (err?.name === "PasswordException" ? "il est protégé par un mot de passe." : "fichier abîmé ou non reconnu.")}`); }
  }
  const t = [faits.length ? `${faits.length} cours ajouté${faits.length > 1 ? "s" : ""}${cout ? ` (coût : ${usd(cout)})` : ""}.` : "", ...soucis,
    erreurIA ? `Pas de résumé ni de rangement automatique : ${errFr(erreurIA)} Tu pourras le relancer depuis chaque cours.` : ""].filter(Boolean).join("\n");
  msg = {t, err: !!(soucis.length || erreurIA), detail: errDetail(erreurIA)};
  if (brouillons.length) ouvrirDrafts(brouillons);
  else if (faits.length === 1 && files.length === 1 && !msg.err) { msg = null; st.id = faits[0].id; st.view = "fiche"; render(); scrollTo(0, 0); toast(t); }
  else { if (st.view !== "reglages") st.view = "liste"; render(); }
}
async function resumer(c, b) {
  b.disabled = true; b.textContent = "Lecture en cours…";
  try { const j = await classer(c.texte, c.doc?.nom || c.titre), x = lire(c.id); if (!x) return; x.titre = j.titre || x.titre; x.theme = j.theme; x.points = j.a_retenir; await save(x); if (st.view === "fiche" && st.id === c.id) redessiner(); toast(`Terminé · coût : ${usd(lastCost)}`); }
  catch (err) { toast(errFr(err)); b.disabled = false; b.textContent = "Résumer et ranger avec Claude"; }
}
const vDoc = () => `<div id="docV"><p class="tag">Ouverture du document…</p></div>`;
let docOuvert = null, docObs = null;
function fermerDoc() { docObs?.disconnect(); docObs = null; docOuvert?.loadingTask.destroy(); docOuvert = null; }
async function afficherDoc() {
  const c = lire(st.id), v = $("docV");
  try {
    const b = await photoAny(c, c.doc.k); if (!v.isConnected) return;
    if (!b) { v.innerHTML = `<div class="msg err">Le document n'est pas encore sur ce téléphone. Vérifie la connexion internet, puis réessaie.</div>`; return; }
    if (c.doc.type === "docx") {
      await lib("../vendor/mammoth.browser.min.js"); const h = (await mammoth.convertToHtml({arrayBuffer: await b.arrayBuffer()})).value; if (!v.isConnected) return;
      // cadre isolé : rien de ce que contient le fichier ne peut agir sur l'appli
      const f = document.createElement("iframe"); f.setAttribute("sandbox", ""); f.title = c.doc.nom; f.className = "word";
      f.srcdoc = `<!DOCTYPE html><html lang="fr"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>body{font:18px/1.6 system-ui,sans-serif;color:#1b1e22;background:#fff;margin:16px;overflow-wrap:anywhere}img{max-width:100%;height:auto}table{border-collapse:collapse;max-width:100%}td,th{border:1px solid #ccc;padding:6px;vertical-align:top}</style>${h}</html>`;
      v.replaceChildren(f); return;
    }
    const pdf = await ouvrirPdf(b); if (!v.isConnected) { pdf.loadingTask.destroy(); return; }
    docOuvert = pdf; const p1 = await pdf.getPage(1), r1 = p1.getViewport({scale: 1}); if (docOuvert !== pdf) return;
    v.innerHTML = `<p class="tag">Touche une page pour l'agrandir.</p>` + Array.from({length: pdf.numPages}, (_, i) => `<button class="feuille" data-loupe data-n="${i + 1}" style="aspect-ratio:${r1.width}/${r1.height}" aria-label="Page ${i + 1} sur ${pdf.numPages}, agrandir"><img alt="Page ${i + 1}"></button><p class="tag num">${i + 1} / ${pdf.numPages}</p>`).join("");
    // les pages sont dessinées seulement quand elles approchent de l'écran, puis libérées
    docObs = new IntersectionObserver(es => { for (const e of es) e.isIntersecting ? dessiner(pdf, e.target) : liberer(e.target); }, {rootMargin: "1200px 0px"});
    v.querySelectorAll(".feuille").forEach(x => docObs.observe(x));
  } catch (err) { console.error(err); if (v.isConnected) v.innerHTML = `<div class="msg err">Impossible d'afficher ce document. Utilise « Envoyer le document » pour l'ouvrir dans une autre appli.</div>`; }
}
function liberer(x) { x.dataset.vu = ""; const im = x.querySelector("img"); if (im.src) { URL.revokeObjectURL(im.src); im.removeAttribute("src"); } }
async function dessiner(pdf, x) {
  if (x.dataset.vu) return; x.dataset.vu = "1";
  try {
    const p = await pdf.getPage(+x.dataset.n), r = p.getViewport({scale: 1}); x.style.aspectRatio = `${r.width}/${r.height}`;
    const vp = p.getViewport({scale: Math.min(1600 / r.width, 2200 / r.height)}), cv = document.createElement("canvas"); cv.width = vp.width; cv.height = vp.height;
    await p.render({canvas: cv, canvasContext: cv.getContext("2d"), viewport: vp}).promise;
    const b = await new Promise(ok => cv.toBlob(ok, "image/jpeg", .9)); cv.width = cv.height = 0;
    if (b && x.dataset.vu && x.isConnected && docOuvert === pdf) x.querySelector("img").src = URL.createObjectURL(b);
  } catch (err) { if (docOuvert === pdf) console.error(err); }
}
async function envoyerDoc(c) {
  const b = await photoAny(c, c.doc.k); if (!b) { toast("Le document n'est pas encore sur ce téléphone."); return; }
  await envoyer(new File([b], c.doc.nom, {type: b.type}), c.titre);
}
async function envoyer(file, title) {
  if (navigator.canShare?.({files: [file]})) { try { await navigator.share({files: [file], title}); return; } catch (e) { if (e.name === "AbortError") return; } }
  telecharger(file, file.name); toast("Fichier téléchargé.");
}
function telecharger(blob, nom) { const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = nom; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000); }

/* ---------- notes et clé ---------- */
async function fixNote(b, c) {
  const t = $("nn").value.trim(); if (!t) return; stopMic(); b.disabled = true; b.textContent = "Correction…";
  try {
    const j = await ask([{type: "text", text: `Voici une note dictée à voix haute à propos du cours « ${c.titre} » (thème : ${c.theme}). ${CONTEXTE} La reconnaissance vocale a pu mal comprendre des termes. Corrige uniquement les erreurs de reconnaissance, l'orthographe et la ponctuation ; garde exactement le sens et le style, n'ajoute rien.\n\nNote :\n${t}`}],
      {type: "object", additionalProperties: false, required: ["texte"], properties: {texte: {type: "string"}}}, "low", "correction");
    if ($("nn")) $("nn").value = j.texte;
  } catch (err) { toast(errFr(err)); }
  b.disabled = false; b.textContent = "Corriger le texte";
}
// accepte la clé seule ou un lien de partage (#cle=…)
const cleDe = v => { const m = v.match(/#cle=([^\s&]+)/); return (m ? decodeURIComponent(m[1]) : v).trim(); };
async function prendreCle() { apiKey = cleDe($("key").value); await setPut("apiKey", apiKey); }
async function testKey(b) {
  await prendreCle(); b.disabled = true; $("keyMsg").innerHTML = `<div class="msg busy"><div class="spin"></div>Test en cours…</div>`;
  try { const t = await (await client()).messages.create({model: MODEL, max_tokens: 200, output_config: {effort: "low"}, messages: [{role: "user", content: "Réponds OK."}]}); await compter(t.usage, "test");
    if ($("keyMsg")) $("keyMsg").innerHTML = `<div class="msg">La clé fonctionne et elle est enregistrée.</div>`; }
  catch (err) { if ($("keyMsg")) $("keyMsg").innerHTML = `<div class="msg err">${esc(errFr(err))}${errDetail(err) ? `<br><small class="tag">Détail : ${esc(errDetail(err))}</small>` : ""}</div>`; }
  b.disabled = false;
}
// la clé reste dans la partie # du lien, jamais envoyée au serveur
const keyLink = () => location.origin + location.pathname + "#cle=" + encodeURIComponent(apiKey);
async function copyLink(l) {
  try { await navigator.clipboard.writeText(l); $("shareMsg").innerHTML = `<div class="msg">Lien copié. Colle-le dans un message privé.</div>`; }
  catch { $("shareMsg").innerHTML = `<div class="msg">Copie ce lien :</div><input readonly value="${esc(l)}">`; }
}
async function keyFromLink() {
  if (!location.hash.startsWith("#cle=")) return;
  const k = cleDe(location.hash); history.replaceState(null, "", location.pathname);
  if (!/^sk-ant-/.test(k)) return; apiKey = k; await setPut("apiKey", k); toast("Clé installée. Tout est prêt.");
}

/* ---------- compte en ligne (Supabase) et cours en commun ---------- */
const CLOUD = !!(SUPABASE_URL && SUPABASE_KEY);
// dirty : ce qu'il reste à envoyer, avec le compte à qui ça appartient. liens : personnes avec qui les cours sont partagés.
let sb = null, cloudUser = null, dirty = new Map(), liens = [], syncing = false, syncTimer = null, etat = {t: "", d: 0}, recovery = false;
const recus = () => liens.filter(l => l.sens === "recu");
// si quelqu'un partage ses cours avec ce compte, les nouveaux cours vont dans cet espace commun
const situer = c => { if (cloudUser) c.esp ||= recus()[0]?.uid || cloudUser.id; return c; };
const garderDirty = () => setPutRaw("dirty", [...dirty]).catch(() => {});
function mark(k, esp) { if (!cloudUser) return; dirty.set(k, esp || cloudUser.id); garderDirty(); clearTimeout(syncTimer); syncTimer = setTimeout(sync, 2000); }
async function cloudInit() {
  if (!sb) {
    await lib("../vendor/supabase.js");
    sb = supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {auth: {persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, storageKey: "mes-cours-auth"}});
    sb.auth.onAuthStateChange(ev => { if (ev === "PASSWORD_RECOVERY") { recovery = true; st.view = "reglages"; setTimeout(render, 0); } });
    addEventListener("online", () => sync());
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") sync(); });
    setInterval(() => { if (document.visibilityState === "visible") sync(); }, 60000);
  }
  const {data} = await sb.auth.getSession(); if (data.session?.user) await onLogin(data.session.user);
}
async function viderLocal() {
  for (const o of ["cours", "photos"]) await tx(o, "readwrite", x => x.clear());
  for (const k of ["apiKey", "lastPull", "dirty", "liens", "cloudUser"]) await setPutRaw(k, undefined);
  cours = []; apiKey = ""; dirty = new Map(); liens = []; st = {...st, view: "liste", id: null, theme: "Tous", q: "", draft: null, queue: [], pages: [], cible: null}; msg = null;
}
async function onLogin(u) {
  const last = await setGet("cloudUser");
  if (last && last !== u.id) await viderLocal(); // autre personne sur ce téléphone
  cloudUser = u;
  if (last !== u.id) { // première connexion : les cours déjà sur le téléphone seront envoyés, une fois les partages connus
    aSituer = true; if (apiKey) mark("profil"); await setPutRaw("cloudUser", u.id); }
}
let aSituer = false;
const chemin = (esp, k) => esp + "/cours/" + k.replace(":", "_");
async function photoCloud(c, k) {
  if (!cloudUser || !c.esp || !navigator.onLine) return null;
  try { const {data, error} = await sb.storage.from("photos").download(chemin(c.esp, k)); if (error || !data) return null; await photoPutRaw(k, data); return data; } catch { return null; }
}
const ok = ({data, error}) => { if (error) throw error; return data; };
async function lireLiens() {
  const l = ok(await sb.rpc("liste_partages")) || [], avant = recus().map(x => x.uid).sort().join(); liens = l; await setPutRaw("liens", l);
  if (recus().map(x => x.uid).sort().join() === avant) return false;
  // l'accès a changé : on relit tout, et on retire du téléphone les cours qui ne sont plus partagés
  await setPutRaw("lastPull", undefined); const droit = new Set([cloudUser.id, ...recus().map(x => x.uid)]);
  for (const c of cours.filter(x => x.esp && !droit.has(x.esp))) { await dbDelRaw(c.id); for (const k of fichiers(c)) await photoDelRaw(k); }
  for (const [k, e] of dirty) if (!droit.has(e)) dirty.delete(k);
  await garderDirty(); cours = cours.filter(x => !x.esp || droit.has(x.esp)); return true;
}
async function envoyerUn(k, esp) {
  const id = k.slice(2);
  if (k === "profil") ok(await sb.from("profils").upsert({user_id: cloudUser.id, cle_api: apiKey, maj: Date.now()}));
  else if (k.startsWith("c:")) { const c = lire(id); ok(await sb.from("cours").upsert(c ? {user_id: esp, id, data: c, maj: c.maj || Date.now(), supprime: false} : {user_id: esp, id, data: {}, maj: Date.now(), supprime: true})); }
  else { const b = await photoGet(id).catch(() => null), o = sb.storage.from("photos"); ok(b ? await o.upload(chemin(esp, id), b, {upsert: true, contentType: b.type || "image/jpeg"}) : await o.remove([chemin(esp, id)])); }
}
async function sync(manuel) {
  if (!cloudUser || syncing) return;
  if (!navigator.onLine) { etat = {t: "offline", d: Date.now()}; majEtat(); return; }
  syncing = true; etat = {t: "busy", d: Date.now()}; majEtat(); let change = false;
  try {
    change = await lireLiens();
    if (aSituer || cours.some(c => !c.esp)) { for (const c of cours.filter(x => !x.esp)) { situer(c); await dbPutRaw(c); for (const k of fichiers(c)) mark("p:" + k, c.esp); mark("c:" + c.id, c.esp); } aSituer = false; }
    for (const [k, esp] of [...dirty].sort(([a], [b]) => (b[0] === "p") - (a[0] === "p"))) { // fichiers d'abord, pour qu'un cours n'arrive pas sans son document
      dirty.delete(k); // retiré avant l'envoi : une modification faite pendant l'envoi le remet dans la liste
      try { await envoyerUn(k, esp); } catch (e) { if (!dirty.has(k)) dirty.set(k, esp); throw e; } finally { await garderDirty(); }
    }
    let since = (await setGet("lastPull")) || "1970-01-01T00:00:00Z";
    for (;;) {
      const l = ok(await sb.from("cours").select("user_id,id,data,maj,supprime,modifie").gt("modifie", since).order("modifie").limit(200));
      for (const row of l) {
        since = row.modifie; if (dirty.has("c:" + row.id)) continue;
        const loc = lire(row.id);
        if (row.supprime) { if (loc) { cours = cours.filter(x => x.id !== row.id); await dbDelRaw(row.id); for (const k of fichiers(loc)) await photoDelRaw(k); change = true; } }
        else if (!loc || (loc.maj || 0) < row.maj) { const c = {...row.data, id: row.id, esp: row.user_id}; if (loc) for (const k of fichiers(loc)) if (!fichiers(c).includes(k)) await photoDelRaw(k);
          cours = loc ? cours.map(x => x.id === row.id ? c : x) : [...cours, c]; await dbPutRaw(c); change = true; }
      }
      await setPutRaw("lastPull", since); if (l.length < 200) break;
    }
    const p = ok(await sb.from("profils").select("cle_api").eq("user_id", cloudUser.id).maybeSingle());
    if (!dirty.has("profil")) { if (p?.cle_api) { if (p.cle_api !== apiKey) { apiKey = p.cle_api; await setPutRaw("apiKey", apiKey); change = true; } } else if (apiKey) mark("profil"); }
    etat = {t: "ok", d: Date.now()}; if (manuel) toast("Synchronisation terminée.");
  } catch (e) {
    console.error(e); const m = String(e?.message || e);
    etat = {t: /schema cache|PGRST20|does not exist/i.test(m + (e?.code || "")) ? "absent" : "err", d: Date.now(), m};
    if (/JWT|expired|not authenticated|401/i.test(m)) { const {data} = await sb.auth.getSession().catch(() => ({data: {}})); if (!data.session) { cloudUser = null; if (st.view === "reglages" || st.view === "liste") render(); } }
    if (manuel) toast(etatTxt() || "Reconnecte-toi.");
  }
  syncing = false; majEtat();
  if (change && !msg?.busy && (st.view === "liste" ? document.activeElement?.id !== "q" : st.view === "fiche" && !$("nn")?.value && !listening)) redessiner();
  else if (change && st.view === "liste" && $("cartes")) $("cartes").innerHTML = vCartes();
}
function etatTxt() {
  if (!cloudUser) return ""; const n = dirty.size, att = n ? ` ${s(n, "envoi")} en attente.` : "";
  return ({busy: "Synchronisation…", offline: "Hors ligne : tout est enregistré sur le téléphone." + att, err: "Synchronisation impossible pour l'instant, nouvel essai automatique." + att,
    absent: "Le stockage en ligne des cours n'est pas encore activé : tout reste sur ce téléphone."}[etat.t]) || (n ? att.trim() : etat.d ? `Synchronisé à ${new Date(etat.d).toLocaleTimeString("fr-FR", {hour: "2-digit", minute: "2-digit"})}` : "Connecté");
}
function majEtat() { const e = $("syncEtat"); if (e) e.textContent = etatTxt(); const l = $("liens"); if (l) l.innerHTML = vLiens(); }
const vLiens = () => liens.map(l => `<div class="note">${l.sens === "recu" ? `<b>${esc(l.email)}</b> partage ses cours avec toi. Ceux que tu ajoutes vont dans cet espace commun.` : `<b>${esc(l.email)}</b> voit et peut modifier tes cours.<br><button class="ghost" data-a="unshare" data-uid="${esc(l.uid)}" style="margin-top:8px">Arrêter le partage</button>`}</div>`).join("");
function vCompte() {
  if (!cloudUser) return `<h2 style="font-size:26px">Compte</h2>
  <p>Connecte-toi pour sauvegarder les cours en ligne, les retrouver sur un autre téléphone et les partager.</p>
  <form id="cloudF"><label for="cId">Identifiant (adresse e-mail)</label><input id="cId" type="email" autocomplete="username" autocapitalize="none" required>
  <label for="cPw">Mot de passe</label><input id="cPw" type="password" autocomplete="current-password" required>
  <button class="pri" style="width:100%;margin-top:14px" id="cBtn">Se connecter</button></form><div id="cMsg"></div>
  <details><summary>Mot de passe oublié ?</summary><p>Entre l'adresse e-mail ci-dessus, puis appuie ici pour recevoir un lien.</p><button class="ghost" data-a="cloudreset">Recevoir le lien</button></details>`;
  return `<h2 style="font-size:26px">Compte</h2><p style="overflow-wrap:anywhere">Connecté avec <b>${esc(cloudUser.email)}</b>.</p><p class="tag" id="syncEtat" role="status">${esc(etatTxt())}</p>
  ${recovery ? `<div class="msg">Choisis ton nouveau mot de passe ci-dessous.</div>` : ""}
  <div class="row"><button data-a="sync">Synchroniser maintenant</button><button class="ghost" data-a="cloudout">Se déconnecter</button></div>
  <h2 style="font-size:26px;margin-top:30px">Cours en commun</h2><div id="liens">${vLiens()}</div>
  <label for="pMail">Partager mes cours avec (adresse e-mail de son compte)</label><input id="pMail" type="email" autocapitalize="none" autocomplete="off">
  <p class="tag">Cette personne verra tous tes cours et pourra les modifier. Tes recettes ne sont pas partagées.</p><button data-a="partager">Partager mes cours</button>
  <details ${recovery ? "open" : ""}><summary>Changer de mot de passe</summary><form id="pwF"><label for="npw">Nouveau mot de passe (8 caractères minimum)</label><input id="npw" type="password" autocomplete="new-password" minlength="8" required><button class="ghost" style="margin-top:10px">Valider</button></form></details>`;
}
async function partagerAvec(b) {
  const m = $("pMail").value.trim(); if (!m) { $("pMail").focus(); return; } b.disabled = true;
  try { const trouve = ok(await sb.rpc("partager_cours", {adresse: m})); toast(trouve ? "C'est partagé." : "Aucun autre compte avec cette adresse."); if (trouve) { $("pMail").value = ""; await lireLiens(); majEtat(); } }
  catch (e) { console.error(e); toast("Partage impossible pour l'instant."); }
  b.disabled = false;
}
async function retirerPartage(b) {
  if (!b.dataset.sure) { b.dataset.sure = "1"; b.textContent = "Confirmer : arrêter le partage"; return; }
  try { ok(await sb.from("cours_acces").delete().eq("proprietaire", cloudUser.id).eq("membre", b.dataset.uid)); await lireLiens(); majEtat(); toast("Partage arrêté."); } catch { toast("Impossible pour l'instant."); }
}
document.addEventListener("submit", async e => {
  e.preventDefault();
  if (e.target.id === "cloudF") {
    const btn = $("cBtn"); btn.disabled = true; $("cMsg").innerHTML = "";
    try { await cloudInit(); const d = ok(await sb.auth.signInWithPassword({email: $("cId").value.trim(), password: $("cPw").value}));
      await onLogin(d.user); st.view = "liste"; render(); toast("Connexion réussie."); await sync(); }
    catch (err) { const m = String(err?.message || err?.fr || ""); btn.disabled = false; $("cMsg").innerHTML = `<div class="msg err">${/invalid login|credentials/i.test(m) ? "Identifiant ou mot de passe incorrect." : /fetch|network|load/i.test(m) ? "Pas de connexion au serveur. Vérifie internet." : "Connexion impossible : " + esc(m)}</div>`; }
  }
  if (e.target.id === "pwF") { const {error} = await sb.auth.updateUser({password: $("npw").value}); if (error) toast("Échec : " + error.message); else { recovery = false; render(); toast("Mot de passe changé."); } }
});
async function cloudReset() {
  const email = $("cId").value.trim(); if (!email) { toast("Entre d'abord l'adresse e-mail."); $("cId").focus(); return; }
  try { await cloudInit(); ok(await sb.auth.resetPasswordForEmail(email, {redirectTo: location.origin + location.pathname})); toast("Si ce compte existe, un e-mail vient d'être envoyé."); } catch { toast("Envoi impossible pour l'instant."); }
}
async function cloudLogout(b) {
  if (!b.dataset.sure) { b.disabled = true; await sync(); b.disabled = false; b.dataset.sure = "1"; b.classList.add("pri");
    b.textContent = dirty.size || etat.t !== "ok" ? "Confirmer : les cours non envoyés seront perdus" : "Confirmer : retirer les cours de ce téléphone"; return; }
  await sb.auth.signOut({scope: "local"}).catch(() => {}); cloudUser = null; await viderLocal(); etat = {t: "", d: 0}; render(); toast("Déconnecté.");
}

/* ---------- cours en PDF (cours écrits ou photographiés) ---------- */
const pdfTxt = t => String(t ?? "").replace(/œ/g, "oe").replace(/Œ/g, "OE").replace(/[’‘]/g, "'").replace(/[“”]/g, '"').replace(/[–—−]/g, "-").replace(/…/g, "...").replace(/→/g, "->").replace(/[•●]/g, "-").replace(/[\u202f\u00a0]/g, " ").replace(/[^\n\x20-\xff]/g, "");
async function sharePdf(c, b) {
  b.disabled = true; const old = b.textContent; b.textContent = "Création du PDF…";
  try {
    await lib("../vendor/jspdf.umd.min.js"); const doc = new window.jspdf.jsPDF({unit: "mm", format: "a4"}), M = 18, CW = 210 - 2 * M; let y = M + 4;
    const bloc = (t, taille, gras, inter, x = 0) => { doc.setFont("helvetica", gras ? "bold" : "normal"); doc.setFontSize(taille);
      for (const l of doc.splitTextToSize(pdfTxt(t), CW - x)) { if (y > 297 - M) { doc.addPage(); y = M + 4; } doc.text(l, M + x, y); y += inter; } };
    const titre = t => { y += 5; if (y > 297 - M - 16) { doc.addPage(); y = M + 4; } bloc(t, 15, true, 7); y += 1; };
    doc.setTextColor(110); bloc(c.theme, 11, false, 9); doc.setTextColor(20); bloc(c.titre, 23, true, 10);
    if (c.points?.length) { titre("À retenir"); for (const p of c.points) { bloc("- " + p, 11.5, false, 5.8); y += 1; } }
    for (const x of c.sections || []) { if (x.t) titre(x.t); else y += 4; bloc(x.x, 11.5, false, 5.8); }
    if (c.notes?.length) { titre("Notes"); for (const n of c.notes) { bloc(n.t, 11, false, 5.6); y += 2; } }
    for (const k of c.pages || []) { const p = await photoAny(c, k); if (!p) continue; const j = await shrink(p, 1600), url = "data:image/jpeg;base64," + await b64(j), i = doc.getImageProperties(url), q = Math.min(CW / i.width, (297 - 2 * M) / i.height);
      doc.addPage(); doc.addImage(url, "JPEG", M + (CW - i.width * q) / 2, M, i.width * q, i.height * q); }
    await envoyer(new File([doc.output("blob")], (norm(c.titre).replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "cours") + ".pdf", {type: "application/pdf"}), c.titre);
  } catch (e) { console.error(e); toast("Impossible de créer le PDF."); }
  b.disabled = false; b.textContent = old;
}

/* ---------- sauvegarde ---------- */
async function exportBackup(b) {
  b.disabled = true; const l = [`{"app":"mes-cours","version":1,"date":"${new Date().toISOString()}","cours":${JSON.stringify(cours)},"fichiers":{`]; let n = 0, manque = 0;
  for (const c of cours) for (const k of fichiers(c)) { const f = await photoAny(c, k); if (!f) { manque++; continue; } l.push(`${n++ ? "," : ""}${JSON.stringify(k)}:{"type":${JSON.stringify(f.type)},"b64":"`, await b64(f), '"}'); }
  l.push("}}"); telecharger(new Blob(l, {type: "application/json"}), `cours-${new Date().toLocaleDateString("sv")}.json`); b.disabled = false;
  toast(`Sauvegarde de ${cours.length} cours téléchargée.` + (manque ? ` Il manque ${s(manque, "fichier")} pas encore sur ce téléphone.` : ""));
}
async function importBackup(f) {
  if (!f) return; let n = 0;
  try { const j = JSON.parse(await f.text()); if (j.app !== "mes-cours" || !Array.isArray(j.cours)) throw 0;
    for (const c of j.cours) { if (!c?.id || !c.titre) continue; const loc = lire(c.id); delete c.esp; if (loc?.esp) c.esp = loc.esp; situer(c);
      for (const k of fichiers(c)) { const x = j.fichiers?.[k]; if (x) await photoPut(c, k, new Blob([Uint8Array.from(atob(x.b64), z => z.charCodeAt(0))], {type: x.type})); }
      if (await save(c)) n++; }
    render(); toast(`${n} cours restaurés.`); }
  catch { toast("Ce fichier n'est pas une sauvegarde de l'appli des cours."); }
}

/* ---------- démarrage ---------- */
for (const [id, fn] of [["fPhoto", ajouterPhotos], ["fGal", ajouterPhotos], ["fDoc", onDocs], ["fBackup", l => importBackup(l[0])]])
  $(id).addEventListener("change", e => { const l = [...e.target.files]; e.target.value = ""; fn(l); });
try {
  idb = await openDb(); cours = await dbAll(); apiKey = (await setGet("apiKey")) || ""; conso = {...conso, ...((await setGet("conso")) || {})};
  dirty = new Map((await setGet("dirty")) || []); liens = (await setGet("liens")) || []; navigator.storage?.persist?.().catch(() => {});
} catch { $("app").innerHTML = `<div class="msg err">Impossible d'ouvrir le stockage du téléphone. Vérifie que la page n'est pas en navigation privée.</div>`; throw new Error("idb"); }
if (CLOUD) await cloudInit().catch(e => console.error(e));
await keyFromLink(); // après la connexion, pour que la nouvelle clé soit aussi enregistrée dans le compte
render(); sync();
if ("serviceWorker" in navigator) {
  const deja = !!navigator.serviceWorker.controller; let recharge = false;
  navigator.serviceWorker.register("sw.js", {updateViaCache: "none"}).then(r => { r.update(); r.active?.postMessage("cache"); }).catch(() => {});
  // une nouvelle version vient de s'installer : on recharge une fois, sauf si quelque chose est en cours
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!deja || recharge || st.view === "edit" || st.pages.length || msg?.busy || document.activeElement?.matches?.("input,textarea") || !new URL(navigator.serviceWorker.controller.scriptURL).pathname.endsWith("/cours/sw.js")) return;
    recharge = true; location.reload();
  });
}
