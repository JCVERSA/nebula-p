/**
 * nv — dashauth.ts : COMPTES DU DASHBOARD multi-administrateurs (9.54).
 *
 * Indépendant du bot Telegram et des rôles Telegram (9.53) : l'association
 * tgId LIE un compte dashboard à un utilisateur Telegram, elle ne PROUVE pas
 * son identité (c'est un identifiant d'association, pas une authentification
 * Telegram — le login exige simplement que username + mot de passe + tgId
 * correspondent au MÊME compte actif).
 *
 * Fichiers persistants (nv/data/, git-ignorés, écriture atomique) :
 *   - dashaccounts.json : comptes (jamais de mot de passe en clair — scrypt) ;
 *   - dashaudit.json    : journal d'audit administratif (borné) ;
 *   - dashlogins.json   : historique des connexions/sessions (borné) ;
 *   - dashnotify.json   : réglages + items de notifications administratives ;
 *   - dashsettings.json : mode maintenance ;
 *   - announcements.json: annonces (brouillons/envoyées/échecs).
 *
 * Le OWNER (login par jeton NV_TOKEN, mécanisme inchangé) est TOUJOURS
 * propriétaire : aucun compte, rôle ou permission ne peut lui conférer — ou
 * retirer — ses droits (les capacités owner-only n'existent PAS dans la liste
 * des permissions attribuables).
 *
 * Fonctions PURES pour la logique (testées) + E/S défensives : fichier
 * corrompu → état vide, jamais de crash du superviseur.
 */

import fs from "fs";
import path from "path";
import crypto from "crypto";
import { nvDataDir } from "./paths.js";

// ─── Permissions ─────────────────────────────────────────────────────────────

/**
 * Permissions attribuables à un sous-admin. Les capacités OWNER-ONLY ne sont
 * PAS dans cette liste et ne peuvent donc JAMAIS être accordées par override :
 * bannissement/débannissement, suppression de données personnelles, gestion
 * des comptes administrateurs, ENV globale, update, restart, configuration
 * technique, purge globale, sauvegarde/restauration, mode maintenance,
 * réglages de notifications, historique de connexions des autres comptes.
 */
export const DASH_PERMISSIONS = [
  "dashboard.overview",
  "dashboard.statistics",
  "users.view",
  "downloads.view",
  "downloads.manage",
  "queue.view",
  "queue.manage",
  "activity.view",
  "logs.view",
  "announcements.view",
  "announcements.create",
  "announcements.send",
  "announcements.history",
] as const;

export type DashPermission = (typeof DASH_PERMISSIONS)[number];

export const DASH_PERMISSION_LABELS: Record<DashPermission, string> = {
  "dashboard.overview": "Vue d'ensemble",
  "dashboard.statistics": "Statistiques",
  "users.view": "Consultation des utilisateurs (Telegram)",
  "downloads.view": "Consultation des téléchargements",
  "downloads.manage": "Gestion des téléchargements",
  "queue.view": "Consultation de la file",
  "queue.manage": "Gestion de la file",
  "activity.view": "Consultation de sa propre activité",
  "logs.view": "Journaux (bot + journal d'audit)",
  "announcements.view": "Consultation des annonces",
  "announcements.create": "Création d'annonces",
  "announcements.send": "Envoi d'annonces",
  "announcements.history": "Historique des annonces",
};

export type DashRole = "operational" | "observer" | "custom";

export const DASH_ROLES: DashRole[] = ["operational", "observer", "custom"];

/** Base de permissions par profil prédéfini (les overrides s'appliquent ensuite). */
export const ROLE_BASE: Record<DashRole, DashPermission[]> = {
  operational: [
    "dashboard.overview",
    "dashboard.statistics",
    "users.view",
    "downloads.view",
    "queue.view",
    "activity.view",
    "logs.view",
    "announcements.view",
    "announcements.history",
  ],
  observer: [],
  custom: [],
};

/** Pur : permissions effectives = base du profil + overrides individuels. */
export function effectivePermissions(
  account: Pick<DashAccount, "role" | "overrides">,
): DashPermission[] {
  const known = new Set<string>(DASH_PERMISSIONS);
  const overrides = (account.overrides ?? {}) as Record<string, unknown>;
  const out: DashPermission[] = [];
  const base = new Set<string>(ROLE_BASE[account.role ?? "custom"] ?? []);
  for (const perm of DASH_PERMISSIONS) {
    const has = perm in overrides ? Boolean(overrides[perm]) : base.has(perm);
    if (has && known.has(perm)) out.push(perm);
  }
  return out;
}

/** Pur : un override inconnu est ignoré (jamais de capacité inventée). */
export function sanitizeOverrides(raw: unknown): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  if (!raw || typeof raw !== "object") return out;
  const known = new Set<string>(DASH_PERMISSIONS);
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (known.has(k)) out[k] = Boolean(v);
  }
  return out;
}

// ─── Comptes ─────────────────────────────────────────────────────────────────

