/**
 * ============================================================================
 *  anime-sama — audit de la chaîne du bot + structure vivante (12/2026)
 * ============================================================================
 *      npx tsx scripts/sama-check.ts "reincarnated as a sword" 2 vostfr
 *
 *  Teste le VRAI code du bot (source "as") : recherche fetch.php ->
 *  panneauAnime (saisons) -> episodes.js (parseur historique) -> lecteurs ->
 *  extraction. En parallèle, sonde la chaîne ACTUELLE du site (epsJeton +
 *  api/lien.php, verdicts B de la sonde 05/12) et DUMPE la structure autour
 *  des marqueurs — de quoi écrire le parseur si le bot est stale.
 *
 *  Respecte NEBULA_SAMA_ORIGIN (fige l'origine) et NEBULA_ANIME_PROXY.
 */

import fs from "fs";
import path from "path";
import axios from "axios";

const argv = process.argv.slice(2);
const positional: string[] = [];
for (const a of argv) {
  positional.push(a); // query, season, lang — pas de flags pour rester simple
}
const query = positional[0] || "reincarnated as a sword";
const seasonNum = parseInt(positional[1], 10) || 1;
const wantLang = (positional[2] || "").toLowerCase(); // "" | vf | vostfr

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
const trunc = (s: string, n = 100): string => (s && s.length > n ? s.slice(0, n) + "..." : s || "(empty)");
const hr = (t: string) => console.log(`\n===== [${t}] =====`);
const one = (s: string) => String(s || "").replace(/\s+/g, " ");

const verdicts: string[] = [];
const say = (v: string) => {
  verdicts.push(v);
  console.log(`VERDICT ${v}`);
};

