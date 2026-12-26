/**
 * Chosen-source anime catalogs (refonte 2026-09-21, owner decisions).
 *
 * Model: ONE catalog per query — the default (owner 8.96/9.18rrr: va, the
 * VF-first catalog, which also carries the VOSTFR pages since ooo/ppp) or
 * the explicit `as` flag (the other catalog, kept as an explicit
 * alternative). Search, seasons, episodes AND downloads all happen on that
 * catalog. There is NO cross-source fallback anymore: when the title (or
 * the requested language) is missing, the bot answers honestly and points
 * to the OTHER flag — the user switches himself (or the agent offers it).
 *
 * Language truth is STRUCTURAL (no external oracle):
 *  - "as" catalog: season sub-paths carry the language ("saison1/vf" vs
 *    "saison1/vostfr") — the panneauAnime listings include both branches.
 *  - "va" catalog: entry slugs carry it ("-vf" / "-vostfr" suffixes).
 *
 * Source names are PRIVATE (audit 8.42): they never appear in user-facing
 * messages — flags and neutral labels only. Console diagnostics may name
 * them (VPS-side logs).
 */

import { isExactAnimeMatch } from "../utils/quickAnimeParser.js";
import axios from "axios";
import fs from "fs";
import path from "path";
import { ensureSamaOrigin, isOfficialSamaHost, normalizeSamaOrigin, samaPrimaryOrigin } from "./samaOrigin.js";
import { completeVoiranimeFranchises, voiranimeSearch } from "./voiranimeClient.js";
import { jetanimesSearch } from "./jetanimesClient.js";
import { animeProxyOptions } from "./scrapingProxy.js";

export type AnimeSourceId = "as" | "va" | "jt";
export type SeasonLanguage = "VF" | "VOSTFR" | null;

/**
 * Default catalog when the user types no flag. Owner decision 06/12/2026 :
 * anime-sama (as) — VPS-fiable (recherche+saisons+lecteurs confirmés, pas de
 * mur Cloudflare), parseur episodes réparé (9.20 : page saison + epsJeton +
 * api/lien.php). Historique : 8.96 (18/10) avait fixé va après la mort du
 * voir-anime.to ; va reste le catalogue VF explicite (`.a va`) et le repli
 * du kill-switch. Note produit : as est VOSTFR-majoritaire — l écran par
 * défaut le dit honnêtement (note « aucune entrée VF »), la VF reste à un
 * `.a vf` via la bascule 8.95.
 */
export const DEFAULT_ANIME_SOURCE: AnimeSourceId = "as";

/** 9.43 : clé env du catalogue par défaut (owner : « as=anime-sama, va=voiranime »). */
export const DEFAULT_ANIME_SOURCE_ENV_KEY = "NEBULA_DEFAULT_ANIME_SOURCE";

/**
 * 9.43 (owner 13/12 : « on va juste pouvoir le set dans l'env ») : le
 * catalogue utilisé SANS drapeau (« as » = anime-sama, « va » = voiranime,
 * « jt » = jetanimes) devient réglable par env. Absent/vide → as (décision
 * owner 06/12, INCHANGÉE). Valeur invalide → as + warn (jamais de crash au
 * boot pour une coquille dans .env).
 */
function envDefaultAnimeSource(): AnimeSourceId {
  const raw = String(process.env[DEFAULT_ANIME_SOURCE_ENV_KEY] || "").trim().toLowerCase();
  if (raw === "as" || raw === "va" || raw === "jt") return raw;
  if (raw) console.warn(`[NOVABOX] ${DEFAULT_ANIME_SOURCE_ENV_KEY} invalide « ${raw} » — as utilisé (valeurs : as, va, jt)`);
  return DEFAULT_ANIME_SOURCE;
}

/**
 * 8.96 — effective default: the implicit default must NEVER crash when the
 * operator disabled the default catalog (kill-switch env) — it falls back to
 * the other catalog instead. 9.43 : s'applique AU choix env.
 */
export function effectiveDefaultSource(): AnimeSourceId {
  const chosen = envDefaultAnimeSource();
  if (chosen === "as" && process.env.NEBULA_SAMA_DISABLED === "1") return "va";
  if (chosen === "va" && process.env.NEBULA_VOIRANIME_DISABLED === "1") return "as";
  if (chosen === "jt" && process.env.NEBULA_JETANIMES_DISABLED === "1") return "as";
  return chosen;
}

/** Error code surfaced when the operator disabled the va catalog. */
export const VA_DISABLED_CODE = "NEBULA_VA_DISABLED";

/** Error code surfaced when the operator disabled the jt catalog (gggg). */
export const JT_DISABLED_CODE = "NEBULA_JT_DISABLED";

/** Error code surfaced when the operator disabled the as catalog (9.20). */
export const SAMA_DISABLED_CODE = "NEBULA_SAMA_DISABLED";

export interface SourceSearchResult {
  title: string;
  subtitle: string;
  url: string;
  /**
   * 9.37 (nv P2) : vignette LUE sur la page catalogue (as) — additive et
   * optionnelle : les consommateurs existants l'ignorent, le bot nv
   * l'affiche (inline sans AUCUNE requête supplémentaire).
   */
  posterUrl?: string;
  /** Structural language of the entry (va slugs — toujours renseignée :
   * slug nu = page VOSTFR, 9.18ooo) — null when the catalog does not
   * encode language at the entry level (as results). */
  language?: SeasonLanguage;
  /** va entries keep their slug (season resolution + tests). */
  slug?: string;
  isVf?: boolean;
}

/** Console-only label (owner diagnostics) — NEVER sent to users. */
export function sourceLogLabel(source: AnimeSourceId): string {
  return source === "va" ? "voir-anime" : source === "jt" ? "jetanimes" : "anime-sama";
}

