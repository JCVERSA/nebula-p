#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────
// moviebox-audit.mjs · v1.4 — audit MovieBox depuis une IP acceptée
// (typiquement votre IP maison : le 403 régional ne s'y produit pas).
//
// Implémente EXACTEMENT le protocole client du service
// github.com/IkuzaDev/MovieBox-api (lu dans sa source Rust :
// sign.rs, client.rs, routes.rs) : HMAC-MD5 de gateway, x-client-token,
// blob x-client-info, visitor-login invité — puis déroule les mêmes
// 5 checks que scripts/moviebox-audit.sh : login, couverture animé,
// langues FR, qualité + débit, stabilité.
//
// ZÉRO dépendance (Node ≥ 18, crypto + fetch intégrés).
//
// Usage :
//   node scripts/moviebox-audit.mjs
//   node scripts/moviebox-audit.mjs --titles "one piece, frieren"
//   node scripts/moviebox-audit.mjs --watch        // stabilité 60×60 s
//   node scripts/moviebox-audit.mjs --base http://127.0.0.1:9611  // tests
//
// Rapport : moviebox-audit-report.txt dans le dossier courant.
// ─────────────────────────────────────────────────────────────────
import { createHash, createHmac, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";

// Champs réels constatés le 14/12 (run terrain) : season-info → data.seasons[].{se, maxEp} ;
// les animés y sont souvent subjectType=2 (série), pas 8 ; le premier résultat de recherche
// peut être un live-action Netflix — d'où le scan complet des résultats.
const TITLES_DEFAULT = "one piece,naruto,attack on titan,jujutsu kaisen,frieren,dan da dan,spy x family,solo leveling";
const MIN_EPS = { "one piece": 900, naruto: 200, "attack on titan": 20, "jujutsu kaisen": 20, frieren: 20, "dan da dan": 10, "spy x family": 10, "solo leveling": 10 };
const ALLOWED_HOSTS = ["hakunaymatata.com", "aoneroom.com", "inmoviebox.com", "moviebox.co"];
const GATEWAY_KEY = Buffer.from("76iRl07s0xSN9jqmEWAt79EBJZulIQIsV64FZr2O", "base64"); // sign.rs
const BFF = "/wefeed-mobile-bff";

// ── CLI ──────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const arg = (name, def) => { const i = args.indexOf(name); return i >= 0 && args[i + 1] ? args[i + 1] : def; };
const BASE = arg("--base", "https://api.inmoviebox.com").replace(/\/$/, "");
const TITLES = (arg("--titles", TITLES_DEFAULT)).split(",").map((t) => t.trim()).filter(Boolean);
const WATCH = args.includes("--watch");
const HOSTS = new Set([...ALLOWED_HOSTS, ...arg("--host-allow", "").split(",").map((x) => x.trim()).filter(Boolean)]); // --host-allow : étend l'allowlist (tests locaux)
const SPEED_BYTES = 20 * 1024 * 1024;

// ── Identité synthétique (client.rs Identity::random) ────────────
const hex = (n) => randomBytes(n).toString("hex");
const DEVICE = { model: "Pixel 7", brand: "Google", os: "13", build: "TQ2A.230405.003" };
const ID = {
  package: "com.community.oneroom", version_name: "4.0.02", version_code: 50020126,
  device_id: hex(16), gaid: [8, 4, 4, 4, 12].map((n) => hex(n / 2)).join("-"),
};
const UA = `${ID.package}/${ID.version_code} (Linux; U; Android ${DEVICE.os}; en_US; ${DEVICE.model}; Build/${DEVICE.build}; Cronet/135.0.7012.3)`;
const CLIENT_INFO = JSON.stringify({
  package_name: ID.package, version_name: ID.version_name, version_code: ID.version_code,
  os: "android", os_version: DEVICE.os, install_ch: "ps", device_id: ID.device_id,
  install_store: "ps", gaid: ID.gaid, brand: DEVICE.brand, model: DEVICE.model,
  system_language: "en", net: "NETWORK_WIFI", region: "US", timezone: "Asia/Kolkata",
  sp_code: "40401", "X-Play-Mode": "2",
});

// ── Signature (sign.rs, fidèle à la lettre) ──────────────────────
const md5hex = (s) => createHash("md5").update(s).digest("hex");
function canonical(method, fullUrl, bodyStr, ts) {
  const u = new URL(fullUrl);
  const pairs = [...u.searchParams.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const query = pairs.map(([k, v]) => `${k}=${v}`).join("&");
  const resource = u.pathname + (query ? `?${query}` : "");
  const hasBody = bodyStr != null && bodyStr !== "";
  const bodyLen = hasBody ? String(Buffer.byteLength(bodyStr)) : "";
  const bodyMd5 = hasBody ? md5hex(Buffer.from(bodyStr).subarray(0, 102400)) : "";
  return [method.toUpperCase(), "application/json", "application/json", bodyLen, String(ts), bodyMd5, resource].join("\n");
}
function signedHeaders(method, fullUrl, bodyStr, token) {
  const ts = Date.now();
  const sig = createHmac("md5", GATEWAY_KEY).update(canonical(method, fullUrl, bodyStr, ts)).digest("base64");
  const xClientToken = `${ts},${md5hex(String(ts).split("").reverse().join(""))}`;
  const h = {
    "user-agent": UA, accept: "application/json", "content-type": "application/json",
    "x-client-token": xClientToken, "x-tr-signature": `${ts}|2|${sig}`,
    "x-client-info": CLIENT_INFO, "x-client-status": "0",
  };
  if (token) h.authorization = `Bearer ${token}`;
  return h;
}

// ── Client BFF (client.rs : enveloppe code 0, re-login 401/441) ──
let TOKEN = null;
async function call(method, pathQuery, body) {
  const fullUrl = BASE + pathQuery;
  const bodyStr = body != null ? JSON.stringify(body) : null;
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(fullUrl, { method, headers: signedHeaders(method, fullUrl, bodyStr, TOKEN), body: bodyStr ?? undefined });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* réponse non-JSON */ }
    if (!res.ok) {
      const code = json && json.code;
      if ((code === 401 || code === 441 || res.status === 401 || res.status === 441) && attempt === 0) {
        TOKEN = null;
        await login();
        continue;
      }
      // 5xx : relance unique après 400 ms — le comportement EXACT du service
      // (client.rs : « upstream 5xx, retrying once »). Sans ça, l'audit compte
      // comme échec des transitoires que la vraie intégration survit.
      if (res.status >= 500 && attempt < 2) {
        await new Promise((r2) => setTimeout(r2, 400));
        continue;
      }
      throw new Error(`HTTP ${res.status} ${method} ${pathQuery} : ${text.slice(0, 200)}`);
    }
    if (json && json.code != null && json.code !== 0) {
      if ((json.code === 401 || json.code === 441) && attempt === 0) { TOKEN = null; await login(); continue; }
      throw new Error(`code ${json.code} ${method} ${pathQuery} : ${json.message || "?"}`);
    }
    return json;
  }
}
async function login() {
  const env = await call("POST", `${BFF}/user-api/visitor-login`, {});
  TOKEN = env?.data?.token;
  if (!TOKEN) throw new Error("visitor-login sans data.token");
  return TOKEN;
}

