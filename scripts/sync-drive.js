/**
 * sync-drive.js — The Moving Beard
 *
 * Ce script tourne en dehors du site (Node.js, sur votre machine ou en CI).
 * Il lit les dossiers Google Drive, génère les JSON, convertit les images en WebP,
 * génère les thumbnails, et met à jour public/data/.
 *
 * Usage :
 *   node scripts/sync-drive.js
 *
 * Variables d'environnement requises (.env) :
 *   GOOGLE_SERVICE_ACCOUNT_KEY_PATH=./service-account.json
 *   DRIVE_FOLDER_ID=<id du dossier racine sur Drive>
 *
 * Packages requis :
 *   npm install googleapis sharp gpxparser dotenv
 */

import "dotenv/config";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { google } from "googleapis";
import sharp from "sharp";
import exifrPkg from "exifr";
const exifParse = exifrPkg.parse;
import tzLookup from "tz-lookup";
import GpxParser from "gpxparser";

// ─── Config ──────────────────────────────────────────────────────────────────

const ROOT_FOLDER_ID = process.env.DRIVE_FOLDER_ID;
const SERVICE_ACCOUNT_PATH = process.env.GOOGLE_SERVICE_ACCOUNT_KEY_PATH || "./service-account.json";

const PUBLIC_DIR = path.resolve("public");
const DATA_DIR = path.join(PUBLIC_DIR, "data");
const TRIPS_DIR = path.join(DATA_DIR, "trips");
const MEDIA_DIR = path.join(PUBLIC_DIR, "media");
const GPX_DIR = path.join(PUBLIC_DIR, "gpx");
const CACHE_DIR = path.resolve(".sync-cache");

// ─── Cache persistant des appels API (un résultat = une entrée) ───────────────
// Chaque appel externe (traduction d'UN texte dans UNE langue, géocodage d'UN
// point, POI d'UN lieu, spécialités d'UN pays…) a sa propre entrée :
//   ok     → résultat réutilisé tel quel, AUCUN nouvel appel ;
//   échec  → mémorisé avec une date de nouvelle tentative (backoff progressif :
//            ~5 h, puis 10 h, 20 h… plafonné à 3 jours) → jamais de boucle de
//            retry qui viderait les crédits ;
//   absent → appel normal.
// Un échec ne touche donc QUE l'élément concerné : le reste est conservé.
// Les appels identiques pendant un même sync sont dédoublonnés (une requête).
const API_CACHE_PATH = path.join(CACHE_DIR, "api-cache.json");
const API_CACHE_VERSION = 1;
const RETRY_BASE_MS = 5 * 3600 * 1000;
const RETRY_MAX_MS = 3 * 24 * 3600 * 1000;
let apiCache = { version: API_CACHE_VERSION, entries: {} };
const apiInflight = new Map();
const apiStats = { hits: 0, calls: 0, failures: 0, deferred: 0 };

function loadApiCache() {
  try {
    const raw = JSON.parse(fs.readFileSync(API_CACHE_PATH, "utf8"));
    if (raw && raw.version === API_CACHE_VERSION && raw.entries) apiCache = raw;
  } catch { /* premier lancement : cache vide */ }
}
function saveApiCache() {
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(API_CACHE_PATH, JSON.stringify(apiCache), { mode: 0o600 });
  } catch (e) { console.log(`  ⚠️  Cache API non sauvegardé (${e.message})`); }
}
const hashKey = (v) => crypto.createHash("sha1").update(typeof v === "string" ? v : JSON.stringify(v)).digest("hex").slice(0, 16);

// État d'une clé sans appeler l'API : "ok" | "deferred" (échec, pas encore l'heure) | "todo"
function apiCacheState(key) {
  const e = apiCache.entries[key];
  if (e?.ok) return "ok";
  if (e && !e.ok && e.retryAt > Date.now()) return "deferred";
  return "todo";
}
function apiCacheStore(key, ok, value) {
  if (ok) { apiCache.entries[key] = { ok: true, v: value, at: Date.now() }; return; }
  const prev = apiCache.entries[key];
  const attempts = (prev && !prev.ok ? prev.attempts || 0 : 0) + 1;
  const wait = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * Math.pow(2, attempts - 1));
  apiCache.entries[key] = { ok: false, attempts, at: Date.now(), retryAt: Date.now() + wait };
  apiStats.failures++;
}

// Appel API mis en cache. `fn` renvoie le résultat ; `isFailure(résultat)` dit
// si c'est un échec (par défaut : null/undefined). Renvoie null si l'élément
// est en échec (maintenant ou précédemment, en attente de sa prochaine tentative).
async function cachedCall(key, fn, isFailure = (v) => v === null || v === undefined) {
  const e = apiCache.entries[key];
  if (e?.ok) { apiStats.hits++; return e.v; }
  if (e && !e.ok && e.retryAt > Date.now()) { apiStats.deferred++; return null; }
  if (apiInflight.has(key)) return apiInflight.get(key);
  const p = (async () => {
    apiStats.calls++;
    let v;
    try { v = await fn(); } catch { v = null; }
    if (isFailure(v)) { apiCacheStore(key, false); return null; }
    apiCacheStore(key, true, v);
    return v;
  })();
  apiInflight.set(key, p);
  try { return await p; } finally { apiInflight.delete(key); }
}

// Nominatim impose ~1 requête/s : on n'attend QUE si un vrai appel a eu lieu.
let lastNominatimCall = 0;
async function nominatimThrottle() {
  const wait = lastNominatimCall + 1100 - Date.now();
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  lastNominatimCall = Date.now();
}

// ─── DeepL Translation ────────────────────────────────────────────────────────
// - Texte vide → rien à traduire, aucun appel.
// - Chaque (texte, langue) est mis en cache : un texte déjà traduit (même dans
//   une autre étape) n'est JAMAIS retraduit.
// - Les textes manquants d'une langue partent en UNE requête groupée.
// - En cas d'échec, seuls les textes en échec seront retentés plus tard.

const DEEPL_API_KEY = process.env.DEEPL_API_KEY;
const TARGET_LANGS = { en: "EN", es: "ES", it: "IT", de: "DE", nl: "NL" };
const DEEPL_BATCH = 40;
const deeplKey = (text, deeplLang) => `deepl:${deeplLang}:${hashKey(text)}`;
let deeplBlocked = 0;   // code HTTP qui a bloqué DeepL pendant ce sync (0 = OK)

async function deeplRequest(texts, targetLang) {
  const isFree = DEEPL_API_KEY.endsWith(":fx");
  const url = isFree ? "https://api-free.deepl.com/v2/translate" : "https://api.deepl.com/v2/translate";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Authorization": `DeepL-Auth-Key ${DEEPL_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ text: texts, source_lang: "FR", target_lang: targetLang }),
      signal: controller.signal,
    });
    if (!res.ok) {
      // 456 = quota/crédits épuisés, 429 = trop de requêtes, 403 = clé refusée :
      // inutile d'insister pendant CE sync (les autres textes attendent le suivant).
      if ([403, 429, 456].includes(res.status)) deeplBlocked = res.status;
      console.log(`  ⚠️  DeepL HTTP ${res.status} (${targetLang})${res.status === 456 ? " — quota épuisé" : ""} — réessai plus tard`);
      return null;
    }
    const data = await res.json();
    const out = (data.translations || []).map(t => t?.text);
    return out.length === texts.length && out.every(t => typeof t === "string" && t.length > 0) ? out : null;
  } catch (e) {
    console.log(`  ⚠️  DeepL indisponible (${e.message}) — réessai plus tard`);
    return null;
  } finally { clearTimeout(timer); }
}

// Traduit une liste de textes dans une langue. Renvoie Map(texte → traduction|null).
async function translateTexts(texts, deeplLang) {
  const result = new Map();
  const unique = [...new Set(texts.filter(t => typeof t === "string" && t.trim()))];
  const todo = [];
  for (const t of unique) {
    const key = deeplKey(t, deeplLang);
    const st = apiCacheState(key);
    if (st === "ok") { apiStats.hits++; result.set(t, apiCache.entries[key].v); }
    else if (st === "deferred") { apiStats.deferred++; result.set(t, null); }
    else todo.push(t);
  }
  if (!DEEPL_API_KEY) { for (const t of todo) result.set(t, null); return result; }
  for (let i = 0; i < todo.length; i += DEEPL_BATCH) {
    const chunk = todo.slice(i, i + DEEPL_BATCH);
    // DeepL bloqué (quota…) : pas d'appel, et pas d'échec enregistré pour ces
    // textes (ils n'ont pas été tentés) → retentés au prochain sync.
    if (deeplBlocked) { apiStats.deferred += chunk.length; chunk.forEach(t => result.set(t, null)); continue; }
    apiStats.calls++;
    const out = await deeplRequest(chunk, deeplLang);
    chunk.forEach((t, k) => {
      const key = deeplKey(t, deeplLang);
      if (out) { apiCacheStore(key, true, out[k]); result.set(t, out[k]); }
      else { apiCacheStore(key, false); result.set(t, null); }
    });
  }
  return result;
}

// Traduit un contenu { summary, quote, fullStory[] }. Un champ non traduit
// retombe sur le français (affichage) et rend la traduction "incomplète"
// → seul ce champ sera retenté au prochain sync.
async function translateContent(fr, previous = null) {
  const translations = { fr };
  const texts = [fr.summary, fr.quote, ...(fr.fullStory || [])].filter(t => typeof t === "string" && t.trim());
  if (texts.length === 0) return { translations, complete: true };   // rien à traduire
  if (!DEEPL_API_KEY) {
    console.log(`  ℹ️  Pas de clé DeepL : français uniquement`);
    return { translations, complete: true };
  }
  let complete = true;
  for (const [code, deeplCode] of Object.entries(TARGET_LANGS)) {
    const map = await translateTexts(texts, deeplCode);
    // Échec : on garde l'ANCIENNE traduction de ce texte si elle existait
    // (jamais écrasée par du français), sinon le français en attendant.
    const prevOf = (t) => {
      const p = previous?.[code], f = previous?.fr;
      if (!p || !f) return null;
      if (f.summary === t && p.summary && p.summary !== t) return p.summary;
      if (f.quote === t && p.quote && p.quote !== t) return p.quote;
      const i = (f.fullStory || []).indexOf(t);
      const v = i >= 0 ? p.fullStory?.[i] : null;
      return v && v !== t ? v : null;
    };
    const tr = (t) => {
      if (!t || !t.trim()) return t;
      const v = map.get(t);
      if (v == null) { complete = false; return prevOf(t) || t; }
      return v;
    };
    translations[code] = {
      summary: tr(fr.summary),
      quote: tr(fr.quote),
      fullStory: (fr.fullStory || []).map(tr),
    };
  }
  return { translations, complete };
}

// Traduit UN texte libre dans toutes les langues ({ fr, en, … }).
async function translateAllLangs(text) {
  const out = { fr: text };
  let complete = true;
  if (!text || !text.trim() || !DEEPL_API_KEY) return { value: text ? out : {}, complete: true };
  for (const [code, deeplCode] of Object.entries(TARGET_LANGS)) {
    const v = (await translateTexts([text], deeplCode)).get(text);
    if (v == null) complete = false;
    out[code] = v ?? text;
  }
  return { value: out, complete };
}

// ─── Appels externes via le cache (un résultat par lieu / pays / tracé) ──────
const EMPTY_GEO = { city: null, region: null, department: null, country: null, countryCode: null };
const r5 = (x) => Number(x).toFixed(5);
const r4 = (x) => Number(x).toFixed(4);

async function reverseGeocodeCached(lat, lng) {
  if (lat == null || lng == null) return EMPTY_GEO;
  const v = await cachedCall(`nominatim-rev:${r5(lat)},${r5(lng)}`, async () => {
    await nominatimThrottle();
    const r = await reverseGeocode(lat, lng);
    return (r.countryCode || r.country) ? r : null;   // sans pays = échec
  });
  return v || EMPTY_GEO;
}
async function forwardGeocodeCached(query) {
  if (!query || !String(query).trim()) return null;
  return cachedCall(`nominatim-fwd:${hashKey(String(query).trim().toLowerCase())}`, async () => {
    await nominatimThrottle();
    return forwardGeocode(query);
  });
}
async function fetchPoisCached(lat, lng, lang = "fr") {
  if (lat == null || lng == null) return [];
  return cachedCall(`pois:${lang}:${r4(lat)},${r4(lng)}`, () => fetchPois(lat, lng, lang));
}
async function fetchMajorCitiesCached(trackPoints, lang = "fr") {
  if (!trackPoints || trackPoints.length < 2) return [];   // pas de tracé : rien à chercher
  return cachedCall(`cities:${lang}:${hashKey(trackPoints)}`, () => fetchMajorCities(trackPoints, lang));
}
async function fetchTopRatedCached(lat, lng, lang = "fr") {
  // Sans clé Google : on ne met rien en cache (sinon ajouter la clé plus tard
  // ne déclencherait jamais la recherche).
  if (!GOOGLE_PLACES_KEY || lat == null || lng == null) return [];
  return cachedCall(`places:${lang}:${r4(lat)},${r4(lng)}`, () => fetchTopRatedPlaces(lat, lng, lang));
}
async function fetchSpecialtiesCached(countryCode, lang = "fr") {
  if (!countryCode) return [];
  // Une seule requête par pays, partagée par toutes les étapes de ce pays.
  return cachedCall(`specialties:${lang}:${String(countryCode).toUpperCase()}`, () => fetchSpecialties(countryCode, lang));
}

// Enrichit une étape (traductions, POI, villes, lieux notés, spécialités).
// Utilisé au sync complet ET pour ne compléter QUE ce qui manque : grâce au
// cache par élément, ce qui a déjà réussi ne refait aucun appel.
// Renvoie la liste de ce qui reste à obtenir (vide = étape complète).
// À augmenter quand l'enrichissement change : les étapes déjà synchronisées
// sont alors complétées UNE fois (sans rien retélécharger ; ce qui est en
// cache n'est pas redemandé).
const ENRICH_VERSION = 2;

// L'étape a-t-elle du texte pas encore traduit dans une langue ?
function hasUntranslatedText(stage) {
  if (!DEEPL_API_KEY) return false;
  const fr = { summary: stage.summary || "", quote: stage.quote || "", fullStory: stage.fullStory || [] };
  const texts = [fr.summary, fr.quote, ...fr.fullStory].filter(t => t && t.trim());
  if (!texts.length) return false;   // rien à traduire
  return Object.keys(TARGET_LANGS).some(code => {
    const tr = stage.translations?.[code];
    if (!tr) return true;
    const pairs = [[fr.summary, tr.summary], [fr.quote, tr.quote], ...fr.fullStory.map((p, i) => [p, tr.fullStory?.[i]])];
    return pairs.some(([src, dst]) => src && src.trim() && (!dst || dst === src));
  }) || (stage.thanks && Object.keys(TARGET_LANGS).some(c => !stage.thanksTranslations?.[c] || stage.thanksTranslations[c] === stage.thanks));
}
// Que reste-t-il à faire sur une étape déjà en cache ?
function stageNeedsWork(stage, pending) {
  return (pending && pending.length > 0) || stage.enrichVersion !== ENRICH_VERSION || hasUntranslatedText(stage);
}