/**
 * The next catalog to suggest (anonymized hints). 9.18gggg: three catalogs —
 * as/va keep their historical pair (pinned by tests and terrain), jt points
 * at va (the default catalog, the most useful guide for a jt user).
 */
export function otherFlagOf(source: AnimeSourceId): AnimeSourceId {
  if (source === "jt") return "va";
  return source === "as" ? "va" : "as";
}

/** 8.55 (moved here from novabox): normalize titles across keyboard layouts —
 * users type "Komyushō" (ō) while catalogs index the Hepburn romanization
 * "Komyushou". Macron vowels become their doubled Hepburn form and remaining
 * diacritics are stripped, so the WordPress substring search hits either way. */
export function foldTitleDiacritics(s: string): string {
  return s
    .replace(/[ōŌ]/g, "ou").replace(/[ūŪ]/g, "uu").replace(/[āĀ]/g, "aa")
    .replace(/[īĪ]/g, "ii").replace(/[ēĒ]/g, "ee")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

// ---------------------------------------------------------------------------
// Structural language detection
// ---------------------------------------------------------------------------

/** Language encoded in an "as" season sub-path ("saison1/vf", "film/vostfr"). */
export function samaSubPathLanguage(subPath: string): SeasonLanguage {
  const s = (subPath || "").toLowerCase();
  if (/(^|[-/_])vost(fr)?([-/_]|$)/.test(s)) return "VOSTFR";
  if (/(^|[-/_])vf([-/_]|$)/.test(s)) return "VF";
  return null;
}

/** Language encoded in a "va" entry slug ("...-vf", "...-vostfr"). */
export function voiranimeSlugLanguage(slugOrUrl: string): SeasonLanguage {
  const s = (slugOrUrl || "").toLowerCase().replace(/\/+$/, "");
  if (/(^|[-/_])vost(fr)?$/.test(s)) return "VOSTFR";
  if (/(^|[-/_])vf$/.test(s)) return "VF";
  return null;
}

export interface ClassifiedSeasons<T> {
  vf: T[];
  vostfr: T[];
  other: T[];
}

/** Splits season/entry items by their structural language field. */
export function classifyByLanguage<T extends { language?: SeasonLanguage }>(items: T[]): ClassifiedSeasons<T> {
  const vf: T[] = [];
  const vostfr: T[] = [];
  const other: T[] = [];
  for (const item of items || []) {
    if (item.language === "VF") vf.push(item);
    else if (item.language === "VOSTFR") vostfr.push(item);
    else other.push(item);
  }
  return { vf, vostfr, other };
}

/** Languages actually available in a season list (for switch hints). */
export function languagesOf<T extends { language?: SeasonLanguage }>(items: T[]): string[] {
  const { vf, vostfr, other } = classifyByLanguage(items);
  const langs: string[] = [];
  if (vf.length > 0) langs.push("VF");
  if (vostfr.length > 0 || other.length > 0) langs.push("VOSTFR");
  return langs;
}

// ---------------------------------------------------------------------------
// Language policy (owner decisions 2026-09-21 — strict, mono-source)
// ---------------------------------------------------------------------------

export type LanguagePolicyResult<T> =
  | {
      status: "ok";
      seasons: T[];
      language: "VF" | "VOSTFR";
      /** Header shown above the season list when the requested language
       * does not exist and another one is listed instead (display-only). */
      header?: string;
      /** Neutral hint pointing at the other catalog's flag. */
      guideHint?: string;
    }
  | { status: "missing"; message: string };

/**
 * VF requested (the default): VF seasons; if none exist the VOSTFR seasons
 * are LISTED, clearly labeled (display decision) with a hint toward the other
 * catalog. VOSTFR requested: VOSTFR seasons or an honest failure + guide to
 * the other flag. Never mixes languages silently.
 */
export function applyLanguagePolicy<T extends { language?: SeasonLanguage }>(
  items: T[],
  wantLang: "VF" | "VOSTFR",
  source: AnimeSourceId
): LanguagePolicyResult<T> {
  const { vf, vostfr, other } = classifyByLanguage(items);

  if (wantLang === "VOSTFR") {
    if (vostfr.length > 0) return { status: "ok", seasons: vostfr, language: "VOSTFR" };
    const hasVfNote = vf.length > 0
      ? "\n\n_ℹ️ Ce titre existe en VF sur ce catalogue._"
      : "";
    return {
      status: "missing",
      message:
        `❌ *Aucun VOSTFR pour ce titre sur ce catalogue.*\n\n` +
        `💡 *Essaie l'autre catalogue :* \`.a ${otherFlagOf(source)} <titre> vostfr\`` +
        hasVfNote,
    };
  }

  if (vf.length > 0) return { status: "ok", seasons: vf, language: "VF" };
  if (vostfr.length > 0) {
    return {
      status: "ok",
      seasons: vostfr,
      language: "VOSTFR",
      header: "ℹ️ *Aucune VF pour ce titre sur ce catalogue* — saisons VOSTFR disponibles :",
      guideHint: `_(Tu peux aussi essayer l'autre catalogue : \`.a ${otherFlagOf(source)} <titre>\`)_`,
    };
  }
  if (other.length > 0) {
    return {
      status: "ok",
      seasons: other,
      language: "VOSTFR",
      header: "ℹ️ *Ce catalogue ne précise pas la langue de ce titre* — saisons disponibles :",
    };
  }
  return {
    status: "missing",
    message: "❌ *Aucune saison trouvée pour cet anime sur ce catalogue.*",
  };
}

/**
 * 8.95 — candidat du fallback croisé : entrée en match EXACT avec la requête.
 * Pour "va" (les entrées de recherche SONT les saisons, langue structurelle),
 * l'entrée doit en plus porter la langue demandée. Pour "as", la langue se
 * vérifie ensuite via parseSeasons (réseau) — ici on ne fait que le match.
 * Retourne null sans candidat sûr : JAMAIS de titre approximatif.
 */
export function exactEntryForLanguage(
  query: string,
  results: SourceSearchResult[],
  wantLang: "VF" | "VOSTFR",
  source: AnimeSourceId
): SourceSearchResult | null {
  const match = isExactAnimeMatch(query, results);
  if (!match.isExact || match.exactMatchIndex == null || match.exactMatchIndex < 0) return null;
  const entry = results[match.exactMatchIndex];
  if (source === "va" && entry.language !== wantLang) return null;
  return entry;
}

// ---------------------------------------------------------------------------
// Anonymized user messages (no source names — audit 8.42)
// ---------------------------------------------------------------------------

/** Search came back empty on the chosen catalog. */
export function searchEmptyMessage(query: string, source: AnimeSourceId): string {
  // 9.3 — VOLONTAIREMENT sans la formulation « l'autre catalogue » : elle
  // déclenchait l'offre de bascule 8.94 alors qu'un échec de recherche
  // révèle presque toujours un problème de TITRE (titre français vs
  // international), pas de langue. Le rattrapage IA (titre international)
  // est la bonne sortie ; l'astuce catalogue reste affichée, rewordée.
  return (
    `❌ *Aucun résultat* pour "${query}" sur ce catalogue.\n\n` +
    `✍️ *Vérifie l'orthographe* — sépare bien les mots du titre (ex : « solo leveling »).\n\n` +
    `💡 *Le catalogue complet est plus large :* \`.a ${otherFlagOf(source)} <titre>\``
  );
}

/** Operator disabled the va catalog (NEBULA_VOIRANIME_DISABLED=1). */
export function vaDisabledMessage(): string {
  return "😕 *Ce catalogue est momentanément indisponible.*\n\n🔁 *Réessaie plus tard* — l'autre catalogue reste utilisable.";
}

/** Operator disabled the jt catalog (NEBULA_JETANIMES_DISABLED=1) — gggg. */
export function jtDisabledMessage(): string {
  return "😕 *Ce catalogue est momentanément indisponible.*\n\n🔁 *Réessaie plus tard* — les autres catalogues restent utilisables.";
}

// ---------------------------------------------------------------------------
// Search routing (mono-source, no fallback)
// ---------------------------------------------------------------------------

/**
 * 9.24 (terrain 08/12 19:18) : la recherche fetch.php a renvoyé ECONNABORTED
 * (timeout) ~90 s après une rafale de requêtes — et l'essai suivant est
 * passé. Une erreur réseau PASSAGÈRE mérite un unique nouvel essai plutôt
 * qu'un échec visible côté WhatsApp. STRICTEMENT réseau (ECONNABORTED,
 * ETIMEDOUT, ECONNRESET, ECONNREFUSED, message timeout) : JAMAIS un 403/503
 * — un site qui bloque ne doit pas être martelé (kill-switch, esprit 8.42).
 */
export function isTransientNetworkError(err: unknown): boolean {
  const e = err as { code?: string; message?: string; response?: unknown };
  const code = String(e?.code || "");
  if (["ECONNABORTED", "ETIMEDOUT", "ECONNRESET", "ECONNREFUSED"].includes(code)) return true;
  return /timeout/i.test(String(e?.message || "")) && !e?.response;
}

/** 9.24 — un essai + un unique retry (délai par défaut 1,5 s), sleep injectable. */
export async function withNetworkRetry<T>(
  fn: () => Promise<T>,
  opts: { attempts?: number; delayMs?: number; label?: string; sleep?: (ms: number) => Promise<void> } = {}
): Promise<T> {
  const attempts = Math.max(1, opts.attempts ?? 2);
  const delayMs = opts.delayMs ?? 1500;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (i === attempts - 1 || !isTransientNetworkError(err)) throw err;
      console.log(
        `[NOVABOX] ${opts.label ?? "requête"} : erreur réseau passagère (${(err as { code?: string; message?: string })?.code || (err as { message?: string })?.message}) — nouvel essai dans ${delayMs} ms`
      );
      await sleep(delayMs);
    }
  }
  throw lastErr; // inatteignable (attempts ≥ 1 → throw au dernier tour)
}

