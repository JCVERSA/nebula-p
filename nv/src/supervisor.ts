import http from "http";
import os from "os";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { spawn, ChildProcess } from "child_process";
import readline from "readline";
import {
  ensureNvDirs,
  moduleDir,
  nvDashboardDir,
  nvDataDir,
  nvEnvFile,
  nvHome,
  repoRoot,
} from "./paths.js";
import {
  NV_ENV_KEYS,
  maskNvEnvForDashboard,
  readNvEnv,
  readNvEnvFile,
  writeNvEnvFile,
} from "./env.js";
import {
  NOTIFY_CATEGORIES,
  NOTIFY_CATEGORY_LABELS,
  accountStatusEffective,
  applyBackup,
  buildBackup,
  createAccount,
  createAnnouncement,
  deleteAccount,
  effectivePermissions,
  filterLoginEvents,
  findAccount,
  listAccounts,
  listAnnouncements,
  listAudit,
  listLogins,
  listNotifications,
  loadDashSettings,
  loadNotifySettings,
  loginsToCsv,
  loginsToMarkdown,
  markNotificationRead,
  maskId,
  parseBackup,
  parseUserAgent,
  pushNotification,
  recordAudit,
  recordLogin,
  saveAccounts,
  saveDashSettings,
  saveNotifySettings,
  sessionsToEvictForLimit,
  updateAccount,
  updateAnnouncement,
  updateLoginEvent,
  verifyPassword,
  type AccountPatch,
  type DashPermission,
  type DashSessionInfo,
} from "./dashauth.js";
import { parseAuthorizedIds } from "./access.js";

/**
 * nv — SUPERVISEUR (process parent, port public NV_PORT).
 *
 * Dashboard 2 onglets (Téléchargements / Système) + supervision du bot enfant :
 *   - auth par jeton (NV_TOKEN) : session cookie, secrets jamais renvoyés ;
 *   - start/stop/restart réels du bot enfant + relance auto en cas de crash
 *     (backoff exponentiel 5 s → 60 s) ;
 *   - éditeur nv/.env (liste blanche, atomique, 0600, redémarrage auto) ;
 *   - action UPDATE : git fetch/reset + build (esbuild, rapide — zéro
 *     installation : les dépendances sont celles déjà présentes du déploiement)
 *     puis relance — bot enfant arrêté pendant l'opération (protocole anti-OOM) ;
 *   - logs en direct (ring buffer) + métriques + état de la file du bot ;
 *   - PROXY public des liens médias (/d/<token>) vers le HTTP interne du bot.
 *
 * Le kill-switch « bot privé » : le bouton Stop du dashboard coupe TOUT le bot
 * (l'enfant ignore aussi les non-owner de toute façon).
 */

const env = readNvEnv();
const log = (message: string) => console.log(`[nv:sup] ${message}`);

if (!env.panelToken) {
  console.error(`[nv:sup] NV_TOKEN manquant — règle-le dans ${nvEnvFile()} (jeton du dashboard).`);
  process.exit(1);
}

ensureNvDirs();

// ─────────────────────────────────────────────────────────────────────────────
// Bot enfant : spawn, backoff, arrêts intentionnels
// ─────────────────────────────────────────────────────────────────────────────

// Bot enfant : résolu depuis l'emplacement du BUNDLE (dist/), jamais cwd —
// terrain 13/12 : `nv start` lancé depuis /root cherchait /root/dist/nv-bot.cjs.
const BOT_BIN = (() => {
  const beside = path.join(moduleDir(), "nv-bot.cjs"); // bundle CJS → dist/
  if (fs.existsSync(beside)) return beside;
  return path.join(process.cwd(), "dist", "nv-bot.cjs"); // repli ancien layout
})();

interface ChildState {
  child: ChildProcess | null;
  state: "stopped" | "starting" | "running" | "backoff";
  startedAt: number;
  restarts: number;
  intentionalStop: boolean;
  restartTimer: NodeJS.Timeout | null;
  backoffMs: number;
}

const bot: ChildState = {
  child: null,
  state: "stopped",
  startedAt: 0,
  restarts: 0,
  intentionalStop: true,
  restartTimer: null,
  backoffMs: 0,
};

const LOG_RING: string[] = [];
const LOG_LIMIT = 600;
function pushLog(line: string): void {
  LOG_RING.push(line);
  if (LOG_RING.length > LOG_LIMIT) LOG_RING.splice(0, LOG_RING.length - LOG_LIMIT);
}

function computeBackoff(restarts: number): number {
  return Math.min(5000 * Math.pow(2, Math.max(1, restarts) - 1), 60_000);
}

function spawnBot(): boolean {
  if (!fs.existsSync(BOT_BIN)) {
    log(`bot introuvable : ${BOT_BIN} — lance le build (nv update).`);
    bot.state = "stopped";
    return false;
  }
  bot.intentionalStop = false;
  bot.state = "starting";
  bot.startedAt = Date.now();
  const child = spawn(process.execPath, ["--max-old-space-size=128", BOT_BIN], {
    cwd: path.dirname(BOT_BIN),
    env: { ...process.env, NV_HOME: nvHome() },
    stdio: ["ignore", "pipe", "pipe"],
  });
  bot.child = child;
  log(`bot lancé (PID ${child.pid})`);
  pushLog(`[nv:sup] bot lancé (PID ${child.pid})`);
  for (const stream of [child.stdout, child.stderr]) {
    if (!stream) continue;
    readline
      .createInterface({ input: stream })
      .on("line", (line) => {
        pushLog(`[nv:bot] ${line}`);
        console.log(`[nv:bot] ${line}`);
      })
      .on("error", () => {});
  }
  child.on("error", (err) => {
    log(`échec du lancement : ${err.message}`);
    bot.state = "stopped";
    bot.child = null;
  });
  child.on("exit", (code, signal) => {
    bot.child = null;
    if (bot.intentionalStop) {
      bot.state = "stopped";
      log(`bot arrêté (${signal || `code ${code}`})`);
      pushLog(`[nv:sup] bot arrêté (${signal || `code ${code}`})`);
      return;
    }
    bot.restarts += 1;
    bot.backoffMs = computeBackoff(bot.restarts);
    bot.state = "backoff";
    log(
      `bot mort (${signal || `code ${code}`}) — relance dans ${Math.round(bot.backoffMs / 1000)} s`,
    );
    // 9.54 : alerte administrative RÉELLE (redémarrage du bot enfant non
    // demandé) — le OWNER la voit dans « Notifications » au prochain passage.
    pushNotification(
      "botOffline",
      "Bot hors ligne",
      `Le bot nv s'est arrêté (${signal || `code ${code}`}) — relance automatique dans ${Math.round(bot.backoffMs / 1000)} s (redémarrage n°${bot.restarts}).`,
    );
    pushLog(`[nv:sup] bot mort — relance dans ${Math.round(bot.backoffMs / 1000)} s`);
    bot.restartTimer = setTimeout(() => {
      bot.restartTimer = null;
      if (!bot.intentionalStop) spawnBot();
    }, bot.backoffMs);
    bot.restartTimer.unref?.();
  });
  return true;
}

function stopBot(): Promise<void> {
  return new Promise((resolve) => {
    if (bot.restartTimer) {
      clearTimeout(bot.restartTimer);
      bot.restartTimer = null;
    }
    const child = bot.child;
    bot.intentionalStop = true;
    bot.state = "stopped";
    if (!child || child.exitCode !== null) {
      resolve();
      return;
    }
    child.once("exit", () => resolve());
    try {
      child.kill("SIGTERM");
    } catch {
      resolve();
    }
    setTimeout(() => {
      if (child.exitCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {}
      }
    }, 5000).unref();
  });
}

async function startBot(): Promise<{ ok: boolean; error?: string }> {
  if (process.env.NV_NO_BOT === "1") return { ok: true }; // tests : HTTP seul
  if (bot.child && bot.child.exitCode === null) return { ok: true };
  return spawnBot() ? { ok: true } : { ok: false, error: `bot introuvable (${BOT_BIN})` };
}

// ─────────────────────────────────────────────────────────────────────────────
// Sessions dashboard (jeton → cookie) + plafond de tentatives de login
// (8/min par peer — même standard que Nebula, anti force brute).
// ─────────────────────────────────────────────────────────────────────────────

const SESSION_TTL_MS = 24 * 60 * 60_000;
const LOGIN_WINDOW_MS = 60_000;
/** Limite conservée (8/min/IP) ; tests d'intégration massifs : surchargeable. */
const LOGIN_MAX = Number(process.env.NV_LOGIN_MAX || 8);
const loginAttempts = new Map<string, { count: number; resetAt: number }>();