export interface DashAccount {
  /** Unique (comparaison insensible à la casse au login). */
  username: string;
  /** scrypt$salt$hash — VIDE = mot de passe non défini (owner doit le réinitialiser). */
  passwordHash: string;
  /** Id Telegram ASSOCIÉ (identifiant d'association, pas une preuve d'identité). */
  tgId: string;
  /** active | disabled (expiré est un état CALCULÉ depuis expiresAt). */
  status: "active" | "disabled";
  role: DashRole;
  /** Overrides individuels par rapport au profil. */
  overrides: Record<string, boolean>;
  createdAt: number;
  modifiedAt: number;
  /** Expiration optionnelle (ms epoch) — null/absent = jamais. */
  expiresAt?: number | null;
  /** Sessions simultanées maximum (1..10). */
  sessionLimit: number;
  /** Mot de passe à changer au prochain login. */
  mustChangePassword: boolean;
  lastLoginAt?: number;
  /** Marqueur interne : expiration déjà traitée (notification unique). */
  expiredNotifiedAt?: number;
}

/** Statut effectif — l'expiration est évaluée à CHAQUE demande (et au balayage). */
export type EffectiveStatus = "active" | "disabled" | "expired" | "no-password";

export function accountStatusEffective(
  account: DashAccount | undefined,
  now: number,
): EffectiveStatus | "unknown" {
  if (!account) return "unknown";
  if (account.status === "disabled") return "disabled";
  if (account.expiresAt && Number(account.expiresAt) <= now) return "expired";
  if (!account.passwordHash) return "no-password";
  return "active";
}

function accountsFile(): string {
  return path.join(nvDataDir(), "dashaccounts.json");
}

export function listAccounts(): DashAccount[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(accountsFile(), "utf8"));
    if (parsed && Array.isArray(parsed.accounts)) {
      return parsed.accounts.filter((a: DashAccount) => a && typeof a.username === "string");
    }
  } catch {}
  return [];
}

