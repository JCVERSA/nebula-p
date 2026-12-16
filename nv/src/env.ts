import fs from "fs";
import { nvEnvFile } from "./paths.js";

/**
 * nv — env : fichier nv/.env (0600), parser minimal volontairement
 * (même grammaire que botEnvOverrides de Nebula : clé=valeur, # commentaires,
 * guillemets optionnels). Les secrets ne sont JAMAIS renvoyés en clair par
 * l'API du dashboard (masqués, écriture seule).
 */

export interface NvEnv {
  /** Jeton du bot Telegram (@BotFather). Secret. */
  telegramToken: string;
  /** Id numérique Telegram du propriétaire (accès complet — requis au boot). */
  ownerId: string;
  /**
   * 9.53 : ids Telegram des SOUS-ADMINISTRATEURS, séparés par virgules ou
   * espaces (ex. 111,222). Vide/absent = aucun (comportement d'avant 9.53).
   * L'owner est exclu de la liste à la résolution (rôle distinct) ; les ids
   * invalides sont ignorés. Les GUESTS (tous les autres non bannis) ont accès
   * aux fonctionnalités normales du bot.
   */
  authorizedUsers: string;
  /** Jeton d'authentification du dashboard nv. Secret. */
  panelToken: string;
  /** Port HTTP public du superviseur (dashboard + liens). */
  port: number;
  /** Port HTTP interne du bot enfant (liens médias). */
  mediaPort: number;
  /** Base publique des liens (ex. https://nv.example.com) — vide = liens désactivés. */
  publicUrl: string;
  /** Qualité par défaut proposée en premier. */
  defaultQuality: string;
  /** Langue proposée par défaut — VF (owner 13/12 : « pas de VF par défaut »). */
  defaultLang: "VF" | "VOSTFR";
  /** Kill-switch sources (propagé aux services NOVABOX portés). */
  samaDisabled: boolean;
  voiranimeDisabled: boolean;
  /** 9.44 : catalogue utilisé sans drapeau (as|va|jt) — vide = as (défaut owner). */
  defaultAnimeSource: string;
  /** Proxy sortant optionnel (Anime 403 datacenter). */
  animeProxy: string;
  /**
   * 9.51 (audit B7) : branche suivie par l'action UPDATE du dashboard (et
   * `nv update`). Vide = branche courante du dépôt (repli main) — même règle
   * que nv.sh. Avant : le champ était affiché par le dashboard mais jamais
   * persisté ni lu ici (seul le CLI l'honorait).
   */
  updateBranch: string;
  /**
   * 9.52 : intervalle de vérification des SUIVIS (minutes) — 0/vide = 30.
   * Borné [5, 120] au calcul (watchlist.watchTickMs) pour protéger la
   * source : jamais de tempête de requêtes.
   */
  watchIntervalMin: number;
  /**
   * 9.52 : fuseau horaire IANA des horodatages de notifications (ex.
   * Africa/Douala). Vide ou invalide = heure du serveur (fallback SÛR au
   * format, jamais de crash).
   */
  watchTz: string;
  /**
   * 9.61 : destination de STOCKAGE des affiches sur Telegram (canal privé
   * recommandé — le bot doit pouvoir y publier). C'est là que les affiches
   * sont envoyées UNE fois pour obtenir un file_id réutilisable dans les
   * résultats INLINE (InlineQueryResultCachedPhoto). Vide = pas de stockage
   * Telegram : les résultats retombent sur les photos par URL publique
   * (9.60). JAMAIS la conversation d'un utilisateur, JAMAIS NV_OWNER_ID
   * par défaut.
   */
  mediaStorageChatId: string;
}

/** Clés acceptées par l'éditeur d'env du dashboard (liste blanche stricte). */
export const NV_ENV_KEYS = [
  "NV_TELEGRAM_TOKEN",
  "NV_OWNER_ID",
  "NV_AUTHORIZED_USERS",
  // 9.55 (identité visuelle) : associations clé=custom_emoji_id, lues à chaud
  // par emoji.ts (format + éligibilité Premium : voir nv/src/emoji.ts).
  "NV_CUSTOM_EMOJIS",
  "NV_TOKEN",
  "NV_PORT",
  "NV_MEDIA_PORT",
  "NV_PUBLIC_URL",
  "NV_DEFAULT_QUALITY",
  "NV_DEFAULT_LANG",
  "NV_SAMA_DISABLED",
  "NV_VOIRANIME_DISABLED",
  "NEBULA_DEFAULT_ANIME_SOURCE",
  "NEBULA_ANIME_PROXY",
  "NV_UPDATE_BRANCH",
  "NV_WATCH_INTERVAL_MIN",
  "NV_WATCH_TZ",
  // 9.61 (inline photos) : chat/canal de stockage des affiches pour file_id.
  "NV_MEDIA_STORAGE_CHAT_ID",
] as const;

