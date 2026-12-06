/**
 * ============================================================================
 *  Miroirs voiranime (lplaygo / vidzy) — test depuis le VPS (12/2026)
 * ============================================================================
 *      npx tsx scripts/lplaygo-check.ts "black clover" 2 1 [--lang vf|vostfr] [--dl]
 *
 *  Chaîne COMPLETE du bot : recherche AJAX -> saison -> API episodes -> TOUS
 *  les miroirs d'un épisode -> statut HTTP + extraction de flux (+ test de
 *  téléchargement réel avec --dl, miroir ISOLÉ pour ne rien masquer).
 *
 *  Lecture des résultats : vidzy = témoin (200 confirmé 12/2026), lplaygo =
 *  cible (domaine ACTUEL du lecteur luluvid — luluvdo.com est mort). Le
 *  respecte NEBULA_ANIME_PROXY et NEBULA_VOIRANIME_URL.
 */

import fs from "fs";
import path from "path";
import os from "os";
import axios from "axios";

const argv = process.argv.slice(2);
const positional: string[] = [];
let lang: string | null = null;
let doDownload = false;
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--dl") doDownload = true;
  else if (a === "--lang" && argv[i + 1]) lang = argv[i + 1];
  else positional.push(a);
}
const query = positional[0];
const seasonNum = parseInt(positional[1], 10) || 1;
const epNum = parseInt(positional[2], 10) || 1;
if (!query) {
  console.error('usage: npx tsx scripts/lplaygo-check.ts "<query>" [season] [episode] [--lang vf|vostfr] [--dl]');
  process.exit(2);
}

// .env éventuel (même contrat que les autres probes).
try {
  const envPath = path.join(process.cwd(), ".env");
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, "utf8").split("\n")) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
      if (m && process.env[m[1]] === undefined)
        process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  }
} catch {}

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const ORIGIN = process.env.NEBULA_VOIRANIME_URL || "https://voiranime.homes";
const trunc = (s: string, n = 100): string => (s && s.length > n ? s.slice(0, n) + "..." : s || "(empty)");
const hr = (t: string) => console.log(`\n===== [${t}] =====`);

async function main() {
  const { voiranimeSearch, voiranimeEpisodes, voiranimeEpisodeMirrors, resolveVoiranimeSeason } =
    await import("../src/bot/services/voiranimeClient.js");
  const { extractMultiHostStream, hostPriority, downloadWithAllMirrorsFallback } =
    await import("../src/bot/services/animeStreamExtractor.js");
  const { animeProxyOptions } = await import("../src/bot/services/scrapingProxy.js");

  console.log(`lplaygo check | origin=${ORIGIN} query="${query}" s${seasonNum} ep${epNum} lang=${lang || "(auto)"}${doDownload ? " --dl" : ""}`);

  hr("1/3 SAISON");
  const entries = await voiranimeSearch(query);
  if (!entries.length) {
    console.log("[KO] 0 résultat (site bloqué ? mauvais domaine ?)");
    process.exit(1);
  }
  entries.slice(0, 8).forEach((r, i) => console.log(`  ${i + 1}. ${r.language === "VF" ? "[VF]   " : r.language === "VOSTFR" ? "[VOSTFR]" : "[?lang] "}${trunc(r.title, 60)}`));
  const season = resolveVoiranimeSeason(entries, seasonNum);
  if (!season) {
    console.log(`[KO] aucune entrée ne matche s${seasonNum}`);
    process.exit(1);
  }
  console.log(`s${seasonNum} -> ${season.title}  ${season.url}`);

  hr("2/3 EPISODE + MIROIRS");
  const eps = (await voiranimeEpisodes(season.url, lang)).filter((e) => e.n > 0);
  if (!eps.length) {
    console.log("[KO] 0 épisode numéroté (API muette ?)");
    process.exit(1);
  }
  console.log(`${eps.length} épisode(s) (dernier : ${eps[eps.length - 1].n})`);
  const ep = eps[epNum - 1] || eps[eps.length - 1];
  console.log(`ep${ep.n} -> ${trunc(ep.url)}`);
  const mirrors = await voiranimeEpisodeMirrors(ep.url);
  if (!mirrors.length) {
    console.log("[KO] aucun miroir sur cet épisode");
    process.exit(1);
  }

  hr("3/3 PAR MIROIR : statut HTTP + extraction");
  let lplaygoOk = false;
  let anyOk = false;
  for (const m of mirrors) {
    let host = "(no-host)";
    try { host = new URL(m).hostname; } catch {}
    let status = -1;
    try {
      const res = await axios.get(m, {
        headers: { "User-Agent": UA, Referer: `${ORIGIN}/`, Accept: "*/*" },
        timeout: 12000,
        validateStatus: () => true,
        ...animeProxyOptions()
      });
      status = res.status;
    } catch {}
    let line = `  ${host.padEnd(24)} HTTP=${status === -1 ? "ERR" : status}  priority=${hostPriority(m)}`;
    try {
      const ex = await extractMultiHostStream(m);
      if (ex && ex.url) {
        line += `  EXTRACTION=OK  type=${ex.type}  ${trunc(ex.url, 70)}`;
        anyOk = true;
        if (/lplaygo/i.test(host)) lplaygoOk = true;
      } else {
        line += "  EXTRACTION=KO (aucune recette)";
      }
    } catch {
      line += "  EXTRACTION=KO (exception)";
    }
    console.log(line);

    if (doDownload && /lplaygo/i.test(host)) {
      const out = path.join(os.tmpdir(), `lplaygo_check_${Date.now()}.mp4`);
      const t1 = Date.now();
      // Miroir ISOLÉ : si lplaygo échoue, rien d'autre ne peut masquer.
      const r = await downloadWithAllMirrorsFallback([m], "480P", out, 120000);
      const size = fs.existsSync(out) ? fs.statSync(out).size : 0;
      if (r.success && size > 1000) {
        console.log(`  └─ [DL] ${(size / 1048576).toFixed(2)} Mo en ${((Date.now() - t1) / 1000).toFixed(1)}s -> ${out}`);
      } else {
        console.log(`  └─ [DL] ÉCHEC (success=${r.success} size=${size})`);
      }
    }
  }

  hr("VERDICT");
  const hasLplaygo = mirrors.some((m) => /lplaygo/i.test(m));
  console.log(`VERDICT lplaygo présent : ${hasLplaygo ? "OUI" : "NON (aucun miroir lplaygo sur cet épisode — essayer un autre épisode/saison)"}`);
  if (hasLplaygo) console.log(`VERDICT lplaygo extraction : ${lplaygoOk ? "OK" : "KO (voir EXTRACTION ci-dessus)"}`);
  console.log(`VERDICT extraction globale : ${anyOk ? "OK (au moins un miroir exploitable)" : "KO"}`);
  process.exitCode = anyOk ? 0 : 1;
}

main().catch((e) => {
  console.error("check crashed:", e);
  process.exit(1);
});
