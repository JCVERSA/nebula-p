/**
 * nv — directdl.ts : DEMANDE DIRECTE en texte libre (Fast Track 9.50).
 *
 * « Black Clover S1 EP106 480p » doit lancer le téléchargement SANS naviguer
 * Recherche → Animé → Langue → Saison → Épisode → Qualité.
 *
 * Parseur STRICT et PUR : aucun message anodin ne doit déclencher un
 * téléchargement. Un texte n'est une demande directe que s'il contient
 * EXPLICITEMENT un marqueur d'épisode (S1E106, 1x106, « ep 106 »,
 * « episode 106 », « épisode 106 ») ET un titre d'au moins deux lettres.
 *
 * Ce module ne touche ni au réseau, ni aux sessions : il ne fait que
 * reconnaître. La résolution (animé, saison, épisode, qualité) réutilise
 * les fonctions existantes du bot.
 */

export interface DirectRequest {
  /** Titre de l'animé, nettoyé (marqueurs retirés). Peut porter un drapeau « va »/« jt » en tête. */
  title: string;
  /** Saison demandée (1..99) — absente = non précisée. */
  season?: number;
  /** Épisode demandé (1..5000) — OBLIGATOIRE. */
  episode: number;
  /** Qualité demandée (« 480P »…) — absente = défaut configuré. */
  quality?: string;
  /** Langue demandée — absente = défaut configuré. */
  lang?: "VF" | "VOSTFR";
}

const EP_MAX = 5000;
const SEASON_MAX = 99;

/** Efface un span reconnu du texte (remplace par un espace). */
function cutSpan(text: string, span: string): string {
  const at = text.toLowerCase().indexOf(span.toLowerCase());
  if (at < 0) return text;
  return text.slice(0, at) + " " + text.slice(at + span.length);
}

/** Nettoie la trace : séquences/residus de séparateurs, espaces multiples. */
function cleanTitle(raw: string): string {
  return raw
    .replace(/[\s._,:;·|/-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Reconnaît une demande de téléchargement direct — ou null (message anodin :
 * la recherche normale prend le relais, rien ne change).
 */
export function parseDirectRequest(input: string): DirectRequest | null {
  let text = String(input || "")
    .replace(/\s+/g, " ")
    .trim();
  if (!text || text.startsWith("/")) return null; // les commandes restent des commandes

  // Langue : « VF » / « VOSTFR » en mot isolé (vostfr d'abord : « vf » y est inclus).
  let lang: "VF" | "VOSTFR" | undefined;
  const langVost = /\bVOSTFR\b|\bVOST\b/i.exec(text);
  const langVf = langVost ? null : /(?:^|[\s,(])VF(?:$|[\s,)!])/i.exec(text);
  if (langVost) {
    lang = "VOSTFR";
    text = cutSpan(text, langVost[0]);
  } else if (langVf) {
    lang = "VF";
    text = cutSpan(text, langVf[0]);
  }

  // Qualité : « 480p », « 720p », « 1080p », « 2160p » (indifférent à la casse).
  // 9.63f : « 720pl » / « 720p légère » / « 720p legere » → jeton interne
  // « 720PL » (recette légère : recompression x264 CRF, audio copié).
  let quality: string | undefined;
  // 9.63f : le suffixe « L » (720pl) est capté par la même expression ;
  // la forme longue « 720p légère » est reconnue après coup.
  const qual = /\b(2160|1080|720|480)\s?P(?:L)?\b/i.exec(text);
  if (qual) {
    const lightToken =
      qual[1] === "720" && (/L$/i.test(qual[0]) || /\b720\s?p\s+(?:l[ée]g[èe]re)\b/i.test(text));
    quality = lightToken ? "720PL" : `${qual[1]}P`;
    text = cutSpan(text, qual[0]);
    if (lightToken) text = text.replace(/\b(?:l[ée]g[èe]re)\b\s*/i, "");
  }

  // Saison + épisode. Trois notations, testées de la plus explicite à la
  // moins : S1E106 / S1 EP106 / saison 1 épisode 106 / 1x106 / « ep 106 ».
  let season: number | undefined;
  let episode: number | undefined;

  // Frontières EXPLICITES (^|non-alphanumérique) : \b ne se déclenche PAS
  // avant « é »/« É » (non-\w en JS sans /u) — « épisode 5 » doit marcher.
  const EDGE_L = "(?:^|[^A-Za-z0-9])";
  const EDGE_R = "(?=$|[^A-Za-z0-9])";
  const sE = new RegExp(
    String.raw`${EDGE_L}S\s?(\d{1,2})\s?[- ]?\s?(?:EP?|ÉP(?:ISODE)?|EPISODE)\s?(\d{1,4})${EDGE_R}`,
    "i",
  ).exec(text);
  const cross = sE ? null : /\b(\d{1,2})\s?[xX]\s?(\d{1,4})\b/.exec(text);
  const epWord = new RegExp(
    String.raw`${EDGE_L}(?:EP|ÉP(?:ISODE)?|EPISODE)\s?#?(\d{1,4})${EDGE_R}`,
    "i",
  ).exec(text);

  if (sE) {
    season = Number(sE[1]);
    episode = Number(sE[2]);
    text = cutSpan(text, sE[0]);
  } else if (cross) {
    season = Number(cross[1]);
    episode = Number(cross[2]);
    text = cutSpan(text, cross[0]);
  } else if (epWord) {
    episode = Number(epWord[1]);
    text = cutSpan(text, epWord[0]);
    // Saison explicite en mot : « saison 2 », « season 2 » (indépendante de
    // la position par rapport à l'épisode).
    const saisonWord = new RegExp(
      String.raw`${EDGE_L}(?:SAISON|SEASON)\s?#?(\d{1,2})${EDGE_R}`,
      "i",
    ).exec(text);
    if (saisonWord) {
      season = Number(saisonWord[1]);
      text = cutSpan(text, saisonWord[0]);
    } else {
      // « S2 » seul (S+chiffres collés) — notation standard.
      const sBare = /\bS(\d{1,2})\b/.exec(text);
      if (sBare) {
        season = Number(sBare[1]);
        text = cutSpan(text, sBare[0]);
      }
    }
  }

  if (!episode) return null; // pas de marqueur d'épisode → pas une demande directe
  if (episode < 1 || episode > EP_MAX) return null;
  if (season != null && (season < 1 || season > SEASON_MAX)) return null;

  const title = cleanTitle(text);
  // Strictesse : le titre doit exister (≥ 3 caractères, ≥ 2 LETTRES — pas
  // seulement des chiffres) sinon c'est du bruit, pas une demande.
  const letters = (title.match(/[A-Za-zÀ-ÿ]/g) || []).length;
  if (title.length < 3 || letters < 2) return null;
  // Un reste contenant encore un nombre isolé (ex. « naruto 5 ») n'est pas
  // traité ici : sans marqueur d'épisode il est déjà retourné null ci-dessus.

  return { title, season, episode, quality, lang };
}