// ── Sortie / verdict ─────────────────────────────────────────────
const REPORT = [];
let PASS = 0, FAIL = 0, WARN = 0;
const C = { ok: "\x1b[32m", bad: "\x1b[31m", wrn: "\x1b[33m", ttl: "\x1b[1;35m", off: "\x1b[0m" };
const ESC = String.fromCharCode(27);
const ANSI = new RegExp(ESC + "\\[\\[[0-9;]*m", "g");
const line = (s = "") => { console.log(s); REPORT.push(s.replace(ANSI, "")); };
const hdr = (t) => line(`\n${C.ttl}══ ${t} ══${C.off}`);
const ok = (t) => { PASS++; line(`  ${C.ok}✔ ${t}${C.off}`); };
const bad = (t) => { FAIL++; line(`  ${C.bad}✘ ${t}${C.off}`); };
const wrn = (t) => { WARN++; line(`  ${C.wrn}⚠ ${t}${C.off}`); };
const inf = (t) => line(`  · ${t}`);
const flush = () => writeFileSync("moviebox-audit-report.txt", REPORT.join("\n") + "\n");

line(`moviebox-audit.mjs v1.4 — ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC`);
line(`cible : ${BASE} — éligibilité comme source NV (depuis CETTE machine)`);

// ── 1. Guest login ───────────────────────────────────────────────
hdr("1 · Guest login depuis l'IP de cette machine");
try {
  await login();
  ok(`visitor-login OK (token ${TOKEN.slice(0, 18)}…) — la région de cette IP est ACCEPTÉE`);
} catch (e) {
  bad(`login refusé : ${e.message}`);
  line(`→ VERDICT d'office : ROUGE pour cette machine.`);
  flush(); process.exit(1);
}

