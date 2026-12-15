import http from "http";
import os from "os";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { spawn, ChildProcess } from "child_process";
import readline from "readline";
import { ensureNvDirs, moduleDir, nvDashboardDir, nvDataDir, nvEnvFile, nvHome, repoRoot } from "./paths.js";
import { NV_ENV_KEYS, maskNvEnvForDashboard, readNvEnv, readNvEnvFile, writeNvEnvFile } from "./env.js";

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
    log(`bot mort (${signal || `code ${code}`}) — relance dans ${Math.round(bot.backoffMs / 1000)} s`);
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
const LOGIN_MAX = 8;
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
const sessions = new Map<string, number>();

function createSession(): string {
  const id = crypto.randomBytes(24).toString("hex");
  sessions.set(id, Date.now() + SESSION_TTL_MS);
  return id;
}

// 9.51 (audit P3) : les sessions expirées ne partaient que si leur cookie
// se représentait ; les fenêtres de throttle restaient à vie. Évacuation
// périodique (unref : ne retient pas le process).
setInterval(() => {
  const now = Date.now();
  for (const [id, expiry] of sessions) if (expiry < now) sessions.delete(id);
  for (const [peer, a] of loginAttempts) if (a.resetAt < now - 60_000) loginAttempts.delete(peer);
}, 120_000).unref();

function sessionFromRequest(req: http.IncomingMessage): string | null {
  const cookie = String(req.headers.cookie || "");
  const match = /(?:^|;\s*)nv_session=([0-9a-f]{48})/.exec(cookie);
  if (!match) return null;
  const expiry = sessions.get(match[1]);
  if (!expiry || expiry < Date.now()) {
    sessions.delete(match[1]);
    return null;
  }
  sessions.set(match[1], Date.now() + SESSION_TTL_MS);
  return match[1];
}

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
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(body);
}