/**
 * 9.36 — fiche du catalogue lue sur la page /catalogue/ du site (source
 * RÉELLE : titre, type Anime/Scans/Film/Webtoon, langues par drapeaux,
 * vignette). Le titre vient du dernier élément textuel de la carte ; à
 * défaut il est dérivé du slug (toujours affichable, jamais inventé).
 */
export interface SamaCatalogEntry {
  title: string;
  url: string;
  subtitle: string;
  posterUrl?: string;
}

const TYPE_ONLY_RE = /^(?:\\s|Anime|Scans|Film|Webtoon|VF|VOSTFR|VASTFR|VCN|[·/\\-])+$/i;

function decodeSamaText(raw: string): string {
  return String(raw || "")
    .replace(/&amp;/g, "&")
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, d) => {
      try {
        return String.fromCharCode(parseInt(d, 10));
      } catch {
        return "";
      }
    })
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * 9.36 — PUR : extrait les fiches de la page catalogue. Ancres
 * /catalogue/<slug> sur un hôte anime-sama OFFICIEL uniquement (la
 * publicité et les sites frauduleux sont ignorés), dédoublonnées par
 * slug, ordre de la page conservé, cap 1000.
 */
export function parseSamaCatalog(html: string, pageUrl: string): SamaCatalogEntry[] {
  const entries: SamaCatalogEntry[] = [];
  const seen = new Set<string>();
  const aRe = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = aRe.exec(html)) !== null) {
    let u: URL;
    try {
      u = new URL(m[1], pageUrl);
    } catch {
      continue;
    }
    if (!isOfficialSamaHost(u.host)) continue;
    const sm = /^\/catalogue\/([a-z0-9-]+)\/?$/i.exec(u.pathname);
    if (!sm) continue;
    const slug = sm[1].toLowerCase();
    if (slug.length < 2 || seen.has(slug)) continue;
    const body = m[2] || "";

    // Vignette (réelle, lue sur la carte).
    let posterUrl: string | undefined;
    // Vignettes réelles : CDN « …/IMG@img/contenu/thumb/<slug>.webp » ou
    // chemin relatif /img/contenu/thumb/… — on épingle « thumb/ », point
    // commun des deux formes constatées sur la page.
    const poster = /(?:src|data-src)=["']([^"']*\/thumb\/[^"']+\.(?:webp|jpe?g|png))["']/i.exec(body);
    if (poster) {
      try {
        posterUrl = new URL(poster[1], pageUrl).toString();
      } catch {}
    }

    // Langues réelles de la fiche (drapeaux de la carte).
    const langs: string[] = [];
    if (/flag_jp\.(?:png|webp)/i.test(body)) langs.push("VOSTFR");
    if (/flag_fr\.(?:png|webp)/i.test(body)) langs.push("VF");
    if (/flag_en\.(?:png|webp)/i.test(body)) langs.push("VASTFR");
    if (/flag_cn\.(?:png|webp)/i.test(body)) langs.push("VCN");

    // Type (jetons réels de la carte).
    const text = decodeSamaText(body.replace(/<[^>]+>/g, " "));
    const type = [
      /\bAnime\b/.test(text) ? "Anime" : "",
      /\bScans\b/.test(text) ? "Scans" : "",
      /\bFilm\b/.test(text) ? "Film" : "",
      /\bWebtoon\b/.test(text) ? "Webtoon" : "",
    ]
      .filter(Boolean)
      .join("");

    // Titre : dernier élément textuel significatif de la carte (jamais un
    // pur jeton de type/langue) ; à défaut, dérivé du slug.
    const cands: string[] = [];
    const titleRe = /<(?:p|h3|h4|strong|b)[^>]*>([^<>\n]{1,140})<\/(?:p|h3|h4|strong|b)>/gi;
    let t: RegExpExecArray | null;
    while ((t = titleRe.exec(body)) !== null) {
      const c = decodeSamaText(t[1]);
      if (c.length >= 2 && !TYPE_ONLY_RE.test(c)) cands.push(c);
    }
    let title = cands.length > 0 ? cands[cands.length - 1] : "";
    if (!title) {
      const leftover = text.replace(/\b(?:Anime|Scans|Film|Webtoon)\b/g, " ").trim();
      if (leftover.length >= 2) title = leftover;
    }
    if (!title) {
      title = slug.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
    }

    seen.add(slug);
    entries.push({
      title,
      url: `${u.origin}/catalogue/${slug}/`,
      subtitle: [type, langs.join("/")].filter(Boolean).join(" · "),
      ...(posterUrl ? { posterUrl } : {}),
    });
    if (entries.length >= 1000) break;
  }
  return entries;
}