function loginThrottled(peer: string): boolean {
  const now = Date.now();
  const entry = loginAttempts.get(peer);
  if (!entry || entry.resetAt < now) {
    loginAttempts.set(peer, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
    return false;
  }
  entry.count += 1;
  return entry.count > LOGIN_MAX;
}
/**
 * 9.54 (multi-comptes) : sessions INDIVIDUELLES, identifiables et révocables.
 *   - kind "owner"    : login par jeton NV_TOKEN (mécanisme inchangé) ;
 *   - kind "subadmin" : login par compte (username + mot de passe + tgId).
 * Les sessions vivent en mémoire du SUPERVISEUR (revocation immédiate) ; les
 * événements (connexion, révocation, expiration, activité) sont persistés
 * dans l'historique (dashlogins.json). Aucune session n'est partagée entre
 * comptes ; un cookie révoqué est refusé à la REQUÊTE suivante, même si le
 * dashboard reste ouvert (la révocation marque la session, le check est
 * serveur à chaque appel).
 */
interface LiveDashSession extends DashSessionInfo {
  /** Throttle interne : dernière écriture de l'activité dans l'historique. */
  lastActivityWriteAt?: number;
}

const sessions = new Map<string, LiveDashSession>();

function clientIp(req: http.IncomingMessage): string {
  return String(req.socket.remoteAddress || "?").replace(/^::ffff:/, "");
}

function createSession(
  kind: "owner" | "subadmin",
  username: string,
  ip: string,
  userAgent: string,
): LiveDashSession {
  const id = crypto.randomBytes(24).toString("hex");
  const now = Date.now();
  const session: LiveDashSession = {
    id,
    kind,
    username,
    createdAt: now,
    lastSeenAt: now,
    expiresAt: now + SESSION_TTL_MS,
    ip,
    userAgent: String(userAgent || "").slice(0, 256),
  };
  sessions.set(id, session);
  return session;
}

/** Révocation immédiate : marque la session + l'historique (jamais silencieuse). */
function revokeSession(id: string, reason: string): number {
  const session = sessions.get(id);
  if (!session || session.revokedAt) return 0;
  session.revokedAt = Date.now();
  session.revokedReason = String(reason).slice(0, 120);
  if (session.loginEventId) {
    updateLoginEvent(session.loginEventId, {
      revokedAt: session.revokedAt,
      revokedReason: session.revokedReason,
    });
  }
  return 1;
}

function revokeSessionsOf(username: string, reason: string): number {
  let count = 0;
  for (const session of sessions.values()) {
    if (session.kind === "subadmin" && session.username === username) {
      count += revokeSession(session.id, reason);
    }
  }
  return count;
}

function activeSessionsOf(username: string): LiveDashSession[] {
  const now = Date.now();
  return Array.from(sessions.values()).filter(
    (s) => s.kind === "subadmin" && s.username === username && !s.revokedAt && s.expiresAt > now,
  );
}

/**
 * Session courante (cookie) — valide si : vivante, non révoquée, non expirée,
 * et (sous-admin) compte TOUJOURS actif/non expiré. TTL glissant 24 h (comme
 * avant) + activité persistée au plus une fois par minute (pas de writeFileSync
 * par requête).
 */
function sessionFromRequest(req: http.IncomingMessage): LiveDashSession | null {
  const cookie = String(req.headers.cookie || "");
  const match = /(?:^|;\s*)nv_session=([0-9a-f]{48})/.exec(cookie);
  if (!match) return null;
  const session = sessions.get(match[1]);
  const now = Date.now();
  if (!session || session.revokedAt || session.expiresAt <= now) {
    if (session && !session.revokedAt && session.expiresAt <= now) {
      revokeSession(session.id, "expirée");
    }
    return null;
  }
  if (session.kind === "subadmin") {
    const account = findAccount(session.username);
    const status = accountStatusEffective(account, now);
    if (!account || status !== "active") {
      revokeSession(
        session.id,
        status === "no-password" ? "mot de passe non défini" : `compte ${status}`,
      );
      return null;
    }
  }
  session.lastSeenAt = now;
  session.expiresAt = now + SESSION_TTL_MS;
  if (session.loginEventId && now - (session.lastActivityWriteAt ?? 0) > 60_000) {
    session.lastActivityWriteAt = now;
    updateLoginEvent(session.loginEventId, { lastActivityAt: now, expiresAt: session.expiresAt });
  }
  return session;
}

/** Audit d'une action, lié à la session et à l'acteur (jamais de secret). */
function auditAction(
  session: LiveDashSession | null,
  action: string,
  opts: {
    target?: string;
    result?: "ok" | "error";
    reason?: string;
    changes?: { field: string; from?: string; to?: string }[];
  } = {},
  ip?: string,
): void {
  recordAudit({
    actor: session ? (session.kind === "owner" ? "owner" : session.username) : "anonyme",
    actorTgId:
      session && session.kind === "subadmin" ? findAccount(session.username)?.tgId : undefined,
    action,
    target: opts.target,
    result: opts.result ?? "ok",
    reason: opts.reason,
    changes: opts.changes,
    sessionId: session?.id,
    ip: ip ?? (session ? session.ip : undefined),
  });
}

/**
 * Permission EFFECTIVE (vérifiée CÔTÉ SERVEUR à chaque requête) : owner →
 * toujours vrai ; sous-admin → compte actif + permission dans sa liste.
 * Masquer un bouton n'est qu'un confort d'affichage, jamais l'autorisation.
 */
function hasPerm(session: LiveDashSession | null, perm: DashPermission): boolean {
  if (!session) return false;
  if (session.kind === "owner") return true;
  const account = findAccount(session.username);
  if (!account || accountStatusEffective(account, Date.now()) !== "active") return false;
  return effectivePermissions(account).includes(perm);
}

/** Notifications non lues POUR cette session (owner : tout, sub : les siennes). */
function unreadNotificationsOf(session: LiveDashSession | null): number {
  if (!session) return 0;
  const me = session.kind === "owner" ? "__owner__" : session.username;
  return listNotifications().filter((n) => n.recipients.includes(me) && !n.readBy.includes(me))
    .length;
}

function isOwnerSession(session: LiveDashSession | null): boolean {
  return Boolean(session && session.kind === "owner");
}

/** Mode maintenance : bloque les SOUS-ADMIN uniquement (owner intact). */
function maintenanceBlocks(session: LiveDashSession | null): boolean {
  if (!session || session.kind === "owner") return false;
  return loadDashSettings().maintenance.enabled;
}

// 9.51 (audit P3, conservé) : sessions expirées et fenêtres de throttle
// évacuées périodiquement + 9.54 : expiration des comptes appliquée même si
// personne n'est connecté (sessions révoquées, notification UNE fois).
setInterval(() => {
  const now = Date.now();
  for (const [id, session] of sessions) {
    if (session.revokedAt) {
      sessions.delete(id); // gardée le temps de la répandre, puis évacuée
    } else if (session.expiresAt <= now) {
      revokeSession(id, "expirée");
      sessions.delete(id);
    }
  }
  for (const [peer, a] of loginAttempts) if (a.resetAt < now - 60_000) loginAttempts.delete(peer);
  // Expiration des comptes (marqueur anti-répétition par compte).
  for (const account of listAccounts()) {
    if (account.expiresAt && account.expiresAt <= now && !account.expiredNotifiedAt) {
      const revoked = revokeSessionsOf(account.username, "compte expiré");
      const accounts = listAccounts();
      const target = accounts.find((a) => a.username === account.username);
      if (target) {
        target.expiredNotifiedAt = now;
        target.modifiedAt = now;
        saveAccounts(accounts);
        recordAudit({
          actor: "système",
          action: "account_expired",
          target: account.username,
          result: "ok",
          changes: [{ field: "expiration", to: new Date(account.expiresAt).toISOString() }],
        });
      }
      pushNotification(
        "security",
        "Compte expiré",
        `Le compte « ${account.username} » (Telegram ${maskId(account.tgId)}) a atteint sa date d'expiration — ${revoked} session(s) révoquée(s). L'historique et l'audit sont conservés.`,
      );
    }
  }
}, 60_000).unref();

function bodyReader(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    // 9.51 (audit B10) : "close" aussi écouté — selon la version de Node, une
    // destruction (corps > 100 Ko) peut n'émettre QUE close : le handler ne
    // doit plus rester pendu sur son await.
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks).toString("utf-8"));
    };
    const chunks: Buffer[] = [];
    req.on("data", (c) => {
      chunks.push(c as Buffer);
      if (chunks.reduce((sum, c) => sum + c.length, 0) > 100_000) req.destroy();
    });
    req.on("end", finish);
    req.on("close", finish);
    req.on("error", () => {
      if (done) return;
      done = true;
      resolve("");
    });
  });
}

function json(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(body);
}

// ─────────────────────────────────────────────────────────────────────────────
// Proxy vers le HTTP interne du bot (liens médias + état de la file)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 9.54 : proxy d'un appel JSON dont le corps a DÉJÀ été lu (audit avant
 * transmission) — le bot reçoit la requête telle quelle.
 */
function proxyJsonToBot(
  method: string | undefined,
  botPath: string,
  payload: unknown,
  res: http.ServerResponse,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve) => {
    if (!bot.child || bot.child.exitCode !== null) {
      json(res, 503, { error: "Le bot nv est arrêté." });
      resolve({ status: 503, body: "" });
      return;
    }
    const body = JSON.stringify(payload ?? {});
    const upstream = http.request(
      {
        host: "127.0.0.1",
        port: env.mediaPort,
        method: method || "POST",
        path: botPath,
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
      },
      (up) => {
        res.writeHead(up.statusCode || 502, up.headers);
        let raw = "";
        up.on("data", (c) => (raw += c));
        up.on("end", () => {
          res.end(raw);
          resolve({ status: up.statusCode || 502, body: raw });
        });
      },
    );
    upstream.on("error", () => {
      json(res, 503, { error: "Le bot nv est injoignable." });
      resolve({ status: 503, body: "" });
    });
    upstream.end(body);
  });
}

function proxyToBot(req: http.IncomingMessage, res: http.ServerResponse): void {
  if (!bot.child || bot.child.exitCode !== null) {
    json(res, 503, { error: "Le bot nv est arrêté." });
    return;
  }
  const upstream = http.request(
    {
      host: "127.0.0.1",
      port: env.mediaPort,
      method: req.method,
      path: req.url,
      headers: { accept: req.headers.accept || "", range: req.headers.range || "" },
    },
    (up) => {
      res.writeHead(up.statusCode || 502, up.headers);
      up.pipe(res);
    },
  );
  upstream.on("error", () => json(res, 503, { error: "Le bot nv est injoignable." }));
  req.pipe(upstream);
}

/** Résumé vivant du bot (santé enfant + file). Best effort. */
async function botLiveStatus(): Promise<{ health: any | null; downloads: any | null }> {
  if (!bot.child || bot.child.exitCode !== null) return { health: null, downloads: null };
  const fetchOne = (p: string) =>
    new Promise<any | null>((resolve) => {
      const req = http.get(
        { host: "127.0.0.1", port: env.mediaPort, path: p, timeout: 2000 },
        (res) => {
          let raw = "";
          res.on("data", (c) => (raw += c));
          res.on("end", () => {
            try {
              resolve(JSON.parse(raw));
            } catch {
              resolve(null);
            }
          });
        },
      );
      req.on("error", () => resolve(null));
      req.on("timeout", () => {
        req.destroy();
        resolve(null);
      });
    });
  const health = await fetchOne("/api/health");
  // 9.49 : le bot répond sur son HTTP interne → il est opérationnel.
  // « running » était déclaré mais jamais assigné : l'état restait
  // « starting » à vie après le spawn (dashboard : « Démarrage » permanent
  // alors que santé, PID et uptime prouvent le contraire).
  if (health && bot.state === "starting") bot.state = "running";
  const downloads = await fetchOne("/api/downloads");
  return { health, downloads };
}

