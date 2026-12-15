#!/usr/bin/env node
/**
 * nv — conversion de la collection d'emojis custom (9.56).
 *
 * Rasterise chaque source SVG de nv/emoji/sources/ en WebP EXACTEMENT
 * 100×100 (format statique exigé par Telegram pour les emojis custom —
 * core.telegram.org/api/stickers), transparence préservée, sans déformation
 * (fit « contain » : letterbox transparent si le canevas source n'est pas
 * carré — jamais d'étirement).
 *
 * Prérequis (dev uniquement, JAMAIS ajouté au package.json du projet —
 * zéro dépendance au runtime) :
 *   npm install --no-save sharp
 *
 * Usage :
 *   node scripts/nv-emoji-convert.mjs            # lit nv/emoji/collection.json
 *   node scripts/nv-emoji-convert.mjs --check    # vérifie SANS réécrire
 *
 * Le manifeste fait foi : clé, fichier source, licence, provenance.
 * Assets emoji.gg / Twemoji / dessins propres : remplacer le SVG dans
 * sources/, mettre à jour collection.json, relancer — le pipeline est
 * indépendant de la source (promesse 9.55).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const EMOJI_DIR = path.join(ROOT, "nv", "emoji");
const MANIFEST = path.join(EMOJI_DIR, "collection.json");
const checkOnly = process.argv.includes("--check");

let sharp;
try {
  sharp = (await import("sharp")).default;
} catch {
  console.error(
    "[nv-emoji-convert] sharp introuvable — exécute d'abord : npm install --no-save sharp",
  );
  process.exit(1);
}

if (!fs.existsSync(MANIFEST)) {
  console.error(`[nv-emoji-convert] manifeste absent : ${MANIFEST}`);
  process.exit(1);
}
const manifest = JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
const entries = Array.isArray(manifest.entries) ? manifest.entries : [];
if (entries.length === 0) {
  console.error("[nv-emoji-convert] manifeste vide (aucune entrée)");
  process.exit(1);
}

fs.mkdirSync(path.join(EMOJI_DIR, "webp"), { recursive: true });
let ok = 0;
let fail = 0;
let skipped = 0;
let totalBytes = 0;
for (const e of entries) {
  const src = path.join(EMOJI_DIR, e.sourceFile);
  const dst = path.join(EMOJI_DIR, e.file);
  if (!fs.existsSync(src)) {
    console.warn(`  ✖ ${e.key} : source absente (${e.sourceFile})`);
    fail++;
    continue;
  }
  const buffer = fs.readFileSync(src);
  const meta = await sharp(buffer).metadata();
  // densité : rasterise le vectoriel assez grand (≥ 400 px) puis réduit —
  // net au lieu d'un upscale flou.
  const density = Math.max(400 / Math.max(meta.width ?? 32, meta.height ?? 32, 1), 12) * 72;
  const webp = await sharp(buffer, { density })
    .resize(100, 100, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .webp({ lossless: true })
    .toBuffer({ resolveWithObject: true });
  const info = webp.info;
  const problems = [];
  if (info.width !== 100 || info.height !== 100)
    problems.push(`${info.width}×${info.height} ≠ 100×100`);
  if (!info.hasAlpha) problems.push("alpha perdue");
  if (webp.data.length > 512 * 1024)
    problems.push(`${webp.data.length} o > 512 Ko (limite Telegram)`);
  if (problems.length > 0) {
    console.warn(`  ✖ ${e.key} : ${problems.join(", ")}`);
    fail++;
    continue;
  }
  if (!checkOnly) fs.writeFileSync(dst, webp.data);
  else if (!fs.existsSync(dst)) {
    console.warn(`  - ${e.key} : pas encore converti (webp absent)`);
    skipped++;
  }
  totalBytes += webp.data.length;
  ok++;
}
console.log(
  `[nv-emoji-convert] ${ok}/${entries.length} converti(s) ${checkOnly ? "(vérification" : "(écrits dans nv/emoji/webp"}${checkOnly ? ", " + skipped + " absent(s))" : ")"} — ${Math.round(totalBytes / 1024)} Ko au total`,
);
if (fail > 0) {
  console.error(`[nv-emoji-convert] ${fail} échec(s)`);
  process.exit(1);
}