function writeAccounts(accounts: DashAccount[]): void {
  try {
    fs.mkdirSync(nvDataDir(), { recursive: true });
    const tmp = `${accountsFile()}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ accounts }, null, 2), "utf8");
    fs.renameSync(tmp, accountsFile());
  } catch (e: any) {
    console.warn(`[nv:sup] comptes dashboard non sauvegardés : ${e?.message || e}`);
  }
}

/** Écriture directe du registre (marqueurs internes — expiration traitée). */
export function saveAccounts(accounts: DashAccount[]): void {
  writeAccounts(accounts);
}

export function findAccount(username: string): DashAccount | undefined {
  const key = String(username || "")
    .trim()
    .toLowerCase();
  return listAccounts().find((a) => String(a.username).trim().toLowerCase() === key);
}

/**
 * 9.54b : compte dashboard associé à un id Telegram donné (association, pas
 * preuve d'identité). Un même id n'est associé qu'à UN compte : le formulaire
 * de création propose les ids autorisés (NV_AUTHORIZED_USERS) et marque ceux
 * déjà pris ; le refus est aussi vérifié côté serveur (ici).
 */
export function findAccountByTgId(tgId: string): DashAccount | undefined {
  const id = String(tgId || "").trim();
  if (!id) return undefined;
  return listAccounts().find((a) => String(a.tgId || "").trim() === id);
}

const USERNAME_RE = /^[a-zA-Z0-9._-]{3,32}$/;

export interface AccountInput {
  username: string;
  password: string;
  tgId: string;
  role?: DashRole;
  overrides?: Record<string, boolean>;
  expiresAt?: number | null;
  sessionLimit?: number;
}

/** Pur : validations d'un compte (mot de passe ≥ 8, tgId numérique…). */
export function validateAccountInput(input: AccountInput): string | null {
  if (!USERNAME_RE.test(String(input.username || ""))) {
    return "Nom d'utilisateur invalide (3-32 caractères : lettres, chiffres, . _ -).";
  }
  if (String(input.password || "").length < 8) {
    return "Mot de passe trop court (8 caractères minimum).";
  }
  if (!/^\d+$/.test(String(input.tgId || "").trim())) {
    return "L'id Telegram associé doit être numérique.";
  }
  const role = input.role ?? "custom";
  if (!DASH_ROLES.includes(role)) return "Profil inconnu.";
  const limit = Number(input.sessionLimit ?? 2);
  if (!Number.isFinite(limit) || limit < 1 || limit > 10) {
    return "Limite de sessions invalide (1 à 10).";
  }
  if (input.expiresAt != null && !(Number(input.expiresAt) > 0)) {
    return "Date d'expiration invalide.";
  }
  return null;
}

export interface AccountPatch {
  tgId?: string;
  role?: DashRole;
  overrides?: Record<string, boolean>;
  status?: "active" | "disabled";
  expiresAt?: number | null;
  sessionLimit?: number;
  password?: string;
  mustChangePassword?: boolean;
}

/** Pur : un patch ne peut jamais toucher username ni injecter des champs inconnus. */
export function validateAccountPatch(patch: AccountPatch): string | null {
  if (patch.tgId !== undefined && !/^\d+$/.test(String(patch.tgId || "").trim())) {
    return "L'id Telegram associé doit être numérique.";
  }
  if (patch.role !== undefined && !DASH_ROLES.includes(patch.role)) return "Profil inconnu.";
  if (patch.status !== undefined && patch.status !== "active" && patch.status !== "disabled") {
    return "Statut invalide.";
  }
  if (patch.sessionLimit !== undefined) {
    const limit = Number(patch.sessionLimit);
    if (!Number.isFinite(limit) || limit < 1 || limit > 10)
      return "Limite de sessions invalide (1 à 10).";
  }
  if (patch.password !== undefined && patch.password !== "" && String(patch.password).length < 8) {
    return "Mot de passe trop court (8 caractères minimum).";
  }
  if (patch.expiresAt !== null && patch.expiresAt !== undefined && !(Number(patch.expiresAt) > 0)) {
    return "Date d'expiration invalide.";
  }
  return null;
}

// ─── Mots de passe (scrypt natif node:crypto — zéro dépendance) ──────────────

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(String(password), salt, 64).toString("hex");
  return `scrypt$${salt}$${hash}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = String(stored || "").split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt" || !parts[1] || !parts[2]) return false;
  try {
    const a = crypto.scryptSync(String(password), parts[1], 64);
    const b = Buffer.from(parts[2], "hex");
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

// ─── Journal d'audit administratif ───────────────────────────────────────────

export interface AuditEntry {
  id: number;
  at: number;
  /** Nom du compte dashboard (owner pour le propriétaire). */
  actor: string;
  actorTgId?: string;
  action: string;
  target?: string;
  result: "ok" | "error";
  reason?: string;
  /** Changements SÛRS (jamais mots de passe, jetons ou secrets de session). */
  changes?: { field: string; from?: string; to?: string }[];
  sessionId?: string;
  ip?: string;
}

const AUDIT_CAP = 3000;

export function auditFile(): string {
  return path.join(nvDataDir(), "dashaudit.json");
}

export function listAudit(): AuditEntry[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(auditFile(), "utf8"));
    if (parsed && Array.isArray(parsed.entries)) return parsed.entries as AuditEntry[];
  } catch {}
  return [];
}

export function recordAudit(entry: Omit<AuditEntry, "id" | "at"> & { at?: number }): AuditEntry {
  const entries = listAudit();
  const full: AuditEntry = {
    id: entries.reduce((max, e) => Math.max(max, Number(e.id) || 0), 0) + 1,
    at: entry.at ?? Date.now(),
    actor: String(entry.actor || "?").slice(0, 64),
    actorTgId: entry.actorTgId ? String(entry.actorTgId).slice(0, 24) : undefined,
    action: String(entry.action || "?").slice(0, 64),
    target: entry.target ? String(entry.target).slice(0, 128) : undefined,
    result: entry.result === "error" ? "error" : "ok",
    reason: entry.reason ? String(entry.reason).slice(0, 200) : undefined,
    changes: entry.changes,
    sessionId: entry.sessionId ? String(entry.sessionId).slice(0, 48) : undefined,
    ip: entry.ip ? String(entry.ip).slice(0, 64) : undefined,
  };
  entries.push(full);
  if (entries.length > AUDIT_CAP) entries.splice(0, entries.length - AUDIT_CAP);
  try {
    fs.mkdirSync(nvDataDir(), { recursive: true });
    const tmp = `${auditFile()}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ entries }, null, 2), "utf8");
    fs.renameSync(tmp, auditFile());
  } catch {}
  return full;
}

// ─── Historique des connexions / sessions ────────────────────────────────────

export interface LoginEvent {
  id: number;
  at: number;
  /** Nom du compte (owner = jeton propriétaire). */
  account: string;
  tgId?: string;
  kind: "owner" | "subadmin";
  success: boolean;
  reason?: string;
  ip: string;
  ua?: string;
  browser?: string;
  os?: string;
  device?: string;
  sessionId?: string;
  logoutAt?: number;
  revokedAt?: number;
  revokedReason?: string;
  lastActivityAt?: number;
  expiresAt?: number;
}

const LOGINS_CAP = 3000;

export function loginsFile(): string {
  return path.join(nvDataDir(), "dashlogins.json");
}

export function listLogins(): LoginEvent[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(loginsFile(), "utf8"));
    if (parsed && Array.isArray(parsed.events)) return parsed.events as LoginEvent[];
  } catch {}
  return [];
}

function writeLogins(events: LoginEvent[]): void {
  try {
    fs.mkdirSync(nvDataDir(), { recursive: true });
    const tmp = `${loginsFile()}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ events }, null, 2), "utf8");
    fs.renameSync(tmp, loginsFile());
  } catch {}
}

export function recordLogin(event: Omit<LoginEvent, "id" | "at"> & { at?: number }): LoginEvent {
  const events = listLogins();
  const full: LoginEvent = {
    ...event,
    id: events.reduce((max, e) => Math.max(max, Number(e.id) || 0), 0) + 1,
    at: event.at ?? Date.now(),
    account: String(event.account || "?").slice(0, 64),
    ip: String(event.ip || "?").slice(0, 64),
  };
  events.push(full);
  if (events.length > LOGINS_CAP) events.splice(0, events.length - LOGINS_CAP);
  writeLogins(events);
  return full;
}

export function updateLoginEvent(id: number, patch: Partial<LoginEvent>): void {
  const events = listLogins();
  const idx = events.findIndex((e) => Number(e.id) === Number(id));
  if (idx < 0) return;
  events[idx] = { ...events[idx], ...patch };
  writeLogins(events);
}