// ─────────────────────────────────────────────────────────────────────────────
// Proxy vers le HTTP interne du bot (liens médias + état de la file)
// ─────────────────────────────────────────────────────────────────────────────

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
      const req = http.get({ host: "127.0.0.1", port: env.mediaPort, path: p, timeout: 2000 }, (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => {
          try {
            resolve(JSON.parse(raw));
          } catch {
            resolve(null);
          }
        });
      });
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
export function updateSafetyPlan(porcelain: string): { mode: "clean" | "stash" | "refuse"; files: string[] } {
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
        'REF="$NV_UPDATE_REF"; '
          + 'if [ -z "$REF" ]; then REF=$(git rev-parse --abbrev-ref HEAD 2>/dev/null); fi; '
          + 'case "$REF" in HEAD|"") REF=main;; esac; '
          + 'echo "[nv:upd] branche : $REF"; '
          // 9.51 (P1.C) : les modifs locales sont STASHÉES avant le reset,
          // restaurées après le build. Un conflit au pop CONSERVE le stash
          // (git ne le drop pas sur échec) — jamais de perte silencieuse.
          // Un stash impossible → update REFUSÉ, arbre intact.
          + 'DIRTY=$(git status --porcelain 2>/dev/null | head -n 50); '
          + 'STASHED=0; '
          + 'if [ -n "$DIRTY" ]; then '
          + '  echo "[nv:upd] modifs locales détectées — mises de côté (git stash) :"; echo "$DIRTY"; '
          + '  if git stash push -u -m "nv-update $(date -u +%FT%TZ)" >/dev/null 2>&1; then STASHED=1; '
          + '  else echo "[nv:upd] STASH IMPOSSIBLE — update REFUSÉ (modifs locales protégées)."; exit 1; fi; '
          + 'fi; '
          + 'if ! (git fetch origin "$REF" && git reset --hard FETCH_HEAD); then '
          + '  echo "[nv:upd] fetch/reset impossible."; '
          + '  if [ "$STASHED" = "1" ]; then git stash pop || echo "[nv:upd] stash conservé"; fi; '
          + '  exit 1; '
          + 'fi; '
          + 'if ! npm run build; then '
          + '  echo "[nv:upd] build échoué."; '
          + '  if [ "$STASHED" = "1" ]; then git stash pop || echo "[nv:upd] stash conservé"; fi; '
          + '  exit 1; '
          + 'fi; '
          + 'if [ "$STASHED" = "1" ]; then '
          + '  git stash pop || echo "[nv:upd] CONFLIT au restaurage — modifs CONSERVÉES dans git stash (résous à la main : git stash list)"; '
          + 'fi; '
          + 'exit 0',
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

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://local");
  const pathname = url.pathname;

  // Liens médias publics (clicables sans session, comme Nebula).
  // 9.50 : + les pages de LOT (/b/<id32hex>) — chemin ÉTROIT (préfixe /b/
  // uniquement ; le bot valide l'id en 32 hex et revalide chaque épisode ;
  // aucune API protégée n'est exposée par ce proxy).
  if (/^\/(?:d|api\/media\/download|b)\//.test(pathname)) {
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
    if (loginThrottled(String(req.socket.remoteAddress || "?"))) {
      json(res, 429, { error: "Trop de tentatives — réessaie dans une minute." });
      return;
    }
    const body = await bodyReader(req);
    try {
      const payload = JSON.parse(body || "{}");
      if (String(payload?.token || "") !== env.panelToken) {
        json(res, 401, { error: "Jeton invalide." });
        return;
      }
      const session = createSession();
      res.writeHead(200, {
        "content-type": "application/json",
        "set-cookie": `nv_session=${session}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${SESSION_TTL_MS / 1000}`,
      });
      res.end(JSON.stringify({ ok: true }));
    } catch {
      json(res, 400, { error: "Requête invalide." });
    }
    return;
  }

  // Dashboard (page unique) — PUBLIC : le formulaire de login vit DANS la
  // page (le jeton n'y transite qu'au POST). Seules les routes /api/* sont
  // protégées (sinon : page 401 avant même de pouvoir se connecter).
  if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
    const file = path.join(nvDashboardDir(), "index.html");
    try {
      const html = fs.readFileSync(file, "utf-8");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(html);
    } catch {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("dashboard introuvable");
    }
    return;
  }

  if (!sessionFromRequest(req)) {
    json(res, 401, { error: "Authentification requise." });
    return;
  }

  // État (bot + file + liens)
  if (pathname === "/api/status" && req.method === "GET") {
    const live = await botLiveStatus();
    json(res, 200, {
      bot: {
        state: updating ? "updating" : bot.state,
        pid: bot.child?.pid ?? null,
        uptimeSeconds: bot.state === "running" || bot.state === "starting" ? Math.floor((Date.now() - bot.startedAt) / 1000) : 0,
        restarts: bot.restarts,
        configured: { ownerId: env.ownerId ? "✓" : "✗", telegram: env.telegramToken ? "✓" : "✗", publicUrl: env.publicUrl || null },
      },
      health: live.health,
      downloads: live.downloads,
    });
    return;
  }

  if (pathname === "/api/downloads" && req.method === "GET") {
    proxyToBot(req, res);
    return;
  }

  // 9.53 : USER MANAGER — proxifié vers le serveur interne du bot UNIQUEMENT
  // derrière la session authentifiée du dashboard (owner). Le serveur du bot
  // écoute sur 127.0.0.1 : aucune de ces routes n'est atteignable directement
  // de l'extérieur, et sans session le superviseur refuse avant de proxifier.
  if (/^\/api\/users(\/|$)/.test(pathname)) {
    proxyToBot(req, res);
    return;
  }

  if (pathname === "/api/bot/start" && req.method === "POST") {
    const result = await startBot();
    json(res, result.ok ? 200 : 400, result.ok ? { ok: true, message: "Bot lancé." } : result);
    return;
  }
  if (pathname === "/api/bot/stop" && req.method === "POST") {
    await stopBot();
    json(res, 200, { ok: true, message: "Bot arrêté." });
    return;
  }
  if (pathname === "/api/bot/restart" && req.method === "POST") {
    await stopBot();
    const result = await startBot();
    json(res, result.ok ? 200 : 400, result.ok ? { ok: true, message: "Bot redémarré." } : result);
    return;
  }
  if (pathname === "/api/system/update" && req.method === "POST") {
    const result = await runUpdate();
    json(res, result.ok ? 200 : 400, result);
    return;
  }

  if (pathname === "/api/logs" && req.method === "GET") {
    json(res, 200, { lines: LOG_RING.slice(-Math.max(1, Math.min(300, Number(url.searchParams.get("tail") || 120)))) });
    return;
  }

  if (pathname === "/api/metrics" && req.method === "GET") {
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

  // Éditeur d'env (liste blanche, secrets masqués, écriture seule)
  if (pathname === "/api/env" && req.method === "GET") {
    json(res, 200, { env: maskNvEnvForDashboard(readNvEnvFile()) });
    return;
  }
  if (pathname === "/api/env" && req.method === "POST") {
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
            error: "NV_TELEGRAM_TOKEN invalide — format 123456789:AAE… (laisse vide ou •••••••• pour garder l'actuel).",
          });
          return;
        }
        // 9.53 : liste de sous-administrateurs — ids numériques séparés par
        // des virgules/espaces (vide = aucun). Entrées invalides refusées
        // FRANCHEMENT côté serveur (même règle que nv env / le dashboard).
        if (key === "NV_AUTHORIZED_USERS" && trimmed && !/^(\s*\d+\s*)(,\s*\d+\s*)*$/.test(trimmed)) {
          json(res, 400, {
            error: "NV_AUTHORIZED_USERS : ids numériques séparés par des virgules (ex. 111,222) — vide pour aucun.",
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
