/**
 * nv — users.ts : registre des utilisateurs + BANNISSEMENTS (9.53).
 *
 * Un fichier persistant nv/data/users.json (git-ignoré, survit aux
 * redémarrages/updates) :
 *   - identité observée (id, prénom, username Telegram — faits réels reçus
 *     dans les updates, jamais devinés) ;
 *   - statistiques de fait (recherches, lots, épisodes livrés) ;
 *   - bannissements : temporaire (expiration AUTOMATIQUE à la vérification)
 *     ou permanent, avec motif facultatif + id de l'admin ayant agi.
 *
 * Les RÔLES ne sont PAS stockés : ils sont résolus à chaud depuis
 * NV_OWNER_ID / NV_AUTHORIZED_USERS (access.ts) — un sous-admin ajouté ou
 * retiré par l'owner devient effectif SANS redémarrage.
 *
 * Bannissement = refus d'utilisation du bot nv (rien à voir avec Telegram).
 * L'OWNER est INTROUVABLE côté bannissement : banUser() le refuse et
 * bannedStatus() ne s'applique jamais au propriétaire (défense en profondeur
 * — « aucun sous-administrateur ne peut remplacer ou rétrograder le
 * propriétaire »).
 *
 * Lecture défensive : fichier absent/corrompu → registre vide, jamais de
 * crash du bot.
 */

import fs from "fs";
import path from "path";
import { nvDataDir } from "./paths.js";

export type NvRole = "owner" | "subadmin" | "guest";

export interface NvBanRecord {
  kind: "temp" | "perm";
  /** Début du bannissement (ms epoch). */
  since: number;
  /** Fin (bannissement temporaire, ms epoch) — absent si permanent. */
  until?: number;
  /** Motif facultatif (texte libre de l'admin). */
  reason?: string;
  /** Id Telegram de l'administrateur ayant prononcé le bannissement. */
  by?: number;
}

export interface NvUserRecord {
  tgId: number;
  firstName?: string;
  lastName?: string;
  username?: string;
  firstSeenAt: number;
  lastSeenAt: number;
  searches: number;
  downloads: number;
  episodes: number;
  banned?: NvBanRecord;
}

/** Vue utilisateur enrichie (rôle résolu + état de bannissement évalué). */
export interface NvUserView {
  tgId: number;
  role: NvRole;
  firstName?: string;
  lastName?: string;
  username?: string;
  firstSeenAt: number;
  lastSeenAt: number;
  searches: number;
  downloads: number;
  episodes: number;
  banned: false | { kind: "temp" | "perm"; since: number; until?: number; reason?: string; by?: number };
}

export function usersFile(): string {
  return path.join(nvDataDir(), "users.json");
}

function readAll(): Record<string, NvUserRecord> {
  try {
    const parsed = JSON.parse(fs.readFileSync(usersFile(), "utf8"));
    if (parsed && typeof parsed === "object" && parsed.users && typeof parsed.users === "object") {
      return parsed.users as Record<string, NvUserRecord>;
    }
  } catch {}
  return {};
}