async function enrichStage(stage) {
  const pending = [];
  const fr = { summary: stage.summary || "", quote: stage.quote || null, fullStory: stage.fullStory || [] };
  const tr = await translateContent(fr, stage.translations);
  stage.translations = tr.translations;
  if (!tr.complete) pending.push("traductions");

  if (stage.thanks) {
    const th = await translateAllLangs(stage.thanks);
    // garde les anciennes traductions réussies si la nouvelle tentative échoue
    for (const c of Object.keys(TARGET_LANGS)) {
      const old = stage.thanksTranslations?.[c];
      if (th.value[c] === stage.thanks && old && old !== stage.thanks) th.value[c] = old;
    }
    stage.thanksTranslations = th.value;
    if (!th.complete) pending.push("remerciements");
  } else {
    stage.thanksTranslations = {};
  }

  const isBike = stageTypeOf(stage) === "bike";
  // Listes mises en cache AVANT la gestion des noms lisibles : si elles
  // contiennent encore des noms non latins, on les redemande une fois
  // (Overpass est gratuit ; la nouvelle version privilégie fr/en/latin).
  const dropOldNames = (key) => {
    const e = apiCache.entries[key];
    if (e?.ok && Array.isArray(e.v) && e.v.some(x => isNonLatin(typeof x === "string" ? x : x?.title))) delete apiCache.entries[key];
  };
  if (stage.mapLat != null && stage.mapLng != null) dropOldNames(`pois:fr:${r4(stage.mapLat)},${r4(stage.mapLng)}`);
  if (isBike && (stage.segments || []).flat().length >= 2) dropOldNames(`cities:fr:${hashKey((stage.segments || []).flat())}`);

  const [pois, cities, top, spec] = [
    await fetchPoisCached(stage.mapLat, stage.mapLng, "fr"),
    isBike ? await fetchMajorCitiesCached((stage.segments || []).flat(), "fr") : [],
    await fetchTopRatedCached(stage.mapLat, stage.mapLng, "fr"),
    await fetchSpecialtiesCached(stage.countryCode, "fr"),
  ];
  // null = échec : on garde la valeur déjà connue (s'il y en a une)
  if (pois === null) pending.push("POI"); else stage.pois = pois;
  if (cities === null) pending.push("villes"); else stage.majorCities = cities;
  if (top === null) pending.push("lieux notés"); else stage.topRatedPlaces = top;
  if (spec === null) pending.push("spécialités"); else stage.specialties = spec;
  stage.pois = stage.pois || [];
  stage.majorCities = stage.majorCities || [];
  stage.topRatedPlaces = stage.topRatedPlaces || [];
  stage.specialties = stage.specialties || [];

  // Noms affichés toujours lisibles : translittération en dernier recours
  // (le nom d'origine reste disponible en petit).
  stage.pois = stage.pois.map(p => (p.localName || !isNonLatin(p.title)) ? p : { ...p, title: readable(p.title).name, localName: p.title });
  stage.topRatedPlaces = stage.topRatedPlaces.map(p => !isNonLatin(p.title) ? p : { ...p, title: readable(p.title).name, localName: p.title });
  stage.majorCities = stage.majorCities.map(c => readable(c).name);
  for (const f of ["region", "startCity", "endCity", "location"]) {
    if (isNonLatin(stage[f])) stage[f] = readable(stage[f]).name;
  }
  stage.enrichVersion = ENRICH_VERSION;
  return pending;
}

// Amorce le cache API avec les résultats DÉJÀ présents dans les étapes
// synchronisées avant l'existence de ce cache : aucune traduction ni donnée
// déjà obtenue n'est redemandée. `trusted` = étape complète (ses listes vides
// sont de vrais "rien trouvé" et non des échecs).
function seedApiCacheFromStage(stage, trusted) {
  const seed = (key, v) => { if (!apiCache.entries[key]) apiCache.entries[key] = { ok: true, v, at: Date.now(), seeded: true }; };
  const fr = stage.translations?.fr || { summary: stage.summary, quote: stage.quote, fullStory: stage.fullStory || [] };
  for (const [code, deeplCode] of Object.entries(TARGET_LANGS)) {
    const tr = stage.translations?.[code];
    if (!tr) continue;
    const pairs = [[fr.summary, tr.summary], [fr.quote, tr.quote]];
    (fr.fullStory || []).forEach((p, i) => pairs.push([p, tr.fullStory?.[i]]));
    for (const [src, dst] of pairs) {
      // Une "traduction" identique au français = ancien échec silencieux → non reprise
      if (src && src.trim() && dst && dst.trim() && dst !== src) seed(deeplKey(src, deeplCode), dst);
    }
    const th = stage.thanksTranslations?.[code];
    if (stage.thanks && th && th !== stage.thanks) seed(deeplKey(stage.thanks, deeplCode), th);
  }
  if (!trusted) return;
  if (stage.mapLat != null && stage.mapLng != null) {
    if (Array.isArray(stage.pois)) seed(`pois:fr:${r4(stage.mapLat)},${r4(stage.mapLng)}`, stage.pois);
    if (GOOGLE_PLACES_KEY && Array.isArray(stage.topRatedPlaces) && stage.topRatedPlaces.length) seed(`places:fr:${r4(stage.mapLat)},${r4(stage.mapLng)}`, stage.topRatedPlaces);
  }
  if (stage.countryCode && Array.isArray(stage.specialties) && stage.specialties.length) seed(`specialties:fr:${String(stage.countryCode).toUpperCase()}`, stage.specialties);
  const pts = (stage.segments || []).flat();
  if (stageTypeOf(stage) === "bike" && pts.length >= 2 && Array.isArray(stage.majorCities)) seed(`cities:fr:${hashKey(pts)}`, stage.majorCities);
}

// Idem pour la présentation (_about) déjà traduite
function seedApiCacheFromAbout() {
  try {
    const about = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "about.json"), "utf8"));
    for (const [code, deeplCode] of Object.entries(TARGET_LANGS)) {
      const arr = about.translations?.[code] || [];
      (about.paragraphs || []).forEach((p, i) => {
        const key = deeplKey(p, deeplCode);
        if (p && arr[i] && arr[i] !== p && !apiCache.entries[key]) apiCache.entries[key] = { ok: true, v: arr[i], at: Date.now(), seeded: true };
      });
    }
  } catch { /* pas encore de présentation */ }
}

// ─── Auth Google Drive ────────────────────────────────────────────────────────

function getAuthClient() {
  // OAuth utilisateur : le script agit « en tant que toi » (ton quota Drive),
  // ce qui permet de CRÉER des fichiers (Google Docs de notes).
  const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET;
  const refreshToken = process.env.GOOGLE_OAUTH_REFRESH_TOKEN;
  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error("OAuth manquant : GOOGLE_OAUTH_CLIENT_ID / _SECRET / _REFRESH_TOKEN.");
  }
  const oauth2 = new google.auth.OAuth2(clientId, clientSecret);
  oauth2.setCredentials({ refresh_token: refreshToken });
  return oauth2;
}

// ─── Drive helpers ────────────────────────────────────────────────────────────

async function listSubFolders(drive, parentId) {
  const res = await drive.files.list({
    q: `'${parentId}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
    fields: "files(id, name)",
    orderBy: "name",
  });
  return res.data.files || [];
}

async function listFilesInFolder(drive, folderId) {
  const res = await drive.files.list({
    q: `'${folderId}' in parents and trashed = false`,
    fields: "files(id, name, mimeType, size, modifiedTime, md5Checksum)",
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
  });
  return res.data.files || [];
}

// Empreinte d'une étape : signature stable de TOUT son contenu Drive.
// - Fichiers binaires (photos, GPX) : id + nom + taille + md5 (le md5 capte un
//   remplacement de contenu même à nom identique ; le nom capte un renommage).
// - Fichiers Google natifs (Docs) : id + nom + modifiedTime (pas de md5/taille
//   fiables) → capte une édition, un renommage ou l'ajout d'un Doc.
// Tout changement (ajout, suppression, renommage, édition) modifie l'empreinte.
function fingerprintFiles(files) {
  return files
    .map(f => {
      const isGoogle = (f.mimeType || "").startsWith("application/vnd.google-apps");
      const content = isGoogle
        ? (f.modifiedTime || "")           // Doc : la date capte l'édition
        : `${f.size || 0}:${f.md5Checksum || ""}`; // binaire : taille + checksum
      return `${f.id}:${f.name}:${content}`;
    })
    .sort()
    .join("|");
}

// modifiedTime du Doc "notes" s'il existe (capte tes éditions de notes).
function notesDocModified(files) {
  const doc = files.find(f => f.mimeType === "application/vnd.google-apps.document"
    && f.name.toLowerCase() === "notes");
  return doc?.modifiedTime || "";
}

// Version du format de cache : à incrémenter si la structure des étapes change,
// pour forcer un resync complet propre lors d'un déploiement de nouvelle logique.
const SYNC_CACHE_VERSION = 1;

function loadSyncCache(cachePath) {
  try {
    const raw = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    if (raw.version !== SYNC_CACHE_VERSION) {
      console.log(`  ♻️  Cache version ${raw.version} ≠ ${SYNC_CACHE_VERSION} → resync complet`);
      return { version: SYNC_CACHE_VERSION, stages: {} };
    }
    return raw;
  } catch {
    return { version: SYNC_CACHE_VERSION, stages: {} };
  }
}

async function downloadFile(drive, fileId, destPath, attempt = 1) {
  try {
    const res = await drive.files.get({ fileId, alt: "media", supportsAllDrives: true }, { responseType: "stream" });
    await new Promise((resolve, reject) => {
      const dest = fs.createWriteStream(destPath);
      let errored = false;
      res.data.on("error", (err) => { errored = true; reject(err); });
      dest.on("error", (err) => { errored = true; reject(err); });
      // On attend "finish" du flux d'ÉCRITURE (fichier réellement écrit sur disque)
      dest.on("finish", () => { if (!errored) resolve(); });
      res.data.pipe(dest);
    });
    // Vérifie que le fichier n'est pas vide
    const stats = fs.statSync(destPath);
    if (stats.size === 0) throw new Error("fichier vide");
  } catch (err) {
    // Fichier Google natif (Doc/Sheet/Slides) : non téléchargeable en binaire.
    // Ce n'est pas une vraie erreur réseau → on ne réessaie pas, on signale juste.
    const reason = err?.errors?.[0]?.reason || err?.response?.data?.error?.errors?.[0]?.reason;
    if (reason === "fileNotDownloadable" || (err.message || "").includes("binary content")) {
      throw new Error("fichier Google natif non téléchargeable (ignoré)");
    }
    if (attempt < 3) {
      console.log(`  ⏳ Téléchargement échoué (essai ${attempt}), nouvelle tentative...`);
      await new Promise((r) => setTimeout(r, 1000 * attempt));
      return downloadFile(drive, fileId, destPath, attempt + 1);
    }
    throw err;
  }
}

// ─── Image processing ─────────────────────────────────────────────────────────

async function processImage(srcPath, destDir, baseName) {
  const webpPath = path.join(destDir, `${baseName}.webp`);
  const thumbPath = path.join(destDir, `thumb_${baseName}.webp`);

  // Full WebP — .rotate() applique l'orientation EXIF (corrige les photos couchées)
  await sharp(srcPath)
    .rotate()
    .webp({ quality: 85 })
    .resize(1600, null, { withoutEnlargement: true })
    .toFile(webpPath);

  // Thumbnail
  await sharp(srcPath)
    .rotate()
    .webp({ quality: 70 })
    .resize(400, 260, { fit: "cover" })
    .toFile(thumbPath);

  // Chemin relatif depuis public/ pour le navigateur
  const toPublicPath = (p) => "/" + path.relative(PUBLIC_DIR, p).replace(/\\/g, "/");
  return {
    webp: toPublicPath(webpPath),
    thumb: toPublicPath(thumbPath),
  };
}

// ─── Photos RAW Canon (.CR3) ──────────────────────────────────────────────────
// sharp ne sait pas lire le CR3. Chaque CR3 contient des aperçus JPEG
// (dont un en pleine taille) : on prend le plus grand JPEG valide du fichier,
// on le redresse selon l'orientation de l'appareil, et il suit ensuite le
// même traitement que n'importe quel JPEG.

// Fin d'un flux JPEG commençant à `start` (SOI), ou -1 s'il est invalide.
function jpegEnd(buf, start) {
  let i = start + 2;
  while (i + 4 <= buf.length) {
    if (buf[i] !== 0xFF) return -1;
    const marker = buf[i + 1];
    if (marker === 0xFF) { i++; continue; }                 // remplissage
    if (marker === 0xD9) return i + 2;                       // EOI
    if (marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) { i += 2; continue; }
    const len = buf.readUInt16BE(i + 2);
    if (len < 2) return -1;
    i += 2 + len;
    if (marker === 0xDA) {                                   // SOS : données compressées
      while (i + 1 < buf.length) {
        if (buf[i] === 0xFF) {
          const m = buf[i + 1];
          if (m === 0x00 || (m >= 0xD0 && m <= 0xD7) || m === 0xFF) { i += (m === 0xFF ? 1 : 2); continue; }
          break;                                             // marqueur suivant (autre SOS ou EOI)
        }
        i++;
      }
    }
  }
  return -1;
}

// Écrit le plus grand aperçu JPEG du CR3 dans `outPath`. Renvoie true si OK.
async function extractCr3Preview(cr3Path, outPath, orientation) {
  const buf = fs.readFileSync(cr3Path);
  let best = null;
  for (let i = buf.indexOf(Buffer.from([0xFF, 0xD8, 0xFF])); i !== -1; i = buf.indexOf(Buffer.from([0xFF, 0xD8, 0xFF]), i + 3)) {
    const end = jpegEnd(buf, i);
    if (end > i && (!best || end - i > best.end - best.start)) best = { start: i, end };
  }
  if (!best) return false;
  const jpeg = buf.subarray(best.start, best.end);
  try {
    const meta = await sharp(jpeg).metadata();
    if (!meta.width || meta.width < 300) return false;       // seulement une miniature
    // Les aperçus n'ont pas toujours l'orientation : on l'applique depuis le CR3
    const angle = { 3: 180, 6: 90, 8: 270 }[orientation] || 0;
    await sharp(jpeg).rotate(angle).jpeg({ quality: 92 }).toFile(outPath);
    console.log(`    📷 aperçu JPEG extrait du CR3 : ${meta.width}×${meta.height}, orientation ${orientation}${angle ? ` → rotation ${angle}°` : ""}`);
    return true;
  } catch {
    return false;
  }
}

// Métadonnées d'un CR3, lues directement dans le fichier (exifr ne sait pas
// lire le CR3) : les boîtes CMT1 (IFD0 : orientation) et CMT2 (EXIF : date de
// prise de vue) contiennent chacune un bloc TIFF standard.
function readTiffTags(buf, wanted) {
  const out = {};
  if (buf.length < 8) return out;
  const le = buf[0] === 0x49 && buf[1] === 0x49;
  if (!le && !(buf[0] === 0x4D && buf[1] === 0x4D)) return out;
  const u16 = (o) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
  const u32 = (o) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
  const ifd = u32(4);
  if (ifd + 2 > buf.length) return out;
  const n = u16(ifd);
  for (let k = 0; k < n; k++) {
    const e = ifd + 2 + k * 12;
    if (e + 12 > buf.length) break;
    const tag = u16(e), type = u16(e + 2), count = u32(e + 4);
    if (!wanted.includes(tag)) continue;
    if (type === 3) out[tag] = u16(e + 8);                          // SHORT
    else if (type === 2) {                                           // ASCII
      const off = count <= 4 ? e + 8 : u32(e + 8);
      out[tag] = buf.subarray(off, off + count).toString("latin1").replace(/\0+$/, "");
    }
  }
  return out;
}
function cr3Box(buf, name) {
  const i = buf.indexOf(Buffer.from(name, "latin1"));
  if (i < 4) return null;
  const size = buf.readUInt32BE(i - 4);
  return buf.subarray(i + 4, Math.min(buf.length, i - 4 + size));
}
function readCr3Meta(cr3Path) {
  try {
    // Les métadonnées sont au début du fichier : inutile de lire 30 Mo
    const fd = fs.openSync(cr3Path, "r");
    const head = Buffer.alloc(Math.min(fs.fstatSync(fd).size, 512 * 1024));
    fs.readSync(fd, head, 0, head.length, 0);
    fs.closeSync(fd);
    const ifd0 = readTiffTags(cr3Box(head, "CMT1") || Buffer.alloc(0), [0x0112]);
    const exif = readTiffTags(cr3Box(head, "CMT2") || Buffer.alloc(0), [0x9003, 0x9004]);
    const dt = exif[0x9003] || exif[0x9004] || null;               // "AAAA:MM:JJ HH:MM:SS"
    const m = dt && dt.match(/^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/);
    return {
      orientation: Number(ifd0[0x0112]) || 1,
      // même convention que exifr pour les JPEG (heure locale de l'appareil)
      time: m ? new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}`).getTime() : null,
    };
  } catch { return { orientation: 1, time: null }; }
}

