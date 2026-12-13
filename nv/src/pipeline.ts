/**
 * nv — pipeline : RÉ-EXPORTS DU VRAI SYSTÈME NOVABOX (décision owner 13/12 :
 * « reprendre TOUT novabox, zéro ré-écriture »). Aucune logique ici — chaque
 * fonction vient du bot WhatsApp Nebula, testée par ses propres tests
 * (tests/novabox*.test.ts, quickLanguageAndQuality, animeFallback…).
 *
 * Ce module n'existe que pour donner à nv un point d'import stable.
 */

import * as novabox from "../../src/bot/commands/novabox.js";

export {
  parseLeadingSourceFlag,
  searchAnime,
  fillVoiranimePlayers,
  voiranimeSelectableEpisodes,
  parseSeasons,
  parseEpisodes,
  enrichSamaSeasons,
  samaSiblingLanguageSubPath,
  samaSeasonPageLooksReal,
  splitMirrorsByLanguage,
  buildEpisodeFilename,
  estimateBatchNeedMB,
  wireSessionSeasons,
  isNakanimeVfLabel,
  type AnimeSession,
  type PolicySeason,
  type SamaLanguageProbe,
} from "../../src/bot/commands/novabox.js";

export {
  applyLanguagePolicy,
  languagesOf,
  samaSubPathLanguage,
  effectiveDefaultSource,
  type SourceSearchResult,
  type AnimeSourceId,
  type SeasonLanguage,
  type LanguagePolicyResult,
} from "../../src/bot/services/animeSources.js";

export { voiranimeEpisodes, voiranimeSeasonLanguages, lastVoiranimeEpisodesFailure } from "../../src/bot/services/voiranimeClient.js";

/**
 * 9.45 : détecte une fiche/entrée du catalogue va (voiranime) par son URL.
 * Pur — sert au bot nv à choisir le bon câblage (saisons, épisodes, comptage
 * de suivi) QUELLE QUE SOIT la porte d'entrée (recherche, historique,
 * favoris, bibliothèque). Couvre le domaine configuré (NEBULA_VOIRANIME_URL)
 * et les déménagements qui gardent la marque « voiranime ».
 */
export function isVoiranimeEntryUrl(url: string): boolean {
  try {
    const host = new URL(String(url)).hostname.toLowerCase();
    // Marque « voiranime », séparateurs indifférents (voiranime.homes,
    // voir-anime.to — anciennes entrées d'historique/favoris comprises).
    if (host.replace(/[-_.]/g, "").startsWith("voiranime")) return true;
    const raw = String(process.env.NEBULA_VOIRANIME_URL || "").trim();
    if (raw) {
      try {
        if (new URL(raw).hostname.toLowerCase() === host) return true;
      } catch {}
    }
    return false;
  } catch {
    return false;
  }
}

/** Glue minimaliste : nommage épisode nv (même format que novabox). */
export function nvEpisodeFilename(
  anime: string,
  lang: string,
  res: string,
  seasonNum: number | string,
  episode: number,
): string {
  const seasonTag =
    typeof seasonNum === "number"
      ? "S" + String(seasonNum).padStart(2, "0")
      : /^s/i.test(seasonNum)
        ? seasonNum.toUpperCase()
        : "S" + seasonNum;
  const formattedEpisode = "E" + String(episode).padStart(2, "0");
  return novabox.buildEpisodeFilename(anime, lang, res, seasonTag, formattedEpisode);
}
