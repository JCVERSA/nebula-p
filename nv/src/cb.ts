/**
 * nv — callbacks Telegram : codec compact + grille d'épisodes.
 *
 * callback_data est limité à 64 octets : nos payloads sont minuscules
 * ("ep|12", "pg|2", "dl|12|480P"). Les états lourds (résultats, saisons,
 * listes de players) vivent dans la SESSION mémoire du bot, pas dans le
 * callback — le callback ne référence que des indices.
 */

export type NvCallback =
  | { scope: "res"; index: number } // choisir un anime (résultat i)
  | { scope: "lang"; lang: "VF" | "VOSTFR" } // choisir la langue
  | { scope: "sez"; index: number } // choisir une saison (index dans la liste filtrée)
  | { scope: "ep"; episode: number } // choisir un épisode (numéro 1-based)
  | { scope: "pg"; page: number } // pagination de la grille
  | { scope: "dl"; episode: number; quality: string } // lancer le téléchargement
  | { scope: "cancel" }; // annuler / retour accueil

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
    case "dl":
      return `d|${cb.episode}|${cb.quality}`;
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
    case "d":
      return parts.length === 3 && /^\d+$/.test(parts[1]) && parts[2] ? { scope: "dl", episode: Number(parts[1]), quality: parts[2] } : null;
    case "x":
      return { scope: "cancel" };
    default:
      return null;
  }
}

export const EPISODES_PER_PAGE = 30; // 6 rangées de 5 — lisible sur mobile
export const EPISODES_PER_ROW = 5;
export const MAX_RESULT_BUTTONS = 8;

/** Boutons « 1..30 » découpés en rangées de 5. */
export function episodeGridRows(total: number, page: number): string[][] {
  const start = page * EPISODES_PER_PAGE + 1;
  const end = Math.min(total, start + EPISODES_PER_PAGE - 1);
  const row: string[] = [];
  for (let ep = start; ep <= end; ep++) row.push(String(ep));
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