// Heure de prise de vue d'une photo (EXIF DateTimeOriginal), en timestamp UTC.
// Renvoie null si absente ou illisible (photo sans EXIF, capture d'écran, etc.)
async function getPhotoTakenAt(srcPath, debugLabel = "") {
  try {
    // Filet de sécurité : selon l'environnement, exifr peut s'exporter en
    // CommonJS ou ESM ; on résout la vraie fonction quelle que soit la forme.
    const parseFn = (typeof exifParse === "function") ? exifParse : (exifParse && exifParse.default);
    if (typeof parseFn !== "function") {
      console.log(`    🔍 EXIF ${debugLabel} : module exifr non résolu (parseFn=${typeof parseFn})`);
      return null;
    }
    const tags = await parseFn(srcPath, { pick: ["DateTimeOriginal", "CreateDate", "GPSLatitude", "GPSLongitude"] });
    if (!tags) {
      console.log(`    🔍 EXIF ${debugLabel} : aucune métadonnée lisible`);
      return null;
    }
    // Si la photo a déjà ses propres coordonnées GPS (rare sur un reflex sans
    // module GPS comme l'EOS RP, mais on les respecte si présentes)
    if (tags.GPSLatitude && tags.GPSLongitude) {
      console.log(`    🔍 EXIF ${debugLabel} : GPS déjà présent (${tags.GPSLatitude}, ${tags.GPSLongitude})`);
      return { time: null, gpsLat: tags.GPSLatitude, gpsLng: tags.GPSLongitude };
    }
    const dt = tags.DateTimeOriginal || tags.CreateDate;
    if (!dt) {
      console.log(`    🔍 EXIF ${debugLabel} : pas de DateTimeOriginal/CreateDate (clés dispo: ${Object.keys(tags).join(",") || "aucune"})`);
      return null;
    }
    const t = new Date(dt).getTime();
    if (isNaN(t)) {
      console.log(`    🔍 EXIF ${debugLabel} : date illisible (${dt})`);
      return null;
    }
    console.log(`    🔍 EXIF ${debugLabel} : ${new Date(t).toISOString()}`);
    return { time: t, gpsLat: null, gpsLng: null };
  } catch (e) {
    console.log(`    🔍 EXIF ${debugLabel} : erreur lecture (${e.message})`);
    return null;
  }
}

// Retrouve la position d'une photo à partir de son heure de prise de vue, en
// cherchant le point du tracé GPX le plus proche dans le temps. N'assigne une
// position que si l'écart est raisonnable (< 20 min) : mieux vaut aucune
// position qu'une position devinée trop loin dans le temps (fuseau horaire
// mal réglé sur l'appareil photo, photo prise en pause hors tracé, etc.).
const MAX_PHOTO_GPS_GAP_MS = 20 * 60 * 1000; // 20 minutes

function matchPhotoToTrack(photoTimeMs, timedPoints, tzOffsetMs = 0) {
  if (!timedPoints || timedPoints.length === 0) return null;
  const adjusted = photoTimeMs - tzOffsetMs; // corrige l'écart fuseau appareil photo vs GPX (UTC)

  // Recherche par dichotomie (timedPoints est trié par heure)
  let lo = 0, hi = timedPoints.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (timedPoints[mid].t < adjusted) lo = mid + 1; else hi = mid;
  }
  // Compare le point trouvé et son voisin pour prendre le plus proche
  const candidates = [timedPoints[lo]];
  if (lo > 0) candidates.push(timedPoints[lo - 1]);
  let best = null, bestGap = Infinity;
  for (const c of candidates) {
    const gap = Math.abs(c.t - adjusted);
    if (gap < bestGap) { bestGap = gap; best = c; }
  }
  if (!best || bestGap > MAX_PHOTO_GPS_GAP_MS) return null;
  return { lat: best.lat, lng: best.lng };
}

// Calcule automatiquement le décalage (en ms) entre l'heure locale de
// l'appareil photo et l'heure UTC du GPX, à partir du lieu ET de la date de
// l'étape (gère automatiquement l'heure d'été/hiver, et s'adapte pays par
// pays tout au long du voyage — pas de réglage manuel à refaire).
function computePhotoTzOffsetMs(lat, lng, approxDate) {
  if (lat == null || lng == null) return 0;
  try {
    const zone = tzLookup(lat, lng); // ex: "Europe/Vienna"
    const date = approxDate ? new Date(approxDate) : new Date();
    // Astuce standard : formatte la même date dans le fuseau local et en UTC,
    // la différence entre les deux donne le décalage exact à CETTE date
    // (donc correct été comme hiver).
    const local = new Date(date.toLocaleString("en-US", { timeZone: zone }));
    const utc = new Date(date.toLocaleString("en-US", { timeZone: "UTC" }));
    return local.getTime() - utc.getTime();
  } catch (e) {
    console.log(`    ⚠️  Fuseau horaire non déterminé (${e.message}), décalage=0`);
    return 0;
  }
}

// ─── Reverse Geocoding (Nominatim / OpenStreetMap, gratuit) ──────────────────

// ─── Fin du voyage à vélo ────────────────────────────────────────────────────
// Après cette date (incluse = dernier jour de vélo), les dossiers sont des
// étapes "transport" (train/bus/avion) : tracé vert en pointillé, et exclues
// des compteurs (km, dénivelé, jours, pays).
const BIKE_END_DATE = "2026-08-11";
const isTransportDate = (d) => !!d && d > BIKE_END_DATE;
// Type d'une étape déjà synchronisée (les anciennes étapes n'ont pas le champ `type`).
const stageTypeOf = (s) => s.type || (isTransportDate(s.date) ? "transport" : "bike");

// Géocodage direct (texte -> coordonnées), utilisé quand un dossier n'a ni GPX
// ni photo géolocalisée : on cherche le lieu indiqué dans les notes / le titre.
async function forwardGeocode(query) {
  if (!query) return null;
  try {
    const res = await fetch(`https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(query)}&format=jsonv2&limit=1`, {
      headers: { "User-Agent": "TheCyclingBeard/1.0 (cycling blog sync; contact@cyclingbeard.fr)" },
    });
    if (!res.ok) return null;
    const j = await res.json();
    if (!Array.isArray(j) || !j[0]) return null;
    const lat = parseFloat(j[0].lat), lng = parseFloat(j[0].lon);
    return (isNaN(lat) || isNaN(lng)) ? null : { lat, lng };
  } catch { return null; }
}

// ─── Noms de lieux lisibles (alphabet latin) ─────────────────────────────────
// Les noms OSM/Google sont souvent dans l'écriture locale (chinois, japonais,
// cyrillique, géorgien…). Ordre de préférence : nom français → anglais →
// nom international / latin d'OSM → translittération automatique (any-ascii).
// Le nom d'origine est conservé à part (localName) pour l'afficher en petit.
const NON_LATIN_RE = /[\u0370-\u03FF\u0400-\u052F\u0530-\u058F\u0590-\u06FF\u0E00-\u0E7F\u10A0-\u10FF\u1100-\u11FF\u3040-\u30FF\u3100-\u312F\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF66-\uFF9F]/;
const isNonLatin = (str) => typeof str === "string" && NON_LATIN_RE.test(str);
let anyAsciiFn = null;
try { anyAsciiFn = (await import("any-ascii")).default; } catch { /* module absent : noms d'origine */ }

function transliterate(str) {
  if (!anyAsciiFn || !isNonLatin(str)) return str;
  return anyAsciiFn(str)
    .replace(/([a-z])([A-Z])/g, "$1 $2")      // "HuangHeLou" → "Huang He Lou"
    .replace(/\s+/g, " ")
    .trim();
}
// Chaîne → { name lisible, localName d'origine si différent }
function readable(str) {
  if (!isNonLatin(str)) return { name: str, localName: null };
  const t = transliterate(str);
  return { name: t || str, localName: t && t !== str ? str : null };
}
// Tags OSM → { name, localName }
function readableOsmName(tags, lang = "fr") {
  const original = tags.name || null;
  const latinTags = Object.keys(tags).filter(k => /^name:[a-z]{2,3}-Latn$/.test(k));
  const candidates = [tags["name:" + lang], tags["name:en"], tags.int_name, tags["name:latin"], ...latinTags.map(k => tags[k]), original];
  const pick = candidates.find(c => c && !isNonLatin(c));
  if (pick) return { name: pick, localName: original && isNonLatin(original) ? original : null };
  return original ? readable(original) : { name: null, localName: null };
}

async function reverseGeocode(lat, lng) {
  const empty = { city: null, region: null, department: null, country: null, countryCode: null };
  if (lat == null || lng == null) return empty;

  const url = `https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lng}&format=jsonv2&addressdetails=1&zoom=12&accept-language=fr,en`;

  // 3 tentatives avec timeout + délai croissant, car Nominatim peut être lent/occupé
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      const res = await fetch(url, {
        headers: { "User-Agent": "TheCyclingBeard/1.0 (cycling blog sync; contact@cyclingbeard.fr)" },
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const a = data.address || {};
      const result = {
        city: a.city || a.town || a.village || a.municipality || a.hamlet || a.suburb || null,
        // "county" en dernier recours : la Croatie utilise admin_level=4 pour
        // ses comtés (au lieu de 6 ailleurs), donc Nominatim y range parfois
        // la région dans "county" plutôt que "state".
        region: a.state || a.region || a.province || a.state_district || a.county || null,
        department: a.county || a.state_district || null,
        country: a.country || null,                                   // ex: France, Italie
        countryCode: a.country_code ? a.country_code.toUpperCase() : null,  // ex: FR, IT
      };
      // Si le pays manque encore, on considère l'essai comme incomplet et on réessaie
      if (!result.countryCode && !result.country && attempt < 3) {
        await new Promise(r => setTimeout(r, 1500));
        continue;
      }
      return result;
    } catch (err) {
      if (attempt < 3) {
        await new Promise(r => setTimeout(r, 1500 * attempt));
        continue;
      }
      console.log(`    ⚠️  Géocodage échoué (${err.message})`);
    }
  }
  return empty;
}

// Récupère les vrais lieux touristiques autour d'un point via Overpass (OSM).
// Côté serveur (GitHub Actions) → pas de CORS. Renvoie une liste triée par
// pertinence touristique puis distance. Tolérant : [] si échec.
async function fetchPois(lat, lng, wikiLang = "fr") {
  if (lat == null || lng == null) return [];

  const rank = (tags) => {
    const h = tags.historic, to = tags.tourism, l = tags.leisure, a = tags.amenity, n = tags.natural;
    if (to === "attraction") return { rank: 10, kind: "Attraction" };
    if (h === "castle" || h === "fort" || h === "city_gate") return { rank: 10, kind: "Château / fort" };
    if (to === "museum" || to === "gallery") return { rank: 9, kind: "Musée" };
    if (h === "monument" || h === "memorial" || h === "ruins" || h === "archaeological_site") return { rank: 8, kind: "Monument / ruines" };
    if (to === "viewpoint") return { rank: 8, kind: "Point de vue" };
    if (a === "place_of_worship" || h === "church" || h === "monastery") return { rank: 7, kind: "Édifice religieux" };
    if (to === "theme_park" || to === "zoo" || to === "aquarium") return { rank: 7, kind: "Parc à thème / zoo" };
    if (n === "waterfall" || n === "peak" || n === "cave_entrance") return { rank: 6, kind: "Site naturel" };
    if (to === "artwork") return { rank: 6, kind: "Œuvre / art" };
    if (l === "park" || to === "park") return { rank: 5, kind: "Parc" };
    return { rank: 0, kind: "" };
  };
  const haversine = (la1, lo1, la2, lo2) => {
    const R = 6371000, toRad = (d) => d * Math.PI / 180;
    const dLat = toRad(la2 - la1), dLng = toRad(lo2 - lo1);
    const aa = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(la1)) * Math.cos(toRad(la2)) * Math.sin(dLng / 2) ** 2;
    return Math.round(2 * R * Math.asin(Math.sqrt(aa)));
  };

  const radius = 12000;
  const q = `[out:json][timeout:25];(node["tourism"~"attraction|museum|gallery|viewpoint|artwork|theme_park|zoo|aquarium"](around:${radius},${lat},${lng});way["tourism"~"attraction|museum|gallery|viewpoint|theme_park|zoo"](around:${radius},${lat},${lng});node["historic"~"castle|fort|monument|memorial|ruins|archaeological_site|city_gate|church|monastery"](around:${radius},${lat},${lng});way["historic"~"castle|fort|monument|ruins|archaeological_site"](around:${radius},${lat},${lng});node["natural"~"waterfall|peak|cave_entrance"](around:${radius},${lat},${lng}););out center 80;`;
  const mirrors = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
  ];

  let data = null;
  for (const url of mirrors) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 30000);
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "TheCyclingBeard/1.0 (cycling blog sync)" },
        body: "data=" + encodeURIComponent(q),
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) continue;
      data = await res.json();
      break;
    } catch { /* miroir suivant */ }
  }
  if (!data) { console.log("    ⚠️  Overpass injoignable (POI à réessayer au prochain sync)"); return null; }

  const seen = new Set();
  let list = [];
  for (const el of (data.elements || [])) {
    const tags = el.tags || {};
    const { name, localName } = readableOsmName(tags, wikiLang);
    if (!name || seen.has(name)) continue;
    const { rank: r, kind } = rank(tags);
    if (r === 0) continue;
    const elat = el.lat ?? el.center?.lat, elng = el.lon ?? el.center?.lon;
    if (elat == null || elng == null) continue;
    seen.add(name);
    let wikiTitle = null;
    if (tags.wikipedia) {
      const parts = tags.wikipedia.split(":");
      wikiTitle = parts.length > 1 ? parts.slice(1).join(":") : tags.wikipedia;
    }
    list.push({ title: name, localName, dist: haversine(lat, lng, elat, elng), kind, rank: r, wikiTitle });
  }
  list.sort((a, b) => (b.rank - a.rank) || (a.dist - b.dist));
  list = list.slice(0, 15);
  console.log(`    🏛️  ${list.length} sites touristiques trouvés`);
  return list;
}

