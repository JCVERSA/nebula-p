/**
 * nv — ui.ts : système de design « Premium Dark » (refonte 9.25, owner).
 *
 * Telegram n'a ni fond ni couleur de texte : l'identité sombre premium se
 * construit avec ce que l'interface accepte réellement —
 *   - un wordmark constant et sobre (◆ nv) en tête de chaque écran ;
 *   - des accents violets 🟣 / bleus 🔵 réservés aux ACTIONS et aux infos
 *     fortes (jamais en décoration gratuite) ;
 *   - des barres de progression fines (▰▰▰▱▱) ;
 *   - des messages COURTS et professionnels, hiérarchie nette, mobile-first ;
 *   - un seul écran vivant par parcours (tout se passe par ÉDITION de
 *     message, pas par empilement de nouveaux messages).
 *
 * Fonctions PURES uniquement (testables sans réseau ni Telegram).
 */

/** Wordmark — tête de tous les écrans. Sobre, identique partout. */
export const NV_MARK = "◆ <b>nv</b>";

/** Séparateur fin de section (une seule par écran, maximum). */
export const NV_RULE = "▬▬▬▬▬▬▬▬▬▬";

/** Échappement HTML des données du site (titres, noms de saison…). */
export function esc(text: string): string {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** Troncature sûre (avant échappement) avec ellipse. */
export function cut(text: string, max: number): string {
  const s = String(text ?? "");
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** Barre de progression fine — Premium Dark : blocs pleins/creux. */
export function bar(pct: number, width = 10): string {
  const p = Math.max(0, Math.min(100, Math.round(pct)));
  const filled = Math.round((p / 100) * width);
  return "▰".repeat(filled) + "▱".repeat(width - filled);
}

/**
 * 9.52 : horodatage « jj/mm HH:mm » dans le fuseau IANA demandé
 * (NV_WATCH_TZ, ex. Africa/Douala). Vide/invalide/absent → heure du serveur
 * — JAMAIS d'exception (un fuseau mal tapé ne doit pas casser une notif).
 * Pure et testée.
 */
export function watchStamp(ts: number, timeZone?: string): string {
  const date = new Date(ts);
  const tz = String(timeZone || "").trim();
  for (const candidate of tz ? [tz, undefined] : [undefined]) {
    try {
      const fmt = new Intl.DateTimeFormat("fr-FR", {
        day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit",
        ...(candidate ? { timeZone: candidate } : {}),
      });
      return fmt.format(date);
    } catch {
      // fuseau inconnu d'Intl → essai suivant (repli heure serveur)
    }
  }
  return `${String(date.getDate()).padStart(2, "0")}/${String(date.getMonth() + 1).padStart(2, "0")} ${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** Tag épisode homogène : E01, E12… */
export function epTag(n: number): string {
  return `E${String(n).padStart(2, "0")}`;
}

/**
 * Pastille de qualité — l'accent VISUEL du parcours :
 * 🟣 violet = Full HD (le « premium »), 🔵 bleu = HD, ⚡ = voies rapides
 * (480P/360P), ◆ pour le reste. Un seul pictogramme par bouton.
 */
export function qualityDot(label: string): string {
  switch (String(label || "").toUpperCase()) {
    case "1080P":
    case "2160P":
      return "🟣";
    case "720P":
      return "🔵";
    case "480P":
    case "360P":
      return "⚡";
    default:
      return "◆";
  }
}

/** Taille lisible : « 245 Mo » / « 1,2 Go ». */
export function fmtMB(mb: number): string {
  const v = Math.round(mb);
  if (v >= 1024) return `${(v / 1024).toFixed(1).replace(".", ",")} Go`;
  return `${v} Mo`;
}

/** Ligne clé·valeur alignée, compacte : `🔑 valeur`. */
export function kv(key: string, value: string): string {
  return `${key} ${value}`;
}

/** Drapeau langue — l'existant, factorisé. */
export function langFlag(lang: string | undefined): string {
  return String(lang).toUpperCase() === "VF" ? "🇫🇷 VF" : "🇯🇵 VOSTFR";
}

/** Liste d'épisodes compacte : « E01–E05 · E07 · E12 » (plages fusionnées). */
export function episodeList(numbers: number[], max = 24): string {
  const sorted = [...numbers].sort((a, b) => a - b);
  const parts: string[] = [];
  let start = 0;
  for (let i = 1; i <= sorted.length; i++) {
    if (i === sorted.length || sorted[i] !== sorted[i - 1] + 1) {
      const a = sorted[start];
      const b = sorted[i - 1];
      parts.push(a === b ? epTag(a) : `${epTag(a)}–${epTag(b)}`);
      start = i;
    }
  }
  if (parts.length > max) return `${parts.slice(0, max).join(" · ")} …`;
  return parts.join(" · ");
}

/** Tranche de page courante : « Épisodes 1–30 · page 1/2 ». */
export function pageSlice(total: number, page: number, perPage = 30): string {
  const start = page * perPage + 1;
  const end = Math.min(total, start + perPage - 1);
  const pages = Math.max(1, Math.ceil(total / perPage));
  return `Épisodes ${start}–${end} · page ${page + 1}/${pages}`;
}