/** 9.36 — PUR : normalisation de recherche (accents, casse, ponctuation). */
function samaNorm(s: string): string {
  return String(s || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * 9.63h — PUR : distance d'édition bornée (Levenshtein, coupure dès que la
 * ligne dépasse la borne — mots courts, coût négligeable).
 */
function boundedEditDistance(a: string, b: string, cap: number): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > cap) return cap + 1;
  let prev: number[] = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur: number[] = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (cur[j] < rowMin) rowMin = cur[j];
    }
    if (rowMin > cap) return cap + 1;
    prev = cur;
  }
  return prev[b.length];
}

/** 9.63h — PUR : tolérance de frappe par longueur de mot (0 sous 4 lettres). */
function typoTolerance(word: string): number {
  const n = word.length;
  return n >= 7 ? 2 : n >= 4 ? 1 : 0;
}

/**
 * 9.36 — PUR : recherche locale dans le catalogue. Tous les mots de la
 * requête doivent être présents (titre ou slug) ; pertinence : égalité >
 * préfixe > mot entier > inclusion ; triAlpha en départage ; cap 20.
 *
 * 9.63h (terrain 31/08 : « kekkai sesen » et « kekai » → 0 résultat alors
 * que « Kekkai Sensen » EST au catalogue) : quand le strict ne trouve
 * RIEN, un second passage tolère la faute de frappe — chaque mot de la
 * requête doit correspondre à un mot du titre à 1-2 erreurs près (borné
 * par la longueur). Jamais de bruit sur une recherche qui marche : le
 * fuzzy ne sort que si le strict est vide. `onFuzzy` informe l'appelant
 * (log « recherche approximative ») sans casser la pureté.
 */