// ── 2. Couverture animé ──────────────────────────────────────────
hdr(`2 · Couverture animé (${TITLES.join(", ")})`);
async function searchAnime(q) {
  // perPage 20 MAX en dur côté upstream : LIMIT_EXCEED « Up to 20 » constaté terrain 14/12.
  const env = await call("POST", `${BFF}/subject-api/search/v2`, { page: 1, perPage: 20, keyword: q, type: 0 });
  const results = env?.data?.results || env?.data?.list || [];
  const subs = [];
  for (const r of results) for (const s of r.subjects || r.items || []) subs.push(s);
  if (!subs.length && env?.data?.subjects) subs.push(...env.data.subjects);
  return subs;
}
const FOUND = {};
const CANDIDATES = {};
for (const t of TITLES) {
  let subs;
  try { subs = await searchAnime(t); }
  catch (e) { bad(`${t} : recherche échouée — ${e.message.slice(0, 120)}`); continue; }
  CANDIDATES[t] = subs.slice(0, 3);
  const sub = subs.find((s) => String(s.subjectType) === "8") || subs.find((s) => String(s.subjectType) === "2") || subs[0];
  if (!sub) { bad(`${t} : introuvable`); continue; }
  const id = String(sub.subjectId);
  FOUND[t] = id;
  try {
    const env = await call("GET", `${BFF}/subject-api/season-info?subjectId=${id}`);
    const node = env?.data ?? env;
    const rows = Array.isArray(node) ? node : node.seasons || node.list || node.items || [];
    let tot = 0; const det = [];
    rows.forEach((s, i) => {
      if (typeof s === "number") { tot += s; return; }
      const n = Number(s.maxEp ?? s.episodeCount ?? s.episode_count ?? s.episodes ?? s.count ?? 0) || 0;
      tot += n;
      if (det.length < 10) det.push(`S${s.se ?? s.season ?? s.seasonNum ?? s.seasonNumber ?? i + 1}:${n}`);
    });
    if (rows.length && tot > 0) {
      ok(`${t} → « ${String(sub.title).slice(0, 40)} » · ${rows.length} saisons · ~${tot} ép. (${det.join(",")})`);
      const low = Object.keys(MIN_EPS).find((k) => t.toLowerCase().includes(k));
      if (low && tot < MIN_EPS[low]) wrn(`${t} : ${tot} ép. < borne indicative ${MIN_EPS[low]} — catalogue possiblement incomplet`);
      if (!["2", "8"].includes(String(sub.subjectType))) wrn(`${t} : subjectType=${sub.subjectType} (ni série ni anime)`);
    } else {
      wrn(`${t} → « ${sub.title} » trouvé, mais saisons illisibles (réponse : ${JSON.stringify(env).slice(0, 140)})`);
    }
  } catch (e) { bad(`${t} : season-info échoué — ${e.message.slice(0, 120)}`); }
}
line(`  couverture : ${Object.keys(FOUND).length}/${TITLES.length} titres trouvés`);
if (Object.keys(FOUND).length >= 6) ok("couverture suffisante (≥ 6/8)");
else wrn("couverture faible (< 6/8)");
if (!Object.keys(FOUND).length) { bad("aucun titre — inutile d'aller plus loin"); flush(); process.exit(1); }

