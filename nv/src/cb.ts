/**
 * nv — callbacks Telegram : codec compact + grille d'épisodes.
 *
 * callback_data est limité à 64 octets : nos payloads sont minuscules
 * ("e|12", "g|2", "d|480P"). Les états lourds (résultats, saisons, listes de
 * players) vivent dans la SESSION mémoire du bot, pas dans le callback —
 * le callback ne référence que des indices.
 *
 * P2 (owner 13/12) : sélection multiple (batch), plage « 1-12 », purge,
 * menu principal, retours contextuels — plus d'actions, toujours ~4 octets.
 */

export type NvCallback =
  | { scope: "res"; index: number } // choisir un anime (résultat i)
  | { scope: "lang"; lang: "VF" | "VOSTFR" } // choisir la langue
  | { scope: "sez"; index: number } // choisir une saison (liste filtrée)
  | { scope: "ep"; episode: number } // TOGGLER l'épisode dans la sélection
  | { scope: "pg"; page: number } // pagination de la grille
  | { scope: "go" } // lancer la sélection → écran qualité
  | { scope: "all" } // tout sélectionner (page courante)
  | { scope: "rng" } // demander une plage (saisie texte « 1-12 »)
  | { scope: "clr" } // vider la sélection
  | { scope: "dl"; quality: string } // télécharger la sélection en qualité X
  | { scope: "back"; to: "res" | "lang" | "sez" | "grid" } // retour contextuel
  | { scope: "menu" } // menu principal
  | { scope: "status" } // état : file, liens, disque
  | { scope: "purge" } // purge → confirmation
  | { scope: "purge!" } // purge → GO
  | { scope: "cancel" }; // fermer l'écran

export function encodeCb(cb: NvCallback): string {
  switch (cb.scope) {
    case "res":
      return `r|${cb.index}`;
    case "lang":
      return `l|${cb.lang}`;
    case "sez":
      return `s|${cb.index}`;
    case "ep":
      return `e|${cb.episode}`;
    case "pg":
      return `g|${cb.page}`;
    case "go":
      return "o";
    case "all":
      return "a";
    case "rng":
      return "R";
    case "clr":
      return "c";
    case "dl":
      return `d|${cb.quality}`;
    case "back":
      return `b|${cb.to}`;
    case "menu":
      return "m";
    case "status":
      return "t";
    case "purge":
      return "p";
    case "purge!":
      return "P";
    case "cancel":
      return "x";
  }
}

export function decodeCb(data: string): NvCallback | null {
  const parts = String(data || "").split("|");
  switch (parts[0]) {
    case "r":
      return parts.length === 2 && /^\d+$/.test(parts[1]) ? { scope: "res", index: Number(parts[1]) } : null;
    case "l":
      return parts[1] === "VF" || parts[1] === "VOSTFR" ? { scope: "lang", lang: parts[1] } : null;
    case "s":
      return parts.length === 2 && /^\d+$/.test(parts[1]) ? { scope: "sez", index: Number(parts[1]) } : null;
    case "e":
      return parts.length === 2 && /^\d+$/.test(parts[1]) ? { scope: "ep", episode: Number(parts[1]) } : null;
    case "g":
      return parts.length === 2 && /^\d+$/.test(parts[1]) ? { scope: "pg", page: Number(parts[1]) } : null;
    case "o":
      return { scope: "go" };
    case "a":
      return { scope: "all" };
    case "R":
      return { scope: "rng" };
    case "c":
      return { scope: "clr" };
    case "d":
      return parts.length === 2 && parts[1] ? { scope: "dl", quality: parts[1] } : null;
    case "b":
      return parts[1] === "res" || parts[1] === "lang" || parts[1] === "sez" || parts[1] === "grid"
        ? { scope: "back", to: parts[1] }
        : null;
    case "m":
      return { scope: "menu" };
    case "t":
      return { scope: "status" };
    case "p":
      return { scope: "purge" };
    case "P":
      return { scope: "purge!" };
    case "x":
      return { scope: "cancel" };
    default:
      return null;
  }
}

export const EPISODES_PER_PAGE = 30; // 6 rangées de 5 — lisible sur mobile
export const EPISODES_PER_ROW = 5;
export const MAX_RESULT_BUTTONS = 8;

/**
 * Parse d'une plage d'épisodes saisie au clavier (batch) :
 * « 1-12 », « 1,3,5-8 », « 7 » → [1..12], [1,3,5,6,7,8], [7].
 * `total` borne tout (1..total). Retour vide = saisie incompréhensible.
 */
export function parseEpisodeRange(input: string, total: number): number[] {
  const out = new Set<number>();
  for (const chunk of String(input || "").split(/[,;\s]+/)) {
    if (!chunk) continue;
    const m = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(chunk);
    if (!m) return []; // caractère inattendu → refus franc, pas d'oubli silencieux
    const a = Number(m[1]);
    const b = m[2] ? Number(m[2]) : a;
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    if (hi < 1 || lo > total) continue;
    for (let ep = Math.max(1, lo); ep <= Math.min(total, hi); ep++) out.add(ep);
  }
  return Array.from(out).sort((x, y) => x - y);
}

/** Boutons « 1..30 » découpés en rangées de 5 ; épisode sélectionné → ✅. */
export function episodeGridRows(total: number, page: number, selected?: ReadonlySet<number>): string[][] {
  const sel = selected ?? new Set<number>();
  const start = page * EPISODES_PER_PAGE + 1;
  const end = Math.min(total, start + EPISODES_PER_PAGE - 1);
  const row: string[] = [];
  for (let ep = start; ep <= end; ep++) row.push(sel.has(ep) ? `✅${ep}` : String(ep));
  const rows: string[][] = [];
  for (let i = 0; i < row.length; i += EPISODES_PER_ROW) {
    rows.push(row.slice(i, i + EPISODES_PER_ROW));
  }
  return rows;
}

export function pageCountFor(total: number): number {
  return Math.max(1, Math.ceil(total / EPISODES_PER_PAGE));
}

/** Rangée de navigation pagination : ⏪ page-1 · 2/5 · ⏩ page+1. */
export function paginationRow(total: number, page: number): { label: string; page: number }[] {
  const pages = pageCountFor(total);
  if (pages <= 1) return [];
  const buttons: { label: string; page: number }[] = [];
  if (page > 0) buttons.push({ label: "⏪", page: page - 1 });
  buttons.push({ label: `${page + 1}/${pages}`, page: -1 }); // -1 = inactif (pas de callback)
  if (page < pages - 1) buttons.push({ label: "⏩", page: page + 1 });
  return buttons;
}