// Les villes les plus peuplées TRAVERSÉES par le tracé GPX. Overpass (OSM) côté
// serveur. Renvoie jusqu'à 3 noms triés par population, ou [] si échec/aucune.
async function fetchMajorCities(trackPoints, wikiLang = "fr") {
  if (!trackPoints || trackPoints.length < 2) return null;

  const haversine = (la1, lo1, la2, lo2) => {
    const R = 6371000, toRad = (d) => d * Math.PI / 180;
    const dLat = toRad(la2 - la1), dLng = toRad(lo2 - lo1);
    const aa = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(la1)) * Math.cos(toRad(la2)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(aa));
  };

  // Bounding box du tracé (un peu élargie)
  let minLat = 90, maxLat = -90, minLng = 180, maxLng = -180;
  for (const [la, lo] of trackPoints) {
    if (la < minLat) minLat = la; if (la > maxLat) maxLat = la;
    if (lo < minLng) minLng = lo; if (lo > maxLng) maxLng = lo;
  }
  const pad = 0.05;
  const bbox = `${minLat - pad},${minLng - pad},${maxLat + pad},${maxLng + pad}`;

  // Villes/villages avec population dans la bbox
  const q = `[out:json][timeout:25];(node["place"~"city|town"]["population"](${bbox}););out;`;
  const mirrors = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
  ];
  let data = null;
  for (const url of mirrors) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 30000);
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "TheCyclingBeard/1.0" },
        body: "data=" + encodeURIComponent(q),
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) continue;
      data = await res.json();
      break;
    } catch { /* miroir suivant */ }
  }
  if (!data) { console.log("    ⚠️  Overpass injoignable (villes à réessayer)"); return null; }

  // Garde les villes RÉELLEMENT proches du tracé (< 4 km d'un point), pas juste
  // dans la bbox (qui peut être large). Sous-échantillonne le tracé pour la perf.
  const sample = [];
  const sStep = Math.max(1, Math.floor(trackPoints.length / 200));
  for (let i = 0; i < trackPoints.length; i += sStep) sample.push(trackPoints[i]);

  const cities = [];
  for (const el of (data.elements || [])) {
    const tags = el.tags || {};
    const { name } = readableOsmName(tags, wikiLang);
    const pop = parseInt((tags.population || "0").replace(/\D/g, ""), 10);
    if (!name || !pop || el.lat == null || el.lon == null) continue;
    // distance minimale au tracé
    let near = false;
    for (const [la, lo] of sample) {
      if (haversine(el.lat, el.lon, la, lo) < 4000) { near = true; break; }
    }
    if (near) cities.push({ name, pop });
  }

  // Dédoublonne, trie par population, garde les 3 plus grandes
  const seen = new Set();
  const top = cities
    .filter(c => { if (seen.has(c.name)) return false; seen.add(c.name); return true; })
    .sort((a, b) => b.pop - a.pop)
    .slice(0, 3)
    .map(c => c.name);
  console.log(`    🏙️  villes traversées : ${top.join(", ") || "—"}`);
  return top;
}

// ─── Lieux les mieux notés (Google Places, "Nearby Search (New)") ─────────────
// Clé à créer sur console.cloud.google.com (API "Places API (New)" activée,
// clé restreinte à cette API). Fournie via la variable d'env GOOGLE_PLACES_KEY
// (secret GitHub Actions). Renvoie [] si non configurée, null si échec réseau.
const GOOGLE_PLACES_KEY = process.env.GOOGLE_PLACES_KEY || "";

async function fetchTopRatedPlaces(lat, lng, lang = "fr") {
  if (!GOOGLE_PLACES_KEY || lat == null || lng == null) return [];

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    const res = await fetch("https://places.googleapis.com/v1/places:searchNearby", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": GOOGLE_PLACES_KEY,
        "X-Goog-FieldMask": "places.displayName,places.id,places.rating,places.userRatingCount,places.types,places.googleMapsUri",
      },
      body: JSON.stringify({
        // Tous types de lieux (pas de filtre includedTypes)
        maxResultCount: 20,
        languageCode: lang,
        locationRestriction: { circle: { center: { latitude: lat, longitude: lng }, radius: 8000 } },
        rankPreference: "POPULARITY",
      }),
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) {
      console.log(`    ⚠️  Google Places HTTP ${res.status} (lieux notés à réessayer)`);
      return null;
    }
    const data = await res.json();
    const places = data.places || [];

    // Ne garde que les lieux bien notés avec un minimum d'avis (fiabilité de la note)
    const filtered = places
      .filter(p => p.rating && p.userRatingCount >= 15)
      .sort((a, b) => (b.rating - a.rating) || (b.userRatingCount - a.userRatingCount))
      .slice(0, 10)
      .map(p => ({
        title: p.displayName?.text || "",
        rating: p.rating,
        ratingCount: p.userRatingCount,
        types: p.types || [],
        mapsUrl: p.googleMapsUri || null,
      }))
      .filter(p => p.title);

    console.log(`    ⭐ ${filtered.length} lieux bien notés (Google)`);
    return filtered;
  } catch (e) {
    console.log(`    ⚠️  Google Places échoué (${e.message}) — à réessayer`);
    return null;
  }
}