async function main() {
  const { searchAnimeBySource, samaSubPathLanguage } = await import("../src/bot/services/animeSources.js");
  const { parseSeasons, parseEpisodes } = await import("../src/bot/commands/novabox.js");
  const { extractMultiHostStream, collectMirrorQualityTracks } = await import("../src/bot/services/animeStreamExtractor.js");
  const { samaOrigin } = await import("../src/bot/services/samaOrigin.js");
  const { samaSiblingLanguageSubPath, samaSeasonPageLooksReal } = await import("../src/bot/commands/novabox.js");
  const { animeProxyOptions } = await import("../src/bot/services/scrapingProxy.js");

  console.log(`sama check | query="${query}" s${seasonNum} lang=${wantLang || "(toutes)"}`);

  hr("1/5 RECHERCHE (bot : fetch.php + asn-search-result)");
  let results: Awaited<ReturnType<typeof searchAnimeBySource>> = [];
  try {
    results = await searchAnimeBySource(query, "as");
  } catch (e) {
    console.log(`[KO] exception : ${e instanceof Error ? e.message : e}`);
  }
  results.slice(0, 6).forEach((r, i) => console.log(`  ${i + 1}. ${trunc(r.title, 55)}  ${r.url}`));
  say(`search (bot) : ${results.length ? `OK (${results.length} résultat(s), origine ${samaOrigin()})` : "KO (0 résultat — fetch.php ou Cloudflare ?)"}`);
  if (!results.length) return finish();

  hr("2/5 SAISONS (bot : panneauAnime)");
  let seasons: Array<{ name: string; subPath: string; url: string }> = [];
  try {
    seasons = await parseSeasons(results[0].url);
  } catch (e) {
    console.log(`[KO] exception : ${e instanceof Error ? e.message : e}`);
  }
  seasons.forEach((s) => console.log(`  ${s.name.padEnd(28)} ${s.subPath}`));
  let vfCount = seasons.filter((s) => samaSubPathLanguage(s.subPath) === "VF").length;
  let vostfrCount = seasons.filter((s) => samaSubPathLanguage(s.subPath) === "VOSTFR").length;

  // 9.23 (terrain 08/12) : le panneauAnime peut OMETTRE une langue existante
  // (Tokyo Revengers — saison1/vf et saison4/vf vivantes mais absentes du
  // panneau) : on sonde les sous-chemins frères, comme wireSessionSeasons.
  const probedHits: string[] = [];
  for (const want of ["VF", "VOSTFR"] as const) {
    if (seasons.some((s) => samaSubPathLanguage(s.subPath) === want)) continue; // déjà listée
    for (const s of seasons.slice(0, 10)) {
      const sibling = samaSiblingLanguageSubPath(s.subPath, want);
      if (!sibling || seasons.some((x) => x.subPath === sibling)) continue;
      const url = `${results[0].url.replace(/\/?$/, "/")}${sibling}/`;
      process.stdout.write(`  [sonde ${want}] ${sibling} … `);
      let exists = false;
      try {
        const res = await axios.get(url, { headers: { "User-Agent": UA }, timeout: 8000, ...animeProxyOptions() });
        exists = res.status === 200 && samaSeasonPageLooksReal(String(res.data ?? ""));
      } catch {
        exists = false;
      }
      console.log(exists ? "EXISTS ✔" : "absent");
      if (exists) {
        probedHits.push(`${sibling} (${want})`);
        seasons.push({ name: `${s.name} (${want})`, subPath: sibling, url });
        if (want === "VF") vfCount++;
        else vostfrCount++;
      }
    }
  }
  if (probedHits.length) console.log(`  └─ hors panneau mais vivantes : ${probedHits.join(", ")}`);
  say(`saisons (bot) : ${seasons.length ? `OK (${seasons.length} entrées : ${vfCount} VF / ${vostfrCount} VOSTFR${probedHits.length ? ` — dont ${probedHits.length} sonde(s) hors panneau` : ""})` : "KO (0 saison — panneauAnime absent ?)"}`);
  if (!seasons.length) return finish();

  const target =
    seasons.find(
      (s) =>
        new RegExp(`saison\\s*${seasonNum}\\b`, "i").test(s.name) &&
        (!wantLang || samaSubPathLanguage(s.subPath) === wantLang.toUpperCase())
    ) ||
    seasons.find((s) => new RegExp(`saison\\s*${seasonNum}\\b`, "i").test(s.name)) ||
    seasons[0];
  console.log(`\ncible : ${target.name}  ${target.url}`);

  const mirrorUrlsSeen = new Set<string>();
  hr("3/5 EPISODES — voie du BOT (episodes.js, parseur historique)");
  const jsUrl = target.url + "episodes.js";
  let jsStatus = -1;
  let jsHead = "";
  try {
    const r = await axios.get(jsUrl, {
      headers: { "User-Agent": UA, Referer: target.url },
      timeout: 10000,
      validateStatus: () => true,
      ...animeProxyOptions()
    });
    jsStatus = r.status;
    jsHead = one(String(r.data || "")).slice(0, 220);
  } catch {}
  console.log(`  GET ${jsUrl}\n  HTTP ${jsStatus === -1 ? "ERR" : jsStatus}  ${jsHead ? `| ${jsHead}` : ""}`);
  let botLists: Record<number, string[]> = {};
  try {
    botLists = await parseEpisodes(jsUrl);
  } catch (e) {
    console.log(`  parseEpisodes exception : ${e instanceof Error ? e.message : e}`);
  }
  const listIds = Object.keys(botLists).map(Number);
  listIds.slice(0, 6).forEach((id) =>
    console.log(`  liste eps${id} : ${botLists[id].length} épisode(s) — 1er : ${trunc(botLists[id][0], 80)}`)
  );
  // 9.20 : le bot résout via la page saison (epsJeton + api/lien.php) ;
  // episodes.js 404 est le comportement attendu du nouveau site.
  const parserAlive = listIds.length > 0;
  say(
    `episodes (parseur bot 9.20) : ${parserAlive ? `OK (${listIds.length} liste(s) résolue(s)${jsStatus === 200 ? " via episodes.js vivant" : " via page saison + api/lien.php"})` : `KO (0 liste — page saison ET episodes.js muets)`}`
  );

  hr("4/5 EPISODES — voie du SITE (epsJeton + api/lien.php) + DUMP structure");
  let jeton: string | null = null;
  const lienIds: string[] = [];
  let seasonHtml = "";
  try {
    const r = await axios.get(target.url, {
      headers: { "User-Agent": UA, Referer: samaOrigin() + "/" },
      timeout: 10000,
      validateStatus: () => true,
      ...animeProxyOptions()
    });
    seasonHtml = String(r.data || "");
    console.log(`  GET ${target.url} → HTTP ${r.status}, ${(seasonHtml.length / 1024).toFixed(0)} Ko`);
    const jm = seasonHtml.match(/epsJeton\s*=\s*["']([^"']+)["']/);
    if (jm) jeton = jm[1];
    for (const m of seasonHtml.matchAll(/lien:(\d+)/g)) {
      if (!lienIds.includes(m[1])) lienIds.push(m[1]);
    }
  } catch (e) {
    console.log(`  [KO] exception : ${e instanceof Error ? e.message : e}`);
  }
  console.log(`  epsJeton : ${jeton ? `OK (${trunc(jeton, 24)})` : "ABSENT"}  |  ids lecteur (${lienIds.length}) : ${lienIds.slice(0, 8).join(", ")}${lienIds.length > 8 ? " …" : ""}`);
  say(
    `chaîne site (epsJeton) : ${jeton && lienIds.length ? `OK (jeton + ${lienIds.length} id(s) lecteur)` : "KO (jeton ou ids absents de la page saison)"}`
  );

  // DUMP : contexte autour des 3 premiers marqueurs lien: + autour d'epsJeton
  // (matière première pour écrire le parseur épisode↔lien si le bot est stale).
  if (seasonHtml) {
    console.log("\n  ── dump structure (pour le parseur) ──");
    const dumpAt = (label: string, idx: number, span: number) => {
      if (idx < 0) return;
      console.log(`  [${label}] …${one(seasonHtml.slice(Math.max(0, idx - span), idx + span))}…`);
    };
    if (jeton) dumpAt("epsJeton", seasonHtml.indexOf("epsJeton"), 700);
    let dumped = 0;
    for (const m of seasonHtml.matchAll(/lien:(\d+)/g)) {
      if (dumped >= 3) break;
      dumpAt(`lien:${m[1]}`, m.index ?? 0, 220);
      dumped++;
    }
    // Variables d'épisodes éventuelles (nouveau conteneur JS).
    for (const key of ["epsJeton", "stockLien", "episodesData", "listeps", "eps=[]", "eps ="]) {
      const i = seasonHtml.indexOf(key);
      if (i >= 0 && key !== "epsJeton") dumpAt(key, i, 300);
    }
  }

  hr("5/5 LECTEUR + EXTRACTION (bot)");
  let playerUrl: string | null = null;
  // Voie bot d'abord (si le parseur historique vit encore)…
  if (parserAlive && listIds.length) {
    playerUrl = botLists[listIds[0]][0] || null;
    if (playerUrl) console.log(`  lecteur (voie episodes.js, liste ${listIds[0]}) : ${trunc(playerUrl)}`);

    // 9.21 : qualités FUSIONNÉES de tous les miroirs de l'épisode 1 (ce que
    // l'écran de résolution du bot affichera désormais).
    const mirrorUrls = listIds
      .map((id) => botLists[id][0])
      .filter((u: string) => !!u && !mirrorUrlsSeen.has(u));
    if (mirrorUrls.length) {
      const scan = await collectMirrorQualityTracks(mirrorUrls, { refererHint: target.url });
      const perTrack = scan.tracks
        .map((t) => `${t.resolution}${t.headers?.Referer ? "" : ""} (${t.type === "direct_mp4" ? "mp4" : "hls"})`)
        .join(", ");
      console.log(`  └─ qualités multi-miroirs (${scan.hosts.join(" + ") || "aucun"}) : ${perTrack || "aucune étiquette"}`);
      say(`qualités multi-miroirs (9.21) : ${scan.tracks.map((t) => t.resolution).join(", ") || "aucune"}`);
    }
  }
  // …sinon/ensuite la voie vivante : api/lien.php.
  if (jeton && lienIds.length) {
    try {
      const r = await axios.get(`${samaOrigin()}/api/lien.php?j=${encodeURIComponent(jeton)}&l=${lienIds[0]}`, {
        headers: { "User-Agent": UA, Referer: target.url },
        timeout: 10000,
        validateStatus: () => true,
        ...animeProxyOptions()
      });
      const u = r.data && typeof r.data === "object" ? (r.data as { u?: string }).u : undefined;
      console.log(`  api/lien.php (l=${lienIds[0]}) → HTTP ${r.status}, u=${u ? trunc(u) : "ABSENT"}`);
      playerUrl = u || playerUrl;
    } catch (e) {
      console.log(`  api/lien.php KO : ${e instanceof Error ? e.message : e}`);
    }
  }
  if (playerUrl) {
    try {
      const ex = await extractMultiHostStream(playerUrl);
      if (ex && ex.url) {
        const tracks = (ex.availableTracks || []).map((t: any) => t.resolution).join(",") || "none-listed";
        console.log(`  EXTRACTION OK  host=${ex.hostName}  type=${ex.type}\n     ${trunc(ex.url, 110)}\n     tracks: ${tracks}`);
        say(`extraction (bot) : OK (${ex.hostName}, ${ex.type})`);
      } else {
        say("extraction (bot) : KO (aucune recette ne matche la page lecteur)");
      }
    } catch (e) {
      say(`extraction (bot) : KO (exception : ${e instanceof Error ? e.message : e})`);
    }
  } else {
    say("extraction (bot) : KO (aucune URL lecteur résolue)");
  }

  finish();
}

function finish() {
  hr("BILAN");
  for (const v of verdicts) console.log(`- ${v}`);
  const botParserStale = verdicts.some((v) => v.includes("episodes.js (parseur bot) : STALE"));
  if (botParserStale) {
    console.log("\n→ Le parseur episodes.js du bot est STALE : la voie vive est epsJeton + api/lien.php");
    console.log("  (coller la sortie complète — dump structure compris — pour que j'écrive le parseur).");
  }
}

main().catch((e) => {
  console.error("check crashed:", e);
  process.exit(1);
});