function writeAll(users: Record<string, NvUserRecord>): void {
  try {
    fs.mkdirSync(nvDataDir(), { recursive: true });
    const tmp = `${usersFile()}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ users }, null, 2), "utf8");
    fs.renameSync(tmp, usersFile()); // atomique
  } catch (e: any) {
    console.warn(`[nv] registre utilisateurs non sauvegardé : ${e?.message || e}`);
  }
}

export function listUserRecords(): NvUserRecord[] {
  return Object.values(readAll()).filter((u) => u && Number.isFinite(Number(u.tgId)));
}

export function findUserRecord(tgId: number): NvUserRecord | undefined {
  return readAll()[String(Number(tgId))];
}

/**
 * État de bannissement ÉVALUÉ (pur) : un bannissement temporaire expiré
 * n'est plus un bannissement (expiration AUTOMATIQUE, sans sweep nécessaire).
 */
export function bannedStatus(record: NvUserRecord | undefined, now: number): false | NvBanRecord {
  const ban = record?.banned;
  if (!ban) return false;
  if (ban.kind === "temp") {
    const until = Number(ban.until);
    if (!Number.isFinite(until) || until <= now) return false; // expiré → libre
    return ban;
  }
  return ban; // permanent
}

/** L'utilisateur est-il banni ? (lecture du registre + évaluation paresseuse). */
export function isUserBanned(tgId: number, now: number): NvBanRecord | null {
  const status = bannedStatus(findUserRecord(tgId), now);
  return status ? status : null;
}

/**
 * Identité + activité : upsert THROTTLÉ — on ne réécrit le fichier que si
 * l'identité change ou si la dernière activité date de plus de 60 s (un
 * scannage du bot ne doit pas faire un writeFileSync par update).
 */
export function touchUser(from: { id: number; first_name?: string; last_name?: string; username?: string }): void {
  const tgId = Number(from?.id);
  if (!Number.isFinite(tgId) || tgId <= 0) return;
  const now = Date.now();
  const users = readAll();
  const key = String(tgId);
  const prev = users[key];
  const firstName = String(from.first_name ?? "").slice(0, 64) || undefined;
  const lastName = String(from.last_name ?? "").slice(0, 64) || undefined;
  const username = String(from.username ?? "").slice(0, 64) || undefined;
  const identityChanged =
    !prev ||
    prev.firstName !== firstName ||
    prev.lastName !== lastName ||
    prev.username !== username;
  if (!prev) {
    users[key] = {
      tgId,
      firstName,
      lastName,
      username,
      firstSeenAt: now,
      lastSeenAt: now,
      searches: 0,
      downloads: 0,
      episodes: 0,
    };
    writeAll(users);
    return;
  }
  if (identityChanged) {
    prev.firstName = firstName;
    prev.lastName = lastName;
    prev.username = username;
    prev.lastSeenAt = now;
    writeAll(users);
    return;
  }
  if (now - Number(prev.lastSeenAt || 0) > 60_000) {
    prev.lastSeenAt = now;
    writeAll(users);
  }
}

/** Compteurs de fait (recherches / lots / épisodes livrés). */
export function bumpUserStats(tgId: number, delta: { searches?: number; downloads?: number; episodes?: number }): void {
  const key = String(Number(tgId));
  if (key === "NaN" || key === "0") return;
  const users = readAll();
  const prev = users[key];
  if (!prev) return; // touchUser passe toujours avant (fail-safe)
  if (delta.searches) prev.searches = Math.max(0, (prev.searches || 0) + delta.searches);
  if (delta.downloads) prev.downloads = Math.max(0, (prev.downloads || 0) + delta.downloads);
  if (delta.episodes) prev.episodes = Math.max(0, (prev.episodes || 0) + delta.episodes);
  writeAll(users);
}

/**
 * Parse PUR d'une durée de bannissement : « 30m », « 1h30 », « 2h », « 7j »,
 * « perm », « permanent », « def » — retourne null si incompris.
 */
export function parseBanDuration(text: string, now: number): { kind: "temp" | "perm"; until?: number } | null {
  const raw = String(text || "").trim().toLowerCase();
  if (!raw) return null;
  if (raw === "perm" || raw === "permanent" || raw === "definitif" || raw === "définitif" || raw === "def") {
    return { kind: "perm" };
  }
  // « 1h30 » : le « m » final est optionnel (comme « 90 » = 90 minutes).
  const m = /^(?:(\d+)j)?(?:(\d+)h)?(?:(\d+)m?)?$/.exec(raw.replace(/\s+/g, ""));
  if (!m || (!m[1] && !m[2] && !m[3])) return null;
  const days = Number(m[1] || 0);
  const hours = Number(m[2] || 0);
  const minutes = Number(m[3] || 0);
  if (days === 0 && hours === 0 && minutes === 0) return null;
  const ms = ((days * 24 + hours) * 60 + minutes) * 60_000;
  return { kind: "temp", until: now + ms };
}

/**
 * Bannissement. `protectedIds` (l'owner) est REFUSÉ — aucun administrateur ne
 * peut altérer le statut du propriétaire, et personne ne peut se bannir
 * soi-même par accident en collant son propre id.
 */
export function banUser(
  tgId: number,
  ban: NvBanRecord,
  protectedIds: string[],
): { ok: boolean; error?: string } {
  const key = String(Number(tgId));
  if (key === "NaN" || key === "0") return { ok: false, error: "Id Telegram invalide." };
  if (protectedIds.map(String).includes(key)) {
    return { ok: false, error: "Le propriétaire ne peut pas être banni." };
  }
  const users = readAll();
  const prev = users[key] ?? {
    tgId: Number(tgId),
    firstSeenAt: Date.now(),
    lastSeenAt: Date.now(),
    searches: 0,
    downloads: 0,
    episodes: 0,
  };
  prev.banned = ban;
  users[key] = prev;
  writeAll(users);
  return { ok: true };
}

/** Débannissement — retourne false si l'utilisateur n'était pas banni. */
export function unbanUser(tgId: number, protectedIds: string[]): { ok: boolean; error?: string } {
  const key = String(Number(tgId));
  if (key === "NaN" || key === "0") return { ok: false, error: "Id Telegram invalide." };
  if (protectedIds.map(String).includes(key)) {
    return { ok: false, error: "Le statut du propriétaire est protégé." };
  }
  const users = readAll();
  const prev = users[key];
  if (!prev || !prev.banned) return { ok: false, error: "Cet utilisateur n'est pas banni." };
  delete prev.banned;
  writeAll(users);
  return { ok: true };
}

/** Rôle résolu à chaud (jamais stocké — la source de vérité est l'ENV). */
export function roleOf(tgId: number, ownerId: string, subAdminIds: string[]): NvRole {
  if (String(ownerId || "").trim() === String(Number(tgId))) return "owner";
  if (subAdminIds.map(String).includes(String(Number(tgId)))) return "subadmin";
  return "guest";
}

/** Vue complète (registre + rôle + bannissement évalué) — pour l'admin. */
export function userViews(ownerId: string, subAdminIds: string[], now = Date.now()): NvUserView[] {
  return listUserRecords().map((u) => {
    const role = roleOf(u.tgId, ownerId, subAdminIds);
    const ban = role === "owner" ? false : bannedStatus(u, now); // l'owner n'est jamais banni
    return {
      tgId: Number(u.tgId),
      role,
      firstName: u.firstName,
      lastName: u.lastName,
      username: u.username,
      firstSeenAt: Number(u.firstSeenAt || 0),
      lastSeenAt: Number(u.lastSeenAt || 0),
      searches: Number(u.searches || 0),
      downloads: Number(u.downloads || 0),
      episodes: Number(u.episodes || 0),
      banned: ban ? { ...ban } : false,
    };
  });
}

/**
 * Suppression des DONNÉES PERSONNELLES PERSISTANTES d'un compte (distinct de
 * /purge : aucun fichier temporaire n'est touché ici). Retourne un rapport
 * HONNÊTE par catégorie — une catégorie vide ou introuvable est signalée,
 * jamais présentée comme « supprimée ».
 * Ne supprime JAMAIS : les réglages globaux (settings.json), les données
 * d'autres utilisateurs, le bannissement actif (conservé), le compte owner.
 */
export interface WipeReport {
  tgId: number;
  favorites: number;
  watchlist: number;
  historyViews: number;
  historySearches: number;
  historyDownloads: number;
  userRecord: "removed" | "kept-banned" | "protected";
  banStillActive: boolean;
}

export function wipeUserPersonalData(
  tgId: number,
  protectedIds: string[],
  deps: {
    removeFavoritesOf: (chatId: number) => number;
    removeWatchOf: (chatId: number) => number;
    wipeHistoryOf: (chatId: number) => { views: number; searches: number; downloads: number };
  },
): WipeReport {
  const chatId = Number(tgId);
  const favorites = deps.removeFavoritesOf(chatId);
  const watchlist = deps.removeWatchOf(chatId);
  const history = deps.wipeHistoryOf(chatId);
  const ban = isUserBanned(chatId, Date.now());
  const record: WipeReport = {
    tgId: chatId,
    favorites,
    watchlist,
    historyViews: history.views,
    historySearches: history.searches,
    historyDownloads: history.downloads,
    userRecord: "removed",
    banStillActive: Boolean(ban),
  };
  const key = String(chatId);
  const isProtected = protectedIds.map(String).includes(key);
  if (isProtected) {
    record.userRecord = "protected"; // le compte OWNER n'est jamais effacé
    return record;
  }
  const users = readAll();
  const prev = users[key];
  if (!prev) {
    record.userRecord = "removed"; // déjà absent : rien à faire (signalé via 0)
    return record;
  }
  if (ban) {
    // Bannissement actif : on garde le compte (identité minimale + ban) mais
    // on efface statistiques et nom d'affichage.
    users[key] = { tgId: prev.tgId, firstSeenAt: prev.firstSeenAt, lastSeenAt: prev.lastSeenAt, searches: 0, downloads: 0, episodes: 0, banned: prev.banned };
    writeAll(users);
    record.userRecord = "kept-banned";
    return record;
  }
  delete users[key];
  writeAll(users);
  return record;
}