// Spécialités culinaires d'un pays via Wikidata (SPARQL). Côté serveur → pas de
// CORS. Renvoie une liste de plats {title, image, wikipedia} ou [] si échec.
const COUNTRY_QID = {
  FR: "Q142", CH: "Q39", DE: "Q183", AT: "Q40", SK: "Q214",
  HU: "Q28", HR: "Q224", RS: "Q403", RO: "Q218", BG: "Q219",
  BE: "Q31", NL: "Q55", IT: "Q38", ES: "Q29",
};
async function fetchSpecialties(countryCode, lang = "fr") {
  if (!countryCode) return [];
  const qid = COUNTRY_QID[countryCode.toUpperCase()];
  if (!qid) return [];

  // Vrais plats/spécialités du pays. On cible les sous-classes de "dish" (Q746549)
  // et "food" mais en exigeant un article Wikipédia (gage de notoriété, évite les
  // ingrédients obscurs), et on trie par notoriété (nb de sitelinks) + présence
  // d'image. Résultat : des spécialités connues, pas des entrées génériques.
  const sparql = `SELECT DISTINCT ?dish ?dishLabel ?image ?article ?linkcount WHERE {
    ?dish wdt:P495 wd:${qid} .
    {
      ?dish wdt:P31/wdt:P279* wd:Q746549 .   # plat
    } UNION {
      ?dish wdt:P31/wdt:P279* wd:Q2095 .      # aliment
      ?dish wdt:P279|wdt:P31 ?cls .
      FILTER(?cls != wd:Q2095)
    }
    ?dish wikibase:sitelinks ?linkcount .
    FILTER(?linkcount >= 3)                    # au moins 3 wikis → notable
    OPTIONAL { ?dish wdt:P18 ?image . }
    # Article dans la langue de l'utilisateur si dispo, sinon en anglais
    OPTIONAL { ?artLang schema:about ?dish ; schema:isPartOf <https://${lang}.wikipedia.org/> . }
    OPTIONAL { ?artEn schema:about ?dish ; schema:isPartOf <https://en.wikipedia.org/> . }
    BIND(COALESCE(?artLang, ?artEn) AS ?article)
    FILTER(BOUND(?article))
    SERVICE wikibase:label { bd:serviceParam wikibase:language "${lang},en". }
  }
  ORDER BY DESC(?linkcount)
  LIMIT 24`;

  try {
    const url = "https://query.wikidata.org/sparql?format=json&query=" + encodeURIComponent(sparql);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    const res = await fetch(url, {
      headers: { "Accept": "application/sparql-results+json", "User-Agent": "TheCyclingBeard/1.0 (cycling blog sync)" },
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) { console.log(`    ⚠️  Wikidata HTTP ${res.status} (spécialités à réessayer)`); return null; }
    const data = await res.json();
    const rows = data?.results?.bindings || [];
    const seen = new Set();
    const dishes = [];
    for (const r of rows) {
      const title = r.dishLabel?.value;
      if (!title || /^Q\d+$/.test(title) || seen.has(title)) continue;
      seen.add(title);
      dishes.push({
        title,
        image: r.image?.value || null,
        wikipedia: r.article?.value || null,
      });
      if (dishes.length >= 24) break;
    }
    console.log(`    🍽️  ${dishes.length} spécialités (${countryCode})`);
    return dishes;
  } catch (e) {
    console.log(`    ⚠️  Spécialités Wikidata échouées (${e.message}) — à réessayer`);
    return null;
  }
}

// Nom de pays propre depuis le code ISO (fiable, indépendant de la langue Nominatim)
function countryFromCode(code) {
  const map = {
    FR: "France", IT: "Italie", DE: "Allemagne", AT: "Autriche", CH: "Suisse",
    BE: "Belgique", NL: "Pays-Bas", ES: "Espagne", PT: "Portugal", LU: "Luxembourg",
    SK: "Slovaquie", HU: "Hongrie", RO: "Roumanie", RS: "Serbie", HR: "Croatie",
    BG: "Bulgarie", SI: "Slovénie", CZ: "Tchéquie", PL: "Pologne",
    GE: "Géorgie", TR: "Turquie", KG: "Kirghizistan", KZ: "Kazakhstan",
  };
  if (map[code]) return map[code];
  // Tout autre pays : nom français via Intl (ICU complet dans Node >= 13)
  try {
    const up = String(code || "").toUpperCase();
    const n = new Intl.DisplayNames(["fr"], { type: "region" }).of(up);
    return n && n !== up ? n : null;
  } catch { return null; }
}

// ─── Traitement de l'inbox (GPX bruts → dossiers d'étape) ────────────────────

// Normalise un nom de ville pour le slug : minuscules, accents retirés, espaces→tirets
function slugifyCity(name) {
  return (name || "etape")
    .toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")  // retire les accents
    .replace(/[^a-z0-9]+/g, "-")                        // tout le reste → tiret
    .replace(/^-+|-+$/g, "");                           // trim des tirets
}

// Extrait coords départ/arrivée + date depuis le contenu GPX
function extractGpxMeta(gpxContent) {
  // Premier et dernier point (trkpt ou rtept ou wpt)
  const ptRegex = /<(?:trkpt|rtept|wpt)[^>]*lat="([-\d.]+)"[^>]*lon="([-\d.]+)"/g;
  const pts = [];
  let m;
  while ((m = ptRegex.exec(gpxContent)) !== null) {
    pts.push([parseFloat(m[1]), parseFloat(m[2])]);
  }
  // Première balise <time> = date de l'étape
  const timeMatch = gpxContent.match(/<time>([^<]+)<\/time>/);
  let date = null;
  if (timeMatch) {
    const d = new Date(timeMatch[1]);
    if (!isNaN(d.getTime())) date = d.toISOString().slice(0, 10);
  }
  if (pts.length < 2) return null;
  return {
    startLat: pts[0][0], startLng: pts[0][1],
    endLat: pts[pts.length - 1][0], endLng: pts[pts.length - 1][1],
    date,
  };
}

// Vrai si un dossier de ce nom existe déjà sous le parent
// Trouve un dossier par nom, ou le crée s'il n'existe pas
async function findOrCreateFolder(drive, parentId, name) {
  const q = `'${parentId}' in parents and name='${name}' and mimeType='application/vnd.google-apps.folder' and trashed=false`;
  const list = await drive.files.list({ q, fields: "files(id,name)" });
  if (list.data.files.length > 0) return list.data.files[0].id;
  const created = await drive.files.create({
    requestBody: { name, mimeType: "application/vnd.google-apps.folder", parents: [parentId] },
    fields: "id",
  });
  return created.data.id;
}

// Vrai si un fichier de ce nom existe déjà dans le dossier
async function fileExistsInFolder(drive, folderId, filename) {
  const q = `'${folderId}' in parents and name='${filename}' and trashed=false`;
  const list = await drive.files.list({ q, fields: "files(id)" });
  return list.data.files.length > 0;
}

// Déplace un fichier vers un autre dossier (retire l'ancien parent, ajoute le nouveau) + renomme
async function moveAndRename(drive, fileId, newParentId, oldParentId, newName) {
  await drive.files.update({
    fileId,
    addParents: newParentId,
    removeParents: oldParentId,
    requestBody: { name: newName },
    fields: "id, parents",
  });
}

// ─── Types d'étape (mode de déplacement) ─────────────────────────────────────
// Le dossier de dépôt dans _inbox décide du type : _bike (vélo) ou _others (tout le reste :
// train, bus, bateau, avion… regroupés sous "transport").
// Le type est ensuite écrit dans le NOM du dossier d'étape (jeton après la date),
// ex. "2026-08-12-bus-turquie". Sans jeton → vélo (étapes historiques).
// (boat/bus/plane/train restent reconnus dans les noms de dossiers, mais l'inbox n'utilise que bike/transport)
const STAGE_TYPES = ["bike", "transport", "boat", "bus", "plane", "train"];
const INBOX_TYPE_FOLDERS = { _bike: "bike", _others: "transport" };
const stageFolderName = (date, type, rest) =>
  type === "bike" ? `${date}-${rest}` : `${date}-${type}-${rest}`;

// Déplace un GPX/dossier vers un nom libre à la racine (anti-collision de dossier)
async function uniqueRootFolderName(drive, rootId, name) {
  let candidate = name, n = 2;
  while (true) {
    const q = `'${rootId}' in parents and name='${candidate.replace(/'/g, "\\'")}' and mimeType='application/vnd.google-apps.folder' and trashed=false`;
    const list = await drive.files.list({ q, fields: "files(id)" });
    if (list.data.files.length === 0) return candidate;
    candidate = `${name}-${n++}`;
  }
}

// GPX posés directement dans un dossier de type : regroupés par JOUR,
// un dossier d'étape par jour (comportement historique).
async function processLooseGpx(drive, rootId, parentId, gpxFiles, type) {
  if (gpxFiles.length === 0) return;
  console.log(`📥 [${type}] ${gpxFiles.length} GPX isolé(s) à traiter`);

  // ── Étape 1 : lire chaque GPX (date, coords départ/arrivée, heure de départ) ──
  const items = [];
  for (const file of gpxFiles) {
    console.log(`\n  📄 ${file.name}  (${file.size ?? "?"} octets)`);
    if (file.size != null && Number(file.size) === 0) {
      console.log("    ⚠️  Fichier vide sur Drive, ignoré.");
      continue;
    }
    const tmpDir = path.join("/tmp", "_inbox");
    fs.mkdirSync(tmpDir, { recursive: true });
    const tmpPath = path.join(tmpDir, `${file.id}.gpx`);
    let content;
    try {
      await downloadFile(drive, file.id, tmpPath);
      content = fs.readFileSync(tmpPath, "utf-8");
    } catch (err) {
      console.log(`    ⚠️  Téléchargement impossible (${err.message}), ignoré.`);
      continue;
    }
    const meta = extractGpxMeta(content);
    if (!meta) {
      console.log("    ⚠️  GPX sans points exploitables, ignoré.");
      continue;
    }
    const date = meta.date || new Date().toISOString().slice(0, 10);
    const tm = content.match(/<time>([^<]+)<\/time>/);
    const startTime = tm ? new Date(tm[1]).getTime() : Number.MAX_SAFE_INTEGER;
    items.push({ file, date, startTime, meta });
  }
  if (items.length === 0) {
    console.log("\n📥 Aucun GPX exploitable.");
    return;
  }

  // ── Étape 2 : regrouper les GPX par JOUR ──
  const byDay = {};
  for (const it of items) (byDay[it.date] = byDay[it.date] || []).push(it);

  // ── Étape 3 : un dossier par jour ──
  for (const date of Object.keys(byDay).sort()) {
    const dayItems = byDay[date].sort((a, b) => a.startTime - b.startTime);
    const first = dayItems[0];
    const last = dayItems[dayItems.length - 1];
    console.log(`\n  📅 ${date} — ${dayItems.length} GPX`);

    const startGeo = await reverseGeocodeCached(first.meta.startLat, first.meta.startLng);
    const endGeo = await reverseGeocodeCached(last.meta.endLat, last.meta.endLng);

    const startCity = startGeo.city || "depart";
    const endCity = endGeo.city || "arrivee";
    const folderName = stageFolderName(date, type, `${slugifyCity(startCity)}_${slugifyCity(endCity)}`);
    console.log(`    📂 ${folderName}  (${startCity} → ${endCity})`);

    const folderId = await findOrCreateFolder(drive, rootId, folderName);

    for (const it of dayItems) {
      let targetName = it.file.name;
      if (await fileExistsInFolder(drive, folderId, targetName)) {
        const dot = targetName.lastIndexOf(".");
        const base = dot > 0 ? targetName.slice(0, dot) : targetName;
        const ext = dot > 0 ? targetName.slice(dot) : "";
        let n = 2;
        while (await fileExistsInFolder(drive, folderId, `${base}-${n}${ext}`)) n++;
        targetName = `${base}-${n}${ext}`;
      }
      await moveAndRename(drive, it.file.id, folderId, parentId, targetName);
      console.log(`    ✅ déplacé → ${targetName}`);
    }
  }
}

// SOUS-DOSSIER d'un dossier de type = UNE SEULE étape (tous ses GPX fusionnés,
// photos et notes comprises). Le dossier est déplacé tel quel à la racine et
// renommé "<date>-<type>-<nom>".
async function processGroupFolder(drive, rootId, typeFolderId, group, type) {
  const children = await listFilesInFolder(drive, group.id);
  const gpxFiles = children.filter(f => f.name.toLowerCase().endsWith(".gpx"));
  const hasPhotos = children.some(f => /\.(jpg|jpeg|png|webp|cr3)$/i.test(f.name));
  if (gpxFiles.length === 0 && !hasPhotos) {
    console.log(`  ⏭  [${type}] "${group.name}" est vide, ignoré pour l'instant.`);
    return;
  }

  // Date : préfixe AAAA-MM-JJ du nom du dossier si présent, sinon GPX le plus ancien.
  let date = (group.name.match(/^(\d{4}-\d{2}-\d{2})/) || [])[1] || null;
  if (!date) {
    for (const f of gpxFiles) {
      try {
        const tmpDir = path.join("/tmp", "_inbox");
        fs.mkdirSync(tmpDir, { recursive: true });
        const tmpPath = path.join(tmpDir, `${f.id}.gpx`);
        await downloadFile(drive, f.id, tmpPath);
        const meta = extractGpxMeta(fs.readFileSync(tmpPath, "utf-8"));
        if (meta?.date && (!date || meta.date < date)) date = meta.date;
      } catch { /* GPX illisible : on essaie les autres */ }
    }
  }
  if (!date) {
    console.log(`  ⚠️  [${type}] "${group.name}" : aucune date trouvable (ajoute AAAA-MM-JJ au début du nom). Ignoré.`);
    return;
  }

  const rest = slugifyCity(group.name.replace(/^\d{4}-\d{2}-\d{2}-?/, "")) || "etape";
  const newName = await uniqueRootFolderName(drive, rootId, stageFolderName(date, type, rest));
  await drive.files.update({
    fileId: group.id,
    addParents: rootId,
    removeParents: typeFolderId,
    requestBody: { name: newName },
    fields: "id, parents",
  });
  console.log(`  ✅ [${type}] groupe "${group.name}" (${gpxFiles.length} GPX) → étape unique ${newName}`);
}

// Traite "_inbox" :
//   _inbox/_bike|_others/*.gpx                        → un dossier d'étape par jour
//   _inbox/_others/<sous-dossier>/*.gpx (+ photos)       → UNE étape pour tout le sous-dossier
//   _inbox/*.gpx (à la racine, ancien usage)          → traité comme du vélo
async function processInbox(drive, rootId) {
  const q = `'${rootId}' in parents and name='_inbox' and mimeType='application/vnd.google-apps.folder' and trashed=false`;
  const inboxList = await drive.files.list({ q, fields: "files(id,name)" });
  if (inboxList.data.files.length === 0) {
    console.log("📥 Pas de dossier _inbox, rien à traiter.");
    return;
  }
  const inboxId = inboxList.data.files[0].id;
  const entries = await listFilesInFolder(drive, inboxId);
  const isFolder = f => f.mimeType === "application/vnd.google-apps.folder";
  const isGpx = f => f.name.toLowerCase().endsWith(".gpx");

  // Ancien usage : GPX à la racine de _inbox = vélo
  await processLooseGpx(drive, rootId, inboxId, entries.filter(isGpx), "bike");

  let any = entries.some(isGpx);
  for (const typeFolder of entries.filter(isFolder)) {
    const type = INBOX_TYPE_FOLDERS[typeFolder.name.trim().toLowerCase()];
    if (!type) {
      console.log(`📥 Dossier ignoré dans _inbox : "${typeFolder.name}" (attendu : ${Object.keys(INBOX_TYPE_FOLDERS).join(", ")})`);
      continue;
    }
    const inner = await listFilesInFolder(drive, typeFolder.id);
    const loose = inner.filter(isGpx);
    const groups = inner.filter(isFolder);
    if (loose.length || groups.length) any = true;
    await processLooseGpx(drive, rootId, typeFolder.id, loose, type);
    for (const g of groups) await processGroupFolder(drive, rootId, typeFolder.id, g, type);
  }
  console.log(any ? "\n📥 Inbox traitée." : "📥 _inbox vide (aucun GPX).");
}

// ─── GPX parsing ─────────────────────────────────────────────────────────────

function parseOneGpx(gpxContent) {
  const gpx = new GpxParser();
  gpx.parse(gpxContent);

  if (!gpx.tracks || gpx.tracks.length === 0) {
    return { distanceKm: 0, elevationGain: 0, maxAltitude: 0, endLat: null, endLng: null };
  }

  const track = gpx.tracks[0];
  const distanceKm = Math.round(track.distance.total / 100) / 10;

  let elevationGain = 0;
  let maxAlt = 0;
  const points = track.points;
  for (let i = 1; i < points.length; i++) {
    const delta = points[i].ele - points[i - 1].ele;
    if (delta > 0) elevationGain += delta;
    if (points[i].ele > maxAlt) maxAlt = points[i].ele;
  }

  // Dernière position = fin de l'étape (pour la carte)
  const lastPoint = points[points.length - 1];

  // Trace : on garde plus de points pour suivre fidèlement la route
  // Simplification douce uniquement si le tracé est très dense
  const maxPoints = 800;
  const step = points.length > maxPoints ? Math.ceil(points.length / maxPoints) : 1;
  const trackPoints = [];
  for (let i = 0; i < points.length; i += step) {
    trackPoints.push([
      Math.round(points[i].lat * 100000) / 100000,
      Math.round(points[i].lon * 100000) / 100000,
    ]);
  }
  // Garde toujours le dernier point exact
  const last = [
    Math.round(lastPoint.lat * 100000) / 100000,
    Math.round(lastPoint.lon * 100000) / 100000,
  ];
  const lastAdded = trackPoints[trackPoints.length - 1];
  if (!lastAdded || lastAdded[0] !== last[0] || lastAdded[1] !== last[1]) {
    trackPoints.push(last);
  }

  // Profil altimétrique : ~60 points [distance_km, altitude_m]
  const profilePoints = 60;
  const elevProfile = [];
  let cumDist = 0;
  const profStep = Math.max(1, Math.floor(points.length / profilePoints));
  for (let i = 0; i < points.length; i += profStep) {
    if (i > 0) {
      // distance cumulée approximée
      cumDist = (track.distance.cumul?.[i] ?? (i / points.length) * track.distance.total) / 1000;
    }
    elevProfile.push([
      Math.round(cumDist * 10) / 10,
      Math.round(points[i].ele),
    ]);
  }

  // Points AVEC heure, pour retrouver où une photo a été prise (par sa date EXIF).
  // On ne simplifie pas ceux-ci (on a besoin de la meilleure résolution temporelle).
  const timedPoints = [];
  for (const p of points) {
    if (p.time) {
      const t = new Date(p.time).getTime();
      if (!isNaN(t)) timedPoints.push({ lat: p.lat, lng: p.lon, t });
    }
  }

  return {
    distanceKm,
    elevationGain: Math.round(elevationGain),
    maxAltitude: Math.round(maxAlt),
    minAltitude: Math.round(Math.min(...points.map(p => p.ele))),
    elevProfile,
    endLat: lastPoint?.lat ?? null,
    endLng: lastPoint?.lon ?? null,
    startLat: points[0]?.lat ?? null,
    startLng: points[0]?.lon ?? null,
    track: trackPoints,
    timedPoints,
  };
}

// Fusionne plusieurs GPX : stats cumulées + segments séparés (pas de lignes droites)
function mergeGpxFiles(gpxContents) {
  if (gpxContents.length === 0) return { distanceKm: 0, elevationGain: 0, maxAltitude: 0, segments: [] };

  let totalDistance = 0;
  let totalElevation = 0;
  let maxAltitude = 0;
  let minAltitude = Infinity;
  let startLat = null, startLng = null;
  const segments = [];
  let fullProfile = [];
  let distOffset = 0;
  const allTimedPoints = [];

  for (const content of gpxContents) {
    const r = parseOneGpx(content);
    totalDistance += r.distanceKm;
    totalElevation += r.elevationGain;
    if (r.maxAltitude > maxAltitude) maxAltitude = r.maxAltitude;
    if (r.minAltitude < minAltitude) minAltitude = r.minAltitude;
    if (startLat === null) { startLat = r.startLat; startLng = r.startLng; }
    if (r.track && r.track.length > 1) segments.push(r.track);
    if (r.timedPoints) allTimedPoints.push(...r.timedPoints);
    // Concatène les profils en décalant la distance
    if (r.elevProfile) {
      for (const [d, ele] of r.elevProfile) {
        fullProfile.push([Math.round((distOffset + d) * 10) / 10, ele]);
      }
      distOffset += r.distanceKm;
    }
  }

  const lastResult = parseOneGpx(gpxContents[gpxContents.length - 1]);
  // Point d'arrivée : dernier point du dernier GPX, ou à défaut le dernier point
  // du dernier segment valide (robustesse si le dernier GPX est mal formé).
  let endLat = lastResult.endLat;
  let endLng = lastResult.endLng;
  if ((endLat == null || endLng == null) && segments.length > 0) {
    const lastSeg = segments[segments.length - 1];
    const lastPt = lastSeg[lastSeg.length - 1];
    if (lastPt) { endLat = lastPt[0]; endLng = lastPt[1]; }
  }

  // Trié par heure : indispensable pour une recherche efficace du point le plus proche
  allTimedPoints.sort((a, b) => a.t - b.t);

  return {
    distanceKm: Math.round(totalDistance * 10) / 10,
    elevationGain: Math.round(totalElevation),
    maxAltitude: Math.round(maxAltitude),
    minAltitude: minAltitude === Infinity ? 0 : Math.round(minAltitude),
    elevProfile: fullProfile,
    endLat,
    endLng,
    startLat,
    startLng,
    track: segments[0] || [],
    segments,
    timedPoints: allTimedPoints,
  };
}

// ─── Notes Google Doc ─────────────────────────────────────────────────────────
// Le fichier de notes est un GOOGLE DOC (éditable depuis l'app Drive sur mobile),
// nommé "notes", avec 3 sections repérées par leurs titres.
const NOTES_DOC_NAME = "notes";
let docsClient = null; // client Google Docs partagé, initialisé dans main()
const NOTES_TEMPLATE =
  "Description\n\n\n" +
  "Hébergement\n\n\n" +
  "Remerciements\n\n";

async function findNotesDoc(drive, folderId) {
  const res = await drive.files.list({
    q: `'${folderId}' in parents and name = '${NOTES_DOC_NAME}' and mimeType = 'application/vnd.google-apps.document' and trashed = false`,
    fields: "files(id, name)",
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
  });
  return res.data.files && res.data.files[0] ? res.data.files[0] : null;
}

async function createNotesDoc(drive, folderId) {
  const created = await drive.files.create({
    requestBody: {
      name: NOTES_DOC_NAME,
      mimeType: "application/vnd.google-apps.document",
      parents: [folderId],
    },
    fields: "id",
    supportsAllDrives: true,
  });
  const docId = created.data.id;
  try {
    await docsClient.documents.batchUpdate({
      documentId: docId,
      requestBody: {
        requests: [{ insertText: { location: { index: 1 }, text: NOTES_TEMPLATE } }],
      },
    });
  } catch (e) {
    console.log(`    ⚠️  Doc créé mais gabarit non inséré (${e.message})`);
  }
  return docId;
}

async function exportDocText(drive, docId) {
  const res = await drive.files.export(
    { fileId: docId, mimeType: "text/plain" },
    { responseType: "text" }
  );
  return typeof res.data === "string" ? res.data : String(res.data || "");
}

// Réinsère le gabarit (titres) dans un Doc EXISTANT mais vide — utile pour
// les Docs créés sans gabarit (ex : Docs API pas encore activée au moment
// de leur création). N'écrase JAMAIS un Doc déjà rempli.
async function ensureTemplate(docId) {
  await docsClient.documents.batchUpdate({
    documentId: docId,
    requestBody: {
      requests: [{ insertText: { location: { index: 1 }, text: NOTES_TEMPLATE } }],
    },
  });
}

// Déduit un nom lisible à partir d'une URL d'hébergement.
// Ex : https://www.google.com/maps/place/Camping+du+Lac/... -> "Camping du Lac"
//      https://camping-du-lac.fr -> "camping-du-lac.fr"
// Déplie un lien court (maps.app.goo.gl, goo.gl/maps, bit.ly…) vers son URL
// longue en suivant les redirections, sans télécharger la page (méthode HEAD,
// repli GET). Renvoie l'URL d'origine si le dépliage échoue.
async function expandShortUrl(url) {
  try {
    const isShort = /(maps\.app\.goo\.gl|goo\.gl|bit\.ly|tinyurl\.com)/i.test(url);
    if (!isShort) return url;
    // fetch suit les redirections par défaut → res.url contient l'URL finale.
    const res = await fetch(url, { method: "GET", redirect: "follow" });
    return res.url || url;
  } catch {
    return url;
  }
}

function lodgingNameFromUrl(url) {
  try {
    const u = new URL(url);
    // Google Maps : /maps/place/<NOM>/...
    const placeMatch = u.pathname.match(/\/maps\/place\/([^/@]+)/);
    if (placeMatch) {
      return decodeURIComponent(placeMatch[1]).replace(/\+/g, " ").trim();
    }
    // Paramètre ?q=<NOM> (recherche Maps)
    const q = u.searchParams.get("q");
    if (q && u.hostname.includes("google")) return q.replace(/\+/g, " ").trim();
    // Sinon : nom de domaine sans "www."
    return u.hostname.replace(/^www\./, "");
  } catch {
    return url; // pas une URL valide : on renvoie le texte tel quel
  }
}

async function parseNotesDoc(text) {
  const clean = (text || "").replace(/\r/g, "");
  const sections = { description: "", lodging: "", thanks: "" };
  // Les titres acceptent un ":" final optionnel ET du contenu sur la même ligne
  // (ex : "Hébergement : https://..."). Le contenu après le titre est conservé.
  const map = [
    ["description", /^\s*description\s*:?\s*(.*)$/i],
    ["lodging", /^\s*(?:h[ée]bergement|logement|camping)\s*:?\s*(.*)$/i],
    ["thanks", /^\s*(?:remerciements?|merci)\s*:?\s*(.*)$/i],
  ];
  let current = null;
  for (const line of clean.split("\n")) {
    let matched = false;
    for (const [key, re] of map) {
      const m = line.match(re);
      if (m) {
        current = key;
        // Si du texte suit le titre sur la même ligne, on le garde.
        const inline = (m[1] || "").trim();
        if (inline) sections[current] += inline + "\n";
        matched = true;
        break;
      }
    }
    if (matched) continue;
    if (current) sections[current] += line + "\n";
  }
  const lodgingRaw = sections.lodging.trim();
  // L'hébergement est censé être une URL : on extrait l'URL, on déplie si c'est
  // un lien court, puis on en déduit un nom lisible.
  const urlMatch = lodgingRaw.match(/https?:\/\/\S+/);
  let lodgingUrl = urlMatch ? urlMatch[0] : "";
  let lodgingName = lodgingRaw;
  if (lodgingUrl) {
    const expanded = await expandShortUrl(lodgingUrl);
    lodgingName = lodgingNameFromUrl(expanded);
    lodgingUrl = expanded;
  }
  return {
    description: sections.description.trim(),
    lodgingUrl,
    lodgingName,
    thanks: sections.thanks.trim(),
  };
}

// ─── Notes parsing ────────────────────────────────────────────────────────────

function parseNotes(content) {
  const lines = content.split("\n").map(l => l.trim()).filter(Boolean);
  const result = {
    title: null,
    summary: null,
    fullStory: [],
    quote: null,
    highlights: [],
    location: null,
    weather: null,
    tags: [],
  };

  const stripTags = (s) => s.replace(/@[a-zA-ZÀ-ÿ0-9_-]+/g, "").replace(/\s{2,}/g, " ").trim();
  const collectTags = (line) => {
    const m = line.match(/@([a-zA-ZÀ-ÿ0-9_-]+)/g);
    if (m) for (const t of m) {
      const clean = t.slice(1).toLowerCase();
      if (!result.tags.includes(clean)) result.tags.push(clean);
    }
  };

  // Détecte si le fichier utilise le format structuré (summary:, ---, etc.)
  const isStructured = lines.some(l =>
    l.startsWith("summary:") || l === "---" || l.startsWith("quote:") ||
    l.startsWith("highlight:") || l.startsWith("weather:") || l.startsWith("location:")
  );

  if (isStructured) {
    // ── Format structuré (ancien) ──
    let inStory = false;
    for (const line of lines) {
      collectTags(line);
      if (line.startsWith("# ")) { continue; } // titre ignoré : on utilise départ → arrivée
      if (line.startsWith("summary:")) { result.summary = stripTags(line.slice(8)); continue; }
      if (line.startsWith("quote:")) { result.quote = stripTags(line.slice(6)); continue; }
      if (line.startsWith("location:")) { result.location = line.slice(9).trim(); continue; }
      if (line.startsWith("highlight:")) { result.highlights.push(stripTags(line.slice(10))); continue; }
      if (line.startsWith("weather:")) {
        const parts = line.slice(8).trim().split(",");
        result.weather = {
          condition: parts[0]?.trim() || "—",
          tempC: parseInt(parts[1]) || 0,
          windKph: parseInt(parts[2]) || 0,
        };
        continue;
      }
      if (line === "---") { inStory = !inStory; continue; }
      if (inStory && line.length > 5) {
        const cleanLine = stripTags(line);
        if (cleanLine.length > 3) result.fullStory.push(cleanLine);
      }
    }
  } else {
    // ── Texte libre ──
    // Tout le contenu de notes.md = récit. Le titre vient du nom de dossier.
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      collectTags(line);

      // Retire un éventuel "# " ou "Jour X —" en début de ligne (mise en forme)
      let cleanLine = line.replace(/^#+\s*/, "");
      cleanLine = cleanLine.replace(/^jour\s*\d+\s*[—\-–:]\s*/i, "");
      cleanLine = stripTags(cleanLine);
      if (cleanLine.length > 3) result.fullStory.push(cleanLine);
    }

    // Le résumé = première phrase du récit (pour les cartes)
    if (result.fullStory.length > 0) {
      const firstPara = result.fullStory[0];
      const firstSentence = firstPara.split(/(?<=[.!?])\s/)[0];
      result.summary = firstSentence.length > 10 ? firstSentence : firstPara.slice(0, 140);
    }
  }

  return result;
}

// ─── Main sync logic ──────────────────────────────────────────────────────────

async function syncFolder(drive, folder, cache, force) {
  // rawSlug garde l'underscore pour parser le titre (ville_ville)
  const rawSlug = folder.name
    .toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9_-]/g, "");

  // slug propre pour fichiers/URLs (underscore → tiret)
  const slug = rawSlug.replace(/_/g, "-");
  console.log(`\n📂 Traitement : ${slug}`);

  const stageJsonPath = path.join(TRIPS_DIR, `${slug}.json`);

  const files = await listFilesInFolder(drive, folder.id);
  // Trie par nom pour que les GPX (01.gpx, 02.gpx…) soient dans l'ordre du trajet
  files.sort((a, b) => (a.name || "").localeCompare(b.name || "", undefined, { numeric: true }));
  console.log(`  → ${files.length} fichier(s) trouvé(s)`);

  // ── Sync incrémental : si l'empreinte n'a pas changé ET que le JSON existe
  //    encore sur disque ET qu'on a l'étape en cache → on saute tout le travail
  //    coûteux (géocodage, DeepL, conversion d'images) et on réutilise le cache.
  // Clé de cache = empreinte des fichiers binaires + date de modif du Doc notes.
  const fingerprint = fingerprintFiles(files) + "##notes:" + notesDocModified(files)
    // v2 du traitement CR3 (orientation + heure) : les étapes avec des CR3 sont refaites une fois
    + (files.some(f => /\.cr3$/i.test(f.name)) ? "##cr3v2" : "");
  const cached = cache?.stages?.[slug];
  // (ancien format : "##retry:" ajouté à l'empreinte = étape incomplète)
  const cachedBase = (cached?.fingerprint || "").split("##retry:")[0];
  const legacyRetry = !!cached?.fingerprint?.includes("##retry:");
  if (!force && cached && cachedBase === fingerprint && cached.stage
      && fs.existsSync(stageJsonPath)) {
    const wasPending = stageNeedsWork(cached.stage, cached.pending) || legacyRetry;
    if (!wasPending) {
      console.log(`  ⏭  Inchangé → réutilisé depuis le cache`);
      return { stage: cached.stage, fingerprint, pending: [], fromCache: true };
    }
    // Étape inchangée mais incomplète : on complète UNIQUEMENT ce qui manque.
    const why = cached.pending?.length ? cached.pending.join(", ")
      : hasUntranslatedText(cached.stage) ? "traductions"
      : cached.stage.enrichVersion !== ENRICH_VERSION ? "mise à jour des noms de lieux" : "ancienne marque de réessai";
    console.log(`  🧩 Inchangée mais incomplète (${why}) → complément ciblé`);
    const stage = cached.stage;
    const pending = await enrichStage(stage);
    fs.writeFileSync(stageJsonPath, JSON.stringify(stage, null, 2));
    console.log(pending.length ? `  ⏳ Toujours à compléter : ${pending.join(", ")}` : `  ✅ Étape complétée`);
    return { stage, fingerprint, pending, fromCache: true };
  }
  // Diagnostic : pourquoi cette étape se resync-t-elle ?
  if (cached) {
    if (cached.fingerprint !== fingerprint) {
      console.log("  🔍 Empreinte différente");
    } else if (!cached.stage) console.log(`  🔍 Cache sans 'stage' → resync`);
    else if (!fs.existsSync(stageJsonPath)) console.log(`  🔍 JSON absent du disque → resync`);
  } else {
    console.log(`  🔍 Aucune entrée de cache pour cette étape → resync`);
  }

  // ── Notes Google Doc : crée le Doc pré-structuré s'il manque, sinon le lit ──
  let docCreatedOrChanged = false;
  let docNotes = { description: "", lodgingUrl: "", lodgingName: "", thanks: "" };
  try {
    let doc = await findNotesDoc(drive, folder.id);
    if (!doc) {
      const id = await createNotesDoc(drive, folder.id);
      console.log(`  📝 Google Doc "notes" créé (à remplir)`);
      doc = { id };
      docCreatedOrChanged = true;
    } else {
      let text = await exportDocText(drive, doc.id);
      // (Re)insère le gabarit UNIQUEMENT si le Doc est vraiment VIDE (aucun texte).
      if (text.trim().length === 0) {
        try {
          await ensureTemplate(doc.id);
          console.log(`  📝 Gabarit inséré dans le Doc "notes" vide`);
          text = await exportDocText(drive, doc.id);
          docCreatedOrChanged = true;
        } catch (e) {
          console.log(`  ⚠️  Gabarit non inséré (${e.message})`);
        }
      }
      docNotes = await parseNotesDoc(text);
      const filled = docNotes.description || docNotes.lodgingUrl || docNotes.thanks;
      console.log(filled ? `  📝 Notes lues depuis le Google Doc` : `  📝 Google Doc "notes" encore vide`);
    }
  } catch (e) {
    console.log(`  ⚠️  Notes Doc : ${e.message}`);
  }

  const mediaDir = path.join(MEDIA_DIR, slug);
  fs.mkdirSync(mediaDir, { recursive: true });

  const tmpDir = path.join("/tmp", slug);
  fs.mkdirSync(tmpDir, { recursive: true });

  let coverWebp = null;
  let thumbWebp = null;
  const photos = [];
  let gpxStats = { distanceKm: 0, elevationGain: 0, maxAltitude: 0 };
  let gpxPublicPath = null;
  const gpxRaw = [];   // { content, startTime } pour tri chronologique
  let notes = {};

  // Parse date and title from rawSlug
  // Format: YYYY-MM-DD-depart_arrivee  (underscore = flèche entre villes)
  const parts = rawSlug.split("-");
  const date = parts.slice(0, 3).join("-");
  let slugRest = parts.slice(3).join("-");
  // Jeton de type après la date : "2026-08-12-bus-turquie" → type "bus", reste "turquie".
  // Sans jeton : vélo (étapes historiques) ; après la fin du vélo → "transport" générique.
  let stageType = isTransportDate(date) ? "transport" : "bike";
  {
    const tm = slugRest.match(new RegExp(`^(${STAGE_TYPES.join("|")})(?:-(.*))?$`));
    if (tm) { stageType = tm[1]; slugRest = tm[2] || ""; }
  }
  const isBike = stageType === "bike";
  // Capitalise et transforme _ en flèche →
  const capitalize = (txt) => txt
    .split("-")
    .map(w => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
  const titleRaw = slugRest
    .split("_")                          // sépare départ_arrivée
    .map(part => capitalize(part))       // capitalise chaque ville
    .join(" → ");                        // relie par une flèche

  // ── Download and process each file ──
  for (const file of files) {
    const name = file.name.toLowerCase();
    const tmpPath = path.join(tmpDir, file.name);

    // Ignore les fichiers Google natifs (Docs/Sheets/Slides) : ils ne sont pas
    // téléchargeables en binaire (erreur "Only files with binary content can be
    // downloaded"). Le Google Doc "notes" est déjà traité plus haut via export.
    if ((file.mimeType || "").startsWith("application/vnd.google-apps")) {
      continue;
    }

    // Download
    await downloadFile(drive, file.id, tmpPath);

    // GPX — accumule tous les fichiers .gpx avec leur heure de départ
    if (name.endsWith(".gpx")) {
      const gpxContent = fs.readFileSync(tmpPath, "utf-8");
      // Première balise <time> = heure de départ de ce GPX (pour le tri chronologique)
      const tm = gpxContent.match(/<time>([^<]+)<\/time>/);
      const startTime = tm ? new Date(tm[1]).getTime() : Number.MAX_SAFE_INTEGER;
      gpxRaw.push({ content: gpxContent, startTime, name: file.name });
      console.log(`  📍 GPX trouvé : ${file.name}`);
    }

    // Notes
    if (name === "notes.md" || name === "notes.txt") {
      const content = fs.readFileSync(tmpPath, "utf-8");
      notes = parseNotes(content);
      console.log(`  📝 Notes parsées`);
    }

    // Images (JPEG/PNG/WebP, et RAW Canon CR3 via leur aperçu JPEG)
    if (name.match(/\.(jpg|jpeg|png|webp|cr3)$/i)) {
      const baseName = path.basename(name, path.extname(name));
      let imgPath = tmpPath;
      let cr3Meta = null;
      if (name.endsWith(".cr3")) {
        // RAW + JPEG : si le JPEG du même nom est là, on garde le JPEG (pas de doublon)
        const twin = files.some(f => f !== file && /\.(jpe?g)$/i.test(f.name)
          && path.basename(f.name, path.extname(f.name)).toLowerCase() === baseName);
        if (twin) { console.log(`  ⏭  ${file.name} : JPEG du même nom présent, CR3 ignoré`); continue; }
        imgPath = path.join(tmpDir, `${baseName}__cr3preview.jpg`);
        cr3Meta = readCr3Meta(tmpPath);
        if (!(await extractCr3Preview(tmpPath, imgPath, cr3Meta.orientation))) {
          console.log(`  ⚠️  ${file.name} : aucun aperçu JPEG exploitable dans ce CR3, photo ignorée`);
          continue;
        }
      }
      const paths = await processImage(imgPath, mediaDir, baseName);
      console.log(`  🖼  ${name} → ${paths.webp}`);

      // Titre lisible : retire préfixe numérique, underscores → espaces, capitalise
      const photoTitle = baseName
        .replace(/^\d+[-_]?/, "")           // retire "01_" ou "01-"
        .replace(/[-_]/g, " ")               // tirets/underscores → espaces
        .replace(/\b\w/g, c => c.toUpperCase()) // capitalise chaque mot
        .trim() || baseName;

      // Heure de prise de vue (EXIF), utilisée après-coup pour retrouver la
      // position sur le tracé GPX. Photo sans EXIF exploitable → simplement
      // pas de géolocalisation, le reste continue normalement.
      // CR3 : heure lue directement dans le fichier (exifr ne lit pas le CR3)
      const shot = cr3Meta
        ? (cr3Meta.time ? { time: cr3Meta.time, gpsLat: null, gpsLng: null } : null)
        : await getPhotoTakenAt(tmpPath, name);

      if (name.startsWith("cover")) {
        coverWebp = paths.webp;
        thumbWebp = paths.thumb;
      } else {
        photos.push({
          src: paths.webp,
          thumb: paths.thumb,
          alt: photoTitle,
          _shotTime: shot?.time ?? null,
          _shotGps: (shot?.gpsLat != null) ? { lat: shot.gpsLat, lng: shot.gpsLng } : null,
        });
      }
    }
  }

  // Fusion de tous les GPX, dans l'ORDRE CHRONOLOGIQUE (par heure de départ)
  if (gpxRaw.length > 0) {
    gpxRaw.sort((a, b) => a.startTime - b.startTime);
    const orderedContents = gpxRaw.map(g => g.content);

    // Écrit les GPX publics dans le bon ordre (_1, _2, …)
    orderedContents.forEach((content, i) => {
      fs.writeFileSync(path.join(GPX_DIR, `${slug}_${i + 1}.gpx`), content);
    });
    gpxPublicPath = `/gpx/${slug}_1.gpx`;

    gpxStats = mergeGpxFiles(orderedContents);
    console.log(`  📍 Total GPX (${orderedContents.length} fichier(s), triés par heure): ${gpxStats.distanceKm}km, +${gpxStats.elevationGain}m, max ${gpxStats.maxAltitude}m`);
    if (gpxStats.distanceKm === 0) {
      console.warn(`  ⚠️  ATTENTION : distance = 0 km pour ${slug}. GPX vide ou corrompu ?`);
    }
  }

  // ── Localisation des photos ──
  // Priorité 1 : coordonnées GPS déjà dans l'EXIF de la photo (rare sur l'EOS RP,
  // qui n'a pas de GPS intégré, mais on les respecte si présentes).
  // Priorité 2 : heure de prise de vue matchée au point du tracé GPX le plus
  // proche dans le temps (±20 min max, sinon pas de position assignée).
  //
  // Décalage horaire appareil photo vs UTC du GPX :
  // - Jusqu'au 7 août 2026 inclus : l'horloge du Canon n'était pas correctement
  //   réglée. Calibré manuellement le 1er août 2026 (arbre de Grado : photo
  //   EXIF 9h13, point GPX réel 9h04 UTC → l'appareil avançait de 9 min).
  // - À partir du 8 août 2026 : l'appareil est à l'heure locale correcte, donc
  //   on calcule automatiquement le décalage fuseau (lieu + date de l'étape),
  //   qui s'adapte pays par pays pour le reste du voyage.
  const CALIBRATION_CUTOFF = "2026-08-08";
  const CALIBRATED_OFFSET_MS = 129 * 60000; // 2h09 : 9 min mesurées + 2h de fuseau non pris en compte
  const tp = gpxStats.timedPoints || [];
  // Date de FIN de l'étape (un GPX peut s'étaler sur plusieurs jours) :
  // jour local du dernier point horodaté.
  let endDate = date;
  if (tp.length > 0) {
    const last = tp[tp.length - 1];
    try {
      const zone = tzLookup(last.lat, last.lng);
      endDate = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(last.t));
    } catch {
      endDate = new Date(last.t).toISOString().slice(0, 10);
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(endDate) || endDate < date) endDate = date;
    if (endDate !== date) console.log(`  📆 étape sur plusieurs jours : ${date} → ${endDate}`);
  }
  const tzOffsetMs = (date < CALIBRATION_CUTOFF)
    ? CALIBRATED_OFFSET_MS
    : computePhotoTzOffsetMs(gpxStats.endLat, gpxStats.endLng, tp.length > 0 ? tp[0].t : undefined);
  console.log(`  🕐 décalage horaire appareil photo : ${Math.round(tzOffsetMs / 60000)} min (${date < CALIBRATION_CUTOFF ? "calibrage fixe pré-08/08" : "calcul auto par fuseau"})`);
  console.log(`  🔍 timedPoints disponibles pour matching : ${tp.length}${tp.length > 0 ? ` (de ${new Date(tp[0].t).toISOString()} à ${new Date(tp[tp.length-1].t).toISOString()})` : ""}`);
  let geotagged = 0;
  for (const p of photos) {
    if (p._shotGps) {
      p.lat = p._shotGps.lat;
      p.lng = p._shotGps.lng;
      geotagged++;
    } else if (p._shotTime && tp.length > 0) {
      const pos = matchPhotoToTrack(p._shotTime, tp, tzOffsetMs);
      if (pos) {
        p.lat = pos.lat; p.lng = pos.lng; geotagged++;
      } else {
        // Diagnostic : pourquoi ça n'a pas matché (écart trop grand)
        const adjusted = p._shotTime - tzOffsetMs;
        const nearest = tp.reduce((best, c) => Math.abs(c.t - adjusted) < Math.abs(best.t - adjusted) ? c : best, tp[0]);
        const gapMin = Math.round(Math.abs(nearest.t - adjusted) / 60000);
        console.log(`    ⚠️  ${p.alt} : photo à ${new Date(p._shotTime).toISOString()}, point GPX le plus proche à ${gapMin} min d'écart → pas de match (seuil 20 min)`);
      }
    } else if (p._shotTime && tp.length === 0) {
      console.log(`    ⚠️  ${p.alt} : heure EXIF trouvée mais aucun point GPX horodaté disponible`);
    }
    delete p._shotTime;
    delete p._shotGps;
  }
  if (photos.length > 0) console.log(`  📌 ${geotagged}/${photos.length} photo(s) géolocalisée(s) via le tracé`);

  // Fallback cover
  if (!coverWebp && photos.length > 0) {
    coverWebp = photos[0].src;
    thumbWebp = photos[0].thumb;
  }

  // ── Étape sans GPX (ex. train/bus/avion) : on déduit le lieu ──
  // 1) coordonnées GPS des photos (1re = départ, dernière = arrivée),
  // 2) sinon géocodage du lieu indiqué dans les notes (location:) ou du titre.
  if (gpxStats.endLat == null) {
    const geo = photos.filter(p => p.lat != null && p.lng != null);
    if (geo.length > 0) {
      gpxStats.startLat = geo[0].lat; gpxStats.startLng = geo[0].lng;
      gpxStats.endLat = geo[geo.length - 1].lat; gpxStats.endLng = geo[geo.length - 1].lng;
      console.log(`  📍 Pas de GPX : position déduite des photos géolocalisées`);
    } else {
      const q = notes.location || notes.title || titleRaw;
      const g = await forwardGeocodeCached(q);
      if (g) {
        gpxStats.startLat = g.lat; gpxStats.startLng = g.lng;
        gpxStats.endLat = g.lat; gpxStats.endLng = g.lng;
        console.log(`  📍 Pas de GPX : position trouvée par géocodage de "${q}"`);
      } else {
        console.warn(`  ⚠️  Pas de GPX, pas de photo GPS, et "${q}" introuvable : étape sans position sur la carte`);
      }
    }
  }

  // ── Reverse geocoding : noms de villes + région + pays ──
  let startCity = null, endCity = null, region = null, geoCountry = null, geoCountryCode = null;
  if (gpxStats.startLat != null) {
    const startGeo = await reverseGeocodeCached(gpxStats.startLat, gpxStats.startLng);
    startCity = startGeo.city;
    const endGeo = await reverseGeocodeCached(gpxStats.endLat, gpxStats.endLng);
    endCity = endGeo.city;
    region = endGeo.region || startGeo.region;
    // Pays via le code ISO (fiable) ; repli sur le nom brut Nominatim
    geoCountry = countryFromCode(endGeo.countryCode || startGeo.countryCode)
      || endGeo.country || startGeo.country || null;
    geoCountryCode = endGeo.countryCode || startGeo.countryCode || null;
    if (startCity || endCity) {
      console.log(`  📍 Trajet : ${startCity || "?"} → ${endCity || "?"} (${region || "région ?"}, ${geoCountry || "pays ?"})`);
    }
  }

  // ── Contenu : le Google Doc fait foi ──
  // Si la Description du Doc est remplie, elle devient le récit de l'étape.
  // Sinon, on retombe sur les anciennes notes (notes.md) ou le placeholder.
  const docStory = docNotes.description
    ? docNotes.description.split(/\n{2,}/).map(p => p.replace(/\n/g, " ").trim()).filter(Boolean)
    : [];

  const frContent = {
    summary: docNotes.description ? docStory[0] : (notes.summary || ""),
    quote: notes.quote || null,
    fullStory: docStory.length > 0
      ? docStory
      : (notes.fullStory?.length > 0 ? notes.fullStory : []),
  };
  // Traductions, POI, villes, lieux notés, spécialités : faits APRÈS la
  // construction de l'étape, par enrichStage() (cache par élément).

  // ── Build stage JSON ──
  const stage = {
    slug,
    date,
    title: notes.title || titleRaw,
    day: `Jour ${computeDayNumber(date)}`,
    location: notes.location || titleRaw,
    country: geoCountry || detectCountry(slug, region),
    countryCode: geoCountryCode || null,
    region: region || null,
    startCity: startCity || null,
    endCity: endCity || null,
    distanceKm: gpxStats.distanceKm,
    // Le dénivelé n'a de sens qu'à vélo (en bus/avion/bateau c'est du bruit GPS)
    elevationGain: isBike ? gpxStats.elevationGain : 0,
    maxAltitude: isBike ? (gpxStats.maxAltitude || undefined) : undefined,
    type: stageType,
    endDate,
    transport: !isBike,
    coverImage: coverWebp || "https://images.unsplash.com/photo-1464822759023-fed622ff2c3b?auto=format&fit=crop&q=80&w=1600",
    heroVideo: null,
    // Contenu par défaut = français (rétrocompat)
    summary: frContent.summary,
    fullStory: frContent.fullStory,
    quote: frContent.quote,
    // Toutes les traductions (remplies par enrichStage)
    translations: { fr: frContent },
    // Sections supplémentaires du Google Doc (vides si non remplies)
    lodgingUrl: docNotes.lodgingUrl || "",
    lodgingName: docNotes.lodgingName || "",
    thanks: docNotes.thanks || "",
    thanksTranslations: {},
    photos: coverWebp ? [{ src: coverWebp, thumb: thumbWebp, alt: "Cover" }, ...photos] : photos,
    videos: [],
    gpxFile: gpxPublicPath,
    mapLat: gpxStats.endLat ?? null,
    mapLng: gpxStats.endLng ?? null,
    startLat: gpxStats.startLat ?? null,
    startLng: gpxStats.startLng ?? null,
    track: gpxStats.track || [],
    segments: gpxStats.segments || [],
    elevProfile: isBike ? (gpxStats.elevProfile || []) : [],
    minAltitude: isBike ? (gpxStats.minAltitude ?? null) : null,
    highlights: notes.highlights || [],
    tags: notes.tags || [],
    weather: notes.weather || null,
    pois: [],
    majorCities: [],
    topRatedPlaces: [],
    specialties: [],
  };

  // ── Enrichissement (traductions + données externes), élément par élément ──
  const pending = await enrichStage(stage);

  fs.writeFileSync(stageJsonPath, JSON.stringify(stage, null, 2));
  console.log(`  ✅ ${stageJsonPath} généré`);

  // Si le Doc a été créé ou modifié pendant CE run, sa date a changé → on
  // recalcule l'empreinte pour que le cache stocke l'état FINAL. Sinon le run
  // suivant verrait une date différente et resyncerait pour rien.
  let finalFingerprint = fingerprint;
  if (docCreatedOrChanged) {
    const refreshed = await listFilesInFolder(drive, folder.id);
    finalFingerprint = fingerprintFiles(refreshed) + "##notes:" + notesDocModified(refreshed);
  }
  // Ce qui a échoué (réseau, quota) est listé dans `pending` et stocké dans le
  // cache de sync : au prochain passage, SEUL ce qui manque sera retenté
  // (sans re-télécharger photos/GPX ni refaire ce qui a réussi).
  if (pending.length) console.log(`  ⏳ À compléter plus tard : ${pending.join(", ")}`);

  return { stage, fingerprint: finalFingerprint, pending, fromCache: false };
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

