/**
 * 9.20 — anime-sama : épisodes depuis la PAGE DE SAISON (terrain 06/12/2026).
 *
 * episodes.js est MORT (404 VPS confirmé). La page saison porte désormais
 * tout :
 *   <script data-source="bdd">var eps1 = ["lien:35247", …]; var eps2 = […]</script>
 *   var epsJeton = "842.1796641200.9140d05a…";
 * Chaque « lien:NNN » se résout en URL lecteur via :
 *   GET {origine}/api/lien.php?j={jeton}&l={NNN} → {"u": "https://…/embed-….html"}
 *
 * Le jeton est horodaté (préfixe epoch) : la page et les résolutions doivent
 * se faire DANS LA MÊME PASSE.
 *
 * Format INVARIANT par rapport à l'ancien episodes.js : une liste par
 * hébergeur (eps1 = ansembed sur le terrain, épisode N = index N-1), donc le
 * reste du bot (session.episodes, mirrors, indexation) ne change pas.
 */

import axios from "axios";
import { animeProxyOptions } from "./scrapingProxy.js";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const API_TIMEOUT_MS = 8000;
/** Politesse : résolutions api/lien.php en parallèle bornée. */
const RESOLVE_CONCURRENCY = 8;

export interface SamaEpisodeRefs {
  /** Jeton horodaté de la page (var epsJeton). */
  jeton: string;
  /** listId -> entrées (« lien:NNN » ; les URLs directes sont tolérées). */
  lists: Record<number, string[]>;
}

const EPS_LIST_RE = /(?:var|\/\/var|\/\/\/var)\s+eps(\d+)\s*=\s*\[([^\]]*)\]\s*;/gi;
const JETON_RE = /var\s+epsJeton\s*=\s*["']([^"']+)["']/;
const ENTRY_RE = /'([^']+)'|"([^"]+)"/g;

/**
 * Pur : HTML de page saison -> { jeton, listes de refs }. Null si la page est
 * muette (pas de jeton, ou listes sans refs « lien: » — p. ex. l ancien
 * contenu episodes.js, qui part alors au repli historique).
 */
export function parseSamaSeasonRefs(html: string): SamaEpisodeRefs | null {
  const src = String(html || "");
  const jeton = (src.match(JETON_RE) || [])[1];
  const lists: Record<number, string[]> = {};
  let sawRef = false;
  EPS_LIST_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = EPS_LIST_RE.exec(src)) !== null) {
    const listId = parseInt(m[1], 10);
    if (!Number.isFinite(listId)) continue;
    const entries: string[] = [];
    ENTRY_RE.lastIndex = 0;
    let e: RegExpExecArray | null;
    while ((e = ENTRY_RE.exec(m[2])) !== null) {
      const v = e[1] || e[2];
      if (!v) continue;
      if (v.startsWith("lien:")) {
        sawRef = true;
        entries.push(v);
      } else if (/^https?:\/\//i.test(v)) {
        entries.push(v); // tolérance : entrée URL directe, résolue d office
      }
    }
    if (entries.length) lists[listId] = entries;
  }
  if (!jeton || !sawRef || !Object.keys(lists).length) return null;
  return { jeton, lists };
}

/** Extrait l id numérique d une entrée « lien:NNN » (sinon null). */
function lienId(entry: string): string | null {
  const m = /^lien:(\d+)$/.exec(entry || "");
  return m ? m[1] : null;
}

/** Résout UN « lien:NNN » en URL lecteur (null = échec honnête). */
async function resolveOne(
  origin: string,
  jeton: string,
  id: string,
  referer: string
): Promise<string | null> {
  const url = `${origin}/api/lien.php?j=${encodeURIComponent(jeton)}&l=${encodeURIComponent(id)}`;
  try {
    const res = await axios.get(url, {
      headers: { "User-Agent": UA, Referer: referer, Accept: "application/json, text/plain, */*" },
      timeout: API_TIMEOUT_MS,
      validateStatus: (st) => st === 200,
      ...animeProxyOptions()
    });
    const data = res.data;
    let u: unknown;
    if (data && typeof data === "object") u = (data as { u?: unknown }).u;
    else if (typeof data === "string") {
      try {
        u = (JSON.parse(data) as { u?: unknown }).u;
      } catch {
        u = undefined;
      }
    }
    return typeof u === "string" && /^https?:\/\//i.test(u) ? u : null;
  } catch {
    return null;
  }
}

/**
 * Résout toutes les refs « lien:NNN » via api/lien.php. Les URLs directes
 * passent telles quelles. Règle « ne jamais perdre un épisode » : les refs
 * en échec ont UNE seconde passe séquentielle avant d être abandonnées (et
 * l épisode reste couvert par les autres listes d hébergeurs).
 */
export async function resolveSamaLienRefs(
  seasonUrl: string,
  refs: SamaEpisodeRefs
): Promise<Record<number, string[]>> {
  let origin: string;
  try {
    origin = new URL(seasonUrl).origin;
  } catch {
    return {};
  }
  const ids = Array.from(
    new Set(Object.values(refs.lists).flat().map(lienId).filter((x): x is string => !!x))
  );
  const resolved = new Map<string, string | null>();

  for (let i = 0; i < ids.length; i += RESOLVE_CONCURRENCY) {
    const chunk = ids.slice(i, i + RESOLVE_CONCURRENCY);
    await Promise.all(
      chunk.map(async (id) => {
        resolved.set(id, await resolveOne(origin, refs.jeton, id, seasonUrl));
      })
    );
  }
  // Seconde passe sur les échecs (une seule, séquentielle).
  const failed = ids.filter((id) => !resolved.get(id));
  for (const id of failed) {
    resolved.set(id, await resolveOne(origin, refs.jeton, id, seasonUrl));
  }

  const out: Record<number, string[]> = {};
  let resolvedCount = 0;
  let refCount = 0;
  for (const [listIdStr, entries] of Object.entries(refs.lists)) {
    const urls: string[] = [];
    for (const entry of entries) {
      const id = lienId(entry);
      if (!id) {
        urls.push(entry); // URL directe
        continue;
      }
      refCount++;
      const u = resolved.get(id);
      if (u) {
        urls.push(u);
        resolvedCount++;
      }
    }
    if (urls.length) out[parseInt(listIdStr, 10)] = urls;
  }
  if (refCount) {
    console.log(
      `[NOVABOX] sama episodes (page saison) : ${Object.keys(out).length} liste(s), ` +
        `${resolvedCount}/${refCount} lien(s) résolu(s) via api/lien.php` +
        (resolvedCount < refCount ? ` — ${refCount - resolvedCount} abandonné(s)` : "")
    );
  }
  return out;
}
