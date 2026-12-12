import express, { Request, Response } from "express";
import type { BotOverview } from "../bot/botSupervisor.js";
import {
  securityHeaders,
  hostHeaderGuard,
  createRateLimiter,
  setupPanelAuth,
  registerAuthRoutes,
  protectApiRoutes,
  registerProjectArchiveRoute,
} from "./httpMiddleware.js";
import {
  registerSystemRoutes,
  createDefaultSystemActions,
  type SystemActions,
} from "./systemRoutes.js";
import { registerEnvRoutes, createEnvEditor, type EnvEditor } from "./envRoutes.js";
import { registerYtCookiesRoutes, createYtCookiesHandler, type YtCookiesHandler } from "./ytCookiesRoutes.js";
import { registerBotsRoutes } from "./botsRoutes.js";
import type { BotsFileStore } from "../bot/botsFileStore.js";
import type { BotSlot } from "../bot/botsConfig.js";

/**
 * Multi-bots (8.75) — application panneau du process SUPERVISEUR.
 *
 * En production (server.ts), ce panneau remplace l'app mono-bot : il ne
 * contient PLUS de moteur en interne. Il garde les surfaces globales (login,
 * santé, archive projet, liste des bots) et proxifie toutes les routes par-bot
 * (état WhatsApp, pairing, commandes, batchs…) vers le moteur enfant ciblé
 * via le superviseur.
 *
 * Le frontend existant continue de fonctionner sans modification : sans
 * sélecteur `?bot=`, les requêtes partent vers le bot par défaut (le premier
 * activé de bots.json — « nebula » avec les chemins historiques).
 */

/** Surface du superviseur utilisée par le panneau (stubable en tests). */
export interface PanelSupervisor {
  getOverview(): BotOverview[];
  getDefaultBotId(): string | null;
  hasBot(id: string): boolean;
  startBot(id: string): Promise<{ ok: boolean; error?: string }>;
  stopBot(id: string): Promise<{ ok: boolean; error?: string }>;
  restartBot(id: string): Promise<{ ok: boolean; error?: string }>;
  /** 9.27 : enregistre un slot écrit dans bots.json et lance son moteur à chaud. */
  addBotSlot(slot: BotSlot): { ok: boolean; error?: string };
  /** 9.27 : arrête le moteur et retire le slot mémoire (fichier à charge de l'appelant). */
  removeBotSlot(id: string): Promise<{ ok: boolean; error?: string }>;
  proxyRequest(botId: string, req: Request, res: Response): Promise<void>;
  proxyMediaProbe(req: Request, res: Response): Promise<void>;
  fetchWhatsAppStatuses(): Promise<Record<string, Record<string, unknown> | null>>;
  describeConfig(): { source: "default" | "file"; file?: string; error?: string; total: number; enabled: number };
}