// Date du 1er jour de vélo — recalculée dynamiquement au début du sync
// (repli sur cette valeur si aucune date n'est trouvée).
let START_DATE = new Date("2026-05-26");

function computeDayNumber(dateStr) {
  const d = new Date(dateStr);
  const diff = Math.floor((d - START_DATE) / (1000 * 60 * 60 * 24));
  return diff + 1;
}

// Crude country detection from slug keywords — étendre selon les besoins
function detectCountry(slug, region) {
  const s = slug.toLowerCase();
  // France — villes et régions
  if (s.includes("france") || s.includes("paris") || s.includes("lyon") || 
      s.includes("saint-nazaire") || s.includes("nazaire") || s.includes("nantes") ||
      s.includes("bordeaux") || s.includes("toulouse") || s.includes("marseille") ||
      s.includes("strasbourg") || s.includes("grenoble") || s.includes("annecy") ||
      s.includes("lepouliguen") || s.includes("pouliguen") || s.includes("larochelle") ||
      s.includes("rochelle") || s.includes("poitiers") || s.includes("tours") ||
      s.includes("orleans") || s.includes("dijon") || s.includes("besancon") ||
      s.includes("belfort") || s.includes("mulhouse") || s.includes("colmar") ||
      s.includes("metz") || s.includes("nancy") || s.includes("reims") ||
      s.includes("rennes") || s.includes("brest") || s.includes("lorient") ||
      s.includes("quimper") || s.includes("vannes") || s.includes("laval") ||
      s.includes("lemans") || s.includes("angers") || s.includes("saumur") ||
      s.includes("amboise") || s.includes("blois") || s.includes("chartres") ||
      s.includes("meung") || s.includes("gien") || s.includes("briare") ||
      s.includes("cosne") || s.includes("nevers") || s.includes("decize") ||
      s.includes("digoin") || s.includes("roanne") || s.includes("macon") ||
      s.includes("chalon") || s.includes("beaune") || s.includes("auxerre") ||
      s.includes("sens") || s.includes("fontainebleau") || s.includes("melun") ||
      s.includes("montereau") || s.includes("moret") || s.includes("nemours") ||
      s.includes("montargis") || s.includes("chateauneuf") || s.includes("sully") ||
      s.includes("beaugency") || s.includes("vendome") || s.includes("troyes") ||
      s.includes("chaumont") || s.includes("langres") || s.includes("vesoul") ||
      s.includes("gray") || s.includes("dole") || s.includes("pontarlier") ||
      s.includes("lons") || s.includes("bourg") || s.includes("menitre") ||
      s.includes("saumur") || s.includes("chinon") || s.includes("azay")) return "France";
  if (s.includes("italy") || s.includes("turin") || s.includes("milan") || s.includes("susa")) return "Italy";
  if (s.includes("austria") || s.includes("wien") || s.includes("salzburg")) return "Austria";
  if (s.includes("hungary") || s.includes("budapest")) return "Hungary";
  if (s.includes("romania") || s.includes("bucharest")) return "Romania";
  if (s.includes("turkey") || s.includes("istanbul")) return "Turkey";
  if (s.includes("iran")) return "Iran";
  if (s.includes("uzbekistan") || s.includes("bukhara") || s.includes("samarkand")) return "Uzbekistan";
  if (s.includes("tajikistan") || s.includes("pamir") || s.includes("dushanbe")) return "Tajikistan";
  if (s.includes("kyrgyzstan") || s.includes("bishkek")) return "Kyrgyzstan";
  if (s.includes("kazakhstan") || s.includes("almaty")) return "Kazakhstan";

  // Repli : déduit le pays depuis la région obtenue par géocodage inverse
  if (region) {
    const r = region.toLowerCase();
    const frenchRegions = ["loire", "bretagne", "normandie", "centre", "bourgogne", "franche-comté",
      "grand est", "alsace", "occitanie", "nouvelle-aquitaine", "auvergne", "rhône", "provence",
      "hauts-de-france", "île-de-france", "ile-de-france", "pays de la loire", "corse"];
    if (frenchRegions.some(fr => r.includes(fr))) return "France";
    if (r.includes("piemonte") || r.includes("piedmont") || r.includes("lombard")) return "Italy";
    if (r.includes("tirol") || r.includes("tyrol") || r.includes("steiermark") || r.includes("wien")) return "Austria";
  }
  return "—";
}