/** Pur : analyse User-Agent honnête (inconnu → « inconnu », jamais inventé). */
export function parseUserAgent(uaRaw: string): { browser: string; os: string; device: string } {
  const ua = String(uaRaw || "");
  if (!ua) return { browser: "inconnu", os: "inconnu", device: "inconnu" };
  let browser = "inconnu";
  let browserVersion = "";
  const browsers: [RegExp, string][] = [
    [/Edg(?:e|A|iOS)?\/([\d.]+)/, "Edge"],
    [/OPR\/([\d.]+)/, "Opera"],
    [/Chrome\/([\d.]+)/, "Chrome"],
    [/Firefox\/([\d.]+)/, "Firefox"],
    [/Version\/([\d.]+).*Safari/, "Safari"],
    [/Safari\/([\d.]+)/, "Safari"],
  ];
  for (const [re, name] of browsers) {
    const m = re.exec(ua);
    if (m) {
      browser = name;
      browserVersion = m[1] || "";
      break;
    }
  }
  let os = "inconnu";
  if (/Windows NT 10/.test(ua)) os = "Windows 10+";
  else if (/Windows/.test(ua)) os = "Windows";
  else if (/Android ([\d.]+)/.test(ua))
    os = `Android ${(/Android ([\d.]+)/.exec(ua) || [])[1] || ""}`.trim();
  else if (/iPhone|iPad|iPod/.test(ua)) os = "iOS";
  else if (/Mac OS X ([\d_.]+)/.test(ua)) os = "macOS";
  else if (/CrOS/.test(ua)) os = "ChromeOS";
  else if (/Linux/.test(ua)) os = "Linux";
  let device = "ordinateur";
  if (/iPad|Tablet|Android(?!.*Mobile)/i.test(ua)) device = "tablette";
  else if (/Mobi|iPhone|Android.*Mobile/i.test(ua)) device = "téléphone";
  const browserLabel = browserVersion ? `${browser} ${browserVersion.split(".")[0]}` : browser;
  return { browser: browserLabel, os, device };
}

// ─── Notifications administratives ───────────────────────────────────────────

export type NotifyCategory =
  "security" | "botOffline" | "downloads" | "queue" | "announcements" | "adminActivity";

export const NOTIFY_CATEGORIES: NotifyCategory[] = [
  "security",
  "botOffline",
  "downloads",
  "queue",
  "announcements",
  "adminActivity",
];

export const NOTIFY_CATEGORY_LABELS: Record<NotifyCategory, string> = {
  security: "Alertes de sécurité",
  botOffline: "Bot hors ligne",
  downloads: "Échecs de téléchargement répétés",
  queue: "File bloquée",
  announcements: "Échecs d'annonce",
  adminActivity: "Activité administrative importante",
};

export interface NotifySettings {
  categories: Record<NotifyCategory, { enabled: boolean; recipients: string[] }>;
}

export const DEFAULT_NOTIFY_SETTINGS: NotifySettings = {
  categories: {
    security: { enabled: true, recipients: [] },
    botOffline: { enabled: true, recipients: [] },
    downloads: { enabled: false, recipients: [] },
    queue: { enabled: false, recipients: [] },
    announcements: { enabled: true, recipients: [] },
    adminActivity: { enabled: false, recipients: [] },
  },
};

export interface NotifyItem {
  id: number;
  at: number;
  category: NotifyCategory;
  title: string;
  message: string;
  /** Comptes destinataires (le OWNER reçoit TOUT, sentinel « __owner__ »). */
  recipients: string[];
  readBy: string[];
}

const NOTIFY_CAP = 500;

export function notifyFile(): string {
  return path.join(nvDataDir(), "dashnotify.json");
}

export function loadNotifySettings(): NotifySettings {
  try {
    const parsed = JSON.parse(fs.readFileSync(notifyFile(), "utf8"));
    if (parsed && parsed.settings && typeof parsed.settings === "object") {
      const out = JSON.parse(JSON.stringify(DEFAULT_NOTIFY_SETTINGS)) as NotifySettings;
      for (const cat of NOTIFY_CATEGORIES) {
        const raw = (parsed.settings as any).categories?.[cat];
        if (raw && typeof raw === "object") {
          out.categories[cat].enabled = Boolean(raw.enabled);
          out.categories[cat].recipients = Array.isArray(raw.recipients)
            ? raw.recipients.map((r: unknown) => String(r).slice(0, 64)).slice(0, 20)
            : [];
        }
      }
      return out;
    }
  } catch {}
  return JSON.parse(JSON.stringify(DEFAULT_NOTIFY_SETTINGS));
}

export function saveNotifySettings(settings: NotifySettings): void {
  const items = listNotifications();
  try {
    fs.mkdirSync(nvDataDir(), { recursive: true });
    const tmp = `${notifyFile()}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ settings, items }, null, 2), "utf8");
    fs.renameSync(tmp, notifyFile());
  } catch {}
}

export function listNotifications(): NotifyItem[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(notifyFile(), "utf8"));
    if (parsed && Array.isArray(parsed.items)) return parsed.items as NotifyItem[];
  } catch {}
  return [];
}

function writeNotifications(items: NotifyItem[], settings: NotifySettings): void {
  try {
    fs.mkdirSync(nvDataDir(), { recursive: true });
    const tmp = `${notifyFile()}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ settings, items }, null, 2), "utf8");
    fs.renameSync(tmp, notifyFile());
  } catch {}
}

/**
 * Enregistre une notification : le OWNER reçoit TOUTES les catégories
 * (sentinel « __owner__ ») ; les sous-admins destinataires ne reçoivent que
 * si la catégorie est activée. « security » part toujours (au minimum vers
 * l'owner) même si un réglage désactivé subsistait.
 */