// ── 3. Langues FR (dubs + sous-titres) ───────────────────────────
hdr("3 · VF / VOSTFR — dubs et sous-titres");
const FRRE = /fran[cç]ais|french|vostfr|\bvf\b/i;
let anyDub = 0, anySub = 0, n = 0;
for (const [t, id] of Object.entries(FOUND)) {
  if (++n > 3) break;
  try {
    const denv = await call("GET", `${BFF}/subject-api/dub-info?subjectId=${id}`);
    const dstr = JSON.stringify(denv);
    const dubs = [...dstr.matchAll(/"(?:name|dubName|language|lan)"\s*:\s*"([^"]{1,30})"/g)].map((m) => m[1]);
    if (FRRE.test(dstr)) {
      anyDub = 1;
      const frag = (dstr.match(/[^",{}\[\]]*(?:fran[cç]ais|french|vostfr|\bvf\b)[^",{}\[\]]*/i) || ["?"])[0];
      inf(`${t} — dubs : FR PRÉSENT (${frag.slice(0, 60).trim()})`);
    }
    else inf(`${t} — dubs : pas de FR (${dubs.slice(0, 8).join(", ") || dstr.slice(0, 120)})`);
  } catch (e) { inf(`${t} — dubs : échec (${e.message.slice(0, 80)})`); }
  try {
    const renv = await call("GET", `${BFF}/subject-api/resource?subjectId=${id}&page=1&perPage=20`);
    const rids = [...new Set((renv?.data?.list || []).map((r) => r.resourceId).filter(Boolean))].slice(0, 3);
    const langs = [];
    for (const rid of rids) {
      try {
        const cenv = await call("GET", `${BFF}/subject-api/get-ext-captions?subjectId=${id}&resourceId=${rid}`);
        for (const cap of cenv?.data?.extCaptions || []) langs.push(`${cap.lan}${cap.lanName ? "/" + cap.lanName : ""}`);
      } catch (e) { void e; } // resource sans captions
    }
    const fr = langs.some((l) => FRRE.test(l));
    if (fr) { anySub = 1; inf(`${t} — sous-titres : FR PRÉSENT (${langs.join(", ") || "…"})`); }
    else inf(`${t} — sous-titres : ${langs.length ? langs.join(", ") : "aucune piste"}`);
  } catch (e) { inf(`${t} — sous-titres : échec (${e.message.slice(0, 80)})`); }
}
if (anyDub || anySub) ok(`langue FR présente (dubs=${anyDub}, sous-titres=${anySub})`);
else bad("AUCUNE trace de FR (dubs ni sous-titres) — rédhibitoire pour NV (NV_DEFAULT_LANG=VF)");

// ── 4. Qualité + débit ───────────────────────────────────────────
hdr("4 · Résolutions et débit réel");
function playable(u, duration) {
  try { const host = new URL(u).hostname; return !host.includes("macdn.aoneroom.com") && [...HOSTS].some((s) => host === s || host.endsWith("." + s)) && !(duration > 0 && duration < 120); }
  catch { return false; }
}
// Chaîne EXACTE de routes.rs real_streams() : first-by-subject → data.ugcVideoId
// → ugc/video/download → data.items[].resources[] ; repli collection via
// data.belongToCollection.collectionId → ugc/collection/download-list.
async function resolveStreams(ids) {
  const out = [];
  for (const id of ids.slice(0, 3)) {
    let items = [];
    let via = "";
    let ugc = "";
    let coll = "";
    try {
      const f = await call("GET", `${BFF}/ugc/video/first-by-subject?subjectId=${id}`);
      const data = f?.data || {};
      ugc = data.ugcVideoId || "";
      coll = data.belongToCollection?.collectionId || "";
      if (ugc && ugc !== "0") {
        const dl = await call("GET", `${BFF}/ugc/video/download?ugcVideoId=${ugc}`);
        items = dl?.data?.items || [];
        via = `ugc/video/download (ugc ${ugc})`;
      }
    } catch (e) { void e; }
    if (!items.length && coll) {
      try {
        const dl = await call("GET", `${BFF}/ugc/collection/download-list?collectionId=${coll}&page=1&perPage=20`);
        items = dl?.data?.items || [];
        via = `collection ${coll}`;
      } catch (e) { void e; }
    }
    let nRes = 0;
    let nOk = 0;
    for (const it of items) {
      for (const rr of it.resources || []) {
        nRes++;
        if (!rr.url || !playable(rr.url, Number(rr.duration))) continue;
        nOk++;
        out.push({ url: rr.url, res: Number(rr.resolutions) || 0, ep: it.epTitle || "", id });
      }
    }
    if (!via) via = "aucune source UGC (sujet sans flux — comportement réel du service)";
    inf(`  sujet ${id} : ${items.length} items · ${nRes} ressources · ${nOk} jouables · via ${via}`);
  }
  return out.sort((a, b) => b.res - a.res);
}
const firstT = Object.keys(FOUND)[0];
const firstId = FOUND[firstT];
const candIds = [firstId, ...(CANDIDATES[firstT] || []).map((x) => String(x.subjectId))].filter((v, i, a) => v && a.indexOf(v) === i);
let streams = [];
try { streams = await resolveStreams(candIds); } catch (e) { bad(`résolution des flux : ${e.message.slice(0, 120)}`); }
let firstStream = streams[0] || null;
if (!firstStream) {
  bad(`aucun flux jouable pour « ${firstT} » (filtre anti-leurres : aucun resource.url valide)`);
} else {
  ok(`meilleur rendu : ${firstStream.res}p${firstStream.ep ? ` · ${firstStream.ep}` : ""}`);
  inf(`url : ${firstStream.url.slice(0, 90)}…`);
  try {
    const t0 = Date.now();
    const res = await fetch(firstStream.url, { headers: { range: `bytes=0-${SPEED_BYTES - 1}`, "user-agent": UA } });
    if (!res.ok && res.status !== 206) throw new Error(`HTTP ${res.status}`);
    const reader = res.body.getReader();
    let got = 0;
    while (got < SPEED_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      got += value.length;
    }
    await reader.cancel().catch(() => {});
    const secs = (Date.now() - t0) / 1000;
    const mbps = (got / 1048576 / secs).toFixed(2);
    inf(`${(got / 1048576).toFixed(1)} Mo en ${secs.toFixed(1)} s`);
    if (Number(mbps) >= 1) ok(`débit ${mbps} Mo/s (≥ 1 Mo/s)`);
    else wrn(`débit ${mbps} Mo/s — lent pour des downloads NV`);
  } catch (e) { bad(`téléchargement test échoué : ${e.message.slice(0, 120)}`); }
}