// ─── Entry point ─────────────────────────────────────────────────────────────

// Traite le dossier spécial _about (présentation + photos)
async function syncAbout(drive, folder) {
  console.log(`\n👤 Traitement de la présentation (_about)`);
  const files = await listFilesInFolder(drive, folder.id);

  const mediaDir = path.join(MEDIA_DIR, "_about");
  fs.mkdirSync(mediaDir, { recursive: true });
  const tmpDir = path.join("/tmp", "_about");
  fs.mkdirSync(tmpDir, { recursive: true });

  let presentation = "";
  let mePhoto = null;
  let bikePhoto = null;

  for (const file of files) {
    const name = file.name.toLowerCase();
    const tmpPath = path.join(tmpDir, file.name);

    // Google Doc → export en texte brut
    if (file.mimeType === "application/vnd.google-apps.document") {
      try {
        const res = await drive.files.export(
          { fileId: file.id, mimeType: "text/plain" },
          { responseType: "text" }
        );
        presentation = (typeof res.data === "string" ? res.data : "").trim();
        console.log(`  📝 Présentation lue (Google Doc) — ${presentation.length} caractères`);
      } catch (e) {
        console.log(`  ⚠️  Erreur export Google Doc : ${e.message}`);
      }
      continue;
    }

    // Tout autre fichier Google natif (Sheet, Slides, raccourci…) : non
    // téléchargeable en binaire → on l'ignore.
    if ((file.mimeType || "").startsWith("application/vnd.google-apps")) {
      continue;
    }

    await downloadFile(drive, file.id, tmpPath);

    if (name.endsWith(".md") || name.endsWith(".txt")) {
      presentation = fs.readFileSync(tmpPath, "utf-8").trim();
      console.log(`  📝 Présentation lue — ${presentation.length} caractères`);
    }

    if (name.match(/\.(jpg|jpeg|png|webp)$/i)) {
      const baseName = path.basename(name, path.extname(name));
      const paths = await processImage(tmpPath, mediaDir, baseName);
      if (name.startsWith("me") || name.includes("moi") || name.includes("portrait")) {
        mePhoto = paths.webp;
      } else if (name.startsWith("bike") || name.includes("velo") || name.includes("vélo")) {
        bikePhoto = paths.webp;
      } else if (!mePhoto) {
        mePhoto = paths.webp;
      } else if (!bikePhoto) {
        bikePhoto = paths.webp;
      }
      console.log(`  🖼  ${name}`);
    }
  }

  // Découpe la présentation en paragraphes
  // On retire les # de titre markdown au lieu de supprimer la ligne entière
  const paragraphs = presentation
    .split(/\n\s*\n/)              // sépare par lignes vides (vrais paragraphes)
    .flatMap(block => block.split("\n"))  // puis par retour ligne simple
    .map(l => l.replace(/^#+\s*/, "").trim())  // retire les # de titre
    .filter(l => l.length > 0);

  console.log(`  📝 ${paragraphs.length} paragraphe(s) extraits`);

  // Traduit la présentation
  const frPres = { summary: "", quote: null, fullStory: paragraphs };
  // Anciennes traductions de la présentation : conservées si DeepL échoue
  let previous = null;
  try {
    const old = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "about.json"), "utf8"));
    previous = Object.fromEntries(Object.entries(old.translations || {}).map(([l, arr]) => [l, { summary: "", quote: null, fullStory: arr || [] }]));
    previous.fr = { summary: "", quote: null, fullStory: old.paragraphs || [] };
  } catch { /* pas encore de présentation */ }
  const { translations, complete } = await translateContent(frPres, previous);
  if (!complete) console.log(`  ⏳ Présentation : traduction incomplète, réessai au prochain sync`);

  const aboutData = {
    paragraphs,
    translations: Object.fromEntries(
      Object.entries(translations).map(([lang, t]) => [lang, t.fullStory])
    ),
    mePhoto,
    bikePhoto,
  };

  fs.writeFileSync(path.join(DATA_DIR, "about.json"), JSON.stringify(aboutData, null, 2));
  console.log(`  ✅ about.json généré`);
}