// ─────────────────────────────────────────────────────────────────────────────
// 9.54 : surveillance de la file (échecs répétés, file bloquée) — détection
// RÉELLE depuis l'état vivant du bot (jamais de donnée fabriquée). Une
// notification part UNE fois par incident (marqueur réinitialisé au changement).
// ─────────────────────────────────────────────────────────────────────────────
const dlMonitor = {
  lastFailCount: -1,
  failStreak: 0,
  stuckLabel: "",
  stuckPercent: -1,
  stuckAt: 0,
  queueNotified: false,
};
setInterval(async () => {
  try {
    if (!bot.child || bot.child.exitCode !== null) return;
    const live = await botLiveStatus();
    const d = live.downloads;
    if (!d || !Array.isArray(d.recent)) return;
    // Échecs répétés : la liste « récents » du bot porte l'état RÉEL des jobs.
    const failed = d.recent.filter((r: any) => r?.state === "failed").length;
    if (dlMonitor.lastFailCount >= 0) {
      if (failed > dlMonitor.lastFailCount) {
        dlMonitor.failStreak += failed - dlMonitor.lastFailCount;
        if (dlMonitor.failStreak >= 3) {
          dlMonitor.failStreak = 0;
          pushNotification(
            "downloads",
            "Échecs de téléchargement répétés",
            `${failed} lot(s) en échec récemment — consulte les journaux du bot.`,
          );
        }
      } else if (failed < dlMonitor.lastFailCount) {
        dlMonitor.failStreak = 0;
      }
    }
    dlMonitor.lastFailCount = failed;
    // File bloquée : un job « courant » dont le pourcentage ne bouge plus
    // pendant 12 min alors que des épisodes attendent.
    const current = d.current ? `${d.current.label}` : "";
    const percent = d.current ? Number(d.current.percent) : -1;
    const queued = Array.isArray(d.queued) ? d.queued.length : 0;
    if (current && queued > 0 && d.current?.state === "running") {
      if (dlMonitor.stuckLabel === current && percent === dlMonitor.stuckPercent) {
        // inchangé depuis le tour précédent (≥ 60 s) — la marque de temps tient.
        if (
          !dlMonitor.queueNotified &&
          dlMonitor.stuckAt > 0 &&
          Date.now() - dlMonitor.stuckAt > 12 * 60_000
        ) {
          dlMonitor.queueNotified = true;
          pushNotification(
            "queue",
            "File potentiellement bloquée",
            `« ${current} » n'a pas progressé depuis plus de 12 min (${queued} épisode(s) en attente).`,
          );
        }
      } else {
        dlMonitor.stuckLabel = current;
        dlMonitor.stuckPercent = percent;
        dlMonitor.stuckAt = Date.now();
        dlMonitor.queueNotified = false;
      }
    } else {
      dlMonitor.stuckLabel = "";
      dlMonitor.stuckPercent = -1;
      dlMonitor.stuckAt = 0;
      dlMonitor.queueNotified = false;
    }
  } catch {}
}, 60_000).unref();

// ─────────────────────────────────────────────────────────────────────────────
// Action UPDATE (git + build + relance — bot arrêté pendant l'opération)
// ─────────────────────────────────────────────────────────────────────────────

let updating = false;

/**
 * 9.51 (audit B7) : branche à suivre = NV_UPDATE_BRANCH si réglée (et
 * syntactiquement sûre), sinon la branche courante (repli main) — EXACTEMENT
 * la règle de nv.sh. Pur et testé.
 */
export function resolveUpdateBranch(configured: string, currentRef: string): string {
  const cfg = String(configured || "").trim();
  if (cfg && /^[A-Za-z0-9._/-]{1,60}$/.test(cfg)) return cfg;
  const ref = String(currentRef || "").trim();
  return !ref || ref === "HEAD" ? "main" : ref;
}

/**
 * 9.51 (audit P1.C) : décision de protection des modifs locales AVANT un
 * update. `porcelain` = sortie de `git status --porcelain`. Pur et testé.
 *   - "clean"   → reset --hard sans risque (rien à perdre) ;
 *   - "stash"   → modifs détectées → mises de côté (git stash push -u),
 *                 restaurées après le build (pop ; en conflit, le stash
 *                 est CONSERVÉ — jamais perdu, jamais écrasé en silence) ;
 *   - "refuse"  → stash impossible (anomalie git) → on REFUSE l'update.
 */
