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
  // 9.53 (multi-utilisateurs) : purge GLOBALE — OWNER uniquement (vérifiée
  // côté serveur dans handleCallback, jamais seulement masquée).
  | { scope: "purgeall" } // purge globale → confirmation (owner)
  | { scope: "purgeall!" } // purge globale → GO (owner)
  | { scope: "cancel" } // fermer l'écran
  // 9.26 (phases 2-4) : clavier permanent, trends/random, bibliothèque,
  // paramètres, watchlist — toujours quelques octets.
  | { scope: "keyboard" } // (ré)afficher le clavier de réponse
  | { scope: "hidekb" } // retirer le clavier de réponse
  | { scope: "trends" } // 🔥 trends, première page
  | { scope: "trendspage"; page: number } // 🔥 trends, page N
  | { scope: "random" } // 🎲 autre pioche
  | { scope: "library" } // 📚 bibliothèque (espace personnel)
  | { scope: "settings" } // ⚙️ paramètres
  | { scope: "setlang"; lang: "VF" | "VOSTFR" } // langue par défaut
  | { scope: "notify" } // notifications on/off
  | { scope: "watch" } // 🔔 suivre l'animé courant
  | { scope: "unwatch" } // 🔕 ne plus suivre
  | { scope: "watchopen"; index: number } // ouvrir un suivi
  | { scope: "watchdel"; index: number } // retirer un suivi
  | { scope: "watchnotify"; index: number } // 🔔/🔕 un suivi
  // 9.32 (phases 3-7) : favoris, historique, profil, relance d'échecs.
  | { scope: "fav" } // ⭐ ajouter aux favoris
  | { scope: "unfav" } // retirer des favoris
  | { scope: "favmenu" } // ouvrir la liste des favoris
  | { scope: "favpage"; page: number }
  | { scope: "favopen"; index: number }
  | { scope: "favdel"; index: number }
  | { scope: "favset"; key: "lang" | "format" | "sort"; value: string }
  | { scope: "favsearch" } // chercher DANS les favoris
  | { scope: "hist"; tab: "search" | "view" | "dl" }
  // 9.51 (audit B5) : identifiant STABLE = `at` de l'entrée (horodatage,
  // ~1,7e12) ; `index` ne reste décodable que pour les VIEUX boutons déjà
  // en circulation (valeur < 1000 = indice legacy). Un des deux est défini.
  | { scope: "histopen"; at?: number; index?: number }
  | { scope: "histsearch"; at?: number; index?: number }
  | { scope: "histdel"; tab?: "search" | "view"; at?: number; index?: number }
  // 9.50 (Fast Track) : liens individuels d'un lot de l'historique.
  | { scope: "histdl"; at?: number; index?: number } // ouvrir les liens d'un lot terminé
  | { scope: "histdlpage"; at?: number; index?: number; page: number } // pagination des épisodes
  | { scope: "histclear" } // confirmation
  | { scope: "histclear!" } // GO
  | { scope: "profile" } // 👤 Mon profil
  | { scope: "watchmenu" } // ouvrir Mes suivis (navigation inline)
  | { scope: "dlretry" } // relancer les épisodes échoués du dernier lot
  // 9.53 (multi-utilisateurs) : navigation ADMIN (owner + sous-admins) —
  // vérifiée côté serveur dans handleCallback.
  | { scope: "userlist" } // 👥 liste des utilisateurs (page 0)
  | { scope: "userpage"; page: number } // 👥 page N
  | { scope: "userstats" } // 📊 statistiques du bot
  // 9.62 (liens de fichiers reçus) : panier « fichiers → liens temporaires ».
  | { scope: "flgo" } // générer les liens du panier de fichiers
  | { scope: "flno" }; // annuler le panier de fichiers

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
    case "purgeall":
      return "pa";
    case "purgeall!":
      return "PA";
    case "cancel":
      return "x";
    case "keyboard":
      return "K";
    case "hidekb":
      return "k";
    case "trends":
      return "tr"; // "t" est pris par "status" (collision détectée par le test codec)
    case "trendspage":
      return `T|${cb.page}`;
    case "random":
      return "D";
    case "library":
      return "B";
    case "settings":
      return "S";
    case "setlang":
      return `sd|${cb.lang}`;
    case "notify":
      return "n";
    case "watch":
      return "w+";
    case "unwatch":
      return "w-";
    case "watchopen":
      return `wo|${cb.index}`;
    case "watchdel":
      return `wx|${cb.index}`;
    case "watchnotify":
      return `wn|${cb.index}`;
    case "fav":
      return "f+";
    case "unfav":
      return "f-";
    case "favmenu":
      return "F";
    case "favpage":
      return `Fp|${cb.page}`;
    case "favopen":
      return `Fo|${cb.index}`;
    case "favdel":
      return `Fx|${cb.index}`;
    case "favset":
      return `Fs|${cb.key}=${cb.value}`;
    case "favsearch":
      return "FR";
    case "hist":
      return `H|${cb.tab === "search" ? "s" : cb.tab === "view" ? "v" : "d"}`;
    case "histopen":
      return `Ho|${cb.at ?? cb.index}`;
    case "histsearch":
      return `Hq|${cb.at ?? cb.index}`;
    case "histdel":
      // Nouveau : onglet + horodatage (3 morceaux). Legacy : indice seul.
      return cb.at != null && cb.tab
        ? `Hx|${cb.tab === "search" ? "s" : "v"}|${cb.at}`
        : `Hx|${cb.index}`;
    case "histdl":
      return `HD|${cb.at ?? cb.index}`;
    case "histdlpage":
      return `HP|${cb.at ?? cb.index}|${cb.page}`;
    case "histclear":
      return "HC";
    case "histclear!":
      return "HX";
    case "profile":
      return "u";
    case "watchmenu":
      return "W";
    case "dlretry":
      return "R2";
    case "userlist":
      return "ul";
    case "userpage":
      return `up|${cb.page}`;
    case "userstats":
      return "us";
    case "flgo":
      return "fl";
    case "flno":
      return "flx";
  }
}