export function searchSamaCatalog(
  entries: SamaCatalogEntry[],
  query: string,
  opts?: { onFuzzy?: (count: number) => void }
): SourceSearchResult[] {
  const nq = samaNorm(query);
  if (!nq) return [];
  const words = nq.split(" ").filter(Boolean);
  const toResult = (e: SamaCatalogEntry): SourceSearchResult => ({
    title: e.title,
    subtitle: e.subtitle,
    url: e.url,
    language: null,
    ...(e.posterUrl ? { posterUrl: e.posterUrl } : {}),
  });
  const wordsOf = (e: SamaCatalogEntry): string[] => {
    const nt = samaNorm(e.title);
    const slug = /\/catalogue\/([a-z0-9-]+)/i.exec(e.url)?.[1] ?? "";
    const ns = samaNorm(slug.replace(/-/g, " "));
    return `${nt} ${ns}`.split(" ").filter(Boolean);
  };

  // Passe 1 (9.36, inchangée) : tous les mots présents en sous-chaîne.
  const scored: { r: SourceSearchResult; score: number }[] = [];
  for (const e of entries) {
    const hayWords = wordsOf(e);
    const nt = samaNorm(e.title);
    const hay = hayWords.join(" ");
    if (!words.every((w) => hay.includes(w))) continue;
    let score = 1;
    if (nt === nq) score = 4;
    else if (nt.startsWith(nq)) score = 3;
    else if (words.every((w) => new RegExp(`(?:^| )${w}`).test(nt))) score = 2;
    scored.push({ r: toResult(e), score });
  }
  scored.sort((a, b) => b.score - a.score || a.r.title.localeCompare(b.r.title));
  if (scored.length > 0) return scored.slice(0, 20).map((x) => x.r);

  // Passe 2 (9.63h) : tolérance de frappe, mot à mot.
  const fuzzy: { r: SourceSearchResult; score: number }[] = [];
  for (const e of entries) {
    const titleWords = wordsOf(e);
    if (titleWords.length === 0) continue;
    let simSum = 0;
    let ok = true;
    for (const w of words) {
      const tol = typoTolerance(w);
      if (tol === 0) {
        // mot court : sous-chaîne exacte d'un mot du titre, rien d'autre
        if (!titleWords.some((t) => t.includes(w))) {
          ok = false;
          break;
        }
        simSum += 1;
        continue;
      }
      let best = tol + 1;
      let bestLen = 1;
      for (const t of titleWords) {
        const d = boundedEditDistance(w, t, tol);
        if (d <= tol && d < best) {
          best = d;
          bestLen = Math.max(w.length, t.length);
        }
      }
      if (best > tol) {
        ok = false;
        break;
      }
      simSum += 1 - best / bestLen;
    }
    if (!ok) continue;
    fuzzy.push({ r: toResult(e), score: simSum / words.length });
  }
  fuzzy.sort((a, b) => b.score - a.score || a.r.title.localeCompare(b.r.title));
  const out = fuzzy.slice(0, 20).map((x) => x.r);
  if (out.length > 0) opts?.onFuzzy?.(out.length);
  return out;
}

/**
 * 9.39 — titre lisible dérivé du slug (même règle que le vivier trends du
 * bot nv ; le sitemap ne porte QUE les slugs — le vrai titre stylisé est
 * affiché par la fiche elle-même à l'ouverture).
 */
export function titleFromSlug(slug: string): string {
  return slug
    .split("-")
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

/**
 * 9.39 — PUR : TOUT le catalogue depuis le sitemap.xml du site (UNE
 * requête, zéro pagination). Terrain 13/12 : la page /catalogue/ est
 * PAGINÉE (≈ 46 fiches/page) — « Tokyo Revengers », « Naruto », « Soul
 * Eater » étaient introuvables (lettres N/S/T). Le sitemap liste toutes
 * les URLs : on ne garde que les RACINES de fiches officielles (les URLs
 * de saison/langue — saisonN, film, oav, vf, vostfr, va, vj… — sont
 * exclues par le filtre de chemin).
 */
export function parseSamaSitemap(xml: string, origin: string): SamaCatalogEntry[] {
  const entries: SamaCatalogEntry[] = [];
  const seen = new Set<string>();
  const base = String(origin || "").replace(/\/+$/, "");
  const locRe = /<loc>\s*([^<\s]+)\s*<\/loc>/gi;
  let m: RegExpExecArray | null;
  while ((m = locRe.exec(String(xml || ""))) !== null) {
    let u: URL;
    try {
      u = new URL(m[1], `${base}/`);
    } catch {
      continue;
    }
    if (!isOfficialSamaHost(u.host)) continue;
    const sm = /^\/catalogue\/([a-z0-9.-]+)\/?$/i.exec(u.pathname);
    if (!sm) continue;
    const slug = sm[1].toLowerCase().replace(/\.+$/, "");
    if (slug.length < 2 || seen.has(slug)) continue;
    seen.add(slug);
    entries.push({
      title: titleFromSlug(slug),
      url: `${u.origin}/catalogue/${slug}/`,
      subtitle: "",
    });
    if (entries.length >= 10_000) break;
  }
  return entries;
}

const SAMA_CATALOG_TTL_MS = 6 * 60 * 60_000;
let samaCatalogCache: { at: number; entries: SamaCatalogEntry[] } | null = null;
let samaCatalogInflight: Promise<SamaCatalogEntry[]> | null = null;

/**
 * 9.41 (audit terrain 13/12 20:42) : l'IP du VPS s'est fait bloquer en 403
 * par le site (vérifié vivant depuis une autre infra — sitemap identique).
 * L'index sitemap ne vivait qu'en MÉMOIRE : chaque redémarrage pendant un
 * bloc = recherche morte, et chaque frappe inline retentait le réseau
 * (martèlement). Trois correctifs, aucune invention :
 *  - l'index est PERSISTÉ sur disque (fiches réelles, jamais simulées) ;
 *  - refresh réseau échoue → l'index CONNU est servi (journalisé) ;
 *  - backoff 90 s après échec : une tentative max par fenêtre, jamais une
 *    par frappe inline (esprit 9.24 : un site qui bloque n'est pas martelé).
 */
const SAMA_CATALOG_FAIL_BACKOFF_MS = 90_000;
let samaCatalogDiskLoaded = false;
let samaCatalogFailedAt = 0;
let samaCatalogLastError: unknown = null;
let samaCatalogStaleLoggedAt = 0;

function samaCatalogStorePath(): string {
  return path.join(process.env.NEBULA_DATA_DIR || path.join(process.cwd(), "database"), "sama_catalog.json");
}

/** Re-valide toute fiche venue du disque (jamais de confiance aveugle). */
function sanitizeSamaCatalogDiskEntries(raw: any): SamaCatalogEntry[] | null {
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.entries)) return null;
  const out: SamaCatalogEntry[] = [];
  for (const e of raw.entries) {
    if (!e || typeof e !== "object") continue;
    let u: URL;
    try {
      u = new URL(String(e.url || ""));
    } catch {
      continue;
    }
    const sm = /^\/catalogue\/([a-z0-9.-]+)\/?$/i.exec(u.pathname);
    if (!sm || !isOfficialSamaHost(u.host)) continue;
    const slug = sm[1].toLowerCase();
    out.push({
      title: String(e.title || titleFromSlug(slug)).slice(0, 200),
      url: `${u.origin}/catalogue/${slug}/`,
      subtitle: ""
    });
    if (out.length >= 10_000) break;
  }
  return out.length > 0 ? out : null;
}