export type NvEnvKey = (typeof NV_ENV_KEYS)[number];

const SECRET_KEYS: ReadonlySet<string> = new Set(["NV_TELEGRAM_TOKEN", "NV_TOKEN"]);

export function parseNvEnvRaw(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(trimmed);
    if (!match) continue;
    let value = match[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    out[match[1]] = value;
  }
  return out;
}

export function readNvEnvFile(): Record<string, string> {
  try {
    return parseNvEnvRaw(fs.readFileSync(nvEnvFile(), "utf-8"));
  } catch {
    return {};
  }
}

export function readNvEnv(): NvEnv {
  const raw = readNvEnvFile();
  return {
    telegramToken: raw.NV_TELEGRAM_TOKEN || "",
    ownerId: raw.NV_OWNER_ID || "",
    authorizedUsers: raw.NV_AUTHORIZED_USERS || "",
    panelToken: raw.NV_TOKEN || "",
    port: Number(raw.NV_PORT || 3002) || 3002,
    mediaPort: Number(raw.NV_MEDIA_PORT || 3003) || 3003,
    publicUrl: (raw.NV_PUBLIC_URL || "").replace(/\/+$/, ""),
    defaultQuality: raw.NV_DEFAULT_QUALITY || "480P",
    defaultLang: raw.NV_DEFAULT_LANG === "VOSTFR" ? "VOSTFR" : "VF",
    samaDisabled: raw.NV_SAMA_DISABLED === "1",
    voiranimeDisabled: raw.NV_VOIRANIME_DISABLED === "1",
    defaultAnimeSource: (raw.NEBULA_DEFAULT_ANIME_SOURCE || "").trim().toLowerCase(),
    animeProxy: raw.NEBULA_ANIME_PROXY || "",
    updateBranch: (raw.NV_UPDATE_BRANCH || "").trim(),
    watchIntervalMin: Math.floor(Number(raw.NV_WATCH_INTERVAL_MIN)) || 0,
    watchTz: (raw.NV_WATCH_TZ || "").trim(),
    mediaStorageChatId: (raw.NV_MEDIA_STORAGE_CHAT_ID || "").trim(),
  };
}

/**
 * 9.61 : destination de stockage Telegram valide ? Id numérique (chat/canal)
 * ou @username de canal — c'est TOUT ce que la Bot API accepte comme chat_id.
 */
export function isValidMediaStorageChatId(v: string): boolean {
  const t = String(v || "").trim();
  return /^-?\d{1,32}$/.test(t) || /^@[A-Za-z0-9_]{4,64}$/.test(t);
}

/** Écrit nv/.env depuis une table complète (atomique, 0600). */
export function writeNvEnvFile(values: Record<string, string>): void {
  const lines: string[] = ["# nv — configuration locale (jamais commitée)"];
  for (const key of NV_ENV_KEYS) {
    if (!(key in values)) continue;
    const value = values[key];
    lines.push(`${key}=${value}`);
  }
  const fsmod = fs;
  const file = nvEnvFile();
  const tmp = `${file}.tmp-${process.pid}`;
  fsmod.writeFileSync(tmp, `${lines.join("\n")}\n`, { encoding: "utf-8", mode: 0o600 });
  fsmod.renameSync(tmp, file);
  try {
    fsmod.chmodSync(file, 0o600);
  } catch {}
}

/** Vue dashboard : secrets masqués (écriture seule, jamais renvoyés). */
export function maskNvEnvForDashboard(
  env: Record<string, string>,
): Record<string, { value: string; secret: boolean }> {
  const out: Record<string, { value: string; secret: boolean }> = {};
  for (const key of NV_ENV_KEYS) {
    const value = env[key] ?? "";
    out[key] = {
      value: SECRET_KEYS.has(key) ? (value ? "••••••••" : "") : value,
      secret: SECRET_KEYS.has(key),
    };
  }
  return out;
}