async function main() {
  if (!ROOT_FOLDER_ID) {
    console.error("❌ DRIVE_FOLDER_ID manquant dans .env");
    process.exit(1);
  }

  console.log("🧭 The Moving Beard — sync-drive.js");
  loadApiCache();
  // Relance manuelle (workflow GitHub, option "retry_translations") : les
  // traductions en échec sont retentées tout de suite, sans attendre leur délai.
  // Les traductions réussies ne sont pas touchées.
  if (process.env.RETRY_TRANSLATIONS === "1" || process.env.RETRY_TRANSLATIONS === "true") {
    let n = 0;
    for (const [k, v] of Object.entries(apiCache.entries)) if (k.startsWith("deepl:") && !v.ok) { delete apiCache.entries[k]; n++; }
    console.log(`🔁 Relance des traductions demandée : ${n} échec(s) remis en file`);
  }
  console.log(`🗄️  Cache API : ${Object.keys(apiCache.entries).length} résultat(s) mémorisé(s)`);
  console.log("=====================================");

  // Setup dirs
  [DATA_DIR, TRIPS_DIR, MEDIA_DIR, GPX_DIR].forEach(d => fs.mkdirSync(d, { recursive: true }));
  fs.mkdirSync(CACHE_DIR, { recursive: true, mode: 0o700 });

  const auth = getAuthClient();
  const drive = google.drive({ version: "v3", auth });
  docsClient = google.docs({ version: "v1", auth }); // client Docs partagé (création du gabarit)

  // ── Étape 0 : traite les GPX bruts déposés dans _inbox ──
  await processInbox(drive, ROOT_FOLDER_ID);

  // List stage folders
  const folders = await listSubFolders(drive, ROOT_FOLDER_ID);
  console.log(`\n📁 ${folders.length} dossier(s) trouvé(s) sur Drive`);

  if (folders.length === 0) {
    console.log("Aucun dossier d'étape trouvé. Vérifiez DRIVE_FOLDER_ID.");
    return;
  }

  // Détermine la date du 1er jour de vélo = plus ancien dossier daté
  const datedFolders = folders
    .map(f => (f.name.match(/^(\d{4}-\d{2}-\d{2})/) || [])[1])
    .filter(Boolean)
    .sort();
  if (datedFolders.length > 0) {
    START_DATE = new Date(datedFolders[0]);
    console.log(`🚴 Premier jour de vélo : ${datedFolders[0]}`);
  }

  // ── Cache de sync incrémental ──
  const CACHE_PATH = path.join(CACHE_DIR, "sync-cache.json");
  const cache = loadSyncCache(CACHE_PATH);
  // Force un resync complet si la variable d'env FORCE_RESYNC=1 est passée
  // (utile pour un "vider le cache" manuel depuis GitHub Actions).
  const force = process.env.FORCE_RESYNC === "1";
  if (force) console.log("⚙️  FORCE_RESYNC=1 → resync complet force");
  // RESYNC_ONLY : force le resync d'une SEULE étape (par un bout de son nom de
  // dossier, ex. "grado"), sans toucher au cache des autres — pratique pour
  // tester un ajustement (comme le calibrage horaire des photos) sans relancer
  // tout le sync.
  // Calibrage horaire des photos validé (2h09) sur l'étape de Grado le
  // 2026-07-31 : le décalage s'applique désormais normalement à toutes les
  // étapes antérieures au 8 août 2026 (voir CALIBRATED_OFFSET_MS plus haut).
  const resyncOnly = (process.env.RESYNC_ONLY || "").trim().toLowerCase();
  if (resyncOnly) console.log(`⚙️  RESYNC_ONLY="${resyncOnly}" → resync forcé uniquement pour ce dossier`);
  const newCache = { version: SYNC_CACHE_VERSION, stages: {} };
  // Amorçage du cache API depuis l'existant (sans aucun appel réseau)
  {
    const before = Object.keys(apiCache.entries).length;
    for (const entry of Object.values(cache.stages || {})) {
      if (!entry?.stage) continue;
      const trusted = !(entry.pending && entry.pending.length) && !String(entry.fingerprint || "").includes("##retry:");
      seedApiCacheFromStage(entry.stage, trusted);
    }
    seedApiCacheFromAbout();
    const added = Object.keys(apiCache.entries).length - before;
    if (added > 0) console.log(`🗄️  ${added} résultat(s) existant(s) repris dans le cache API (aucun appel)`);
  }

  const stages = [];
  for (const folder of folders) {
    // Dossier spécial _about → page de présentation
    if (folder.name.toLowerCase() === "_about") {
      await syncAbout(drive, folder);
      continue;
    }
    // Only process folders named YYYY-MM-DD-*
    if (!/^\d{4}-\d{2}-\d{2}/.test(folder.name)) {
      console.log(`⚠️  Dossier ignoré (format inattendu): ${folder.name}`);
      continue;
    }
    const folderForce = force || (resyncOnly && folder.name.toLowerCase().includes(resyncOnly));
    const result = await syncFolder(drive, folder, cache, folderForce);
    if (result && result.stage) {
      stages.push(result.stage);
      // Alimente le nouveau cache (empreinte + étape complète réutilisable)
      newCache.stages[result.stage.slug] = {
        fingerprint: result.fingerprint,
        pending: result.pending || [],
        stage: result.stage,
      };
      // Sauvegarde au fil de l'eau : un plantage en cours de route ne fait
      // perdre aucun résultat d'API déjà obtenu.
      saveApiCache();
    }
  }

  // Sauvegarde le cache privé (chiffré avant stockage dans le workflow)
  fs.writeFileSync(CACHE_PATH, JSON.stringify(newCache), { mode: 0o600 });
  const reused = Object.values(newCache.stages).length;
  console.log(`\n💾 Cache de sync mis à jour (${reused} étape(s))`);

  // ── Generate trips.json ──
  const trips = stages.map(s => ({
    slug: s.slug,
    date: s.date,
    title: s.title,
    country: s.country,
    region: s.region || null,
    startCity: s.startCity || null,
    endCity: s.endCity || null,
    distanceKm: s.distanceKm,
    elevationGain: stageTypeOf(s) === "bike" ? s.elevationGain : 0,
    coverImage: s.coverImage,
    thumbnail: s.photos[0]?.thumb || s.coverImage,
    shortDescription: s.summary || "",
    hasVideo: s.videos.length > 0,
    hasGpx: !!s.gpxFile,
    mapLat: s.mapLat ?? null,
    mapLng: s.mapLng ?? null,
    startLat: s.startLat ?? null,
    startLng: s.startLng ?? null,
    type: stageTypeOf(s),
    endDate: s.endDate || s.date,
    transport: stageTypeOf(s) !== "bike",
    countryCode: s.countryCode || null,
    track: s.track || [],
    segments: s.segments || [],
    tags: s.tags || [],
    fullStory: s.fullStory || [],
    photos: s.photos || [],
    translations: s.translations || null,
    elevProfile: stageTypeOf(s) === "bike" ? (s.elevProfile || []) : [],
    minAltitude: s.minAltitude ?? null,
    lodgingUrl: s.lodgingUrl || "",
    lodgingName: s.lodgingName || "",
    thanks: s.thanks || "",
    thanksTranslations: s.thanksTranslations || {},
    pois: s.pois || [],
    majorCities: s.majorCities || [],
    topRatedPlaces: s.topRatedPlaces || [],
    specialties: s.specialties || [],
  }));

  fs.writeFileSync(path.join(DATA_DIR, "trips.json"), JSON.stringify(trips, null, 2));
  console.log(`\n✅ trips.json mis à jour (${trips.length} étape(s))`);

  // ── Generate stats.json ──
  // Statistiques globales + PAR TYPE de déplacement (vélo, bateau, bus, avion, train),
  // pour le sélecteur de l'accueil. Le dénivelé ne compte qu'à vélo.
  const DAY_MS = 1000 * 60 * 60 * 24;
  const countriesOf = (list) => [...new Set(list.map(s => s.country).filter(c => c && c !== "—"))];
  // Ensemble des jours (AAAA-MM-JJ) couverts par une liste d'étapes, de date à endDate
  const daysCovered = (list) => {
    const set = new Set();
    for (const s of list) {
      if (!s.date) continue;
      const end = (s.endDate && s.endDate >= s.date) ? s.endDate : s.date;
      for (let d = new Date(s.date + "T00:00:00Z"); d.toISOString().slice(0, 10) <= end; d = new Date(d.getTime() + DAY_MS)) {
        set.add(d.toISOString().slice(0, 10));
      }
    }
    return set;
  };
  const summarize = (list) => ({
    km: Math.round(list.reduce((acc, s) => acc + (s.distanceKm || 0), 0)),
    elevation: Math.round(list.filter(s => stageTypeOf(s) === "bike").reduce((acc, s) => acc + (s.elevationGain || 0), 0)),
    stages: list.length,
    // Jours = jours distincts couverts (une étape peut durer plusieurs jours)
    days: daysCovered(list).size,
    countries: countriesOf(list).length,
  });
  const byType = {};
  for (const ty of STAGE_TYPES) {
    const list = stages.filter(s => stageTypeOf(s) === ty);
    if (list.length > 0) byType[ty] = summarize(list);
  }
  const lastStage = stages[stages.length - 1];
  const dates = stages.flatMap(s => [s.date, s.endDate]).filter(Boolean).sort();
  const firstDate = dates[0] || null;
  const lastDate = dates[dates.length - 1] || null;
  // Total : durée du voyage = du 1er au dernier jour documenté (le compteur s'arrête
  // de lui-même quand il n'y a plus de nouvelle étape : plus de décompte jusqu'à aujourd'hui).
  let totalDays = stages.length;
  if (firstDate && lastDate) {
    totalDays = Math.max(1, Math.floor((new Date(lastDate) - new Date(firstDate)) / DAY_MS) + 1);
  }
  const all = summarize(stages);

  // Jours répartis : vélo = jours avec au moins une étape à vélo ;
  // "autres" = tout le reste du voyage (transport, pauses, woofing…),
  // de sorte que vélo + autres = total.
  const bikeDays = daysCovered(stages.filter(s => stageTypeOf(s) === "bike")).size;
  const otherDays = Math.max(0, totalDays - bikeDays);
  if (byType.bike) byType.bike.days = bikeDays;
  if (byType.transport) byType.transport.days = otherDays;

  const stats = {
    totalKm: all.km,
    totalCountries: all.countries || 1,
    totalDays,
    bikeDays,
    otherDays,
    totalStages: all.stages,
    totalElevation: all.elevation,
    byType,
    currentCountry: lastStage?.country || "France",
    currentCountryCode: lastStage?.countryCode || "",
    currentLocation: lastStage?.endCity || lastStage?.location || "Saint-Nazaire",
    currentType: lastStage ? stageTypeOf(lastStage) : "bike",
    startDate: firstDate || "2026-05-27",
    lastUpdate: new Date().toISOString().split("T")[0],
    latestStageSlug: lastStage?.slug || "",
  };

  fs.writeFileSync(path.join(DATA_DIR, "stats.json"), JSON.stringify(stats, null, 2));
  console.log(`✅ stats.json mis à jour`);
  console.log(`\n📊 Résumé :`);
  console.log(`   ${stats.totalKm} km · ${stats.totalElevation} m D+ · ${stats.totalCountries} pays · ${stats.totalDays} jours · par type : ${Object.entries(byType).map(([k, v]) => `${k} ${v.km} km/${v.stages} étapes`).join(", ")}`);
  saveApiCache();
  const pendingStages = Object.entries(newCache.stages).filter(([, v]) => v.pending?.length);
  console.log(`\n🗄️  Appels API : ${apiStats.calls} effectué(s), ${apiStats.hits} évité(s) grâce au cache, ${apiStats.failures} échec(s), ${apiStats.deferred} reporté(s) (backoff)`);
  if (pendingStages.length) console.log(`⏳ ${pendingStages.length} étape(s) à compléter au prochain sync : ${pendingStages.map(([k, v]) => `${k} (${v.pending.join(", ")})`).join(" ; ")}`);
  console.log("\n🎉 Synchronisation terminée !");
}

main().catch(err => {
  console.error("❌ Erreur fatale :", err);
  process.exit(1);
});