export function createPanelApp(
  supervisor: PanelSupervisor,
  systemActions?: SystemActions,
  envEditor?: EnvEditor,
  ytCookiesHandler?: YtCookiesHandler,
  botsStore?: BotsFileStore
): express.Express {
  const app = express();
  app.set("trust proxy", true);
  app.use(express.json({ limit: "32mb" }));

  // 8.78 : session panneau + headers de sécurité + garde Host-header
  // partagés avec l'app mono-bot (src/panel/httpMiddleware.ts).
  const { panelAuth } = setupPanelAuth();
  app.use(securityHeaders());
  app.use(hostHeaderGuard());

  // ---------------------------------------------------------------------------
  // Rate limiting — implémentation partagée (httpMiddleware.ts) : peer
  // socket, plafond mémoire, buckets à préfixe (audit 8.76 / SEC-03).
  // ---------------------------------------------------------------------------
  const { rateLimit } = createRateLimiter();
  app.use("/api", rateLimit(300, 60_000));
  app.post("/api/auth/login", rateLimit(8, 60_000));

  // ---------------------------------------------------------------------------
  // Session panneau (login / logout / statut) — partagé.
  // ---------------------------------------------------------------------------
  registerAuthRoutes(app, panelAuth);

  // ---------------------------------------------------------------------------
  // Santé du panneau (sonde publique — aucune information sensible).
  // Le DÉTAIL de l'erreur bots.json n'est renvoyé qu'aux requêtes
  // authentifiées (audit 8.76 / SEC-02) : la sonde publique n'expose qu'un
  // booléen de validité.
  // ---------------------------------------------------------------------------
  app.get("/api/health", (req, res) => {
    const cfg = supervisor.describeConfig();
    const payload: Record<string, unknown> = {
      status: "ok",
      mode: "panel",
      uptimeSeconds: Math.floor(process.uptime()),
      pid: process.pid,
      nodeVersion: process.version,
      botsConfigured: cfg.total,
      botsEnabled: cfg.enabled,
      botsConfigValid: !cfg.error,
    };
    if (panelAuth.isAuthenticated(req)) {
      payload.botsConfigError = cfg.error || null;
      payload.botsConfigSource = cfg.source;
    }
    res.json(payload);
  });

  // ---------------------------------------------------------------------------
  // Authentification : tout /api est protégé SAUF les liens médias publics
  // (sondés à travers les moteurs sans cookie de session) et /api/auth/.
  // ---------------------------------------------------------------------------
  protectApiRoutes(app, panelAuth);

  // ---------------------------------------------------------------------------
  // 9.2 — Section « Système » : mini-console admin (update/restart/stop/logs).
  // Routes sous /api → protégées par la session panneau ; les actions
  // destructrices ont leur propre rate limiter (4/min). Les actions lancent
  // EXACTEMENT `bash manage.sh <action>` — aucun shell construit d'entrée
  // utilisateur. Injectables pour les tests.
  // ---------------------------------------------------------------------------
  const systemActionLimiter = rateLimit(4, 60_000, "sysaction");
  registerSystemRoutes(app, {
    actions: systemActions || createDefaultSystemActions(),
    actionRateLimit: systemActionLimiter,
  });

  // 9.3 — éditeur .env : liste blanche stricte + validation par type,
  // secrets masqués (écriture seule). Édition moins destructrice que les
  // actions système → plafond plus souple (20/min).
  registerEnvRoutes(app, {
    editor: envEditor || createEnvEditor(),
    limiter: rateLimit(20, 60_000, "sysenv"),
  });

  // 9.26/9.27b : le verrou privé est PAR BOT — ses routes sont servies par
  // chaque MOTEUR (dossier de données dédié) et proxifiées ci-dessous vers le
  // bot sélectionné (?bot=). Le panneau n'écrit PLUS lui-même l'état : sans
  // proxy, la bascule tombait toujours dans le dossier du bot par défaut
  // (terrain 13/12 : « activer le mode privé du 2e bot verrouille le 1er »).

  // 9.4 — cookies YouTube collés depuis le panneau : validation Netscape
  // stricte, contenu JAMAIS renvoyé, écriture 0600 + .env automatique.
  registerYtCookiesRoutes(app, {
    handler: ytCookiesHandler || createYtCookiesHandler(),
    limiter: rateLimit(10, 60_000, "syscookies"),
  });

  // ---------------------------------------------------------------------------
  // API: vue multi-bots (liste + état process + état WhatsApp fusionné)
  // ---------------------------------------------------------------------------
  app.get("/api/bots", async (_req, res) => {
    const overview = supervisor.getOverview();
    const statuses = await supervisor.fetchWhatsAppStatuses();
    res.json({
      bots: overview.map((bot) => ({
        ...bot,
        whatsapp: statuses[bot.id] || null,
        isDefault: bot.id === supervisor.getDefaultBotId(),
      })),
      config: supervisor.describeConfig(),
    });
  });

  app.post("/api/bots/:id/start", async (req, res) => {
    const result = await supervisor.startBot(req.params.id);
    if (!result.ok) return res.status(400).json(result);
    res.json({ success: true, message: `Bot « ${req.params.id} » lancé.` });
  });

  app.post("/api/bots/:id/stop", async (req, res) => {
    const result = await supervisor.stopBot(req.params.id);
    if (!result.ok) return res.status(400).json(result);
    res.json({ success: true, message: `Bot « ${req.params.id} » arrêté.` });
  });

  app.post("/api/bots/:id/restart", async (req, res) => {
    const result = await supervisor.restartBot(req.params.id);
    if (!result.ok) return res.status(400).json(result);
    res.json({ success: true, message: `Bot « ${req.params.id} » redémarré.` });
  });

  // 9.27 — création / suppression de bots depuis le dashboard (bots.json
  // réécrit validé + moteur lancé/arrêté à chaud). Mêmes gardes que les
  // actions système : session panneau + limiteur dédié (4/min).
  registerBotsRoutes(app, {
    supervisor,
    store: botsStore,
    limiter: rateLimit(4, 60_000, "sysbots"),
  });

  // ---------------------------------------------------------------------------
  // Archive projet (publique) — partagée.
  // ---------------------------------------------------------------------------
  registerProjectArchiveRoute(app);

  // ---------------------------------------------------------------------------
  // Proxy multi-bots
  // ---------------------------------------------------------------------------
  function resolveBotId(req: Request): string | null {
    const fromQuery = Array.isArray(req.query.bot) ? String(req.query.bot[0]) : req.query.bot;
    const raw = (typeof fromQuery === "string" && fromQuery.trim()) || req.get("x-nebula-bot")?.trim() || "";
    if (!raw) return supervisor.getDefaultBotId();
    if (!supervisor.hasBot(raw)) return null;
    return raw;
  }

  const proxyHandler = async (req: Request, res: Response) => {
    const botId = resolveBotId(req);
    if (!botId) {
      res.status(404).json({ error: `Bot inconnu : « ${String(req.query.bot || req.get("x-nebula-bot"))} »` });
      return;
    }
    await supervisor.proxyRequest(botId, req, res);
  };

  // Routes par-bot authentifiées → moteur enfant correspondant.
  app.all("/api/bot/*", proxyHandler);
  app.all("/api/bot", proxyHandler);
  // 9.27b — verrou privé PAR BOT : route servie par le moteur du bot
  // sélectionné (?bot= / x-nebula-bot / défaut), pas par le panneau.
  app.all("/api/system/private-lock", proxyHandler);
  app.all("/api/gemini/*", proxyHandler);
  app.all("/api/batch-downloads", proxyHandler);
  app.all("/api/batch-downloads/*", proxyHandler);
  app.all("/api/batch-downloads-stats", proxyHandler);

  // Liens médias publics (sans auth) → sondage des moteurs par jeton.
  // Rate limit dédié à bucket partagé (audit 8.76 / SEC-03) : ces routes ne
  // sont couvertes par le limiteur général (/api) que partiellement (/d/*
  // y échappe) et chaque jeton inconnu coûte une requête par moteur lancé.
  const mediaLimiter = rateLimit(120, 60_000, "media");
  app.get("/api/media/download/*", mediaLimiter, async (req, res) => {
    await supervisor.proxyMediaProbe(req, res);
  });
  app.get("/d/*", mediaLimiter, async (req, res) => {
    await supervisor.proxyMediaProbe(req, res);
  });

  return app;
}