export function updateSafetyPlan(porcelain: string): {
  mode: "clean" | "stash" | "refuse";
  files: string[];
} {
  const files = String(porcelain || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .slice(0, 50);
  // Tout état listé par porcelain est stashable (git gère fichiers modifiés,
  // non-trackés, conflits…) → mode "stash". Le mode "refuse" reste le repli
  // si le stash lui-même échoue (géré dans le script shell : exit 1).
  return files.length === 0 ? { mode: "clean", files } : { mode: "stash", files };
}

async function runUpdate(): Promise<{ ok: boolean; error?: string }> {
  if (updating) return { ok: false, error: "Une mise à jour est déjà en cours." };
  updating = true;
  pushLog("[nv:sup] UPDATE : arrêt du bot…");
  await stopBot();
  pushLog("[nv:sup] UPDATE : git fetch/reset + build (30-60 s)…");
  const ok = await new Promise<boolean>((resolve) => {
    const child = spawn(
      // 9.51 (audit P1.C) : l'update ne DÉTRUIT plus les modifs locales —
      // elles sont STASHÉES avant le reset, restaurées après le build. En cas
      // de conflit au pop, le stash est conservé (git ne le drop pas) et le
      // log l'explique : jamais de perte silencieuse. Racine du dépôt
      // résolue depuis le bundle — jamais cwd (terrain 13/12).
      // 9.51 (audit B7) : branche = NV_UPDATE_BRANCH sinon branche courante.
      "/bin/sh",
      [
        "-c",
        // 9.51 (B7) : branche = $NV_UPDATE_REF (passé par l'env du child,
        // depuis env.updateBranch — déjà validé par resolveUpdateBranch),
        // sinon branche courante, sinon main. Aucune expansion shell exotique.
        'REF="$NV_UPDATE_REF"; ' +
          'if [ -z "$REF" ]; then REF=$(git rev-parse --abbrev-ref HEAD 2>/dev/null); fi; ' +
          'case "$REF" in HEAD|"") REF=main;; esac; ' +
          'echo "[nv:upd] branche : $REF"; ' +
          // 9.51 (P1.C) : les modifs locales sont STASHÉES avant le reset,
          // restaurées après le build. Un conflit au pop CONSERVE le stash
          // (git ne le drop pas sur échec) — jamais de perte silencieuse.
          // Un stash impossible → update REFUSÉ, arbre intact.
          "DIRTY=$(git status --porcelain 2>/dev/null | head -n 50); " +
          "STASHED=0; " +
          'if [ -n "$DIRTY" ]; then ' +
          '  echo "[nv:upd] modifs locales détectées — mises de côté (git stash) :"; echo "$DIRTY"; ' +
          '  if git stash push -u -m "nv-update $(date -u +%FT%TZ)" >/dev/null 2>&1; then STASHED=1; ' +
          '  else echo "[nv:upd] STASH IMPOSSIBLE — update REFUSÉ (modifs locales protégées)."; exit 1; fi; ' +
          "fi; " +
          'if ! (git fetch origin "$REF" && git reset --hard FETCH_HEAD); then ' +
          '  echo "[nv:upd] fetch/reset impossible."; ' +
          '  if [ "$STASHED" = "1" ]; then git stash pop || echo "[nv:upd] stash conservé"; fi; ' +
          "  exit 1; " +
          "fi; " +
          "if ! npm run build; then " +
          '  echo "[nv:upd] build échoué."; ' +
          '  if [ "$STASHED" = "1" ]; then git stash pop || echo "[nv:upd] stash conservé"; fi; ' +
          "  exit 1; " +
          "fi; " +
          'if [ "$STASHED" = "1" ]; then ' +
          '  git stash pop || echo "[nv:upd] CONFLIT au restaurage — modifs CONSERVÉES dans git stash (résous à la main : git stash list)"; ' +
          "fi; " +
          "exit 0",
      ],
      {
        cwd: repoRoot(),
        env: { ...process.env, NV_UPDATE_REF: resolveUpdateBranch(env.updateBranch, "") },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    for (const stream of [child.stdout, child.stderr]) {
      if (!stream) continue;
      readline
        .createInterface({ input: stream })
        .on("line", (line) => {
          pushLog(`[nv:upd] ${line}`);
          console.log(`[nv:upd] ${line}`);
        })
        .on("error", () => {});
    }
    child.on("error", () => resolve(false));
    child.on("exit", (code) => resolve(code === 0));
  });
  if (!ok) {
    pushLog("[nv:sup] UPDATE ÉCHOUÉE — relance du bot sur le code actuel.");
    updating = false;
    await startBot();
    return { ok: false, error: "git/build a échoué — voir les logs." };
  }
  pushLog("[nv:sup] UPDATE réussie — relance du bot…");
  updating = false;
  await startBot();
  return { ok: true };
}

// ─────────────────────────────────────────────────────────────────────────────
// Serveur HTTP public
// ─────────────────────────────────────────────────────────────────────────────

// 9.59 : pages du dashboard multi-pages. Fichiers servis depuis
// nv/dashboard — pas de nouvelles dépendances, fs + path existants.
// HTML : no-store (une page peut intégrer des corrections de coque).
// Assets versionnés (/assets/…) : cache 7 jours, contenu immuable.
// Aucune traversée : le chemin est résolu DANS le répertoire du dashboard.
function serveDashboardFile(
  pathname: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): boolean {
  // fichiers explicitement servis : pages *.html (à la racine du dossier)
  // et assets versionnés. Tout le reste passe à la suite du routeur.
  if (!/^\/[A-Za-z0-9_-]+\.html$/.test(pathname) && !pathname.startsWith("/assets/")) return false;
  // le fragment d'ancre ( après # ) n'est jamais envoyé au serveur, mais
  // on ne sert jamais un sous-chemin : login.html/xxx → login.html seul.
  const cleanPath = pathname.split("#")[0].split("?")[0].replace(/\/+$/, "");
  if (!cleanPath) return false;
  const rel = cleanPath.replace(/^\//, "");
  if (!rel) return false;
  const root = path.resolve(nvDashboardDir());
  const file = path.resolve(root, rel);
  if (file !== root && !file.startsWith(root + path.sep)) return false; // hors racine → refus
  const isAsset = rel.startsWith("assets/");
  const ext = path.extname(file).toLowerCase();
  const mimes: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".ico": "image/x-icon",
    ".txt": "text/plain; charset=utf-8",
    ".webp": "image/webp",
    ".woff2": "font/woff2",
  };
  const type = mimes[ext];
  if (!type) return false; // type inconnu : pas servi (aucune dérive)
  let data: Buffer;
  try {
    data = fs.readFileSync(file);
  } catch {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("introuvable");
    return true;
  }
  res.writeHead(200, {
    "content-type": type,
    "cache-control": isAsset ? "public, max-age=604800, immutable" : "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(req.method === "HEAD" ? undefined : data);
  return true;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://local");
  let pathname = url.pathname;

  // Liens médias publics (clicables sans session, comme Nebula).
  // 9.50 : + les pages de LOT (/b/<id32hex>) — chemin ÉTROIT (préfixe /b/
  // uniquement ; le bot valide l'id en 32 hex et revalide chaque épisode ;
  // aucune API protégée n'est exposée par ce proxy).
  // 9.60 : + /t/ et /p/ (images inline PUBLIQUES — vignette et affiche
  // JPEG, ids 16 hex validés côté bot ; 401 AVANT ce correctif : les
  // vignettes 9.57 n'ont JAMAIS été joignables publiquement, cause des
  // zones grises restantes).
  if (/^\/(?:d|api\/media\/download|b|t|p)\//.test(pathname)) {
    proxyToBot(req, res);
    return;
  }

  if (pathname === "/api/health") {
    json(res, 200, {
      status: "ok",
      app: "nv",
      mode: "supervisor",
      botState: updating ? "updating" : bot.state,
      pid: process.pid,
      uptimeSeconds: Math.floor(process.uptime()),
    });
    return;
  }

  // Auth
  if (pathname === "/api/auth/login" && req.method === "POST") {
    const ip = clientIp(req);
    const userAgent = String(req.headers["user-agent"] || "");
    if (loginThrottled(ip)) {
      recordLogin({
        account: "?",
        kind: "owner",
        success: false,
        reason: "limite de tentatives (429)",
        ip,
        ua: userAgent,
      });
      json(res, 429, { error: "Trop de tentatives — réessaie dans une minute." });
      return;
    }
    const body = await bodyReader(req);
    let payload: any;
    try {
      payload = JSON.parse(body || "{}");
    } catch {
      json(res, 400, { error: "Requête invalide." });
      return;
    }

    // ── OWNER : jeton NV_TOKEN (mécanisme d'origine, inchangé) ──────────────
    if (payload?.token !== undefined) {
      if (String(payload.token || "") !== env.panelToken) {
        recordLogin({
          account: "owner",
          kind: "owner",
          success: false,
          reason: "jeton invalide",
          ip,
          ua: userAgent,
        });
        recordAudit({
          actor: "anonyme",
          action: "login_owner",
          result: "error",
          reason: "jeton invalide",
          ip,
        });
        json(res, 401, { error: "Jeton invalide." });
        return;
      }
      const session = createSession("owner", "owner", ip, userAgent);
      session.loginEventId = recordLogin({
        account: "owner",
        kind: "owner",
        success: true,
        ip,
        ua: userAgent,
        sessionId: session.id,
        expiresAt: session.expiresAt,
      }).id;
      auditAction(session, "login_owner", {});
      res.writeHead(200, {
        "content-type": "application/json",
        "set-cookie": `nv_session=${session.id}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${SESSION_TTL_MS / 1000}`,
      });
      res.end(JSON.stringify({ ok: true, kind: "owner" }));
      return;
    }

    // ── SOUS-ADMIN : username + mot de passe + id Telegram (les TROIS) ─────
    // Message d'erreur UNIQUE pour tout échec d'identifiants : jamais d'indice
    // sur le champ fautif. Le tgId est un identifiant d'ASSOCIATION au compte
    // (pas une preuve d'identité Telegram).
    const username = String(payload?.username || "").trim();
    const password = String(payload?.password || "");
    const tgId = String(payload?.tgId || "").trim();
    const account = findAccount(username);
    const credsOk =
      Boolean(account) && verifyPassword(password, account!.passwordHash) && account!.tgId === tgId;
    if (!credsOk) {
      recordLogin({
        account: username || "?",
        tgId: account ? maskId(account.tgId) : undefined,
        kind: "subadmin",
        success: false,
        reason: "identifiants invalides",
        ip,
        ua: userAgent,
      });
      recordAudit({
        actor: username || "?",
        action: "login_account",
        result: "error",
        reason: "identifiants invalides",
        ip,
      });
      // 9.54 : rafale d'échecs (≥ 3 en 10 min, même compte) → alerte owner.
      const tenMinAgo = Date.now() - 10 * 60_000;
      const recentFails = listLogins().filter(
        (e) =>
          !e.success &&
          e.account.toLowerCase() === (username || "?").toLowerCase() &&
          e.at >= tenMinAgo,
      ).length;
      if (recentFails >= 3) {
        pushNotification(
          "security",
          "Tentatives de connexion répétées",
          `${recentFails} échec(s) de login en 10 min pour le compte « ${username || "?"} » depuis ${ip}.`,
        );
      }
      json(res, 401, { error: "Identifiants invalides." });
      return;
    }
    const status = accountStatusEffective(account, Date.now());
    if (status !== "active") {
      const reason =
        status === "disabled"
          ? "compte désactivé"
          : status === "expired"
            ? "compte expiré"
            : "mot de passe non défini (réinitialisation nécessaire)";
      recordLogin({
        account: username,
        tgId: maskId(account!.tgId),
        kind: "subadmin",
        success: false,
        reason,
        ip,
        ua: userAgent,
      });
      recordAudit({
        actor: username,
        actorTgId: account!.tgId,
        action: "login_account",
        result: "error",
        reason,
        ip,
      });
      json(res, 403, { error: `Connexion refusée : ${reason}.` });
      return;
    }
    // 9.54 : maintenance — un NOUVEAU login sous-admin est refusé pendant que
    // le mode est actif (le propriétaire, lui, se connecte toujours par jeton).
    if (loadDashSettings().maintenance.enabled) {
      recordLogin({
        account: username,
        tgId: maskId(account!.tgId),
        kind: "subadmin",
        success: false,
        reason: "maintenance active",
        ip,
        ua: userAgent,
      });
      json(res, 503, { error: loadDashSettings().maintenance.message, maintenance: true });
      return;
    }
    // Nouvelle IP pour ce compte ? (comparaison avec les connexions RÉUSSIES passées)
    const knownIps = new Set(
      listLogins()
        .filter((e) => e.success && e.account.toLowerCase() === username.toLowerCase())
        .map((e) => e.ip),
    );
    if (!knownIps.has(ip)) {
      pushNotification(
        "security",
        "Connexion depuis une nouvelle adresse IP",
        `Le compte « ${username} » s'est connecté depuis ${ip}${knownIps.size > 0 ? " (adresse inconnue jusqu'ici)" : " (première connexion)"}.`,
      );
    }
    // Limite de sessions : politique PRÉVISIBLE — la plus ancienne est révoquée.
    // incoming=1 : la session EN COURS de création compte dans la limite.
    for (const evict of sessionsToEvictForLimit(
      activeSessionsOf(username),
      account!.sessionLimit,
      1,
    )) {
      revokeSession(evict.id, "limite de sessions atteinte");
      auditAction(null, "session_evicted_limit", {
        target: username,
        reason: "limite de sessions atteinte",
      });
    }
    const session = createSession("subadmin", account!.username, ip, userAgent);
    session.loginEventId = recordLogin({
      account: account!.username,
      tgId: maskId(account!.tgId),
      kind: "subadmin",
      success: true,
      ip,
      ua: userAgent,
      sessionId: session.id,
      expiresAt: session.expiresAt,
    }).id;
    const accounts = listAccounts();
    const fresh = accounts.find((a) => a.username === account!.username);
    if (fresh) {
      fresh.lastLoginAt = Date.now();
      saveAccounts(accounts);
    }
    auditAction(session, "login_account", {});
    res.writeHead(200, {
      "content-type": "application/json",
      "set-cookie": `nv_session=${session.id}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${SESSION_TTL_MS / 1000}`,
    });
    res.end(
      JSON.stringify({
        ok: true,
        kind: "subadmin",
        mustChangePassword: account!.mustChangePassword,
      }),
    );
    return;
  }

  // 9.54 : identité de la session courante (après login, ou cookie persistant).
  if (pathname === "/api/auth/me" && req.method === "GET") {
    const session = sessionFromRequest(req);
    if (!session) {
      json(res, 401, { error: "Authentification requise." });
      return;
    }
    // Mode maintenance : le refus est SERVEUR, à CHAQUE requête (le front s'en
    // sert pour afficher le bandeau — réponse 503 explicite, pas un 200 muet).
    if (maintenanceBlocks(session)) {
      json(res, 503, { error: loadDashSettings().maintenance.message, maintenance: true });
      return;
    }
    const maintenance = loadDashSettings().maintenance;
    if (session.kind === "owner") {
      json(res, 200, {
        ok: true,
        kind: "owner",
        username: "owner",
        permissions: ["*"],
        maintenance,
        notifyCount: unreadNotificationsOf(session),
      });
      return;
    }
    const account = findAccount(session.username);
    if (!account) {
      json(res, 401, { error: "Compte introuvable." });
      return;
    }
    json(res, 200, {
      ok: true,
      kind: "subadmin",
      username: account.username,
      tgId: account.tgId,
      permissions: effectivePermissions(account),
      role: account.role,
      mustChangePassword: account.mustChangePassword,
      sessionLimit: account.sessionLimit,
      maintenance,
      notifyCount: unreadNotificationsOf(session),
    });
    return;
  }

  // 9.54 : déconnexion — la session est révoquée (fin honnête dans l'historique).
  if (pathname === "/api/auth/logout" && req.method === "POST") {
    const session = sessionFromRequest(req);
    if (session) {
      revokeSession(session.id, "déconnexion");
      if (session.loginEventId) updateLoginEvent(session.loginEventId, { logoutAt: Date.now() });
      auditAction(session, "logout", {});
    }
    json(res, 200, { ok: true, message: "Déconnecté." });
    return;
  }

  // 9.54 : changement de SON mot de passe (sous-admin). Les autres sessions du
  // compte sont révoquées ; la session courante survit.
  if (pathname === "/api/auth/password" && req.method === "POST") {
    const session = sessionFromRequest(req);
    if (!session || session.kind !== "subadmin") {
      json(res, 401, { error: "Réservé aux comptes administrateurs." });
      return;
    }
    if (maintenanceBlocks(session)) {
      json(res, 503, { error: loadDashSettings().maintenance.message, maintenance: true });
      return;
    }
    const body = await bodyReader(req);
    try {
      const payload = JSON.parse(body || "{}");
      const current = String(payload?.current || "");
      const next = String(payload?.next || "");
      const account = findAccount(session.username);
      if (!account || !verifyPassword(current, account.passwordHash)) {
        auditAction(session, "password_self_change", {
          result: "error",
          reason: "mot de passe actuel incorrect",
        });
        json(res, 401, { error: "Mot de passe actuel incorrect." });
        return;
      }
      if (next.length < 8) {
        json(res, 400, { error: "Nouveau mot de passe trop court (8 caractères minimum)." });
        return;
      }
      const result = updateAccount(session.username, { password: next, mustChangePassword: false });
      if (!result.ok) {
        json(res, 400, { error: result.error });
        return;
      }
      let revoked = 0;
      for (const other of activeSessionsOf(session.username)) {
        if (other.id !== session.id) revoked += revokeSession(other.id, "mot de passe changé");
      }
      auditAction(session, "password_self_change", {
        changes: [{ field: "mot de passe", from: "(ancien)", to: "(changé par son titulaire)" }],
      });
      pushNotification(
        "security",
        "Mot de passe modifié",
        `Le compte « ${session.username} » a changé son mot de passe (${revoked} autre(s) session(s) révoquée(s)).`,
      );
      json(res, 200, {
        ok: true,
        message: `Mot de passe changé — ${revoked} autre(s) session(s) déconnectée(s).`,
      });
    } catch {
      json(res, 400, { error: "Requête invalide." });
    }
    return;
  }

  // Dashboard (9.59 : application MULTI-PAGES) — fichiers statiques servis
  // directement depuis nv/dashboard : login.html public (le formulaire de
  // login vit dans la page, le jeton n'y transite qu'au POST), toutes les
  // autres pages + assets publics SANS session (une page HTML n'embarque
  // aucune donnée : les données ne sortent que par /api/*, protégées).
  // Le fragment après # reste au navigateur ; une requête "login.html/x"
  // n'accède qu'à login.html.
  if (req.method === "GET" || req.method === "HEAD") {
    // Compatibilité : / et /index.html servent le tableau de bord.
    if (pathname === "/" || pathname === "/index.html") pathname = "/dashboard.html";
    if (pathname === "/login") pathname = "/login.html";
    if (serveDashboardFile(pathname, req, res)) return;
  }

  const session = sessionFromRequest(req);
  if (!session) {
    json(res, 401, { error: "Authentification requise." });
    return;
  }
  // 9.54 : mode maintenance — les sous-admins sont bloqués (message affiché),
  // le propriétaire garde TOUT. Une session déjà ouverte ne contourne rien :
  // le refus est serveur, à chaque requête.
  if (maintenanceBlocks(session)) {
    json(res, 503, { error: loadDashSettings().maintenance.message, maintenance: true });
    return;
  }

  // État (bot + file + liens) — 9.54 : lecture conditionnée à dashboard.overview.
  if (pathname === "/api/status" && req.method === "GET") {
    if (!hasPerm(session, "dashboard.overview")) {
      json(res, 403, { error: "Module non autorisé pour ce compte." });
      return;
    }
    const live = await botLiveStatus();
    json(res, 200, {
      bot: {
        state: updating ? "updating" : bot.state,
        pid: bot.child?.pid ?? null,
        uptimeSeconds:
          bot.state === "running" || bot.state === "starting"
            ? Math.floor((Date.now() - bot.startedAt) / 1000)
            : 0,
        restarts: bot.restarts,
        configured: {
          ownerId: env.ownerId ? "✓" : "✗",
          telegram: env.telegramToken ? "✓" : "✗",
          publicUrl: env.publicUrl || null,
        },
      },
      health: live.health,
      downloads: live.downloads,
    });
    return;
  }

  if (pathname === "/api/downloads" && req.method === "GET") {
    if (!hasPerm(session, "downloads.view") && !hasPerm(session, "queue.view")) {
      json(res, 403, { error: "Module non autorisé pour ce compte." });
      return;
    }
    proxyToBot(req, res);
    return;
  }

  // 9.53/9.54 : USER MANAGER (utilisateurs TELEGRAM du bot) — la LISTE est
  // consultable par les sous-admins avec « users.view » (lecture seule) ; les
  // actions (ban/unban/subadmin/wipe) restent OWNER UNIQUEMENT, vérifiées ICI
  // en plus du bot. Le serveur du bot écoute sur 127.0.0.1 : aucune de ces
  // routes n'est atteignable directement de l'extérieur.
  if (/^\/api\/users(\/|$)/.test(pathname)) {
    if (req.method === "GET" && pathname === "/api/users") {
      if (!hasPerm(session, "users.view")) {
        json(res, 403, { error: "Module non autorisé pour ce compte." });
        return;
      }
      proxyToBot(req, res);
      return;
    }
    if (!isOwnerSession(session)) {
      json(res, 403, { error: "Action réservée au propriétaire." });
      return;
    }
    const body = await bodyReader(req);
    try {
      const payload = JSON.parse(body || "{}");
      const action = pathname.split("/").filter(Boolean).pop() || "users";
      auditAction(session, `users_${action}`, {
        target: payload?.tgId != null ? String(payload.tgId) : undefined,
      });
      await proxyJsonToBot(req.method, pathname, payload, res);
    } catch {
      json(res, 400, { error: "Requête invalide." });
    }
    return;
  }

  // Actions techniques (start/stop/restart/update) : OWNER UNIQUEMENT —
  // jamais attribuables par permission (elles n'existent pas dans la liste).
  if (pathname === "/api/bot/start" && req.method === "POST") {
    if (!isOwnerSession(session)) {
      json(res, 403, { error: "Action réservée au propriétaire." });
      return;
    }
    const result = await startBot();
    auditAction(session, "bot_start", { result: result.ok ? "ok" : "error", reason: result.error });
    json(res, result.ok ? 200 : 400, result.ok ? { ok: true, message: "Bot lancé." } : result);
    return;
  }
  if (pathname === "/api/bot/stop" && req.method === "POST") {
    if (!isOwnerSession(session)) {
      json(res, 403, { error: "Action réservée au propriétaire." });
      return;
    }
    await stopBot();
    auditAction(session, "bot_stop", {});
    json(res, 200, { ok: true, message: "Bot arrêté." });
    return;
  }
  if (pathname === "/api/bot/restart" && req.method === "POST") {
    if (!isOwnerSession(session)) {
      json(res, 403, { error: "Action réservée au propriétaire." });
      return;
    }
    await stopBot();
    const result = await startBot();
    auditAction(session, "bot_restart", { result: result.ok ? "ok" : "error" });
    json(res, result.ok ? 200 : 400, result.ok ? { ok: true, message: "Bot redémarré." } : result);
    return;
  }
  if (pathname === "/api/system/update" && req.method === "POST") {
    if (!isOwnerSession(session)) {
      json(res, 403, { error: "Action réservée au propriétaire." });
      return;
    }
    auditAction(session, "system_update", {});
    const result = await runUpdate();
    auditAction(session, "system_update", {
      result: result.ok ? "ok" : "error",
      reason: result.error,
    });
    json(res, result.ok ? 200 : 400, result);
    return;
  }

  if (pathname === "/api/logs" && req.method === "GET") {
    if (!hasPerm(session, "logs.view")) {
      json(res, 403, { error: "Module non autorisé pour ce compte." });
      return;
    }
    json(res, 200, {
      lines: LOG_RING.slice(
        -Math.max(1, Math.min(300, Number(url.searchParams.get("tail") || 120))),
      ),
    });
    return;
  }

  if (pathname === "/api/metrics" && req.method === "GET") {
    if (!hasPerm(session, "dashboard.statistics")) {
      json(res, 403, { error: "Module non autorisé pour ce compte." });
      return;
    }
    const mem = process.memoryUsage();
    json(res, 200, {
      supervisor: {
        rssMB: Math.round(mem.rss / 1048576),
        heapMB: Math.round(mem.heapUsed / 1048576),
        pid: process.pid,
      },
      host: {
        totalMB: Math.round(os.totalmem() / 1048576),
        freeMB: Math.round(os.freemem() / 1048576),
        loadavg1: os.loadavg()[0],
      },
      botRestarts: bot.restarts,
    });
    return;
  }

  // Éditeur d'env (liste blanche, secrets masqués, écriture seule) — OWNER.
  if (pathname === "/api/env" && req.method === "GET") {
    if (!isOwnerSession(session)) {
      json(res, 403, { error: "Configuration technique réservée au propriétaire." });
      return;
    }
    json(res, 200, { env: maskNvEnvForDashboard(readNvEnvFile()) });
    return;
  }
  if (pathname === "/api/env" && req.method === "POST") {
    if (!isOwnerSession(session)) {
      json(res, 403, { error: "Configuration technique réservée au propriétaire." });
      return;
    }
    const body = await bodyReader(req);
    try {
      const payload = JSON.parse(body || "{}");
      const current = readNvEnvFile();
      const next: Record<string, string> = { ...current };
      let applied = 0;
      let skippedEmptySecret = 0;
      for (const key of NV_ENV_KEYS) {
        if (!(key in payload)) continue;
        const value = String(payload[key] ?? "");
        const trimmed = value.trim();
        const isSecret = key === "NV_TELEGRAM_TOKEN" || key === "NV_TOKEN";
        // 9.31 (terrain 13/12) : le champ secret du dashboard était
        // PRÉ-REMPLI du masque « •••••••• » — à la soumission le masque était
        // réécrit TEL QUEL dans nv/.env : token de 8 puces, getMe 401 en
        // boucle, bot mort, dashboard figé. Un secret vide OU composé de
        // puces = INCHANGÉ, quel que soit le client (défense côté serveur).
        const maskedOut = /^[•·]+$/.test(trimmed);
        if (isSecret && (!trimmed || maskedOut)) {
          skippedEmptySecret++;
          continue;
        }
        // 9.31 : jeton Telegram manifestement invalide → refus franc (même
        // règle que `nv env` en CLI) plutôt qu'un bot mort au redémarrage.
        if (key === "NV_TELEGRAM_TOKEN" && !/^[0-9]+:[A-Za-z0-9_-]{30,}$/.test(trimmed)) {
          json(res, 400, {
            error:
              "NV_TELEGRAM_TOKEN invalide — format 123456789:AAE… (laisse vide ou •••••••• pour garder l'actuel).",
          });
          return;
        }
        // 9.53 : liste de sous-administrateurs — ids numériques séparés par
        // des virgules/espaces (vide = aucun). Entrées invalides refusées
        // FRANCHEMENT côté serveur (même règle que nv env / le dashboard).
        if (
          key === "NV_AUTHORIZED_USERS" &&
          trimmed &&
          !/^(\s*\d+\s*)(,\s*\d+\s*)*$/.test(trimmed)
        ) {
          json(res, 400, {
            error:
              "NV_AUTHORIZED_USERS : ids numériques séparés par des virgules (ex. 111,222) — vide pour aucun.",
          });
          return;
        }
        next[key] = trimmed;
        applied++;
      }
      if (applied === 0) {
        if (skippedEmptySecret > 0) {
          // No-op honnête : uniquement des secrets laissés vides (= inchangés).
          json(res, 200, { ok: true, message: "Aucun changement (secret vide = inchangé)." });
          return;
        }
        json(res, 400, { error: "Aucune clé valide fournie." });
        return;
      }
      writeNvEnvFile(next);
      auditAction(session, "env_update", { reason: `${applied} clé(s)` });
      pushLog(`[nv:sup] env mis à jour (${applied} clé(s)) — redémarrage du bot…`);
      // 9.51 (audit B11) : NV_PORT ne s'applique qu'au prochain démarrage du
      // SUPERVISEUR (le serveur écoute déjà sur l'ancien port) — message
      // honnête au lieu d'un silence trompeur.
      const portChanged =
        "NV_PORT" in payload && String(payload.NV_PORT ?? "").trim() !== String(env.port);
      await stopBot();
      Object.assign(env, readNvEnv());
      await startBot();
      json(res, 200, {
        ok: true,
        message: portChanged
          ? "Environnement enregistré — bot redémarré. ⚠️ NV_PORT prendra effet au prochain redémarrage du superviseur (nv restart)."
          : "Environnement enregistré — bot redémarré.",
      });
    } catch (e: any) {
      json(res, 400, { error: `Requête invalide : ${e?.message || e}` });
    }
    return;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 9.54 : ADMIN MANAGER (comptes du dashboard) — OWNER UNIQUEMENT.
  // Les sous-admins ne peuvent JAMAIS gérer d'autres comptes ; le OWNER n'est
  // pas un compte ici (jeton NV_TOKEN) : impossible à supprimer/modifier.
  // ═══════════════════════════════════════════════════════════════════════════
  // ── 9.54b : ids Telegram AUTORISÉS (NV_AUTHORIZED_USERS) pour le sélecteur
  // du Admin Manager. OWNER UNIQUEMENT. Retourne UNIQUEMENT les ids (jamais
  // les autres clés de l'ENV — pas de secret exposé) + l'association courante
  // des comptes dashboard (marqueur « déjà pris »). Relecture DISK à chaque
  // appel : un changement d'ENV (dashboard ou édition manuelle du .env) est
  // visible au prochain ouverture du formulaire, sans redémarrage.
  // La liste d'autorisation Telegram et les comptes dashboard restent deux
  // systèmes SÉPARÉS : rien n'est ajouté/retiré de NV_AUTHORIZED_USERS ici.
  if (pathname === "/api/dash/tgids" && req.method === "GET") {
    if (!isOwnerSession(session)) {
      json(res, 403, { error: "Réservé au propriétaire." });
      return;
    }
    const raw = readNvEnvFile();
    const authorized = parseAuthorizedIds(raw.NV_AUTHORIZED_USERS || "", env.ownerId);
    const accounts = listAccounts();
    const items = authorized.map((id) => {
      const holder = accounts.find((a) => String(a.tgId || "").trim() === id);
      return { tgId: id, inUseBy: holder ? holder.username : null };
    });
    json(res, 200, { ok: true, items, total: items.length });
    return;
  }
  if (pathname === "/api/dash/accounts" && req.method === "GET") {
    if (!isOwnerSession(session)) {
      json(res, 403, { error: "Réservé au propriétaire." });
      return;
    }
    const accounts = listAccounts().map((a) => ({
      username: a.username,
      tgId: a.tgId,
      status: a.status,
      effectiveStatus: accountStatusEffective(a, Date.now()),
      role: a.role,
      permissions: effectivePermissions(a),
      overrides: a.overrides,
      createdAt: a.createdAt,
      modifiedAt: a.modifiedAt,
      expiresAt: a.expiresAt ?? null,
      sessionLimit: a.sessionLimit,
      mustChangePassword: a.mustChangePassword || !a.passwordHash,
      lastLoginAt: a.lastLoginAt ?? null,
      activeSessions: activeSessionsOf(a.username).length,
    }));
    json(res, 200, { ok: true, accounts });
    return;
  }
  if (pathname === "/api/dash/accounts" && req.method === "POST") {
    if (!isOwnerSession(session)) {
      json(res, 403, { error: "Réservé au propriétaire." });
      return;
    }
    const body = await bodyReader(req);
    try {
      const payload = JSON.parse(body || "{}");
      const result = createAccount({
        username: String(payload?.username || ""),
        password: String(payload?.password || ""),
        tgId: String(payload?.tgId || ""),
        role: payload?.role,
        overrides: payload?.overrides,
        expiresAt: payload?.expiresAt ?? null,
        sessionLimit: payload?.sessionLimit,
      });
      if (!result.ok) {
        auditAction(session, "account_create", {
          target: String(payload?.username || "?"),
          result: "error",
          reason: result.error,
        });
        json(res, 400, { error: result.error });
        return;
      }
      auditAction(session, "account_create", {
        target: result.account!.username,
        changes: [
          { field: "profil", to: result.account!.role },
          {
            field: "permissions",
            to: `${effectivePermissions(result.account!).length} accordée(s)`,
          },
          { field: "limite de sessions", to: String(result.account!.sessionLimit) },
          {
            field: "expiration",
            to: result.account!.expiresAt
              ? new Date(result.account!.expiresAt).toISOString()
              : "jamais",
          },
        ],
      });
      pushNotification(
        "security",
        "Nouveau compte administrateur",
        `Le propriétaire a créé le compte « ${result.account!.username} » (Telegram ${maskId(result.account!.tgId)}, profil ${result.account!.role}).`,
      );
      json(res, 200, {
        ok: true,
        message: `Compte « ${result.account!.username} » créé — mot de passe à changer au premier login.`,
      });
    } catch {
      json(res, 400, { error: "Requête invalide." });
    }
    return;
  }
  if (pathname === "/api/dash/accounts/update" && req.method === "POST") {
    if (!isOwnerSession(session)) {
      json(res, 403, { error: "Réservé au propriétaire." });
      return;
    }
    const body = await bodyReader(req);
    try {
      const payload = JSON.parse(body || "{}");
      const username = String(payload?.username || "");
      const patch: AccountPatch = {};
      if (payload?.tgId !== undefined) patch.tgId = String(payload.tgId);
      if (payload?.role !== undefined) patch.role = payload.role;
      if (payload?.overrides !== undefined) patch.overrides = payload.overrides;
      if (payload?.status !== undefined) patch.status = payload.status;
      if (payload?.expiresAt !== undefined)
        patch.expiresAt = payload.expiresAt === null ? null : Number(payload.expiresAt);
      if (payload?.sessionLimit !== undefined) patch.sessionLimit = Number(payload.sessionLimit);
      // "" (chaîne vide explicite) = réinitialisation SANS nouveau mot de passe.
      if (
        payload?.password !== undefined &&
        (String(payload.password).length > 0 || payload.password === "")
      ) {
        patch.password = String(payload.password);
      }
      if (payload?.mustChangePassword !== undefined)
        patch.mustChangePassword = Boolean(payload.mustChangePassword);
      const result = updateAccount(username, patch);
      if (!result.ok) {
        auditAction(session, "account_update", {
          target: username,
          result: "error",
          reason: result.error,
        });
        json(res, 400, { error: result.error });
        return;
      }
      auditAction(session, "account_update", { target: username, changes: result.changes });
      // Révocations nécessaires : désactivation, reset mot de passe, changement
      // d'id associé. Un simple changement de permissions est effectif SANS
      // révocation (les permissions sont relues à CHAQUE requête).
      let revoked = 0;
      if (patch.status === "disabled" || patch.password !== undefined || patch.tgId !== undefined) {
        revoked = revokeSessionsOf(
          username,
          patch.status === "disabled"
            ? "compte désactivé"
            : patch.password !== undefined
              ? "mot de passe réinitialisé"
              : "id Telegram associé modifié",
        );
      }
      if (patch.status !== undefined) {
        pushNotification(
          "security",
          patch.status === "disabled" ? "Compte désactivé" : "Compte réactivé",
          `Le compte « ${username} » est maintenant ${patch.status === "disabled" ? "désactivé" : "actif"}${revoked ? ` — ${revoked} session(s) révoquée(s)` : ""}.`,
        );
      }
      if (patch.password !== undefined) {
        pushNotification(
          "security",
          "Mot de passe réinitialisé",
          `Le mot de passe du compte « ${username} » a été réinitialisé par le propriétaire — ${revoked} session(s) révoquée(s), changement obligatoire au prochain login.`,
        );
      }
      if (result.account && accountStatusEffective(result.account, Date.now()) !== "active") {
        revoked += revokeSessionsOf(username, "compte non actif");
      }
      json(res, 200, {
        ok: true,
        message: `Compte « ${username} » mis à jour${revoked > 0 ? ` — ${revoked} session(s) révoquée(s)` : ""}.`,
      });
    } catch {
      json(res, 400, { error: "Requête invalide." });
    }
    return;
  }
  if (pathname === "/api/dash/accounts/delete" && req.method === "POST") {
    if (!isOwnerSession(session)) {
      json(res, 403, { error: "Réservé au propriétaire." });
      return;
    }
    const body = await bodyReader(req);
    try {
      const payload = JSON.parse(body || "{}");
      const username = String(payload?.username || "");
      const revoked = revokeSessionsOf(username, "compte supprimé");
      const result = deleteAccount(username);
      if (!result.ok) {
        auditAction(session, "account_delete", {
          target: username,
          result: "error",
          reason: result.error,
        });
        json(res, 400, { error: result.error });
        return;
      }
      auditAction(session, "account_delete", {
        target: username,
        reason: `${revoked} session(s) révoquée(s)`,
      });
      pushNotification(
        "security",
        "Compte supprimé",
        `Le compte « ${username} » a été supprimé (${revoked} session(s) révoquée(s)). Audit et historique conservés. Aucune donnée du bot Telegram n'a été touchée.`,
      );
      json(res, 200, {
        ok: true,
        message: `Compte « ${username} » supprimé — ${revoked} session(s) révoquée(s).`,
      });
    } catch {
      json(res, 400, { error: "Requête invalide." });
    }
    return;
  }

  // ── Sessions actives (OWNER) : vue complète + révocation ──────────────────
  if (pathname === "/api/dash/sessions" && req.method === "GET") {
    if (!isOwnerSession(session)) {
      json(res, 403, { error: "Réservé au propriétaire." });
      return;
    }
    const now = Date.now();
    const list = Array.from(sessions.values())
      .filter((x) => !x.revokedAt && x.expiresAt > now)
      .sort((a, b) => b.lastSeenAt - a.lastSeenAt)
      .map((x) => ({
        id: x.id,
        kind: x.kind,
        username: x.username,
        tgId: x.kind === "subadmin" ? (findAccount(x.username)?.tgId ?? null) : null,
        createdAt: x.createdAt,
        lastSeenAt: x.lastSeenAt,
        expiresAt: x.expiresAt,
        ip: x.ip,
        ...parseUserAgent(x.userAgent),
      }));
    json(res, 200, { ok: true, sessions: list });
    return;
  }
  if (pathname === "/api/dash/sessions/revoke" && req.method === "POST") {
    if (!isOwnerSession(session)) {
      json(res, 403, { error: "Réservé au propriétaire." });
      return;
    }
    const body = await bodyReader(req);
    try {
      const payload = JSON.parse(body || "{}");
      if (payload?.all === true && payload?.username) {
        const username = String(payload.username);
        const count = revokeSessionsOf(
          username,
          String(payload.reason || "révoquée par le propriétaire"),
        );
        auditAction(session, "session_revoke_all", {
          target: username,
          reason: `${count} session(s)`,
        });
        pushNotification(
          "security",
          "Sessions révoquées",
          `Toutes les sessions du compte « ${username} » ont été révoquées par le propriétaire (${count}).`,
        );
        json(res, 200, { ok: true, message: `${count} session(s) révoquée(s).` });
        return;
      }
      const id = String(payload?.sessionId || "");
      const target = sessions.get(id);
      if (!target || target.revokedAt) {
        json(res, 400, { error: "Session introuvable ou déjà révoquée." });
        return;
      }
      const count = revokeSession(id, String(payload?.reason || "révoquée par le propriétaire"));
      auditAction(session, "session_revoke", {
        target: target.username,
        reason: String(payload?.reason || "révoquée par le propriétaire"),
      });
      pushNotification(
        "security",
        "Session révoquée",
        `La session de « ${target.username} » (${target.ip}) a été révoquée par le propriétaire.`,
      );
      json(res, 200, { ok: true, message: `${count} session(s) révoquée(s).` });
    } catch {
      json(res, 400, { error: "Requête invalide." });
    }
    return;
  }

  // ── Historique des connexions (OWNER) + exports md/csv ────────────────────
  if (pathname === "/api/dash/logins" && req.method === "GET") {
    if (!isOwnerSession(session)) {
      json(res, 403, { error: "Réservé au propriétaire." });
      return;
    }
    const filters = {
      account: url.searchParams.get("account") || undefined,
      ip: url.searchParams.get("ip") || undefined,
      status: url.searchParams.get("status") || undefined,
      kind: url.searchParams.get("kind") || undefined,
      from: url.searchParams.get("from") ? Number(url.searchParams.get("from")) : undefined,
      to: url.searchParams.get("to") ? Number(url.searchParams.get("to")) : undefined,
    };
    const events = filterLoginEvents(listLogins(), filters).sort((a, b) => b.at - a.at);
    const page = Math.max(1, Number(url.searchParams.get("page") || 1));
    const perPage = Math.min(100, Math.max(10, Number(url.searchParams.get("perPage") || 50)));
    const slice = events.slice((page - 1) * perPage, (page - 1) * perPage + perPage);
    json(res, 200, {
      ok: true,
      events: slice,
      total: events.length,
      page,
      pages: Math.max(1, Math.ceil(events.length / perPage)),
    });
    return;
  }
  if (pathname === "/api/dash/logins/export" && req.method === "GET") {
    if (!isOwnerSession(session)) {
      json(res, 403, { error: "Réservé au propriétaire." });
      return;
    }
    const format = url.searchParams.get("format") === "csv" ? "csv" : "md";
    const filters = {
      account: url.searchParams.get("account") || undefined,
      ip: url.searchParams.get("ip") || undefined,
      status: url.searchParams.get("status") || undefined,
      kind: url.searchParams.get("kind") || undefined,
      from: url.searchParams.get("from") ? Number(url.searchParams.get("from")) : undefined,
      to: url.searchParams.get("to") ? Number(url.searchParams.get("to")) : undefined,
    };
    // Les exports respectent les filtres et N'EMBARQUENT AUCUN secret (pas
    // d'identifiant de session : c'est un bearer secret).
    const events = filterLoginEvents(listLogins(), filters).sort((a, b) => b.at - a.at);
    auditAction(session, "logins_export", {
      reason: `format ${format}, ${events.length} événement(s)`,
    });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    if (format === "csv") {
      res.writeHead(200, {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="nv-connexions-${stamp}.csv"`,
      });
      res.end(loginsToCsv(events));
    } else {
      res.writeHead(200, {
        "content-type": "text/markdown; charset=utf-8",
        "content-disposition": `attachment; filename="nv-connexions-${stamp}.md"`,
      });
      res.end(loginsToMarkdown(events));
    }
    return;
  }

  // ── Journal d'audit : OWNER complet ; sous-admin si « logs.view » ──────────
  if (pathname === "/api/dash/audit" && req.method === "GET") {
    if (!hasPerm(session, "logs.view")) {
      json(res, 403, { error: "Journal d'audit non autorisé pour ce compte." });
      return;
    }
    const entries = listAudit()
      .slice()
      .sort((a, b) => b.at - a.at);
    const page = Math.max(1, Number(url.searchParams.get("page") || 1));
    const perPage = Math.min(100, Math.max(10, Number(url.searchParams.get("perPage") || 50)));
    const slice = entries.slice((page - 1) * perPage, (page - 1) * perPage + perPage);
    json(res, 200, {
      ok: true,
      entries: slice,
      total: entries.length,
      page,
      pages: Math.max(1, Math.ceil(entries.length / perPage)),
    });
    return;
  }

  // ── Activité PERSONNELLE (activity.view) : ses propres entrées + ses login ─
  if (pathname === "/api/dash/activity" && req.method === "GET") {
    if (!hasPerm(session, "activity.view")) {
      json(res, 403, { error: "Module non autorisé pour ce compte." });
      return;
    }
    const me = session.kind === "owner" ? "owner" : session.username;
    const audit = listAudit()
      .filter((e) => e.actor === me)
      .sort((a, b) => b.at - a.at)
      .slice(0, 100);
    const logins = listLogins()
      .filter((e) => e.account === me)
      .sort((a, b) => b.at - a.at)
      .slice(0, 50);
    json(res, 200, { ok: true, audit, logins });
    return;
  }

  // ── Annonces (permissions announcements.*) ────────────────────────────────
  if (pathname === "/api/announcements" && req.method === "GET") {
    if (
      !hasPerm(session, "announcements.view") &&
      !hasPerm(session, "announcements.history") &&
      !isOwnerSession(session)
    ) {
      json(res, 403, { error: "Module non autorisé pour ce compte." });
      return;
    }
    json(res, 200, {
      ok: true,
      items: listAnnouncements()
        .slice()
        .sort((a, b) => b.createdAt - a.createdAt),
    });
    return;
  }
  if (pathname === "/api/announcements" && req.method === "POST") {
    if (!hasPerm(session, "announcements.create")) {
      json(res, 403, { error: "Création d'annonces non autorisée pour ce compte." });
      return;
    }
    const body = await bodyReader(req);
    try {
      const payload = JSON.parse(body || "{}");
      const actor = session.kind === "owner" ? "owner" : session.username;
      const result = createAnnouncement({
        title: String(payload?.title || ""),
        body: String(payload?.body || ""),
        createdBy: actor,
      });
      if (!result.ok) {
        auditAction(session, "announcement_create", { result: "error", reason: result.error });
        json(res, 400, { error: result.error });
        return;
      }
      auditAction(session, "announcement_create", {
        target: `annonce #${result.item!.id}`,
        reason: result.item!.title,
      });
      json(res, 200, {
        ok: true,
        message: "Annonce enregistrée (brouillon).",
        id: result.item!.id,
      });
    } catch {
      json(res, 400, { error: "Requête invalide." });
    }
    return;
  }
  if (pathname === "/api/announcements/send" && req.method === "POST") {
    if (!hasPerm(session, "announcements.send")) {
      json(res, 403, { error: "Envoi d'annonces non autorisé pour ce compte." });
      return;
    }
    const body = await bodyReader(req);
    try {
      const payload = JSON.parse(body || "{}");
      const id = Number(payload?.id);
      const chatId = Number(payload?.chatId);
      const item = listAnnouncements().find((a) => Number(a.id) === id);
      if (!item) {
        json(res, 400, { error: "Annonce introuvable." });
        return;
      }
      if (!Number.isFinite(chatId) || chatId <= 0) {
        json(res, 400, { error: "Destinataire invalide (id Telegram/chat numérique)." });
        return;
      }
      // Envoi RÉEL via le bot (son API Telegram — jamais de second moteur) :
      // le superviseur délègue au serveur interne du bot enfant.
      const text = `📣 <b>${item.title.replace(/</g, "&lt;")}</b>\n\n${item.body.replace(/&/g, "&amp;").replace(/</g, "&lt;")}`;
      const result = await proxyJsonToBot("POST", "/api/announce", { chatId, text }, res);
      const sent = result.status === 200;
      updateAnnouncement(
        id,
        sent
          ? { status: "sent", sentAt: Date.now(), sentTo: String(chatId) }
          : { status: "failed", error: `bot HTTP ${result.status}` },
      );
      auditAction(session, "announcement_send", {
        target: `annonce #${id} → ${chatId}`,
        result: sent ? "ok" : "error",
        reason: sent ? undefined : `bot HTTP ${result.status}`,
      });
      if (!sent) {
        pushNotification(
          "announcements",
          "Échec d'envoi d'annonce",
          `L'annonce « ${item.title} » n'a pas pu être envoyée (bot HTTP ${result.status}).`,
        );
      }
    } catch {
      json(res, 400, { error: "Requête invalide." });
    }
    return;
  }

  // ── Notifications : chacun voit les SIENNES (owner : tout) ─────────────────
  if (pathname === "/api/notify" && req.method === "GET") {
    const me = session.kind === "owner" ? "__owner__" : session.username;
    const items = listNotifications()
      .filter((n) => n.recipients.includes(me))
      .sort((a, b) => b.at - a.at)
      .slice(0, 100)
      .map((n) => ({ ...n, read: n.readBy.includes(me) }));
    json(res, 200, { ok: true, items });
    return;
  }
  if (pathname === "/api/notify/read" && req.method === "POST") {
    const body = await bodyReader(req);
    try {
      const payload = JSON.parse(body || "{}");
      const me = session.kind === "owner" ? "__owner__" : session.username;
      markNotificationRead(Number(payload?.id), me);
      json(res, 200, { ok: true });
    } catch {
      json(res, 400, { error: "Requête invalide." });
    }
    return;
  }

  // ── Réglages de notifications (OWNER uniquement) ──────────────────────────
  if (pathname === "/api/dash/notifysettings" && req.method === "GET") {
    if (!isOwnerSession(session)) {
      json(res, 403, { error: "Réservé au propriétaire." });
      return;
    }
    json(res, 200, {
      ok: true,
      settings: loadNotifySettings(),
      accounts: listAccounts().map((a) => a.username),
    });
    return;
  }
  if (pathname === "/api/dash/notifysettings" && req.method === "POST") {
    if (!isOwnerSession(session)) {
      json(res, 403, { error: "Réservé au propriétaire." });
      return;
    }
    const body = await bodyReader(req);
    try {
      const payload = JSON.parse(body || "{}");
      const current = loadNotifySettings();
      const validAccounts = new Set(listAccounts().map((a) => a.username));
      const changes: { field: string; from?: string; to?: string }[] = [];
      for (const cat of NOTIFY_CATEGORIES) {
        const raw = payload?.categories?.[cat];
        if (!raw || typeof raw !== "object") continue;
        const before = `${current.categories[cat].enabled ? "activée" : "désactivée"} → ${current.categories[cat].recipients.length}`;
        current.categories[cat].enabled = Boolean(raw.enabled);
        current.categories[cat].recipients = Array.isArray(raw.recipients)
          ? raw.recipients
              .map((r: unknown) => String(r))
              .filter((r: string) => validAccounts.has(r))
              .slice(0, 20)
          : [];
        const after = `${current.categories[cat].enabled ? "activée" : "désactivée"} → ${current.categories[cat].recipients.length}`;
        if (before !== after)
          changes.push({ field: NOTIFY_CATEGORY_LABELS[cat], from: before, to: after });
      }
      saveNotifySettings(current);
      auditAction(session, "notify_settings_update", { changes });
      json(res, 200, { ok: true, message: "Réglages de notifications enregistrés." });
    } catch {
      json(res, 400, { error: "Requête invalide." });
    }
    return;
  }

  // ── Mode maintenance (OWNER) ───────────────────────────────────────────────
  if (pathname === "/api/maintenance" && req.method === "GET") {
    if (!isOwnerSession(session)) {
      json(res, 403, { error: "Réservé au propriétaire." });
      return;
    }
    json(res, 200, { ok: true, ...loadDashSettings() });
    return;
  }
  if (pathname === "/api/maintenance" && req.method === "POST") {
    if (!isOwnerSession(session)) {
      json(res, 403, { error: "Réservé au propriétaire." });
      return;
    }
    const body = await bodyReader(req);
    try {
      const payload = JSON.parse(body || "{}");
      const settings = loadDashSettings();
      const enabled = Boolean(payload?.enabled);
      const message = String(payload?.message || settings.maintenance.message).slice(0, 300);
      settings.maintenance = { enabled, message };
      saveDashSettings(settings);
      auditAction(session, "maintenance", {
        changes: [
          {
            field: "mode maintenance",
            from: settings.maintenance.enabled ? "activé" : "désactivé",
            to: enabled ? "activé" : "désactivé",
          },
        ],
      });
      pushNotification(
        "adminActivity",
        enabled ? "Maintenance activée" : "Maintenance désactivée",
        enabled
          ? `Le dashboard est en maintenance : « ${message} » — les sous-admins sont bloqués, le propriétaire garde l'accès.`
          : "Maintenance terminée — l'accès est restauré selon les statuts et permissions de chaque compte.",
      );
      json(res, 200, {
        ok: true,
        message: enabled
          ? "Maintenance activée (les sous-admins sont bloqués)."
          : "Maintenance désactivée.",
      });
    } catch {
      json(res, 400, { error: "Requête invalide." });
    }
    return;
  }

  // ── Sauvegarde / restauration (OWNER uniquement, manuelle) ─────────────────
  if (pathname === "/api/backup" && req.method === "GET") {
    if (!isOwnerSession(session)) {
      json(res, 403, { error: "Réservé au propriétaire." });
      return;
    }
    const backup = buildBackup();
    auditAction(session, "backup_download", {
      reason: `${backup.payload.accounts.length} compte(s)`,
    });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "content-disposition": `attachment; filename="nv-dashboard-backup-${stamp}.json"`,
    });
    res.end(JSON.stringify(backup, null, 2));
    return;
  }
  if (pathname === "/api/backup/restore" && req.method === "POST") {
    if (!isOwnerSession(session)) {
      json(res, 403, { error: "Réservé au propriétaire." });
      return;
    }
    const body = await bodyReader(req);
    try {
      const payload = JSON.parse(body || "{}");
      const data =
        typeof payload?.data === "string" ? payload.data : JSON.stringify(payload?.data ?? null);
      const parsed = parseBackup(data);
      if (!parsed.ok) {
        auditAction(session, "backup_restore", { result: "error", reason: parsed.error });
        json(res, 400, { error: parsed.error });
        return;
      }
      const backup = parsed.backup!;
      if (payload?.confirm !== true) {
        // APERÇU : l'owner voit exactement ce qui sera restauré AVANT d'appliquer.
        json(res, 200, {
          ok: true,
          preview: true,
          createdAt: backup.createdAt,
          accounts: backup.payload.accounts.length,
          auditEntries: backup.payload.audit.length,
          announcements: backup.payload.announcements.length,
          maintenanceEnabled: Boolean(backup.payload.dashSettings?.maintenance?.enabled),
          note: "Application : les comptes restaurés n'auront AUCUN mot de passe (jamais dans la sauvegarde) — tu devras les réinitialiser. Toutes les sessions sous-admin seront révoquées. Ton accès propriétaire (jeton) est préservé.",
        });
        return;
      }
      const summary = applyBackup(backup);
      // Sessions sous-admin révoquées (comptes remplacés — jamais d'anciennes
      // sessions restaurées) ; l'owner garde sa session (jeton, hors fichiers).
      for (const s of Array.from(sessions.values())) {
        if (s.kind === "subadmin") revokeSession(s.id, "restauration de sauvegarde");
      }
      summary.sessionsRevoked = Array.from(sessions.values()).filter((x) => x.revokedAt).length;
      auditAction(session, "backup_restore", {
        changes: [
          { field: "comptes", to: String(summary.accounts) },
          { field: "audit (fusionné)", to: String(summary.auditMerged) },
          { field: "annonces", to: String(summary.announcements) },
        ],
      });
      pushNotification(
        "security",
        "Sauvegarde restaurée",
        `Restauration appliquée : ${summary.accounts} compte(s), ${summary.auditMerged} entrée(s) d'audit, ${summary.sessionsRevoked} session(s) révoquée(s). Les mots de passe doivent être réinitialisés.`,
      );
      json(res, 200, { ok: true, message: "Sauvegarde restaurée.", summary });
    } catch {
      json(res, 400, { error: "Requête invalide." });
    }
    return;
  }

  json(res, 404, { error: "not found" });
});

server.listen(env.port, "0.0.0.0", () => {
  log(`dashboard nv prêt sur http://0.0.0.0:${env.port} (données : ${nvDataDir()})`);
  // NV_NO_BOT=1 (tests) : serveur HTTP seul, sans enfant.
  if (process.env.NV_NO_BOT !== "1") void startBot();
});

let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  log("arrêt — stoppe le bot enfant…");
  await stopBot();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 8000).unref();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
