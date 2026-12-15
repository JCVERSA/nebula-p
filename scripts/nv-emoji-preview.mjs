#!/usr/bin/env node
/**
 * nv — génération de la page de PRÉVISUALISATION de la collection d'emojis
 * custom (9.56) : nv/emoji/preview.html, AUTONOME (chaque WebP incrusté en
 * base64 — s'ouvre n'importe où, aucune dépendance, aucun lien externe).
 *
 * Usage : node scripts/nv-emoji-preview.mjs
 * Regénérer après toute modification de collection.json ou des WebP.
 * Thème sombre — cohérent avec le design « Premium Dark » du bot ; chaque
 * carte montre le REPLI Unicode actuel (avant) et l'emoji PROPOSÉ (après).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const EMOJI_DIR = path.join(ROOT, "nv", "emoji");

const manifest = JSON.parse(fs.readFileSync(path.join(EMOJI_DIR, "collection.json"), "utf8"));
const entries = manifest.entries ?? [];

const esc = (s) =>
  String(s).replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );

const CARD_ORDER = Object.keys(
  entries.reduce((acc, e) => {
    acc[e.category ?? "Divers"] = true;
    return acc;
  }, {}),
);
// ordre d'apparition du manifeste = catégories déjà groupées
const categories = [];
for (const e of entries) {
  const c = e.category ?? "Divers";
  if (!categories.includes(c)) categories.push(c);
}

const b64 = (f) => fs.readFileSync(path.join(EMOJI_DIR, f)).toString("base64");
const dataUri = (e) => {
  try {
    return `data:image/webp;base64,${b64(e.file)}`;
  } catch {
    return null;
  }
};

let body = "";
for (const cat of categories) {
  const list = entries.filter((e) => (e.category ?? "Divers") === cat);
  body += `  <section>\n    <h2>${esc(cat)} <span class="count">${list.length}</span></h2>\n    <div class="grid">\n`;
  for (const e of list) {
    const uri = dataUri(e);
    const img = uri
      ? `<img src="${uri}" width="100" height="100" alt="${esc(e.key)}" loading="lazy">`
      : `<div class="missing">WebP absent</div>`;
    body += `      <div class="card">
        ${img}
        <div class="names"><code>${esc(e.key)}</code><span class="fb">${e.unicode} → <b>proposition</b></span></div>
        <span class="lic" title="${esc(e.source?.repo ?? "")}">${esc(e.license?.spdx ?? "?")} · ${esc(e.source?.repo ?? "")}</span>
      </div>\n`;
  }
  body += `    </div>\n  </section>\n`;
}

const totalBytes = entries.reduce((n, e) => {
  try {
    return n + fs.statSync(path.join(EMOJI_DIR, e.file)).size;
  } catch {
    return n;
  }
}, 0);

const html = `<!doctype html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>nv — collection d'emojis custom (approuvée 9.56b)</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 24px; background: #120f1c; color: #e8e4f2;
         font: 14px/1.45 system-ui, "Segoe UI", Roboto, sans-serif; }
  h1 { font-size: 20px; margin: 0 0 4px; letter-spacing: .3px; }
  h1 b { color: #a78bfa; }
  .sub { color: #9b93b8; margin: 0 0 18px; font-size: 12.5px; }
  .sub b { color: #cfc7ea; }
  .banner { background: #1d1830; border: 1px solid #372d5c; border-radius: 10px;
            padding: 10px 14px; margin: 0 0 22px; font-size: 12.5px; color: #d8c9a8; }
  section { margin: 0 0 26px; }
  h2 { font-size: 15px; color: #cfc7ea; border-bottom: 1px solid #2a2344; padding-bottom: 6px; }
  h2 .count { color: #a78bfa; font-weight: 600; font-size: 12px; margin-left: 6px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 10px; }
  .card { background: #1a1528; border: 1px solid #2f2750; border-radius: 10px;
          padding: 10px; display: flex; flex-direction: column; gap: 6px; align-items: center; }
  .card img { image-rendering: auto; display: block; }
  .missing { width: 100px; height: 100px; display: grid; place-items: center;
             color: #d66; font-size: 11px; background: #241a1a; border-radius: 8px; }
  .names { display: flex; flex-direction: column; align-items: center; gap: 2px; }
  code { background: #241d3d; border-radius: 5px; padding: 1px 7px; font-size: 11.5px; color: #c9bfff; }
  .fb { font-size: 18px; color: #b7aed6; }
  .fb b { color: #a78bfa; font-size: 11px; font-weight: 600; }
  .lic { font-size: 10px; color: #7f7799; }
  footer { color: #7f7799; font-size: 11.5px; border-top: 1px solid #2a2344; padding-top: 10px; }
  footer a { color: #a78bfa; }
</style>
</head>
<body>
  <h1>◆ <b>nv</b> — collection d'emojis custom <span style="color:#7f7799">(approuvée 9.56b)</span></h1>
  <p class="sub">${entries.length} identifiants sémantiques · style ${esc(manifest.style ?? "")} · ${Math.round(totalBytes / 1024)} Ko au total (WebP 100×100, transparence) · générée le ${new Date().toISOString().slice(0, 10)}</p>
  <div class="banner">Collection <b>approuvée</b> par l'owner et intégrée au dépôt — la création du set Telegram reste un geste volontaire (<b>nv emoji deploy</b> sur le serveur), aucun id n'est configuré tant que la ligne NV_CUSTOM_EMOJIS n'est pas reportée. La colonne «&nbsp;<b>avant → proposition</b>&nbsp;» montre le repli Unicode (gauche) et le glyphe intégré (droite). Licences : ${esc([...new Set(entries.map((e) => e.license?.spdx ?? "?"))].join(", "))} — détails et URLs dans nv/emoji/ATTRIBUTIONS.md et collection.json.</div>
${body}  <footer>Provenance : ${esc(entries[0]?.source?.repo ?? "")} @ ${esc(String(entries[0]?.source?.commit ?? "").slice(0, 7))} (MIT) — mapping complet clé→source dans <b>nv/emoji/collection.json</b> · workflow : <b>nv emoji check | deploy | ids</b> (nv/nv.sh).</footer>
</body>
</html>
`;

fs.writeFileSync(path.join(EMOJI_DIR, "preview.html"), html);
console.log(
  `[nv-emoji-preview] preview.html écrite (${entries.length} emojis, ${(fs.statSync(path.join(EMOJI_DIR, "preview.html")).size / 1024).toFixed(0)} Ko)`,
);