export function pushNotification(
  category: NotifyCategory,
  title: string,
  message: string,
  extraRecipients: string[] = [],
): NotifyItem | null {
  const settings = loadNotifySettings();
  const cfg = settings.categories[category] ?? { enabled: false, recipients: [] };
  if (!cfg.enabled && category !== "security") return null;
  const items = listNotifications();
  const recipients = [
    "__owner__",
    ...new Set([...(cfg.recipients || []), ...extraRecipients].map((r) => String(r).slice(0, 64))),
  ];
  const item: NotifyItem = {
    id: items.reduce((max, i) => Math.max(max, Number(i.id) || 0), 0) + 1,
    at: Date.now(),
    category,
    title: String(title).slice(0, 120),
    message: String(message).slice(0, 600),
    recipients,
    readBy: [],
  };
  items.push(item);
  if (items.length > NOTIFY_CAP) items.splice(0, items.length - NOTIFY_CAP);
  writeNotifications(items, settings);
  return item;
}

export function markNotificationRead(id: number, account: string): void {
  const settings = loadNotifySettings();
  const items = listNotifications();
  const idx = items.findIndex((i) => Number(i.id) === Number(id));
  if (idx < 0) return;
  const key = account === "__owner__" ? "__owner__" : account;
  if (!items[idx].readBy.includes(key)) items[idx].readBy.push(key);
  writeNotifications(items, settings);
}

// ─── Mode maintenance ────────────────────────────────────────────────────────

export interface DashSettings {
  maintenance: { enabled: boolean; message: string };
}

export const DEFAULT_DASH_SETTINGS: DashSettings = {
  maintenance: {
    enabled: false,
    message: "Maintenance en cours — le dashboard est temporairement réservé au propriétaire.",
  },
};

export function dashSettingsFile(): string {
  return path.join(nvDataDir(), "dashsettings.json");
}

export function loadDashSettings(): DashSettings {
  try {
    const parsed = JSON.parse(fs.readFileSync(dashSettingsFile(), "utf8"));
    if (parsed && typeof parsed === "object" && parsed.maintenance) {
      return {
        maintenance: {
          enabled: Boolean(parsed.maintenance.enabled),
          message: String(
            parsed.maintenance.message || DEFAULT_DASH_SETTINGS.maintenance.message,
          ).slice(0, 300),
        },
      };
    }
  } catch {}
  return JSON.parse(JSON.stringify(DEFAULT_DASH_SETTINGS));
}

export function saveDashSettings(settings: DashSettings): void {
  try {
    fs.mkdirSync(nvDataDir(), { recursive: true });
    const tmp = `${dashSettingsFile()}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(settings, null, 2), "utf8");
    fs.renameSync(tmp, dashSettingsFile());
  } catch {}
}

// ─── Annonces ────────────────────────────────────────────────────────────────

export interface Announcement {
  id: number;
  title: string;
  body: string;
  createdBy: string;
  createdAt: number;
  status: "draft" | "sent" | "failed";
  sentAt?: number;
  sentTo?: string;
  error?: string;
}

const ANNOUNCEMENTS_CAP = 200;

export function announcementsFile(): string {
  return path.join(nvDataDir(), "announcements.json");
}

export function listAnnouncements(): Announcement[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(announcementsFile(), "utf8"));
    if (parsed && Array.isArray(parsed.items)) return parsed.items as Announcement[];
  } catch {}
  return [];
}

function writeAnnouncements(items: Announcement[]): void {
  try {
    fs.mkdirSync(nvDataDir(), { recursive: true });
    const tmp = `${announcementsFile()}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ items }, null, 2), "utf8");
    fs.renameSync(tmp, announcementsFile());
  } catch {}
}

export function createAnnouncement(input: { title: string; body: string; createdBy: string }): {
  ok: boolean;
  error?: string;
  item?: Announcement;
} {
  const title = String(input.title || "")
    .trim()
    .slice(0, 120);
  const body = String(input.body || "")
    .trim()
    .slice(0, 2000);
  if (!title) return { ok: false, error: "Titre requis." };
  if (!body) return { ok: false, error: "Message requis." };
  const items = listAnnouncements();
  const item: Announcement = {
    id: items.reduce((max, i) => Math.max(max, Number(i.id) || 0), 0) + 1,
    title,
    body,
    createdBy: String(input.createdBy || "?").slice(0, 64),
    createdAt: Date.now(),
    status: "draft",
  };
  items.push(item);
  if (items.length > ANNOUNCEMENTS_CAP) items.splice(0, items.length - ANNOUNCEMENTS_CAP);
  writeAnnouncements(items);
  return { ok: true, item };
}

export function updateAnnouncement(id: number, patch: Partial<Announcement>): void {
  const items = listAnnouncements();
  const idx = items.findIndex((i) => Number(i.id) === Number(id));
  if (idx < 0) return;
  items[idx] = { ...items[idx], ...patch };
  writeAnnouncements(items);
}

// ─── Comptes : opérations (avec journalisation côté appelant) ────────────────