/** 9.51 : seuil distinguant un horodatage (≥ 1e12) d'un indice legacy (< 1000). */
const AT_MARK = 1e12;

export function decodeCb(data: string): NvCallback | null {
  const parts = String(data || "").split("|");
  switch (parts[0]) {
    case "r":
      return parts.length === 2 && /^\d+$/.test(parts[1])
        ? { scope: "res", index: Number(parts[1]) }
        : null;
    case "l":
      return parts[1] === "VF" || parts[1] === "VOSTFR" ? { scope: "lang", lang: parts[1] } : null;
    case "s":
      return parts.length === 2 && /^\d+$/.test(parts[1])
        ? { scope: "sez", index: Number(parts[1]) }
        : null;
    case "e":
      return parts.length === 2 && /^\d+$/.test(parts[1])
        ? { scope: "ep", episode: Number(parts[1]) }
        : null;
    case "g":
      return parts.length === 2 && /^\d+$/.test(parts[1])
        ? { scope: "pg", page: Number(parts[1]) }
        : null;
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
    case "pa":
      return { scope: "purgeall" };
    case "PA":
      return { scope: "purgeall!" };
    case "x":
      return { scope: "cancel" };
    case "K":
      return { scope: "keyboard" };
    case "k":
      return { scope: "hidekb" };
    case "tr":
      return { scope: "trends" };
    case "T":
      return parts.length === 2 && /^\d+$/.test(parts[1])
        ? { scope: "trendspage", page: Number(parts[1]) }
        : null;
    case "D":
      return { scope: "random" };
    case "B":
      return { scope: "library" };
    case "S":
      return { scope: "settings" };
    case "sd":
      return parts[1] === "VF" || parts[1] === "VOSTFR"
        ? { scope: "setlang", lang: parts[1] }
        : null;
    case "n":
      return { scope: "notify" };
    case "w+":
      return { scope: "watch" };
    case "w-":
      return { scope: "unwatch" };
    case "wo":
      return parts.length === 2 && /^\d+$/.test(parts[1])
        ? { scope: "watchopen", index: Number(parts[1]) }
        : null;
    case "wx":
      return parts.length === 2 && /^\d+$/.test(parts[1])
        ? { scope: "watchdel", index: Number(parts[1]) }
        : null;
    case "wn":
      return parts.length === 2 && /^\d+$/.test(parts[1])
        ? { scope: "watchnotify", index: Number(parts[1]) }
        : null;
    case "f+":
      return { scope: "fav" };
    case "f-":
      return { scope: "unfav" };
    case "F":
      return { scope: "favmenu" };
    case "Fp":
      return parts.length === 2 && /^\d+$/.test(parts[1])
        ? { scope: "favpage", page: Number(parts[1]) }
        : null;
    case "Fo":
      return parts.length === 2 && /^\d+$/.test(parts[1])
        ? { scope: "favopen", index: Number(parts[1]) }
        : null;
    case "Fx":
      return parts.length === 2 && /^\d+$/.test(parts[1])
        ? { scope: "favdel", index: Number(parts[1]) }
        : null;
    case "Fs": {
      if (parts.length !== 2) return null;
      const m = /^(lang|format|sort)=(.+)$/.exec(parts[1]);
      if (!m) return null;
      return { scope: "favset", key: m[1] as "lang" | "format" | "sort", value: m[2] };
    }
    case "FR":
      return { scope: "favsearch" };
    case "H":
      return parts[1] === "s" || parts[1] === "v" || parts[1] === "d"
        ? { scope: "hist", tab: parts[1] === "s" ? "search" : parts[1] === "v" ? "view" : "dl" }
        : { scope: "hist", tab: "view" };
    // 9.51 (audit B5) : un nombre ≥ AT_MARK (horodatage ~1,7e12) = identifiant
    // STABLE ; en dessous = indice legacy des boutons d'avant le fix. Les
    // VIEUX écrans restent cliquables (dégradation gracieuse).
    case "Ho":
      if (parts.length === 2 && /^\d+$/.test(parts[1])) {
        const n = Number(parts[1]);
        return n >= AT_MARK ? { scope: "histopen", at: n } : { scope: "histopen", index: n };
      }
      return null;
    case "Hq":
      if (parts.length === 2 && /^\d+$/.test(parts[1])) {
        const n = Number(parts[1]);
        return n >= AT_MARK ? { scope: "histsearch", at: n } : { scope: "histsearch", index: n };
      }
      return null;
    case "Hx":
      if (parts.length === 3 && /^[sv]$/.test(parts[1]) && /^\d+$/.test(parts[2])) {
        return {
          scope: "histdel",
          tab: parts[1] === "s" ? "search" : "view",
          at: Number(parts[2]),
        };
      }
      return parts.length === 2 && /^\d+$/.test(parts[1])
        ? { scope: "histdel", index: Number(parts[1]) }
        : null;
    case "HD":
      if (parts.length === 2 && /^\d+$/.test(parts[1])) {
        const n = Number(parts[1]);
        return n >= AT_MARK ? { scope: "histdl", at: n } : { scope: "histdl", index: n };
      }
      return null;
    case "HP":
      if (parts.length === 3 && /^\d+$/.test(parts[1]) && /^\d+$/.test(parts[2])) {
        const n = Number(parts[1]);
        return n >= AT_MARK
          ? { scope: "histdlpage", at: n, page: Number(parts[2]) }
          : { scope: "histdlpage", index: n, page: Number(parts[2]) };
      }
      return null;
    case "HC":
      return { scope: "histclear" };
    case "HX":
      return { scope: "histclear!" };
    case "u":
      return { scope: "profile" };
    case "W":
      return { scope: "watchmenu" };
    case "R2":
      return { scope: "dlretry" };
    case "ul":
      return { scope: "userlist" };
    case "up":
      return parts.length === 2 && /^\d+$/.test(parts[1])
        ? { scope: "userpage", page: Number(parts[1]) }
        : null;
    case "us":
      return { scope: "userstats" };
    case "fl":
      return parts.length === 1 ? { scope: "flgo" } : null;
    case "flx":
      return parts.length === 1 ? { scope: "flno" } : null;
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
export function episodeGridRows(
  total: number,
  page: number,
  selected?: ReadonlySet<number>,
): string[][] {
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