/** 9.41 : restaure l'index disque (une fois par process) si plus récent. */
function loadSamaCatalogDisk(): void {
  samaCatalogDiskLoaded = true;
  try {
    const parsed = JSON.parse(fs.readFileSync(samaCatalogStorePath(), "utf-8"));
    const entries = sanitizeSamaCatalogDiskEntries(parsed);
    if (entries && typeof parsed.at === "number" && Number.isFinite(parsed.at)) {
      if (!samaCatalogCache || samaCatalogCache.at < parsed.at) {
        samaCatalogCache = { at: parsed.at, entries };
        console.log(`[NOVABOX] anime-sama catalogue (disque) : ${entries.length} fiches restaurées`);
      }
    }
  } catch {
    // fichier absent (premier démarrage) ou illisible : cas normal, silencieux
  }
}

/** 9.41 : écriture atomique (tmp + rename, pattern animeChoices). */
function persistSamaCatalog(entries: SamaCatalogEntry[]): void {
  try {
    fs.mkdirSync(path.dirname(samaCatalogStorePath()), { recursive: true });
    const tmp = `${samaCatalogStorePath()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ at: Date.now(), entries }), "utf-8");
    fs.renameSync(tmp, samaCatalogStorePath());
  } catch (e) {
    console.warn(`[NOVABOX] catalogue : index non persisté (${e instanceof Error ? e.message : e})`);
  }
}

function markSamaCatalogRefreshFailure(err: unknown): void {
  samaCatalogFailedAt = Date.now();
  samaCatalogLastError = err;
}

/** Sert l'index connu (réel) quand le rafraîchissement échoue — log honnête, une fois par minute max. */
function serveSamaCatalogStale(reason: string, entries: SamaCatalogEntry[]): SamaCatalogEntry[] {
  if (Date.now() - samaCatalogStaleLoggedAt > 60_000) {
    samaCatalogStaleLoggedAt = Date.now();
    const ageH = samaCatalogCache ? ((Date.now() - samaCatalogCache.at) / 3_600_000).toFixed(1) : "?";
    console.warn(`[NOVABOX] anime-sama catalogue : index connu servi (${entries.length} fiches, âgé de ${ageH} h — ${reason})`);
  }
  return entries;
}

/**
 * 9.36 — catalogue en mémoire (page /catalogue/ réelle, TTL 6 h,
 * single-flight). Échec réseau/HTTP → dernières fiches connues sinon [] —
 * la cause est loggée honnêtement (jamais d'échec silencieux).
 */
async function getSamaCatalog(samaBase: string): Promise<SamaCatalogEntry[]> {
  if (samaCatalogCache && Date.now() - samaCatalogCache.at < SAMA_CATALOG_TTL_MS) {
    return samaCatalogCache.entries;
  }
  // 9.41 : l'index disque prolonge le cache mémoire au-delà des
  // redémarrages — une copie encore fraîche évite TOUTE requête réseau.
  if (!samaCatalogDiskLoaded) loadSamaCatalogDisk();
  if (samaCatalogCache && Date.now() - samaCatalogCache.at < SAMA_CATALOG_TTL_MS) {
    return samaCatalogCache.entries;
  }
  if (samaCatalogInflight) return samaCatalogInflight;
  samaCatalogInflight = (async () => {
    // 9.41 : backoff — après un échec, une seule tentative réseau par
    // fenêtre de 90 s (jamais une requête par frappe inline).
    if (Date.now() - samaCatalogFailedAt < SAMA_CATALOG_FAIL_BACKOFF_MS) {
      const known = samaCatalogCache?.entries ?? null;
      if (known) return serveSamaCatalogStale("rafraîchissement en pause après échec", known);
      if (samaCatalogLastError) throw samaCatalogLastError;
    }
    // 9.39 : SITEMAP d'abord — TOUT le catalogue en UNE requête (la page
    // /catalogue/ est paginée : ~46 fiches par page seulement).
    try {
      const res = await withNetworkRetry(
        () =>
          axios.get(`${samaBase}/sitemap.xml`, {
            headers: {
              "User-Agent":
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
            },
            timeout: 15_000,
            validateStatus: () => true,
            ...animeProxyOptions()
          }),
        { label: "lecture sitemap" }
      );
      if (res.status === 200) {
        const entries = parseSamaSitemap(String(res.data ?? ""), samaBase);
        if (entries.length > 0) {
          samaCatalogCache = { at: Date.now(), entries };
          samaCatalogFailedAt = 0;
          samaCatalogLastError = null;
          persistSamaCatalog(entries); // 9.41 : survit aux redémarrages
          console.log(`[NOVABOX] anime-sama catalogue (sitemap) : ${entries.length} fiches indexées`);
          return entries;
        }
        console.warn(`[NOVABOX] anime-sama sitemap : 200 mais ${entries.length} fiche(s) — structure changée ?`);
      }
    } catch (e: any) {
      console.warn(`[nv] sitemap indisponible : ${e?.code || e?.message || e} — repli page catalogue`);
      markSamaCatalogRefreshFailure(e); // 9.41 : backoff armé si le repli échoue aussi
    }
    // Repli : page /catalogue/ (partielle — 1re page) si le sitemap échoue.
    try {
      const res = await withNetworkRetry(
        () =>
          axios.get(`${samaBase}/catalogue/`, {
            headers: {
              "User-Agent":
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
            },
            timeout: 10000,
            validateStatus: () => true,
            ...animeProxyOptions()
          }),
        { label: "lecture catalogue" }
      );
      if (res.status !== 200) {
        console.warn(`[NOVABOX] anime-sama catalogue : HTTP ${res.status}`);
        markSamaCatalogRefreshFailure(
          Object.assign(new Error(`HTTP ${res.status} (catalogue)`), { response: { status: res.status } })
        );
        // Dernières fiches connues (réelles, 9.41 : mémoire OU disque) si la
        // source est momentanément muette ; sinon échec HONNÊTE (jamais de
        // [] déguisé en « aucun résultat » — contrat 8.69).
        if (samaCatalogCache) return serveSamaCatalogStale("échec réseau", samaCatalogCache.entries);
        throw samaCatalogLastError;
      }
      const html = String(res.data ?? "");
      const entries = parseSamaCatalog(html, `${samaBase}/catalogue/`);
      if (entries.length === 0) {
        console.warn(`[NOVABOX] anime-sama catalogue : 200 mais 0 fiche (${html.length} o) — structure changée ?`);
        markSamaCatalogRefreshFailure(new Error("catalogue illisible (structure changée ?)"));
        if (samaCatalogCache) return serveSamaCatalogStale("structure changée", samaCatalogCache.entries);
        throw samaCatalogLastError;
      }
      samaCatalogCache = { at: Date.now(), entries };
      samaCatalogFailedAt = 0;
      samaCatalogLastError = null;
      persistSamaCatalog(entries); // 9.41 : survit aux redémarrages
      console.log(`[NOVABOX] anime-sama catalogue : ${entries.length} fiches indexées`);
      return entries;
    } catch (e: any) {
      console.warn(`[NOVABOX] anime-sama catalogue indisponible : ${e?.code || e?.message || e}`);
      markSamaCatalogRefreshFailure(e);
      // 9.41 : l'index connu (mémoire ou disque) est servi plutôt que de
      // casser toute la recherche pour un refus temporaire du site.
      if (samaCatalogCache) return serveSamaCatalogStale("échec réseau", samaCatalogCache.entries);
      throw e;
    } finally {
      samaCatalogInflight = null;
    }
  })();
  return samaCatalogInflight;
}

/**
 * 9.39 — préchauffage : indexe le catalogue (sitemap) depuis le principal
 * puis le domaine résolu. Appelé au boot du bot nv (tâche de fond) : la
 * première recherche de l'utilisateur est déjà complète. Ne jette jamais.
 */
export async function warmSamaCatalog(): Promise<number> {
  const primary = samaPrimaryOrigin();
  const resolved = normalizeSamaOrigin(await ensureSamaOrigin());
  for (const base of [primary, ...(resolved && resolved !== primary ? [resolved] : [])]) {
    try {
      const entries = await getSamaCatalog(base);
      if (entries.length > 0) return entries.length;
    } catch {}
  }
  return 0;
}

async function searchAnimeSama(query: string): Promise<SourceSearchResult[]> {
  // 9.38 (terrain 13/12 : « catalogue : 200 mais 0 fiche (9659 o) » →
  // « Recherche impossible » alors que Trends marche) : le PRINCIPAL (.tv)
  // est demandé DIRECTEMENT EN PREMIER, comme les trends — le cache de
  // résolution pouvait encore porter un domaine coquille (200 sans aucun
  // lien catalogue). La résolution dynamique reste en SECOURS.
  const primary = samaPrimaryOrigin();
  const bases: string[] = [primary];
  const resolved = normalizeSamaOrigin(await ensureSamaOrigin());
  if (resolved && resolved !== primary) bases.push(resolved);
  let lastError: unknown = null;
  for (const samaBase of bases) {
    try {
      // 9.36 : l'endpoint historique de recherche (template-php/defaut/
      // fetch.php) est MORT sur le domaine principal (HTTP 500, vérifié) —
      // la recherche lit la page /catalogue/ RÉELLE et filtre localement.
      const entries = await getSamaCatalog(samaBase);
      if (entries.length > 0) {
        // 9.63h : variantes de requête (comme va/jt — article initial,
        // singulier/pluriel) PUIS tolérance de frappe intégrée au filtre :
        // « kekkai sesen » (un n) et « kekai » (un k) trouvaient
        // « Kekkai Sensen » avant ce rattrapage.
        const variants = searchQueryVariants(foldTitleDiacritics(query));
        for (let i = 0; i < variants.length; i++) {
          const results = searchSamaCatalog(entries, variants[i], {
            onFuzzy: (n) =>
              console.log(
                `[NOVABOX] recherche approximative « ${variants[i]} » : ${n} résultat(s) (tolérance de frappe)`
              ),
          });
          if (results.length) {
            if (i > 0) console.log(`[NOVABOX] recherche élargie « ${variants[i]} » : ${results.length} résultat(s)`);
            return results;
          }
        }
        return [];
      }
    } catch (e) {
      lastError = e; // essai suivant ; échec final → erreur honnête
    }
  }
  throw (lastError instanceof Error ? lastError : new Error("catalogue indisponible"));
}

/**
 * Search ONE catalog. No fallback: an empty result is the answer (the caller
 * shows the other-flag hint). va results are ordered VF-first because VF is
 * the default language, and carry their structural language for the policy.
 */
/** 9.18kkk — articles initiaux retirés dans les variantes de requête. */
const QUERY_LEADING_ARTICLE_RE = /^(?:the|le|la|les|l'|l’|un|une|des|a|an)\s+/i;
/** 9.18kkk — mots vides jamais fléchés (singulier/pluriel). */
const QUERY_NO_INFLECT = new Set([
  "the", "le", "la", "les", "l", "un", "une", "des", "a", "an", "of", "de", "du",
  "et", "and", "no", "not", "in", "en", "to", "au", "aux", "dans", "sur", "for",
]);

/**
 * 9.18kkk — variantes de requête pour une recherche anime (retour terrain
 * 18/10 : « the rampart of ice » → 0 résultat alors que le titre réel est
 * « The Ramparts of Ice » — un « s » de différence). Pure, dédupliquée,
 * bornée à 4 : la requête originale TOUJOURS en premier, puis sans
 * l'article initial, puis fléchis singulier/pluriel des mots significatifs
 * (≥ 4 lettres, hors mots vides ; les mots courts comme « ice » ne bougent
 * pas — sinon « zzz » génèrerait des variantes inutiles).
 */
export function searchQueryVariants(query: string): string[] {
  const q = String(query || "").trim().replace(/\s+/g, " ");
  if (!q) return [];
  const variants: string[] = [q];
  const push = (v: string) => {
    const t = v.trim().replace(/\s+/g, " ");
    if (t && !variants.includes(t)) variants.push(t);
  };
  const bare = q.replace(QUERY_LEADING_ARTICLE_RE, "").trim();
  if (bare) push(bare);
  // 9.18ppp : « Re:Zero » tapé « rezero » ne matche pas le titre (WordPress
  // cherche le mot entier, deux-points compris) — la variante scindée
  // « re zero » y parvient (« zero » matche « Re:Zero »). Ne s'applique
  // qu'aux mots simples « re… » d'au moins 6 lettres.
  if (/^re[a-z]{4,}$/i.test(q)) push(`re ${q.slice(2)}`);
  const words = (bare || q).split(" ");
  const inflectable = (w: string) => w.length >= 4 && !QUERY_NO_INFLECT.has(w.toLowerCase());
  push(words.map((w) => (inflectable(w) && /s$/i.test(w) && !/(?:ss|us|is)$/i.test(w) ? w.slice(0, -1) : w)).join(" "));
  push(words.map((w) => (inflectable(w) && !/s$/i.test(w) ? `${w}s` : w)).join(" "));
  return variants.slice(0, 4);
}

export async function searchAnimeBySource(
  query: string,
  source: AnimeSourceId
): Promise<SourceSearchResult[]> {
  if (source === "va") {
    if (process.env.NEBULA_VOIRANIME_DISABLED === "1") {
      throw new Error(VA_DISABLED_CODE);
    }
    // 9.18kkk — retry à variantes sur le MÊME catalogue (la décision 8.69
    // « pas de fallback catalogue » reste intacte) : une faute de frappe
    // proche (article, singulier/pluriel) ne doit plus donner 0 résultat.
    const vaVariants = searchQueryVariants(foldTitleDiacritics(query));
    let rawResults: Awaited<ReturnType<typeof voiranimeSearch>> = [];
    for (let i = 0; i < vaVariants.length; i++) {
      rawResults = await voiranimeSearch(vaVariants[i]);
      if (rawResults.length) {
        if (i > 0) console.log(`[NOVABOX] recherche élargie « ${vaVariants[i]} » : ${rawResults.length} résultat(s)`);
        break;
      }
    }
    // 9.18ppp (terrain 18/10 04:41) : la recherche du site rate des SAISONS
    // entières (« rezero » ne matche pas « Re:Zero » — les deux-points ; 2
    // saisons VF remontées sur 4). Compléter chaque franchise trouvée via
    // son titre de base : le titre matche le titre, deux-points compris.
    rawResults = await completeVoiranimeFranchises(rawResults);
    const results = rawResults;
    const withLang: SourceSearchResult[] = results.map((r) => {
      // DLE (12/2026) : la langue vient de la SONDE API faite pendant la
      // recherche (twins ~vostfr pour les fiches mixtes) — plus de
      // convention de slug (l ancien WordPress etait le seul a encoder
      // la langue dans le slug). Null = fiche au-dela de la borne de
      // sonde : visible, jamais perdue.
      const language: SeasonLanguage = r.language ?? (r.isVf ? "VF" : null);
      return {
        title: r.title,
        subtitle: language ?? "",
        url: r.url,
        slug: r.slug,
        language,
        isVf: r.isVf
      };
    });
    // VF-first ordering (VF is the default browsing language).
    return [
      ...withLang.filter((r) => r.language === "VF"),
      ...withLang.filter((r) => r.language !== "VF")
    ];
  }
  // 9.18gggg — catalogue jt (jetanimes) : DooPlay, deux domaines en cascade
  // côté client. La langue d'une entrée n'est PAS dans le slug : elle se
  // détermine au wiring des saisons (badges page série + sonde REST), donc
  // les résultats partent avec language null (comme as).
  if (source === "jt") {
    if (process.env.NEBULA_JETANIMES_DISABLED === "1") {
      throw new Error(JT_DISABLED_CODE);
    }
    const jtVariants = searchQueryVariants(foldTitleDiacritics(query));
    for (let i = 0; i < jtVariants.length; i++) {
      const raw = await jetanimesSearch(jtVariants[i]);
      if (raw.length) {
        if (i > 0) console.log(`[NOVABOX] recherche élargie « ${jtVariants[i]} » : ${raw.length} résultat(s)`);
        return raw.map((r) => ({
          title: r.title,
          subtitle: r.isFilm ? "Film" : "",
          url: r.url,
          slug: r.slug,
          language: null as SeasonLanguage
        }));
      }
    }
    return [];
  }
  // 9.18kkk — même retry à variantes pour le catalogue as.
  if (process.env.NEBULA_SAMA_DISABLED === "1") {
    throw new Error(SAMA_DISABLED_CODE);
  }
  const samaVariants = searchQueryVariants(query);
  for (let i = 0; i < samaVariants.length; i++) {
    const results = await searchAnimeSama(samaVariants[i]);
    if (results.length) {
      if (i > 0) console.log(`[NOVABOX] recherche élargie « ${samaVariants[i]} » : ${results.length} résultat(s)`);
      return results;
    }
  }
  return [];
}