export function createAccount(input: AccountInput): {
  ok: boolean;
  error?: string;
  account?: DashAccount;
} {
  const invalid = validateAccountInput(input);
  if (invalid) return { ok: false, error: invalid };
  if (findAccount(input.username)) return { ok: false, error: "Ce nom d'utilisateur existe déjà." };
  // 9.54b : un id Telegram n'est associé qu'à UN compte dashboard (la liste
  // NV_AUTHORIZED_USERS reste un système SÉPARÉ — rien n'y est ajouté/retiré).
  const twin = findAccountByTgId(input.tgId);
  if (twin) return { ok: false, error: `Id Telegram déjà associé au compte « ${twin.username} ».` };
  const now = Date.now();
  const account: DashAccount = {
    username: String(input.username).trim(),
    passwordHash: hashPassword(input.password),
    tgId: String(input.tgId).trim(),
    status: "active",
    role: input.role ?? "custom",
    overrides: sanitizeOverrides(input.overrides),
    createdAt: now,
    modifiedAt: now,
    expiresAt: input.expiresAt ?? null,
    sessionLimit: Math.min(10, Math.max(1, Math.floor(Number(input.sessionLimit ?? 2)))),
    mustChangePassword: true, // premier login : changement obligatoire
  };
  const accounts = listAccounts();
  accounts.push(account);
  writeAccounts(accounts);
  return { ok: true, account };
}

export interface AccountChange {
  field: string;
  from?: string;
  to?: string;
}

export function updateAccount(
  username: string,
  patch: AccountPatch,
): { ok: boolean; error?: string; changes?: AccountChange[]; account?: DashAccount } {
  const invalid = validateAccountPatch(patch);
  if (invalid) return { ok: false, error: invalid };
  const accounts = listAccounts();
  const key = String(username || "")
    .trim()
    .toLowerCase();
  const idx = accounts.findIndex((a) => String(a.username).trim().toLowerCase() === key);
  if (idx < 0) return { ok: false, error: "Compte introuvable." };
  const account = accounts[idx];
  const changes: AccountChange[] = [];
  const before = { ...account };
  if (patch.tgId !== undefined && patch.tgId !== account.tgId) {
    // 9.54b : refuser un id déjà associé à un AUTRE compte (association unique).
    const twin = findAccountByTgId(patch.tgId);
    if (twin && twin.username !== account.username) {
      return { ok: false, error: `Id Telegram déjà associé au compte « ${twin.username} ».` };
    }
    changes.push({ field: "tgId", from: maskId(account.tgId), to: maskId(patch.tgId) });
    account.tgId = String(patch.tgId).trim();
  }
  if (patch.role !== undefined && patch.role !== account.role) {
    changes.push({ field: "profil", from: account.role, to: patch.role });
    account.role = patch.role;
  }
  if (patch.overrides !== undefined) {
    account.overrides = sanitizeOverrides(patch.overrides);
    changes.push({
      field: "permissions",
      from: `${effectivePermissions(before).length} accordée(s)`,
      to: `${effectivePermissions(account).length} accordée(s)`,
    });
  }
  if (patch.status !== undefined && patch.status !== account.status) {
    changes.push({ field: "statut", from: account.status, to: patch.status });
    account.status = patch.status;
  }
  if (patch.expiresAt !== undefined) {
    const from = account.expiresAt ? new Date(account.expiresAt).toISOString() : "jamais";
    const to = patch.expiresAt ? new Date(patch.expiresAt).toISOString() : "jamais";
    if (from !== to) changes.push({ field: "expiration", from, to });
    account.expiresAt = patch.expiresAt ?? null;
    account.expiredNotifiedAt = undefined; // réactivation possible → reset du marqueur
  }
  if (patch.sessionLimit !== undefined) {
    const limit = Math.min(10, Math.max(1, Math.floor(Number(patch.sessionLimit))));
    if (limit !== account.sessionLimit) {
      changes.push({
        field: "limite de sessions",
        from: String(account.sessionLimit),
        to: String(limit),
      });
      account.sessionLimit = limit;
    }
  }
  if (patch.password !== undefined && patch.password !== "") {
    account.passwordHash = hashPassword(patch.password);
    account.mustChangePassword = patch.mustChangePassword ?? true;
    changes.push({ field: "mot de passe", from: "(ancien)", to: "(réinitialisé)" });
  } else if (patch.password === "") {
    // Réinitialisation SANS nouveau mot de passe : le hash est vidé, le compte
    // n'est plus connectable tant qu'un mot de passe n'a pas été redéfini
    // (statut effectif « no-password », login refusé franc 403).
    account.passwordHash = "";
    account.mustChangePassword = true;
    changes.push({ field: "mot de passe", from: "(ancien)", to: "(non défini — à définir)" });
  }
  if (patch.mustChangePassword !== undefined) account.mustChangePassword = patch.mustChangePassword;
  account.modifiedAt = Date.now();
  accounts[idx] = account;
  writeAccounts(accounts);
  return { ok: true, changes, account };
}

export function deleteAccount(username: string): { ok: boolean; error?: string } {
  const accounts = listAccounts();
  const key = String(username || "")
    .trim()
    .toLowerCase();
  const idx = accounts.findIndex((a) => String(a.username).trim().toLowerCase() === key);
  if (idx < 0) return { ok: false, error: "Compte introuvable." };
  accounts.splice(idx, 1); // suppression : audit + historique de connexions conservés
  writeAccounts(accounts);
  return { ok: true };
}

/** Id Telegram partiellement masqué dans les traces (jamais en clair complet). */
export function maskId(id: string | number | undefined): string {
  const s = String(id ?? "");
  if (!s) return "—";
  if (s.length <= 4) return "••" + s.slice(-1);
  return `${s.slice(0, 2)}••••${s.slice(-2)}`;
}