// ── 5. Stabilité ─────────────────────────────────────────────────
hdr("5 · Stabilité (sollicitation répétée)");
const NITER = WATCH ? 60 : 5, SLEEP = WATCH ? 60 : 10;
inf(`${NITER} itérations espacées de ${SLEEP}s (login + recherche + flux)…`);
let errs = 0;
for (let i = 1; i <= NITER; i++) {
  try { await searchAnime("one piece"); }
  catch (e) { errs++; inf(`  ⚠ itération ${i} — recherche : ${e.message.slice(0, 110)}`); }
  if (firstStream) {
    try {
      const r = await fetch(firstStream.url, { headers: { range: "bytes=0-1023", "user-agent": UA } });
      if (r.status >= 400) throw new Error(`HTTP ${r.status}`);
      await r.body?.cancel?.().catch(() => {});
    } catch (e) {
      // URL signée possiblement périmée → re-résolution, comme le service
      // (« signed urls expire in about an hour; re-request to refresh »).
      let fixed = false;
      try {
        const fresh = (await resolveStreams(candIds))[0];
        if (fresh) {
          firstStream = fresh;
          const r2 = await fetch(fresh.url, { headers: { range: "bytes=0-1023", "user-agent": UA } });
          await r2.body?.cancel?.().catch(() => {});
          if (r2.status < 400) { fixed = true; inf(`  · itération ${i} — flux rafraîchi (nouvelle URL signée OK)`); }
        }
      } catch (e2) { void e2; }
      if (!fixed) { errs++; inf(`  ⚠ itération ${i} — flux : ${e.message.slice(0, 110)} (refresh échoué aussi)`); }
    }
  }
  if (i < NITER) await new Promise((r) => setTimeout(r, SLEEP * 1000));
  if (i % Math.max(1, Math.floor(NITER / 5)) === 0) inf(`  … ${i}/${NITER} (${errs} erreurs)`);
}
if (errs === 0) ok(`${NITER} itérations, zéro échec`);
else bad(`${errs} échecs sur ${NITER} itérations`);

// ── Verdict ──────────────────────────────────────────────────────
hdr("VERDICT");
line(`checks : ${PASS} ok · ${WARN} avertissements · ${FAIL} échecs`);
let verdict;
if (FAIL === 0 && WARN <= 1) verdict = "VERT : éligible comme source optionnelle (drapeau OFF par défaut, sama inchangé).";
else if (FAIL > 0) verdict = "ROUGE : au moins un échec bloquant — pas pour NV en l'état.";
else verdict = "ORANGE : aucune panne franche mais des avertissements — arbitrable.";
line(`→ ${verdict}`);
line(`rapport complet : moviebox-audit-report.txt`);
flush();
process.exit(FAIL > 0 ? 1 : 0);