// ─── Sauvegarde / restauration (OWNER uniquement) ────────────────────────────

export interface DashBackup {
  schema: "nv-dash-backup-1";
  createdAt: number;
  sha256: string;
  payload: {
    accounts: Array<Omit<DashAccount, "passwordHash"> & { passwordHash?: never }>;
    notifySettings: NotifySettings;
    dashSettings: DashSettings;
    audit: AuditEntry[];
    announcements: Announcement[];
  };
}

export function buildBackup(): DashBackup {
  const payload: DashBackup["payload"] = {
    accounts: listAccounts().map(({ passwordHash, ...rest }) => rest), // JAMAIS de hash
    notifySettings: loadNotifySettings(),
    dashSettings: loadDashSettings(),
    audit: listAudit(),
    announcements: listAnnouncements(),
  };
  return {
    schema: "nv-dash-backup-1",
    createdAt: Date.now(),
    sha256: sha256Canonical(payload),
    payload,
  };
}

function sha256Canonical(payload: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

export function parseBackup(data: string): { ok: boolean; error?: string; backup?: DashBackup } {
  let parsed: any;
  try {
    parsed = JSON.parse(String(data));
  } catch {
    return { ok: false, error: "Fichier illisible (JSON invalide)." };
  }
  if (!parsed || typeof parsed !== "object")
    return { ok: false, error: "Format de sauvegarde invalide." };
  if (parsed.schema !== "nv-dash-backup-1") {
    return {
      ok: false,
      error: "Schéma incompatible — cette sauvegarde ne correspond pas à ce dashboard.",
    };
  }
  const payload = parsed.payload;
  if (
    !payload ||
    typeof payload !== "object" ||
    !Array.isArray(payload.accounts) ||
    !Array.isArray(payload.audit)
  ) {
    return { ok: false, error: "Sauvegarde incomplète (comptes/journal manquants)." };
  }
  const expected = sha256Canonical(payload);
  if (String(parsed.sha256 || "") !== expected) {
    return {
      ok: false,
      error:
        "Intégrité INVALIDE (somme de contrôle différente) — sauvegarde corrompue ou modifiée.",
    };
  }
  return { ok: true, backup: parsed as DashBackup };
}

export interface RestoreSummary {
  accounts: number;
  auditMerged: number;
  announcements: number;
  notifyCategories: number;
  maintenanceEnabled: boolean;
  sessionsRevoked: number;
}

/**
 * Applique une sauvegarde VALIDÉE. Les comptes restaurés n'ont PAS de mot de
 * passe (les hashes sont exclus de la sauvegarde) : chaque compte passe en
 * « mot de passe non défini — réinitialisation nécessaire », l'owner doit en
 * définir un depuis l'Admin Manager. Le propriétaire (login par jeton) garde
 * l'accès complet : son authentification ne vit pas dans ces fichiers.
 */
export function applyBackup(backup: DashBackup): RestoreSummary {
  const accounts = backup.payload.accounts
    .filter((a) => a && typeof a.username === "string" && USERNAME_RE.test(a.username))
    .map((a) => ({
      username: String(a.username),
      passwordHash: "", // jamais restauré
      tgId: /^\d+$/.test(String(a.tgId || "")) ? String(a.tgId) : "",
      status: a.status === "disabled" ? ("disabled" as const) : ("active" as const),
      role: DASH_ROLES.includes(a.role) ? a.role : ("custom" as DashRole),
      overrides: sanitizeOverrides(a.overrides),
      createdAt: Number(a.createdAt) || Date.now(),
      modifiedAt: Date.now(),
      expiresAt: a.expiresAt ? Number(a.expiresAt) : null,
      sessionLimit: Math.min(10, Math.max(1, Math.floor(Number(a.sessionLimit) || 2))),
      mustChangePassword: true,
    }));
  writeAccounts(accounts);
  // Journal d'audit : FUSION (entrées uniques par id, les plus récentes gardées).
  const current = listAudit();
  const byId = new Map<number, AuditEntry>();
  for (const e of [...backup.payload.audit, ...current]) byId.set(Number(e.id) || 0, e);
  const merged = Array.from(byId.values())
    .sort((a, b) => a.id - b.id)
    .slice(-AUDIT_CAP);
  try {
    fs.mkdirSync(nvDataDir(), { recursive: true });
    fs.writeFileSync(auditFile(), JSON.stringify({ entries: merged }, null, 2), "utf8");
  } catch {}
  // Réglages de notifications + maintenance.
  const notify = loadNotifySettings();
  for (const cat of NOTIFY_CATEGORIES) {
    const raw = (backup.payload.notifySettings as any)?.categories?.[cat];
    if (raw && typeof raw === "object") {
      notify.categories[cat].enabled = Boolean(raw.enabled);
      notify.categories[cat].recipients = Array.isArray(raw.recipients)
        ? raw.recipients.map(String).slice(0, 20)
        : [];
    }
  }
  saveNotifySettings(notify);
  const settings = loadDashSettings();
  if (backup.payload.dashSettings?.maintenance) {
    settings.maintenance = {
      enabled: Boolean(backup.payload.dashSettings.maintenance.enabled),
      message: String(
        backup.payload.dashSettings.maintenance.message || settings.maintenance.message,
      ).slice(0, 300),
    };
  }
  saveDashSettings(settings);
  if (Array.isArray(backup.payload.announcements) && backup.payload.announcements.length > 0) {
    writeAnnouncements(backup.payload.announcements.slice(-ANNOUNCEMENTS_CAP));
  }
  return {
    accounts: accounts.length,
    auditMerged: merged.length,
    announcements: Array.isArray(backup.payload.announcements)
      ? backup.payload.announcements.length
      : 0,
    notifyCategories: NOTIFY_CATEGORIES.length,
    maintenanceEnabled: settings.maintenance.enabled,
    sessionsRevoked: 0, // rempli par l'appelant (les sessions vivent en mémoire)
  };
}

// ─── Sessions (structure — la vie des sessions reste en mémoire superviseur) ─

export interface DashSessionInfo {
  id: string;
  kind: "owner" | "subadmin";
  username: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  ip: string;
  userAgent: string;
  loginEventId?: number;
  revokedAt?: number;
  revokedReason?: string;
}

/**
 * Pur : politique de limite — le plus ANCIEN est révoqué (prévisible, journalisé).
 * `incoming` = sessions sur le point d'être créées (login : 1) : la limite doit
 * tenir APRÈS leur création, sinon un compte à limite 1 pouvait atteindre 2
 * sessions actives (évincées seulement au login suivant).
 */
export function sessionsToEvictForLimit(
  active: DashSessionInfo[],
  limit: number,
  incoming = 0,
): DashSessionInfo[] {
  const alive = active.filter((s) => !s.revokedAt);
  const max = Math.max(incoming > 0 ? 0 : 1, Math.floor(limit));
  const excess = alive.length + Math.max(0, incoming) - max;
  if (excess <= 0) return [];
  return [...alive].sort((a, b) => a.createdAt - b.createdAt).slice(0, excess);
}

/** Pur : filtrage de l'historique des connexions (mêmes règles que l'UI). */
export function filterLoginEvents(
  events: LoginEvent[],
  filters: {
    account?: string;
    ip?: string;
    status?: string;
    from?: number;
    to?: number;
    kind?: string;
  },
): LoginEvent[] {
  return events.filter((e) => {
    if (filters.account && !String(e.account).toLowerCase().includes(filters.account.toLowerCase()))
      return false;
    if (filters.ip && !String(e.ip).includes(filters.ip)) return false;
    if (filters.kind && e.kind !== filters.kind) return false;
    if (filters.from && e.at < filters.from) return false;
    if (filters.to && e.at > filters.to) return false;
    if (filters.status) {
      const revoked = Boolean(e.revokedAt);
      const expired = !revoked && e.expiresAt != null && e.expiresAt <= Date.now();
      const active = !revoked && !expired && Boolean(e.sessionId);
      if (filters.status === "active" && !active) return false;
      if (filters.status === "revoked" && !revoked) return false;
      if (filters.status === "expired" && !expired) return false;
      if (filters.status === "failed" && e.success) return false;
      if (filters.status === "success" && !e.success) return false;
    }
    return true;
  });
}

/** Pur : export CSV (sans identifiants de session — secret de bearer). */
export function loginsToCsv(events: LoginEvent[]): string {
  const esc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const header = [
    "id",
    "compte",
    "type",
    "tgId",
    "succes",
    "date",
    "ip",
    "navigateur",
    "os",
    "appareil",
    "duree_min",
    "derniere_activite",
    "revocation",
  ];
  const rows = events.map((e) => {
    const durationMin = e.logoutAt
      ? Math.round((e.logoutAt - e.at) / 60000)
      : e.revokedAt
        ? Math.round((e.revokedAt - e.at) / 60000)
        : "";
    return [
      e.id,
      e.account,
      e.kind,
      maskId(e.tgId),
      e.success ? "oui" : "non",
      new Date(e.at).toISOString(),
      e.ip,
      e.browser || "",
      e.os || "",
      e.device || "",
      durationMin,
      e.lastActivityAt ? new Date(e.lastActivityAt).toISOString() : "",
      e.revokedReason || "",
    ]
      .map(esc)
      .join(",");
  });
  return [header.map(esc).join(","), ...rows].join("\r\n");
}

/** Pur : export Markdown (même contenu, même exclusion des secrets). */
export function loginsToMarkdown(events: LoginEvent[]): string {
  const lines: string[] = [
    "# Historique des connexions — dashboard nv",
    "",
    `Généré le ${new Date().toISOString()} · ${events.length} événement(s)`,
    "",
  ];
  lines.push(
    "| # | Compte | Type | Succès | Date | IP | Navigateur | OS | Appareil | Durée | Statut |",
  );
  lines.push(
    "|---|--------|------|--------|------|-----|-----------|-----|----------|-------|--------|",
  );
  for (const e of events) {
    const durationMin = e.logoutAt
      ? Math.round((e.logoutAt - e.at) / 60000)
      : e.revokedAt
        ? Math.round((e.revokedAt - e.at) / 60000)
        : "—";
    const status = e.revokedAt
      ? `révoquée (${e.revokedReason || "?"})`
      : e.success
        ? "réussie"
        : `échec (${e.reason || "?"})`;
    lines.push(
      `| ${e.id} | ${e.account} | ${e.kind} | ${e.success ? "✓" : "✗"} | ${new Date(e.at).toISOString()} | ${e.ip} | ${e.browser || "—"} | ${e.os || "—"} | ${e.device || "—"} | ${durationMin} min | ${status} |`,
    );
  }
  return lines.join("\n");
}
