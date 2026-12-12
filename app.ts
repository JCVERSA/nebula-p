import express, { NextFunction, Request, Response } from "express";
import path from "path";
import fs from "fs";
import QRCode from "qrcode";
import AdmZip from "adm-zip";

import { getConfig, updateConfig } from "./src/bot/config.js";
import { getCommandsDir, getCommands, getCommand } from "./src/bot/commandRegistry.js";
import { getBotState, startLiveBot, stopLiveBot, retryLiveConnection, clearSessionAuth, requestPairingCode, addLog, simulateMessage, clearLogs, runAsOwnerCommand } from "./src/bot/botEngine.js";
import { getLiveSocket } from "./src/bot/liveSocket.js";
import { getWelcome, setWelcome, getGoodbye, setGoodbye, listConfiguredGroups } from "./src/bot/services/groupSettingsStore.js";
import { CARD_PRESETS, isCardPreset, cardAssetPath, renderCard } from "./src/bot/services/cardRenderer.js";

import { getCommandStats } from "./src/bot/commandStats.js";
import { getAgentHealth, getAgentMetricsTimeline } from "./src/bot/services/agentMetrics.js";
import { getAIClient, generateTextWithFallback } from "./src/bot/geminiClient.js";
import { savePanelCommand, getPanelCommandSource, exportAllPanelCommands } from "./src/bot/panelCommands.js";
import { replaceAllPanelCommands } from "./src/bot/panelCommands.js";
import { replaceStats as replaceCommandStats } from "./src/bot/commandStats.js";
import { replaceAllPolicies } from "./src/bot/groupAccessStore.js";
import { database } from "./src/bot/database.js";
import { isSafeDownloadUrl } from "./src/bot/urlSafety.js";
import {
  ALLOWED_SECRET_NAMES,
  isAllowedSecretName,
  getSecretStatus,
  setSecret,
  deleteSecret,
  maskSecret,
} from "./src/bot/secrets.js";
import { isAIConfigured as isAIEngineConfigured } from "./src/bot/geminiClient.js";
import {
  securityHeaders,
  hostHeaderGuard,
  createRateLimiter,
  setupPanelAuth,
  registerAuthRoutes,
  protectApiRoutes,
  registerProjectArchiveRoute,
} from "./src/panel/httpMiddleware.js";
import { registerPrivateLockRoutes } from "./src/panel/privateLockRoutes.js";
import { getTempDownload, touchTempDownload, updateServerBaseUrl, cleanupExpiredZipFiles, getTempStorageStats, getServerBaseUrl } from "./src/bot/tempDownloadManager.js";
import { getGroupPolicy, setGroupPolicy, listGroupPolicies } from "./src/bot/groupAccessStore.js";
import { DEFAULT_GROUP_POLICY } from "./src/bot/accessControl.js";
import { getAuditEvents, clearAudit, recordAudit } from "./src/bot/auditTrail.js";
import { getAIUsageSummary, resetAIQuota, getAIQuotaUsage, setAIQuotaOverrideGetter } from "./src/bot/aiQuota.js";
import { resetWebQuota, getWebQuotaUsage } from "./src/bot/webQuota.js";
import { getAsrUsage, resetAsrBudget } from "./src/bot/services/voiceTranscribe.js";
import {
  isBannedUser,
  listGroups,
  listUsers,
  setUserAILimit,
  setUserBanned,
  setUserMuted,
  setUserNoAnnounce,
  setUserNote,
  getUserAILimit,
} from "./src/bot/userDirectory.js";
import { isKnownOwnerLid } from "./src/bot/ownerIdentity.js";
import {
  draftAnnouncement,
  getAnnouncementHistory,
  getAnnouncementStatus,
  sendDirectMessage,
  startAnnouncement,
} from "./src/bot/services/announcementService.js";
import { loadSubscriptions, saveSubscriptions, sanitizeWatchSubscriptions } from "./src/bot/services/episodeWatchService.js";
import {
  getAllBatchJobs,
  getBatchJob,
  simulateBatchDownload,
  cancelBatchJob,
  retryBatchJob,
  retryEpisode,
  injectSimulatedError
} from "./src/bot/batchDownloadManager.js";

/**
 * Creates the Express application with all /api routes, authentication and
 * rate limiting. The entry point (server.ts) attaches the static/Vite
 * middleware and starts listening — splitting this keeps the API testable.
 */
export function createApp(): express.Express {
  const app = express();
  app.set("trust proxy", true);

  // 9.18 (M) — limite IA quotidienne personnalisée par utilisateur : le
  // répertoire est la source, aiQuota la consomme via résolveur injecté
  // (aucune dépendance circulaire, défaut = limite globale inchangée).
  setAIQuotaOverrideGetter((jid) => getUserAILimit(jid));
  app.use(express.json({ limit: "32mb" }));

  // ---------------------------------------------------------------------------
  // Panel authentication + security headers + Host-header guard (M3).
  // 8.78: ces blocs sont partagés avec l'app panneau multi-bots
  // (src/panel/httpMiddleware.ts) — une seule source de vérité.
  // ---------------------------------------------------------------------------
  const { panelAuth } = setupPanelAuth();
  app.use(securityHeaders());
  app.use(hostHeaderGuard());

  // Record host for generating valid absolute temporary download URLs.
  app.use((req: Request, _res: Response, next: NextFunction) => {
    if (req.headers.host) {
      const protocol = req.headers["x-forwarded-proto"] || req.protocol || "http";
      updateServerBaseUrl(`${protocol}://${req.get("host")}`);
    }
    next();
  });

  // Public health/readiness probe (no secrets, no state mutations).
  app.get("/api/health", (_req, res) => {
    res.json({
      status: "ok",
      uptimeSeconds: Math.floor(process.uptime()),
      pid: process.pid,
      nodeVersion: process.version,
      commands: getCommands().length,
      aiUsage: getAIUsageSummary(),
    });
  });

  // Protect all API routes (except the public media links and the auth
  // endpoints themselves) plus the project archive. The SPA shell, static
  // assets and the login page stay public.
  protectApiRoutes(app, panelAuth);

  // ---------------------------------------------------------------------------
  // Rate limiting (in-memory fixed window with memory safety ceiling) —
  // implémentation partagée (httpMiddleware.ts).
  // ---------------------------------------------------------------------------
  const { rateLimit } = createRateLimiter();
  app.use("/api", rateLimit(300, 60_000));

  // Stricter limits for expensive / abuse-prone routes
  app.post("/api/auth/login", rateLimit(8, 60_000));
  app.post("/api/bot/simulate", rateLimit(30, 60_000));
  // 9.18xx — télécommande Nova : exécution RÉELLE → plafond horaire dédié.
  app.post("/api/bot/run", rateLimit(30, 3_600_000));
  app.post("/api/bot/commands/save", rateLimit(10, 60_000));
  app.post("/api/bot/commands/generate", rateLimit(10, 60_000));
  app.get("/api/bot/download-zip", rateLimit(5, 60_000));
  app.post("/api/gemini/transcribe", rateLimit(10, 60_000));
  app.post("/api/gemini/voice-conversation", rateLimit(10, 60_000));
  app.post("/api/bot/secrets", rateLimit(10, 60_000));
  app.get("/api/bot/access", rateLimit(30, 60_000));
  app.post("/api/bot/access/:groupJid", rateLimit(20, 60_000));
  app.delete("/api/bot/secrets", rateLimit(10, 60_000));

  // 9.27b (retour terrain 13/12 : « le mode privé du 2e bot ne s'applique
  // qu'au 1er ») — les routes du verrou privé vivent dans le MOTEUR : chaque
  // enfant lit/écrit le private-lock.json de SON dossier de données
  // (NEBULA_DATA_DIR). Le panneau superviseur PROXIFIE /api/system/private-lock
  // vers le bot sélectionné (voir panelApp.ts) — fini l'écriture systématique
  // dans le dossier du bot par défaut.
  registerPrivateLockRoutes(app, { limiter: rateLimit(30, 60_000, "syslock") });

  // ---------------------------------------------------------------------------
  // Configuration helpers
  // ---------------------------------------------------------------------------
  function sanitizeConfig(input: any): Partial<any> {
    const out: any = {};
    if (typeof input?.botName === "string") {
      const name = input.botName.trim().slice(0, 40);
      if (name) out.botName = name;
    }
    if (typeof input?.prefix === "string") {
      const prefix = input.prefix.trim();
      if (!prefix || prefix.length > 2) {
        throw new Error("Prefix must be 1-2 characters long.");
      }
      out.prefix = prefix;
    }
    if (typeof input?.ownerNumber === "string") {
      out.ownerNumber = input.ownerNumber.replace(/[^0-9+]/g, "").slice(0, 16);
    }
    // 9.18jjj : identité owner du menu, réglable depuis le dashboard. Vide = efface.
    if (typeof input?.ownerName === "string") {
      out.ownerName = input.ownerName.trim().slice(0, 40);
    }
    if (typeof input?.ownerTelegram === "string") {
      out.ownerTelegram = input.ownerTelegram.trim().replace(/^@/, "").slice(0, 30);
    }
    if (typeof input?.timezone === "string") {
      const tz = input.timezone.trim();
      if (!tz) {
        out.timezone = "UTC";
      } else if (tz === "UTC" || /^[A-Za-z]+\/[A-Za-z0-9_+-]+$/.test(tz)) {
        out.timezone = tz.slice(0, 50);
      } else {
        throw new Error("Invalid timezone (IANA format expected, e.g. Europe/Paris).");
      }
    }
    if (typeof input?.botImage === "string" && /^https?:\/\//.test(input.botImage)) {
      out.botImage = input.botImage.slice(0, 500);
    }
    if (typeof input?.newsletterUrl === "string" && /^https?:\/\//.test(input.newsletterUrl)) {
      out.newsletterUrl = input.newsletterUrl.slice(0, 500);
    }
    if (typeof input?.newsletterName === "string") {
      const name = input.newsletterName.trim().slice(0, 60);
      if (name) out.newsletterName = name;
    }
    if (typeof input?.browserPlatform === "string") {
      const p = input.browserPlatform.trim().slice(0, 50);
      if (p) out.browserPlatform = p;
    }
    if (typeof input?.browserName === "string") {
      const b = input.browserName.trim().slice(0, 50);
      if (b) out.browserName = b;
    }
    if (typeof input?.browserVersion === "string") {
      const v = input.browserVersion.trim().slice(0, 40);
      if (v) out.browserVersion = v;
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // API: Panel session management (login / logout / status) — partagé.
  // ---------------------------------------------------------------------------
  registerAuthRoutes(app, panelAuth);

  // ---------------------------------------------------------------------------
  // API: Get and Update Configuration
  // ---------------------------------------------------------------------------
  app.get("/api/bot/config", (req, res) => {
    const cfg: any = { ...getConfig() };
    delete cfg.sessionString;
    res.json(cfg);
  });

  app.post("/api/bot/config", (req, res) => {
    try {
      const updated = updateConfig(sanitizeConfig(req.body));
      addLog(`⚙️ Configuration updated from panel: Bot Name: "${updated.botName}", Prefix: "${updated.prefix}"`);
      res.json(updated);
    } catch (error: any) {
      res.status(400).json({ error: error?.message || "Invalid configuration." });
    }
  });

  // ---------------------------------------------------------------------------
  // API: Secrets management (masked — raw values never leave the server)
  // ---------------------------------------------------------------------------
  app.get("/api/bot/secrets", (req, res) => {
    res.json({ secrets: ALLOWED_SECRET_NAMES.map((name) => getSecretStatus(name)) });
  });

  app.post("/api/bot/secrets", (req, res) => {
    const { name, value } = req.body ?? {};
    if (typeof name !== "string" || !isAllowedSecretName(name)) {
      return res.status(400).json({ error: "Unsupported secret name." });
    }
    if (typeof value !== "string" || !value.trim()) {
      return res.status(400).json({ error: "Secret value is required." });
    }
    const clean = value.trim();
    if (clean.length > 2000) {
      return res.status(400).json({ error: "Secret value is too long (max 2000 characters)." });
    }
    if (/[\r\n]/.test(clean)) {
      return res.status(400).json({ error: "Secret value must be a single line." });
    }
    if (clean === "MY_GEMINI_API_KEY" || clean === "YOUR_API_KEY_HERE") {
      return res.status(400).json({ error: "That looks like the placeholder value — please paste your real key." });
    }

    const result = setSecret(name, clean);
    addLog(`🔑 Secret "${name}" updated (${maskSecret(clean)}).`);
    res.json({ success: true, name, masked: maskSecret(clean), ...result });
  });

  app.delete("/api/bot/secrets", (req, res) => {
    const { name } = req.body ?? {};
    if (typeof name !== "string" || !isAllowedSecretName(name)) {
      return res.status(400).json({ error: "Unsupported secret name." });
    }
    const result = deleteSecret(name);
    addLog(`🔑 Secret "${name}" removed.`);
    res.json({ success: true, name, ...result });
  });

  // ---------------------------------------------------------------------------
  // API: Download the full project source as a ZIP (for backups/moving).
  // Auth is enforced by the global middleware above; the SPA fetches it with
  // the session cookie, so it still works inside the preview proxy.
  // ---------------------------------------------------------------------------
  registerProjectArchiveRoute(app);

  // ---------------------------------------------------------------------------
  // API: Get Connection State & QR Code
  // ---------------------------------------------------------------------------
  app.get("/api/bot/status", (req, res) => {
    res.json(getBotState());
  });

  // 8.99 — santé de l'agent IA (agrégat 24 h : décisions, dégradations,
  // latence). Aucun contenu de message. Proxifié par le panneau parent.
  app.get("/api/bot/agent-health", rateLimit(30, 60_000), (_req, res) => {
    try {
      res.json(getAgentHealth(24));
    } catch {
      res.status(500).json({ error: "Agent health unavailable." });
    }
  });

  // 9.18y (P3) — page Agent du panneau : agrégat 24 h + timeline hornaire
  // 48 h (compteurs uniquement, aucun contenu de message).
  app.get("/api/bot/agent-metrics", rateLimit(30, 60_000), (_req, res) => {
    try {
      res.json({ health: getAgentHealth(24), timeline: getAgentMetricsTimeline(48) });
    } catch {
      res.status(500).json({ error: "Agent metrics unavailable." });
    }
  });

  app.get("/api/bot/qr", async (req, res) => {
    const { qrCode } = getBotState();
    if (!qrCode) {
      return res.status(404).json({ error: "No active QR code. Start the live connection first." });
    }
    try {
      const qrUrl = await QRCode.toDataURL(qrCode, { margin: 2, width: 250 });
      res.json({ qrUrl });
    } catch (error: any) {
      res.status(500).json({ error: "Failed to generate QR code image." });
    }
  });

  // ---------------------------------------------------------------------------
  // API: Start / Stop Live Bot
  // ---------------------------------------------------------------------------
  app.post("/api/bot/start", (req, res) => {
    startLiveBot(true);
    res.json({ success: true, message: "Live bot start triggered." });
  });

  app.post("/api/bot/pair-code", async (req, res) => {
    const { phoneNumber } = req.body;
    if (typeof phoneNumber !== "string" || !phoneNumber.trim()) {
      return res.status(400).json({ error: "Please provide a valid WhatsApp phone number with country code (e.g. 1234567890 or 628123456789)." });
    }

    try {
      const result = await requestPairingCode(phoneNumber);
      if (!result.success) {
        return res.status(400).json({ error: result.error || "Failed to generate pairing code." });
      }
      res.json({
        success: true,
        code: result.code,
        expiresAt: result.expiresAt,
        message: "Pairing code generated successfully. Enter this code in WhatsApp -> Linked Devices -> Link with phone number instead."
      });
    } catch (error: any) {
      console.error("Pairing code error:", error);
      res.status(500).json({ error: error.message || "Internal server error generating pairing code." });
    }
  });

  app.post("/api/bot/stop", (req, res) => {
    stopLiveBot();
    res.json({ success: true, message: "Live bot stop triggered." });
  });

  app.post("/api/bot/clear-auth", async (req, res) => {
    try {
      const result = await clearSessionAuth();
      if (!result.success) {
        return res.status(500).json({
          success: false,
          error: result.error || "Failed to clear session authentication cache.",
          filesRemoved: result.filesRemoved,
          authDir: result.authDir,
        });
      }
      res.json({
        success: true,
        filesRemoved: result.filesRemoved,
        authDir: result.authDir,
        message: result.message,
      });
    } catch (error: any) {
      console.error("Failed to clear auth cache:", error);
      const errorMsg = error?.message || String(error);
      addLog(`❌ Server Error in /api/bot/clear-auth: ${errorMsg}`);
      res.status(500).json({ success: false, error: errorMsg });
    }
  });

  app.post("/api/bot/retry", async (req, res) => {
    try {
      const result = await retryLiveConnection();
      if (!result.success) {
        return res.status(500).json({
          success: false,
          error: result.error || "Failed to reset session and restart connection.",
          filesRemoved: result.filesRemoved,
          authDir: result.authDir,
        });
      }
      res.json({
        success: true,
        filesRemoved: result.filesRemoved,
        authDir: result.authDir,
        message: result.message,
      });
    } catch (error: any) {
      console.error("Failed to retry connection:", error);
      const errorMsg = error?.message || String(error);
      addLog(`❌ Server Error in /api/bot/retry: ${errorMsg}`);
      res.status(500).json({ success: false, error: errorMsg });
    }
  });


  // ---------------------------------------------------------------------------
  // API: Clear Logs
  // ---------------------------------------------------------------------------
  app.post("/api/bot/clear-logs", (req, res) => {
    clearLogs();
    res.json({ success: true });
  });

  // ---------------------------------------------------------------------------
  // API: Command Simulation Playground
  // ---------------------------------------------------------------------------
  app.post("/api/bot/simulate", async (req, res) => {
    const { senderName, text } = req.body;
    if (typeof text !== "string" || !text.trim()) {
      return res.status(400).json({ error: "Message text is required." });
    }
    if (text.length > 2000) {
      return res.status(400).json({ error: "Message text is too long (max 2000 characters)." });
    }
    const cleanSenderName = typeof senderName === "string" ? senderName.trim().slice(0, 40) : "Guest User";
    const result = await simulateMessage(cleanSenderName || "Guest User", text);
    res.json(result);
  });

  // ---------------------------------------------------------------------------
  // API: Télécommande Nova (9.18xx) — exécution RÉELLE comme owner.
  // Les réponses partent dans le chat WhatsApp de l'owner (canal naturel).
  // ---------------------------------------------------------------------------
  app.post("/api/bot/run", async (req, res) => {
    const { text } = req.body;
    if (typeof text !== "string" || !text.trim()) {
      return res.status(400).json({ error: "Message text is required." });
    }
    if (text.length > 500) {
      return res.status(400).json({ error: "Message text is too long (max 500 characters)." });
    }
    const result = await runAsOwnerCommand(text);
    res.status(result.ok ? 200 : 422).json(result);
  });

  // ---------------------------------------------------------------------------
  // API: List Commands (deduplicated by the registry)
  // ---------------------------------------------------------------------------
  app.get("/api/bot/commands", (req, res) => {
    const commands = getCommands().map(cmd => ({
      name: cmd.name,
      category: cmd.category,
      description: cmd.description,
      usage: cmd.usage || cmd.name,
      aliases: cmd.aliases || [],
    }));
    res.json(commands);
  });

  // ---------------------------------------------------------------------------
  // API: RoleGuard — group access policies (panel ACL)
  // ---------------------------------------------------------------------------
  app.get("/api/bot/access", (_req, res) => {
    res.json({
      policies: listGroupPolicies(),
      defaults: DEFAULT_GROUP_POLICY,
      commandIndex: getCommands().map((cmd) => ({ name: cmd.name, category: cmd.category })),
    });
  });

  app.get("/api/bot/access/:groupJid", (req, res) => {
    res.json({ groupJid: req.params.groupJid, policy: getGroupPolicy(req.params.groupJid) });
  });

  app.post("/api/bot/access/:groupJid", (req, res) => {
    try {
      const body = req.body || {};
      const policy = setGroupPolicy(req.params.groupJid, {
        defaultTo: body.defaultTo === "deny" || body.defaultTo === "allow" ? body.defaultTo : undefined,
        memberDeny: body.memberDeny,
        memberAllow: body.memberAllow,
        adminAllow: body.adminAllow,
      });
      addLog(`🛡️ RoleGuard policy updated for ${req.params.groupJid}`);
      res.json({ groupJid: req.params.groupJid, policy });
    } catch (error: any) {
      res.status(400).json({ error: error?.message || "Invalid policy." });
    }
  });

  // ---------------------------------------------------------------------------
  // API: Welcome/Goodbye cards par groupe (9.18pppp — owner, dashboard)
  // ---------------------------------------------------------------------------
  // NB : la route /preview doit être déclarée AVANT /:groupJid, sinon Express
  // matcherait "preview" comme un identifiant de groupe.
  app.get("/api/bot/group-cards/preview/:preset/:kind", rateLimit(30, 60_000), async (req, res) => {
    const preset = String(req.params.preset || "");
    const kind = String(req.params.kind || "") === "goodbye" ? "goodbye" : "welcome";
    if (!isCardPreset(preset)) return res.status(404).json({ error: "Unknown preset." });
    const asset = cardAssetPath(preset, kind);
    if (asset) return res.sendFile(asset);
    const group = String(req.query.group || "Ton Groupe").slice(0, 40);
    const user = String(req.query.user || "Membre Test").slice(0, 40);
    const buf = await renderCard({ kind, preset, userName: user, userNumber: "237600000000", groupName: group, memberCount: 42 });
    if (!buf) return res.status(503).json({ error: "Card renderer unavailable on this host." });
    res.setHeader("Content-Type", "image/png");
    res.setHeader("Cache-Control", "no-cache");
    res.send(buf);
  });

  app.get("/api/bot/group-cards", rateLimit(30, 60_000), async (_req, res) => {
    const groups = new Map<string, string>();
    try {
      const live = getLiveSocket();
      const all = live && typeof live.groupFetchAllParticipating === "function" ? await live.groupFetchAllParticipating() : null;
      if (all && typeof all === "object") {
        for (const [jid, meta] of Object.entries(all as Record<string, any>)) {
          groups.set(jid, String((meta as any)?.subject || jid));
        }
      }
    } catch {
      /* socket absent / méthode indisponible — liste de repli ci-dessous */
    }
    for (const gid of listConfiguredGroups()) if (!groups.has(gid)) groups.set(gid, gid);
    const configs: Record<string, { welcome: unknown; goodbye: unknown }> = {};
    for (const gid of groups.keys()) configs[gid] = { welcome: getWelcome(gid), goodbye: getGoodbye(gid) };
    res.json({
      presets: CARD_PRESETS,
      groups: [...groups.entries()].map(([jid, name]) => ({ jid, name })),
      configs,
    });
  });

  app.get("/api/bot/group-cards/:groupJid", rateLimit(30, 60_000), (req, res) => {
    res.json({ groupJid: req.params.groupJid, welcome: getWelcome(req.params.groupJid), goodbye: getGoodbye(req.params.groupJid) });
  });

  app.put("/api/bot/group-cards/:groupJid", rateLimit(20, 60_000), (req, res) => {
    try {
      const body = req.body || {};
      const apply = (which: "welcome" | "goodbye"): Record<string, unknown> | null => {
        const b = body[which];
        if (!b || typeof b !== "object") return null;
        const patch: Record<string, unknown> = {};
        if (typeof b.enabled === "boolean") patch.enabled = b.enabled;
        if (typeof b.text === "string") patch.text = b.text.slice(0, 400);
        if (b.card && typeof b.card === "object") {
          const card: Record<string, unknown> = {};
          if (typeof b.card.enabled === "boolean") card.enabled = b.card.enabled;
          if (typeof b.card.preset === "string") {
            if (!isCardPreset(b.card.preset)) throw new Error(`Preset inconnu : ${b.card.preset}`);
            card.preset = b.card.preset;
          }
          patch.card = card;
        }
        return Object.keys(patch).length > 0 ? patch : null;
      };
      const w = apply("welcome");
      if (w) setWelcome(req.params.groupJid, w as any);
      const g = apply("goodbye");
      if (g) setGoodbye(req.params.groupJid, g as any);
      addLog(`🖼️ [Group Cards] Config updated for ${req.params.groupJid}`);
      res.json({ groupJid: req.params.groupJid, welcome: getWelcome(req.params.groupJid), goodbye: getGoodbye(req.params.groupJid) });
    } catch (error: any) {
      res.status(400).json({ error: error?.message || "Invalid card config." });
    }
  });

  // ---------------------------------------------------------------------------
  // API: Security audit trail (bounded ring, append-only to server)
  // ---------------------------------------------------------------------------
  app.get("/api/bot/audit", rateLimit(30, 60_000), (req, res) => {
    const limit = Math.min(parseInt(String(req.query.limit || "100"), 10) || 100, 500);
    res.json({ events: getAuditEvents(limit) });
  });

  app.delete("/api/bot/audit", rateLimit(5, 60_000), (req, res) => {
    clearAudit();
    recordAudit("panel", "audit.clear", "panel", "Audit trail cleared by operator");
    addLog("🧹 Audit trail cleared from panel.");
    res.json({ success: true });
  });

  // ---------------------------------------------------------------------------
  // API: Backup / restore (config sanitized, no secrets, no session material)
  // ---------------------------------------------------------------------------
  app.get("/api/bot/backup", rateLimit(5, 60_000), (req, res) => {
    const cfg: any = { ...getConfig() };
    delete cfg.sessionString;
    res.json({
      format: "nebula-backup@1",
      exportedAt: new Date().toISOString(),
      config: cfg,
      aiUsage: getAIUsageSummary(),
      // B1 fix (2026-09-01): the export used to omit every section the
      // restore could apply — backups were near-useless. Now lossless for:
      groups: database.getAllGroups(),
      warnings: database.getAllWarnings(),
      stats: getCommandStats(),
      accessPolicies: listGroupPolicies(),
      panelCommands: exportAllPanelCommands(),
      watchSubscriptions: loadSubscriptions()
    });
  });

  app.post("/api/bot/backup/restore", rateLimit(5, 60_000), (req, res) => {
    try {
      const body = req.body || {};
      if (body.format !== "nebula-backup@1" || typeof body !== "object") {
        return res.status(400).json({ error: "Unsupported backup format." });
      }
      const applied: string[] = [];

      if (body.config && typeof body.config === "object") {
        const cfg: any = { ...body.config };
        delete cfg.sessionString;
        updateConfig(sanitizeConfig(cfg));
        applied.push("config");
      }
      if (body.groups && typeof body.groups === "object" && Object.keys(body.groups).length <= 5000) {
        applied.push(`groups:${database.replaceAllGroups(body.groups)}`);
      }
      if (body.warnings && typeof body.warnings === "object" && Object.keys(body.warnings).length <= 2000) {
        applied.push(`warnings:${database.replaceAllWarnings(body.warnings)}`);
      }
      if (body.stats && typeof body.stats === "object") {
        applied.push(`stats:${replaceCommandStats(body.stats)}`);
      }
      if (body.accessPolicies && typeof body.accessPolicies === "object") {
        applied.push(`policies:${replaceAllPolicies(body.accessPolicies)}`);
      }
      if (Array.isArray(body.watchSubscriptions)) {
        const clean = sanitizeWatchSubscriptions(body.watchSubscriptions);
        saveSubscriptions(clean);
        applied.push(`watch:${clean.length}`);
      }
      if (Array.isArray(body.panelCommands)) {
        const result = replaceAllPanelCommands(body.panelCommands);
        applied.push(`commands:${result.count}`);
        if (result.errors.length > 0) {
          console.warn(`[Backup] Some panel commands skipped during restore:`, result.errors);
        }
      }
      recordAudit("panel", "backup.restore", "panel", `Applied: ${applied.join(", ")}`);
      addLog(`♻️ Backup restored from panel: ${applied.join(", ")}`);
      res.json({ success: true, applied });
    } catch (error: any) {
      res.status(400).json({ error: error?.message || "Invalid backup payload." });
    }
  });

  // ---------------------------------------------------------------------------
  // API: Get command usage analytics
  // ---------------------------------------------------------------------------
  app.get("/api/bot/analytics", (req, res) => {
    res.json({ stats: getCommandStats(), aiUsage: getAIUsageSummary() });
  });

  // ---------------------------------------------------------------------------
  // 9.16 — Répertoire utilisateurs + annonces (gestionnaire users, sélection
  // DM/groupes, envoi progressif anti-ban, brouillon IA, historique).
  // ---------------------------------------------------------------------------
  app.get("/api/bot/users", rateLimit(30, 60_000), (req, res) => {
    // 9.16b — flag isOwner par fiche : digits OWNER_NUMBER (multi-candidats),
    // LID owner reconnu ce cycle de vie, ou NEBULA_OWNER_LID (froid).
    const ownerCandidates = String(process.env.OWNER_NUMBER || getConfig().ownerNumber || "")
      .split(/[^0-9]+/)
      .filter(Boolean);
    const lidOwners = String(process.env.NEBULA_OWNER_LID || "").split(/[^0-9]+/).filter(Boolean);
    const isOwnerJid = (jid: string): boolean => {
      const d = jid.split("@")[0].replace(/[^0-9]/g, "");
      return (ownerCandidates.length > 0 || lidOwners.length > 0) && (ownerCandidates.includes(d) || lidOwners.includes(d) || isKnownOwnerLid(jid));
    };
    // Auto-guérison : un owner banni (test terrain 9.16b) est réhabilité —
    // le gate moteur l'ignorait de toute façon, l'état affiché était un mensonge.
    for (const u of listUsers()) {
      if (u.banned && isOwnerJid(u.jid)) {
        setUserBanned(u.jid, false);
        recordAudit("panel", "user.auto-unban-owner", u.jid, "le propriétaire ne peut pas être banni — état auto-corrigé");
      }
    }
    // 9.17 (audit J-3) — pagination + recherche + segment CÔTÉ SERVEUR :
    // renoyer tout le répertoire à chaque polling ne passe pas à l'échelle.
    // 9.18 — isBannedUser() applique l'expiration paresseuse des bans temporaires.
    const all = listUsers().map((u) => {
      isBannedUser(u.jid);
      return { ...u, isOwner: isOwnerJid(u.jid) };
    });
    const weekAgo = Date.now() - 7 * 86400_000;
    const monthAgo = Date.now() - 30 * 86400_000;
    const counts = {
      all: all.length,
      active7d: all.filter((u) => u.lastSeen >= weekAgo && !u.banned).length,
      new30d: all.filter((u) => u.firstSeen >= monthAgo && !u.banned).length,
      banned: all.filter((u) => u.banned).length,
    };
    const segment = String(req.query.segment || "all");
    const q = String(req.query.q || "").trim().toLowerCase();
    let filtered = all;
    if (segment === "active7d") filtered = filtered.filter((u) => u.lastSeen >= weekAgo && !u.banned);
    else if (segment === "new30d") filtered = filtered.filter((u) => u.firstSeen >= monthAgo && !u.banned);
    else if (segment === "banned") filtered = filtered.filter((u) => u.banned);
    else filtered = filtered.filter((u) => !u.banned); // « Tous » = non bannis
    if (q) {
      filtered = filtered.filter(
        (u) => u.jid.toLowerCase().includes(q) || (u.name || "").toLowerCase().includes(q)
      );
    }
    // 9.18 (G) — tri côté serveur (activité par défaut).
    const SORTS: Record<string, (x: typeof all[number], y: typeof all[number]) => number> = {
      lastSeen: (x, y) => y.lastSeen - x.lastSeen,
      firstSeen: (x, y) => y.firstSeen - x.firstSeen,
      messageCount: (x, y) => y.messageCount - x.messageCount,
      commandCount: (x, y) => y.commandCount - x.commandCount,
      name: (x, y) => String(x.name || "").localeCompare(String(y.name || "")),
    };
    const sortField = String(req.query.sort || "lastSeen");
    const sortDir = String(req.query.sortDir || "desc") === "asc" ? "asc" : "desc";
    const cmp = SORTS[sortField] || SORTS.lastSeen;
    const sorted = [...filtered].sort(cmp);
    if (sortDir === "asc") sorted.reverse();

    const total = filtered.length;
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));
    const offset = Math.max(0, Number(req.query.offset) || 0);
    // 9.18 (B) — usage des quotas du jour, joint par fiche.
    const page = sorted.slice(offset, offset + limit).map((u) => ({
      ...u,
      quota: { ai: getAIQuotaUsage(u.jid), web: getWebQuotaUsage(u.jid), asr: getAsrUsage(u.jid) },
    }));
    res.json({
      users: page,
      groups: listGroups().slice(0, 500),
      total,
      counts,
      limit,
      offset,
    });
  });

  app.post("/api/bot/users/action", rateLimit(20, 60_000), async (req, res) => {
    const jid = String(req.body?.jid || "").trim();
    const action = String(req.body?.action || "").trim();
    if (!jid || !/^[0-9a-zA-Z@.:_-]+$/.test(jid)) {
      res.status(400).json({ error: "jid invalide" });
      return;
    }
    // Garde propriétaire : OWNER_NUMBER ne peut jamais être banni (par jid
    // téléphone — la porte moteur bypass en plus tout ban pour l'owner).
    // 9.16b : la garde couvre AUSSI le LID de l'owner (masquage du numéro) —
    // reconnu via la mémoire du moteur ou NEBULA_OWNER_LID.
    const ownerDigits = String(process.env.OWNER_NUMBER || getConfig().ownerNumber || "").replace(/[^0-9]/g, "");
    const jidDigits = jid.split("@")[0].replace(/[^0-9]/g, "");
    const ownerLidDigits = String(process.env.NEBULA_OWNER_LID || "").replace(/[^0-9]/g, "");
    if ((ownerDigits && ownerDigits === jidDigits) || (ownerLidDigits && ownerLidDigits === jidDigits) || isKnownOwnerLid(jid)) {
      if (action === "ban" || action === "mute") {
        res.status(400).json({ error: "le propriétaire ne peut pas être banni ni mis en sourdine" });
        return;
      }
    }
    if (action === "ban" || action === "unban") {
      let hours: number | undefined;
      if (action === "ban") {
        const raw = Number(req.body?.hours);
        if (req.body?.hours !== undefined && req.body?.hours !== null && req.body?.hours !== 0 && (!Number.isFinite(raw) || raw < 1 || raw > 720)) {
          res.status(400).json({ error: "durée invalide (heures, 1-720, ou 0/vide = permanent)" });
          return;
        }
        hours = Number.isFinite(raw) && raw > 0 ? raw : undefined;
      }
      const reason = action === "ban" ? String(req.body?.reason || "").slice(0, 200) : undefined;
      const ok = setUserBanned(jid, action === "ban", { reason, hours });
      if (!ok) {
        res.status(404).json({ error: "utilisateur inconnu du répertoire" });
        return;
      }
      recordAudit(
        "panel",
        action === "ban" ? "user.ban" : "user.unban",
        jid,
        action === "ban"
          ? `banni depuis le dashboard${reason ? ` — motif : ${reason}` : ""}${hours ? ` — pendant ${hours} h` : " — permanent"}`
          : "réhabilité depuis le dashboard"
      );
      res.json({ ok: true, banned: action === "ban" });
      return;
    }
    if (action === "note") {
      const text = String(req.body?.text ?? "");
      if (text.length > 300) {
        res.status(400).json({ error: "note trop longue (max 300 caractères)" });
        return;
      }
      if (!setUserNote(jid, text)) {
        res.status(404).json({ error: "utilisateur inconnu du répertoire" });
        return;
      }
      recordAudit("panel", "user.note", jid, text ? "note mise à jour" : "note effacée");
      res.json({ ok: true });
      return;
    }
    if (action === "mute" || action === "unmute") {
      if (!setUserMuted(jid, action === "mute")) {
        res.status(404).json({ error: "utilisateur inconnu du répertoire" });
        return;
      }
      recordAudit("panel", action === "mute" ? "user.mute" : "user.unmute", jid, "sourdine IA — commandes conservées");
      res.json({ ok: true, muted: action === "mute" });
      return;
    }
    if (action === "optout" || action === "optin") {
      if (!setUserNoAnnounce(jid, action === "optout")) {
        res.status(404).json({ error: "utilisateur inconnu du répertoire" });
        return;
      }
      recordAudit("panel", action === "optout" ? "user.optout" : "user.optin", jid, "préférence annonces");
      res.json({ ok: true, noAnnounce: action === "optout" });
      return;
    }
    if (action === "set-ai-limit") {
      const raw = req.body?.limit;
      const limit = raw === null || raw === "" || raw === undefined ? null : Number(raw);
      if (limit !== null && (!Number.isFinite(limit) || limit < 1 || limit > 500)) {
        res.status(400).json({ error: "limite invalide (1-500 requêtes/jour, ou null = limite globale)" });
        return;
      }
      if (!setUserAILimit(jid, limit)) {
        res.status(404).json({ error: "utilisateur inconnu du répertoire" });
        return;
      }
      recordAudit("panel", "user.ai-limit", jid, limit ? `limite IA quotidienne : ${limit}` : "limite IA globale rétablie");
      res.json({ ok: true, limit });
      return;
    }
    if (action === "reset-quota") {
      const resetAI = resetAIQuota(jid);
      const resetWeb = resetWebQuota(jid);
      const resetASR = resetAsrBudget(jid);
      recordAudit("panel", "user.reset-quota", jid, "quotas IA/web/vocal remis à zéro");
      res.json({ ok: true, reset: { ai: resetAI, web: resetWeb, asr: resetASR } });
      return;
    }
    if (action === "dm") {
      const text = String(req.body?.text || "").trim();
      if (!text || text.length > 4000) {
        res.status(400).json({ error: "message vide ou trop long (max 4000)" });
        return;
      }
      try {
        await sendDirectMessage(jid, text);
        recordAudit("panel", "user.dm", jid, "DM envoyé depuis le dashboard");
        res.json({ ok: true });
      } catch (err: any) {
        res.status(503).json({ error: err?.message || "envoi impossible" });
      }
      return;
    }
    res.status(400).json({ error: "action inconnue (ban|unban|reset-quota|dm)" });
  });

  // 9.18 (E) — actions groupées : une seule requête pour ≤200 jids.
  app.post("/api/bot/users/action-bulk", rateLimit(10, 60_000), (req, res) => {
    const jids = (Array.isArray(req.body?.jids) ? req.body.jids : [])
      .map((j: unknown) => String(j || "").trim())
      .filter((j: string) => /^[0-9a-zA-Z@.:_-]+$/.test(j))
      .slice(0, 200);
    const action = String(req.body?.action || "");
    const allowed = ["ban", "unban", "mute", "unmute", "reset-quota", "optout", "optin"];
    if (!jids.length) {
      res.status(400).json({ error: "aucun jid valide" });
      return;
    }
    if (!allowed.includes(action)) {
      res.status(400).json({ error: "action inconnue (ban|unban|mute|unmute|reset-quota|optout|optin)" });
      return;
    }
    const reason = String(req.body?.reason || "").slice(0, 200);
    const rawHours = Number(req.body?.hours);
    const hours = Number.isFinite(rawHours) && rawHours > 0 ? rawHours : undefined;
    const ownerDigits = String(process.env.OWNER_NUMBER || getConfig().ownerNumber || "").replace(/[^0-9]/g, "");
    let applied = 0;
    let skippedOwner = 0;
    let notFound = 0;
    for (const jid of jids) {
      const jidDigits = jid.split("@")[0].replace(/[^0-9]/g, "");
      const isOwnerJid = (ownerDigits && ownerDigits === jidDigits) || isKnownOwnerLid(jid);
      if (isOwnerJid && (action === "ban" || action === "mute")) {
        skippedOwner += 1;
        continue;
      }
      let ok = true;
      if (action === "ban") ok = setUserBanned(jid, true, { reason, hours });
      else if (action === "unban") ok = setUserBanned(jid, false);
      else if (action === "mute") ok = setUserMuted(jid, true);
      else if (action === "unmute") ok = setUserMuted(jid, false);
      else if (action === "optout") ok = setUserNoAnnounce(jid, true);
      else if (action === "optin") ok = setUserNoAnnounce(jid, false);
      else if (action === "reset-quota") {
        resetAIQuota(jid);
        resetWebQuota(jid);
        resetAsrBudget(jid);
      }
      if (!ok) notFound += 1;
      else applied += 1;
    }
    recordAudit(
      "panel",
      `user.bulk-${action}`,
      `${applied} jid(s)`,
      `owner ignoré(s) : ${skippedOwner}, inconnu(s) : ${notFound}${reason ? ` — motif : ${reason}` : ""}`
    );
    res.json({ ok: true, applied, skippedOwner, notFound });
  });

  // 9.18 (H) — export CSV de la liste filtrée (mêmes filtres que la liste).
  app.get("/api/bot/users/export", rateLimit(5, 60_000), (req, res) => {
    const segment = String(req.query.segment || "all");
    const q = String(req.query.q || "").trim().toLowerCase();
    const weekAgo = Date.now() - 7 * 86400_000;
    const monthAgo = Date.now() - 30 * 86400_000;
    let filtered = listUsers();
    if (segment === "active7d") filtered = filtered.filter((u) => u.lastSeen >= weekAgo && !u.banned);
    else if (segment === "new30d") filtered = filtered.filter((u) => u.firstSeen >= monthAgo && !u.banned);
    else if (segment === "banned") filtered = filtered.filter((u) => u.banned);
    else filtered = filtered.filter((u) => !u.banned);
    if (q) {
      filtered = filtered.filter((u) => u.jid.toLowerCase().includes(q) || (u.name || "").toLowerCase().includes(q));
    }
    const esc = (v: unknown): string => {
      const s = String(v ?? "");
      return /[";\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const header = "jid;nom;numero_resolu;premier_contact;derniere_activite;messages;commandes;banni;motif;note;muet;refuse_annonces";
    const rows = filtered.slice(0, 5000).map((u) =>
      [
        u.jid,
        u.name,
        u.resolvedNumber || "",
        new Date(u.firstSeen).toISOString(),
        new Date(u.lastSeen).toISOString(),
        u.messageCount,
        u.commandCount,
        u.banned ? (u.bannedUntil ? `jusqu_a ${new Date(u.bannedUntil).toISOString()}` : "permanent") : "",
        u.banReason || "",
        u.note || "",
        u.muted ? "oui" : "",
        u.noAnnounce ? "oui" : "",
      ]
        .map(esc)
        .join(";")
    );
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="nebula_users.csv"');
    res.send("\uFEFF" + header + "\n" + rows.join("\n"));
  });

  // 9.18 (I) — fiche détail : quotas complets + historique d'actions (audit).
  app.get("/api/bot/users/:jid/detail", rateLimit(30, 60_000), (req, res) => {
    const jid = String(req.params.jid || "");
    if (!/^[0-9a-zA-Z@.:_-]+$/.test(jid)) {
      res.status(400).json({ error: "jid invalide" });
      return;
    }
    const found = listUsers().find((u) => u.jid === jid);
    if (!found) {
      res.status(404).json({ error: "utilisateur inconnu du répertoire" });
      return;
    }
    isBannedUser(jid); // expiration paresseuse d'un ban temporaire
    const fresh = listUsers().find((u) => u.jid === jid) || found;
    const audit = getAuditEvents(500)
      .filter((e: { target?: string }) => e.target === jid)
      .slice(0, 50);
    res.json({
      user: fresh,
      quota: { ai: getAIQuotaUsage(jid), web: getWebQuotaUsage(jid), asr: getAsrUsage(jid) },
      audit,
    });
  });

  app.post("/api/bot/announce", rateLimit(5, 60_000), (req, res) => {
    const text = String(req.body?.text || "");
    const rawTargets: unknown[] = Array.isArray(req.body?.targets) ? req.body.targets : [];
    // 9.18 (F) — le refus d'annonces est appliqué CÔTÉ SERVEUR (défense en
    // profondeur : même une UI compromise ne contourne pas l'opt-out).
    const dirUser = new Map(listUsers().map((u) => [u.jid, u]));
    const optedOut = rawTargets
      .map((t) => String(t))
      .filter((t) => !t.endsWith("@g.us") && dirUser.get(t)?.noAnnounce);
    const targets = rawTargets.map((t) => String(t)).filter((t) => !optedOut.includes(t));
    const result = startAnnouncement(text, targets);
    if (!result.ok) {
      res.status(result.error.includes("en cours") ? 409 : 400).json({ error: result.error });
      return;
    }
    recordAudit("panel", "announce.start", result.id, `${result.total} destinataire(s)${optedOut.length ? `, ${optedOut.length} opt-out ignoré(s)` : ""}`);
    res.json({ ok: true, id: result.id, total: result.total, skippedOptOut: optedOut.length });
  });

  app.get("/api/bot/announce/status", rateLimit(30, 60_000), (_req, res) => {
    res.json({ job: getAnnouncementStatus(), history: getAnnouncementHistory() });
  });

  app.post("/api/bot/announce/draft", rateLimit(10, 60_000), async (req, res) => {
    const idea = String(req.body?.idea || "");
    if (!isAIEngineConfigured()) {
      res.status(503).json({ error: "aucune clé IA configurée (Gemini ou NIM)" });
      return;
    }
    const result = await draftAnnouncement(idea, (prompt) => generateTextWithFallback(prompt));
    if (!result.ok) {
      res.status(400).json({ error: result.error });
      return;
    }
    res.json({ ok: true, text: result.text });
  });

  // ---------------------------------------------------------------------------
  // API: Full Commands & Backend Checkup Diagnostic Suite
  // ---------------------------------------------------------------------------
  app.get("/api/bot/checkup", rateLimit(5, 60_000), async (req, res) => {
    const startTime = Date.now();
    const tests: any[] = [];
    const memory = process.memoryUsage();

    // 1. Registry & Command Integrity Check
    const commandsList = getCommands();
    const categoryCounts: Record<string, number> = {};
    let totalAliases = 0;
    let malformedCommands = 0;

    for (const cmd of commandsList) {
      const cat = cmd.category || "General";
      categoryCounts[cat] = (categoryCounts[cat] || 0) + 1;
      if (cmd.aliases && Array.isArray(cmd.aliases)) {
        totalAliases += cmd.aliases.length;
      }
      if (!cmd.name || typeof cmd.execute !== "function") {
        malformedCommands++;
      }
    }

    tests.push({
      name: "Command Registry Validation",
      category: "registry",
      status: malformedCommands === 0 && commandsList.length > 0 ? "pass" : "fail",
      latencyMs: 1,
      message: `${commandsList.length} unique commands registered across ${Object.keys(categoryCounts).length} categories (${totalAliases} aliases).`,
      details: {
        totalCommands: commandsList.length,
        categories: categoryCounts,
        aliases: totalAliases,
        malformed: malformedCommands
      }
    });

    // 2. Storage & Database Integrity Check
    const dbStart = Date.now();
    try {
      const testGroupId = "diagnostic_healthcheck@g.us";
      const initialSettings = database.getGroupSettings(testGroupId);
      // 8.61: moderation fields are gone — probe with `welcome` instead.
      database.updateGroupSettings(testGroupId, { welcome: !initialSettings.welcome });
      const readBack = database.getGroupSettings(testGroupId);
      const isDbOk = readBack.welcome === !initialSettings.welcome;

      // Revert test write
      database.updateGroupSettings(testGroupId, initialSettings);

      tests.push({
        name: "Atomic Storage & Database",
        category: "storage",
        status: isDbOk ? "pass" : "fail",
        latencyMs: Date.now() - dbStart,
        message: "JSON atomic database read/write and memory cache operating normally.",
        details: { testGroup: testGroupId, verified: isDbOk }
      });
    } catch (dbErr: any) {
      tests.push({
        name: "Atomic Storage & Database",
        category: "storage",
        status: "fail",
        latencyMs: Date.now() - dbStart,
        message: `Database check error: ${dbErr?.message || dbErr}`
      });
    }

    // 3. Dependency & Codec Verification
    // Runtime dependencies that actually exist (8.61): the historical list
    // named seven packages removed from package.json and a "whatsapp-rust-
    // bridge" that never existed — every check was a guaranteed false fail.
    const depsToCheck = [
      { name: "@whiskeysockets/baileys", label: "WhatsApp Multi-Device Engine" },
      { name: "@google/genai", label: "Gemini AI Official SDK" },
      { name: "express", label: "Control Panel Server" },
      { name: "axios", label: "HTTP Client" },
      { name: "cheerio", label: "HTML Parser" },
      { name: "qrcode", label: "WhatsApp QR Image Engine" },
      { name: "yt-search", label: "YouTube Search" },
      { name: "ruhend-scraper", label: "Instagram Downloader Engine" },
      { name: "adm-zip", label: "Project Archive & Deployment Packager" },
    ];

    const depResults = depsToCheck.map(dep => {
      let available = false;
      try {
        require.resolve(dep.name);
        available = true;
      } catch (e) {
        available = false;
      }
      return {
        name: dep.name,
        label: dep.label,
        available
      };
    });

    const missingCriticalDeps = depResults.filter(d => !d.available);
    tests.push({
      name: "Native Codecs & Dependencies",
      category: "dependencies",
      status: missingCriticalDeps.length === 0 ? "pass" : missingCriticalDeps.length < 3 ? "warn" : "fail",
      latencyMs: 2,
      message: `${depResults.filter(d => d.available).length}/${depResults.length} required libraries and binary codecs loaded.`,
      details: depResults
    });

    // 4. Security Sandbox & SSRF Protection Check
    const secStart = Date.now();
    try {
      const safeTest = await isSafeDownloadUrl("https://example.com/test.mp4");
      const unsafeLocalhost = await isSafeDownloadUrl("http://localhost:3000/api");
      const unsafeIp = await isSafeDownloadUrl("http://127.0.0.1:8080");
      const isSecOk = safeTest === true && unsafeLocalhost === false && unsafeIp === false;

      tests.push({
        name: "SSRF Sandbox & Guardrails",
        category: "security",
        status: isSecOk ? "pass" : "fail",
        latencyMs: Date.now() - secStart,
        message: "SSRF protection blocks private loopbacks, localhost & non-routable IPs.",
        details: { safeAllowed: safeTest, localhostBlocked: !unsafeLocalhost, loopbackBlocked: !unsafeIp }
      });
    } catch (secErr: any) {
      tests.push({
        name: "SSRF Sandbox & Guardrails",
        category: "security",
        status: "warn",
        latencyMs: Date.now() - secStart,
        message: `Security sandbox check: ${secErr?.message || secErr}`
      });
    }

    // 5. AI Engine Subsystem (Gemini primary, NVIDIA NIM fallback — 8.35)
    const isAiConfigured = isAIEngineConfigured();
    tests.push({
      name: "Gemini AI Engine Subsystem",
      category: "ai",
      status: isAiConfigured ? "pass" : "warn",
      latencyMs: 1,
      message: isAiConfigured
        ? "Gemini API key configured with automatic multi-model fallback chain."
        : "Gemini API key not configured yet; AI commands will prompt for configuration in Secrets.",
      details: {
        configured: isAiConfigured,
        fallbackModels: ["gemini-3.7-flash", "gemini-3.5-flash", "gemini-3.1-flash-lite"]
      }
    });

    // 6. Synthetic Command Simulation Verification Suite
    const sampleCommandsToTest = [
      // Network-dependent probes are opt-in (NEBULA_CHECKUP_NETWORK=1) so the
      // diagnostic suite is cheap and offline-safe by default.
      ...(String(process.env.NEBULA_CHECKUP_NETWORK || "0") === "1"
        ? [{ text: ".weather London", expected: "Weather", name: "Weather API Integration" }]
        : []),
      { text: ".ping", expected: "Status", name: "Core Ping Command" },
      { text: ".menu", expected: "SERVICES", name: "Dynamic Menu Command" },
      { text: ".help ping", expected: "ping", name: "Help System" },
      { text: ".calc (25 * 4) + 50", expected: "150", name: "Calculator Engine" },
      { text: ".joke", expected: "", name: "Entertainment Joke Command" },
      { text: ".quote", expected: "", name: "Quote Generator" },
      { text: ".dare", expected: "", name: "Dare Generator" },
      { text: ".roast me", expected: "Roast", name: "Roast Engine" },
      { text: ".antilink get", expected: "Antilink", name: "Antilink Protection" },
      { text: ".antibot status", expected: "Antibot", name: "Antibot System" },
      { text: ".antitag get", expected: "Antitag", name: "Antitag Protection" }
    ];

    for (const item of sampleCommandsToTest) {
      const simStart = Date.now();
      try {
        const simResult = await simulateMessage("System Auditor", item.text);
        const latency = Date.now() - simStart;
        const pass = !item.expected || (simResult.text && simResult.text.toLowerCase().includes(item.expected.toLowerCase()));
        tests.push({
          name: item.name,
          category: "simulation",
          status: pass ? "pass" : "warn",
          latencyMs: latency,
          message: simResult.text ? simResult.text.slice(0, 120).replace(/\n/g, " ") : "Execution finished with status OK",
          details: { command: item.text, output: simResult.text, emoji: simResult.emoji }
        });
      } catch (simErr: any) {
        tests.push({
          name: item.name,
          category: "simulation",
          status: "fail",
          latencyMs: Date.now() - simStart,
          message: `Simulation error: ${simErr?.message || simErr}`
        });
      }
    }

    // Calculate overall health score
    const totalTests = tests.length;
    const passedTests = tests.filter(t => t.status === "pass").length;
    const warnTests = tests.filter(t => t.status === "warn").length;
    const healthScore = Math.round(((passedTests + (warnTests * 0.7)) / totalTests) * 100);

    const overallStatus = healthScore >= 90 ? "healthy" : healthScore >= 70 ? "warning" : "degraded";
    const durationMs = Date.now() - startTime;

    addLog(`🔍 [Diagnostic Checkup] Completed full checkup in ${durationMs}ms: Score ${healthScore}% (${overallStatus.toUpperCase()})`);

    res.json({
      timestamp: new Date().toISOString(),
      overallStatus,
      healthScore,
      durationMs,
      system: {
        nodeVersion: process.version,
        platform: process.platform,
        uptimeSeconds: Math.floor(process.uptime()),
        memory: {
          heapUsedMB: Math.round(memory.heapUsed / (1024 * 1024)),
          heapTotalMB: Math.round(memory.heapTotal / (1024 * 1024)),
          rssMB: Math.round(memory.rss / (1024 * 1024)),
        },
        pid: process.pid,
      },
      commands: {
        totalRegistered: commandsList.length,
        byCategory: categoryCounts,
        uniqueNamesCount: commandsList.length,
        aliasesCount: totalAliases,
      },
      tests,
      dependencies: depResults,
    });
  });

  // ---------------------------------------------------------------------------
  // API: Get details or code of a single command
  // ---------------------------------------------------------------------------
  // 8.84 (audit commandes C3) : certains built-ins vivent dans un fichier
  // source dont le nom diffère de la commande enregistrée (novabox.ts
  // exporte la commande « anime » — anime.ts est la fiche MyAnimeList,
  // un AUTRE built-in).
  const COMMAND_SOURCE_FILE_OVERRIDES: Record<string, string> = {
    anime: "novabox.ts",
  };

  app.get("/api/bot/commands/:name", (req, res) => {
    const cmdName = req.params.name.toLowerCase();
    const cmd = getCommand(cmdName);
    if (!cmd) {
      return res.status(404).json({ error: "Command not found." });
    }

    // Alias-safe : on résout toujours vers la VRAIE commande (demander « a »
    // montre le source de « anime », pas un fichier a.ts inexistant).
    const realName = cmd.name.toLowerCase();

    // Panel-authored commands live in the data store; built-ins on disk.
    let code = getPanelCommandSource(realName) || "";

    if (!code) {
      const sourceFile = COMMAND_SOURCE_FILE_OVERRIDES[realName] || `${realName}.ts`;
      const filePath = path.join(getCommandsDir(), sourceFile);
      if (fs.existsSync(filePath)) {
        code = fs.readFileSync(filePath, "utf-8");
      }
    }

    // 8.84 (C3) : plus de FAUX code autogénéré — si le source n'est pas
    // lisible, on le dit honnêtement (l'éditeur s'ouvre vide et la route
    // save refuse un code vide : aucun risque de « sauver » le faux code).
    res.json({
      ...cmd,
      code,
      codeNote: code ? undefined : "Source non disponible pour cette commande intégrée.",
    });
  });

  // ---------------------------------------------------------------------------
  // API: Save or Create a command file
  // ---------------------------------------------------------------------------
  app.post("/api/bot/commands/save", async (req, res) => {
    const { name, code } = req.body;
    if (typeof name !== "string" || typeof code !== "string" || !code.trim()) {
      return res.status(400).json({ error: "Name and code are required." });
    }
    if (code.length > 100_000) {
      return res.status(400).json({ error: "Command code is too large (max 100KB)." });
    }

    const cleanName = name.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
    if (!cleanName) {
      return res.status(400).json({ error: "Invalid command name: use letters and digits only." });
    }

    // C4: panel commands are stored as data and executed in the capability-
    // limited sandbox (panelCommandSandbox.ts). They are never written into
    // the source tree nor compiled into loadable modules.
    const category = (typeof req.body.category === "string" && req.body.category.trim() ? req.body.category.trim() : "Utility").slice(0, 40);
    const description = (typeof req.body.description === "string" ? req.body.description.trim() : `Panel command ${cleanName}`).slice(0, 200);
    const usage = typeof req.body.usage === "string" ? req.body.usage.trim().slice(0, 120) : `.${cleanName}`;
    const aliases = Array.isArray(req.body.aliases) ? req.body.aliases.map((a: any) => String(a).trim().slice(0, 32)).filter(Boolean) : [];

    try {
      const result = savePanelCommand({
        name: cleanName,
        category,
        description,
        usage,
        aliases,
        source: code,
      });
      if (!result.ok) {
        addLog(`🛡️ [PanelCommands] Rejected save of "${cleanName}": ${result.error}`);
        return res.status(400).json({ success: false, error: result.error, message: result.message });
      }
      addLog(`📝 Saved panel command (sandboxed): ${cleanName}`);
      res.json({ success: true, message: result.message, loaded: result.loaded });
    } catch (error: any) {
      res.status(500).json({ error: `Failed to save command: ${error.message}` });
    }
  });

  // ---------------------------------------------------------------------------
  // API: AI-Powered Command Builder (using Gemini)
  // ---------------------------------------------------------------------------
  app.post("/api/bot/commands/generate", async (req, res) => {
    const { prompt, commandName, category, description } = req.body;

    if (typeof prompt !== "string" || !prompt.trim() || typeof commandName !== "string" || !commandName.trim()) {
      return res.status(400).json({ error: "Prompt and commandName are required." });
    }
    if (prompt.length > 4000) {
      return res.status(400).json({ error: "Prompt is too long (max 4000 characters)." });
    }

    // Security Guardrail: Prevent prompt injection or generation of unsafe server execution APIs
    const lowerPrompt = prompt.toLowerCase();
    const maliciousPatterns = [
      "ignore previous instructions",
      "ignore the instructions",
      "ignore original guidelines",
      "system commands",
      "child_process",
      "exec(",
      "execsync",
      "spawn(",
      "fs.unlink",
      "fs.rmdir",
      "rm -rf"
    ];
    const isSuspicious = maliciousPatterns.some(pattern => lowerPrompt.includes(pattern));
    if (isSuspicious) {
      addLog(`🛡️ [Guardrail] Blocked suspicious generation prompt targeting "${commandName}": Injection or unsafe system patterns detected.`);
      return res.status(400).json({ error: "Security Guardrail: Prompt contains content that violates safe dynamic generation guidelines." });
    }

    if (!isAIEngineConfigured()) {
      return res.status(400).json({ error: "No AI engine configured. Please add GEMINI_API_KEY or NVIDIA_NIM_API_KEY to Settings > Secrets." });
    }

    const cleanName = commandName.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
    if (!cleanName) {
      return res.status(400).json({ error: "Invalid command name: use letters and digits only." });
    }
    const cleanCategory = (typeof category === "string" ? category : "Utility").trim().slice(0, 40);
    const cleanDesc = (typeof description === "string" ? description : `Dynamic AI-generated command for ${cleanName}`).trim().slice(0, 200);

    addLog(`🤖 Asking Gemini to design command: "${cleanName}" (${prompt})`);

    try {
      const aiPrompt = `
Generate a fully functional TypeScript WhatsApp command file for a Baileys bot.
The file must export a default object implementing the following interface:

interface BotCommand {
  name: string;
  category: string;
  description: string;
  usage?: string;
  execute: (sock: any, msg: any, context: {
    sender: string;
    senderName: string;
    isOwner: boolean;
    isAdmin: boolean;
    prefix: string;
    commandName: string;
    args: string[];
    fullMessage: string;
    reply: (text: string, mediaUrl?: string) => Promise<any>;
    react: (emoji: string) => Promise<any>;
    downloadMedia?: () => Promise<Buffer | null>;
  }) => Promise<void> | void;
}

The command name is: "${cleanName}"
The category is: "${cleanCategory}"
The description is: "${cleanDesc}"
Specific instructions for what the command should do: "${prompt}"

Make the logic clean, fully typed, and robust. Always use markdown formatting in text outputs for neat messaging layout (e.g. bold like *text*, italics like _text_). If you use external API fetches, handle errors cleanly with try-catch and output helpful error messages. Use standard ES Module imports, specifically relative importing of the BotCommand type if needed, e.g. import { BotCommand } from "../types.js";

IMPORTANT: Output ONLY the raw TypeScript code. No markdown wrapping (like \`\`\`typescript ... \`\`\`), no conversational intros. Just raw TS code so I can save it directly to a file.
`;

      const codeRaw = await generateTextWithFallback(aiPrompt, undefined, "gemini-3.7-flash");
      let code = codeRaw || "";

      // Safety: strip markdown wraps if Gemini returned them despite instructions
      if (code.includes("```typescript")) {
        code = code.split("```typescript")[1].split("```")[0];
      } else if (code.includes("```ts")) {
        code = code.split("```ts")[1].split("```")[0];
      } else if (code.includes("```")) {
        code = code.split("```")[1].split("```")[0];
      }

      code = code.trim();

      // Save through the sandboxed panel-command store (C4): no source-tree
      // write, no compile-to-executable, no dynamic import.
      const result = savePanelCommand({
        name: cleanName,
        category: cleanCategory,
        description: cleanDesc,
        usage: `.${cleanName}`,
        aliases: [],
        source: code,
      });
      if (!result.ok) {
        addLog(`🛡️ [PanelCommands] Rejected AI-generated command "${cleanName}": ${result.error}`);
        return res.status(400).json({ success: false, error: result.error, message: result.message });
      }

      addLog(`✨ AI generated & loaded sandboxed command: ${cleanName}`);

      res.json({
        success: true,
        message: result.message,
        code,
        loaded: result.loaded,
      });
    } catch (error: any) {
      addLog(`❌ AI Command Generation failed: ${error.message}`);
      res.status(500).json({ error: `AI generation failed: ${error.message}` });
    }
  });

  // ---------------------------------------------------------------------------
  // API: Download complete ready-to-run bot package as a ZIP!
  // ---------------------------------------------------------------------------
  const CONFIG_IMPORT_RE = /import\s+({[^}]+})\s+from\s+['"]\.\.\/config\.js['"];?/g;
  const CONFIG_SHIM = "const config = require('../config.json');\nconst getConfig = () => config;\nconst updateConfig = () => {};";

  function regexTranspile(source: string): string {
    let js = source;
    // Type-only imports (safe to drop)
    js = js.replace(/import\s+[^;]+?\s+from\s+['"]\.\.\/types\.js['"];?/g, "");
    // Project helper imports (resolved to root-level lib files in the zip)
    js = js.replace(/import\s+({[^}]+})\s+from\s+['"]\.\.\/geminiClient\.js['"];?/g, "const $1 = require('./geminiClient.js');");
    js = js.replace(/import\s+({[^}]+})\s+from\s+['"]\.\.\/database\.js['"];?/g, "const $1 = require('./database.js');");
    // Named imports from npm / other modules
    js = js.replace(/import\s+({[^}]+})\s+from\s+["']@google\/genai["'];?/g, "const $1 = require('@google/genai');");
    js = js.replace(/import\s+({[^}]+})\s+from\s+["']([^"']+)["'];?/g, "const $1 = require('$2');");
    js = js.replace(/import\s+([A-Za-z_$][\w$]*)\s+from\s+["']([^"']+)["'];?/g, "const $1 = require('$2');");
    // Exports and TS-only syntax
    js = js.replace(/export\s+default\s+(\w+);?/g, "module.exports = $1;");
    js = js.replace(/export\s+interface\s+\w+\s*\{[^}]*\}/g, "");
    js = js.replace(/export\s+const\s+(\w+)(:\s*[\w<>|'"]+)?\s*=/g, "const $1 =");
    js = js.replace(/export\s+async\s+function\s+(\w+)/g, "async function $1");
    js = js.replace(/export\s+function\s+(\w+)/g, "function $1");
    js = js.replace(/const\s+(\w+):\s*BotCommand\s*=/g, "const $1 =");
    js = js.replace(/:\s*BotCommand\b/g, "");
    js = js.replace(/:\s*BotCommandContext\b/g, "");
    return js;
  }

  /**
   * Converts a TypeScript source file to CommonJS for the exported package.
   * Prefers esbuild (handles all TS syntax correctly); falls back to a
   * conservative regex transpiler when esbuild is unavailable.
   */
  async function transpileTsToCjs(source: string): Promise<string> {
    // Rewrite config.ts imports to read the packaged config.json.
    const preprocessed = source.replace(CONFIG_IMPORT_RE, CONFIG_SHIM);
    try {
      const { transform } = await import("esbuild");
      const result = await transform(preprocessed, {
        loader: "ts",
        format: "cjs",
        platform: "node",
        target: "node18",
      });
      return result.code;
    } catch (e: any) {
      console.warn("[ZIP] esbuild transform unavailable; using regex transpiler:", e?.message || e);
      return regexTranspile(preprocessed);
    }
  }

  app.get("/api/bot/download-zip", async (req, res) => {
    addLog("📦 Packaging Nebula Bot for local download...");

    try {
      const zip = new AdmZip();

      // 1. Generate local start file: index.js
      const indexJs = `/**
 * Nebula Bot Local Startup File
 * Powered by @whiskeysockets/baileys
 */

const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = require("@whiskeysockets/baileys");
const pino = require("pino");
const { Boom } = require("@hapi/boom");
const dotenv = require("dotenv");
const path = require("path");
const fs = require("fs");

dotenv.config();

const config = require("./config.json");

// Command Registry
const commands = new Map();

function loadCommands() {
  const commandsDir = path.join(__dirname, "commands");
  if (!fs.existsSync(commandsDir)) return;
  
  const files = fs.readdirSync(commandsDir);
  for (const file of files) {
    if (!file.endsWith(".js")) continue;
    try {
      const cmdPath = path.join(commandsDir, file);
      delete require.cache[require.resolve(cmdPath)];
      const cmd = require(cmdPath);
      // Support both ES default and CJS exports
      const command = cmd.default || cmd;
      if (command && command.name) {
        commands.set(command.name.toLowerCase(), command);
        console.log(\`🔮 Loaded command: \${command.name}\`);
      }
    } catch (err) {
      console.error(\`❌ Failed to load command file \${file}:\`, err.message);
    }
  }
  // Expose registered commands list globally for menu
  global.botCommands = Array.from(commands.values());
}

async function startBot() {
  console.log("🌌 Starting Nebula Bot...");
  loadCommands();

  const { state, saveCreds } = await useMultiFileAuthState("auth_session");
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: state,
    printQRInTerminal: true, // Output QR in terminal for easy local scanning
    logger: pino({ level: "info" }),
    browser: [config.browserPlatform || "Ubuntu", config.browserName || "Chrome", config.browserVersion || "22.04.4"],
  });

  sock.ev.on("connection.update", (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (connection === "open") {
      console.log("✅ Nebula Bot connected successfully! Type .menu in chat to start.");
    }
    if (connection === "close") {
      const shouldReconnect = (lastDisconnect.error instanceof Boom) ? lastDisconnect.error.output.statusCode !== DisconnectReason.loggedOut : true;
      console.log(\`❌ Connection closed. Reconnecting: \${shouldReconnect}\`);
      if (shouldReconnect) {
        startBot();
      }
    }
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("messages.upsert", async (m) => {
    if (m.type !== "notify") return;
    for (const msg of m.messages) {
      if (!msg.message || msg.key.fromMe) continue;

      const text = msg.message.conversation || 
                   msg.message.extendedTextMessage?.text || 
                   msg.message.imageMessage?.caption || 
                   msg.message.videoMessage?.caption || 
                   "";

      const prefix = config.prefix;
      if (!text.startsWith(prefix)) continue;

      const senderJid = msg.key.remoteJid;
      const senderNumber = senderJid.split("@")[0];
      const senderName = msg.pushName || "User";

      const body = text.slice(prefix.length).trim();
      const args = body.split(/\\s+/);
      const commandName = args.shift().toLowerCase();

      const command = commands.get(commandName);
      if (!command) continue;

      const isOwner = senderNumber === config.ownerNumber.replace(/[^0-9]/g, "");

      const context = {
        sender: senderJid,
        senderName,
        isOwner,
        isAdmin: isOwner, // local runner treats the owner as admin
        prefix,
        commandName,
        args,
        fullMessage: text,
        reply: async (textStr, mediaUrl) => {
          if (mediaUrl) {
            return await sock.sendMessage(senderJid, { image: { url: mediaUrl }, caption: textStr }, { quoted: msg });
          }
          return await sock.sendMessage(senderJid, { text: textStr }, { quoted: msg });
        },
        react: async (emoji) => {
          return await sock.sendMessage(senderJid, { react: { text: emoji, key: msg.key } });
        }
      };

      try {
        await command.execute(sock, msg, context);
      } catch (err) {
        console.error(\`Error in \${commandName}:\`, err);
        context.reply(\`❌ Error in \${commandName}: \` + err.message);
      }
    }
  });
}

startBot();
`;

      // 2. Generate package.json for local
      const packageJson = {
        name: "nebula-bot-local",
        version: "1.1.0",
        description: "Nebula Bot - Lightweight WhatsApp Multi-Device Bot",
        main: "index.js",
        scripts: {
          start: "node index.js",
        },
        dependencies: {
          "@whiskeysockets/baileys": "^7.0.0-rc14",
          "@hapi/boom": "^9.1.4",
          "pino": "^10.3.1",
          "dotenv": "^17.2.3",
          "@google/genai": "^2.4.0",
          "qrcode": "^1.5.4"
        }
      };

      // 3. Generate README.md
      const readmeMd = `# 🌌 Nebula Bot - WhatsApp Multi-Device

A highly lightweight and modular WhatsApp Multi-Device Bot.

## 🚀 Quick Local Installation

1. Make sure you have **Node.js 18 or newer** installed.
2. Extract the downloaded ZIP file into a clean folder.
3. Open your terminal in the extracted folder and run:
   \`\`\`bash
   npm install
   \`\`\`
4. Configure your environment variables in \`.env\`:
   \`\`\`env
   GEMINI_API_KEY="YOUR_API_KEY_HERE"
   \`\`\`
5. Start the bot:
   \`\`\`bash
   npm start
   \`\`\`
6. A WhatsApp QR Code will print in your terminal. Scan it using **Linked Devices** on your phone!

## 🔮 Customization & Commands

- **Config File:** Edit \`config.json\` to customize prefix, bot name, bot image, and channel details.
- **Add Features:** All commands are loaded dynamically from the \`commands/\` folder. To create a new command, just add a new \`.js\` file into the \`commands/\` folder exporting a command structure!
- **Admin commands** (\`antilink\`, \`antitag\`, \`hidetag\`) are available to the owner in this local runner.

## ⚠️ Security Note

The \`.env\` file contains a placeholder API key. Set your real \`GEMINI_API_KEY\` before using AI features. Never share your \`.env\` or \`auth_session/\` folder.
`;

      // Add files to Zip
      zip.addFile("index.js", Buffer.from(indexJs), "Main local runner");
      zip.addFile("package.json", Buffer.from(JSON.stringify(packageJson, null, 2)), "Dependencies list");
      const exportedConfig: any = { ...getConfig() };
      delete exportedConfig.sessionString; // M2: never export session material
      zip.addFile("config.json", Buffer.from(JSON.stringify(exportedConfig, null, 2)), "Custom configuration settings");
      zip.addFile("README.md", Buffer.from(readmeMd), "Documentation");

      // Environment template — NEVER embeds the live API key.
      const localEnv = `GEMINI_API_KEY="MY_GEMINI_API_KEY"\n# Set your real Gemini API key here to enable AI features.\n`;
      zip.addFile(".env", Buffer.from(localEnv), "Environment configuration");

      // Shared runtime modules used by the commands (transpiled to CJS).
      for (const libFile of ["geminiClient.ts", "database.ts"]) {
        const libPath = path.join(process.cwd(), "src", "bot", libFile);
        if (fs.existsSync(libPath)) {
          const jsContent = await transpileTsToCjs(fs.readFileSync(libPath, "utf-8"));
          zip.addFile(libFile.replace(".ts", ".js"), Buffer.from(jsContent), "Shared runtime module");
        }
      }

      // Copy command files into ZIP (TypeScript -> CommonJS)
      const commandsDir = getCommandsDir();
      if (fs.existsSync(commandsDir)) {
        const files = fs.readdirSync(commandsDir);
        for (const file of files) {
          if (!file.endsWith(".ts")) continue;
          const filePath = path.join(commandsDir, file);
          const jsContent = await transpileTsToCjs(fs.readFileSync(filePath, "utf-8"));
          zip.addFile(`commands/${file.replace(".ts", ".js")}`, Buffer.from(jsContent), "Command logic file");
        }
      }

      const zipBuffer = zip.toBuffer();

      res.set({
        "Content-Type": "application/zip",
        "Content-Disposition": "attachment; filename=nebula-bot-local.zip",
        "Content-Length": zipBuffer.length
      });

      res.send(zipBuffer);
      addLog("✅ Nebula Bot ZIP compiled and sent to user successfully!");
    } catch (error: any) {
      addLog(`❌ Failed to compile ZIP download: ${error.message}`);
      res.status(500).json({ error: `ZIP packing failed: ${error.message}` });
    }
  });

  // ---------------------------------------------------------------------------
  // API: Audio Transcription using Gemini with fallback models
  // ---------------------------------------------------------------------------
  const ALLOWED_AUDIO_MIMES = [
    "audio/webm", "audio/mp4", "audio/mpeg", "audio/mp3",
    "audio/ogg", "audio/wav", "audio/x-wav", "audio/aac", "audio/x-m4a",
  ];
  const MAX_AUDIO_BASE64 = 30_000_000; // ~22 MB of binary audio

  app.post("/api/gemini/transcribe", async (req, res) => {
    const { audioBase64, mimeType } = req.body;
    if (typeof audioBase64 !== "string" || !audioBase64) {
      return res.status(400).json({ error: "Missing audioBase64 payload" });
    }
    if (audioBase64.length > MAX_AUDIO_BASE64) {
      return res.status(413).json({ error: "Audio payload too large (max ~22MB of audio)." });
    }
    const mime = (typeof mimeType === "string" ? mimeType : "audio/webm").toLowerCase();
    if (!ALLOWED_AUDIO_MIMES.includes(mime)) {
      return res.status(400).json({ error: `Unsupported audio mime type "${mime}".` });
    }

    const ai = getAIClient();
    if (!ai) {
      return res.status(400).json({ error: "Gemini API key is not configured. Please add it to Settings > Secrets." });
    }

    const transcriptionModels = ["gemini-3.5-flash", "gemini-2.5-flash", "gemini-1.5-flash"];
    let lastError: any = null;

    for (const model of transcriptionModels) {
      try {
        const response = await ai.models.generateContent({
          model,
          contents: [
            {
              inlineData: {
                data: audioBase64,
                mimeType: mime,
              },
            },
            { text: "Accurately transcribe this audio message. Output only the plain transcription, no extra commentary, preambles, or punctuation headers." },
          ],
        });

        if (response && response.text) {
          return res.json({ transcript: response.text.trim() });
        }
      } catch (err: any) {
        console.warn(`⚠️ Transcription failed on model [${model}]:`, err?.message || err);
        lastError = err;
      }
    }

    res.status(500).json({ error: `Transcription failed across all fallback models: ${lastError?.message || lastError}` });
  });

  // ---------------------------------------------------------------------------
  // API: Real-time Voice Conversation using Gemini with fallbacks and TTS
  // ---------------------------------------------------------------------------
  app.post("/api/gemini/voice-conversation", async (req, res) => {
    const { prompt } = req.body;
    if (typeof prompt !== "string" || !prompt.trim()) {
      return res.status(400).json({ error: "Missing prompt query" });
    }
    if (prompt.length > 5000) {
      return res.status(400).json({ error: "Prompt is too long (max 5000 characters)." });
    }

    const ai = getAIClient();
    if (!ai) {
      return res.status(400).json({ error: "Gemini API key is not configured. Please add it to Settings > Secrets." });
    }

    try {
      // 1. Generate textual spoken reply using robust text fallback generator helper
      const replyText = await generateTextWithFallback(
        prompt,
        "You are a friendly, helpful, highly conversational AI voice assistant. Keep your responses super short (1-2 sentences), sweet, warm, and direct. Avoid asterisks, bullets, lists, markdown formatting, or emojis since your response will be read aloud.",
        "gemini-3.5-flash"
      );

      // 2. Synthesize spoken reply to audio using TTS preview model
      let audioBase64: string | null = null;
      try {
        const speechResponse = await ai.models.generateContent({
          model: "gemini-3.1-flash-tts-preview",
          contents: [{ parts: [{ text: replyText }] }],
          config: {
            responseModalities: ["AUDIO"],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: "Zephyr" },
              },
            },
          },
        });
        audioBase64 = speechResponse.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data || null;
      } catch (ttsErr: any) {
        console.warn("⚠️ TTS audio synthesis rate-limited or busy. Falling back to text-only spoken reply.", ttsErr?.message || ttsErr);
      }

      res.json({
        text: replyText,
        audioBase64
      });
    } catch (error: any) {
      console.error("Voice conversation error:", error);
      res.status(500).json({ error: error.message || error });
    }
  });

  // ---------------------------------------------------------------------------
  // API: Batch Download Management, Real-time Status & Storage Optimization
  // ---------------------------------------------------------------------------
  app.get("/api/batch-downloads", (req, res) => {
    res.json({
      jobs: getAllBatchJobs(),
      storage: getTempStorageStats()
    });
  });

  app.get("/api/batch-downloads/:id", (req, res) => {
    const job = getBatchJob(req.params.id);
    if (!job) {
      return res.status(404).json({ error: "Batch download job not found." });
    }
    res.json(job);
  });

  app.post("/api/batch-downloads/simulate", (req, res) => {
    const { animeTitle, season, totalEpisodes, resolution, language } = req.body || {};
    const job = simulateBatchDownload({
      animeTitle: typeof animeTitle === "string" ? animeTitle.slice(0, 80) : undefined,
      season: typeof season === "string" ? season.slice(0, 30) : undefined,
      totalEpisodes: typeof totalEpisodes === "number" ? Math.min(12, Math.max(1, totalEpisodes)) : 5,
      resolution: typeof resolution === "string" ? resolution : undefined,
      language: typeof language === "string" ? language : undefined,
    });
    addLog(`🚀 [Batch Download] Started concurrent batch job for "${job.animeTitle} - ${job.season}" (${job.totalEpisodes} episodes)`);
    res.json({ success: true, job });
  });

  app.post("/api/batch-downloads/cancel/:id", (req, res) => {
    const success = cancelBatchJob(req.params.id);
    if (!success) {
      return res.status(404).json({ error: "Batch job not found or already ended." });
    }
    res.json({ success: true, message: "Batch download cancelled." });
  });

  app.post("/api/batch-downloads/retry/:id", (req, res) => {
    const result = retryBatchJob(req.params.id);
    if (!result.success) {
      return res.status(404).json({ error: result.error || "Batch job not found." });
    }
    addLog(`🔄 [Batch Download] Initiated retry for batch job ${req.params.id} ("${result.job?.animeTitle}")`);
    res.json({ success: true, job: result.job });
  });

  app.post("/api/batch-downloads/retry-episode/:id/:epNum", (req, res) => {
    const epNum = parseInt(req.params.epNum, 10);
    const result = retryEpisode(req.params.id, epNum);
    if (!result.success) {
      return res.status(404).json({ error: result.error || "Failed to retry episode." });
    }
    addLog(`🔄 [Batch Download] Retrying episode ${epNum} for batch job ${req.params.id}`);
    res.json({ success: true, job: result.job });
  });

  app.post("/api/batch-downloads/simulate-error/:id", (req, res) => {
    const { errorType, epNum } = req.body || {};
    const result = injectSimulatedError(req.params.id, errorType === "episode" ? "episode" : "network", epNum);
    if (!result.success) {
      return res.status(404).json({ error: result.error || "Batch job not found." });
    }
    addLog(`⚠️ [Batch Download] Injected simulated ${errorType || "network"} error into batch job ${req.params.id}`);
    res.json({ success: true, job: result.job });
  });

  app.post("/api/batch-downloads/cleanup", (req, res) => {
    const result = cleanupExpiredZipFiles();
    addLog(`🧹 [Storage Cleanup] Manual purge executed: ${result.cleanedFiles} files cleaned up, ${result.freedMB} MB freed.`);
    res.json({
      success: true,
      result,
      storage: getTempStorageStats()
    });
  });

  app.get("/api/batch-downloads-stats", (req, res) => {
    res.json(getTempStorageStats());
  });

  // ---------------------------------------------------------------------------
  // Public Temporary Media Download Route (Time-limited, secure tokens, Range support)
  // ---------------------------------------------------------------------------
  const handleTempDownload = (req: Request, res: Response) => {
    // Set permissive CORS headers for seamless direct browser downloads
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Range, Content-Type, Accept");
    res.setHeader("Access-Control-Expose-Headers", "Content-Length, Content-Range, Content-Disposition, Accept-Ranges");

    if (req.method === "OPTIONS") {
      return res.status(204).end();
    }

    const token = req.params.token;
    if (!token || typeof token !== "string") {
      return res.status(400).json({ error: "Invalid or missing download token." });
    }

    const record = getTempDownload(token);
    if (!record || !fs.existsSync(record.filePath)) {
      if (req.accepts("html")) {
        return res.status(410).send(`
          <!DOCTYPE html>
          <html lang="en">
          <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>Download Expired - Nebula Bot</title>
            <style>
              body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f172a; color: #f8fafc; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 20px; }
              .card { background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 32px; max-width: 480px; text-align: center; box-shadow: 0 20px 25px -5px rgba(0,0,0,0.5); }
              h1 { color: #f43f5e; font-size: 24px; margin-bottom: 12px; }
              p { color: #94a3b8; line-height: 1.6; margin-bottom: 24px; }
              .badge { display: inline-block; background: #334155; color: #cbd5e1; padding: 6px 14px; border-radius: 9999px; font-size: 13px; font-family: monospace; }
            </style>
          </head>
          <body>
            <div class="card">
              <h1>⏳ Download Link Expired</h1>
              <p>This temporary download link has expired or the file has been purged for storage security. Please request a fresh download via the WhatsApp bot.</p>
              <div class="badge">Nebula Secure Media Engine</div>
            </div>
          </body>
          </html>
        `);
      }
      return res.status(410).json({ error: "This temporary download link has expired or is invalid." });
    }

    // 8.83 — TTL glissant : chaque téléchargement (GET/HEAD, requêtes range
    // incluses) relance le délai d'expiration de ce fichier.
    touchTempDownload(token);

    // Increment download counter
    record.downloadCount = (record.downloadCount || 0) + 1;

    // 9.18oooo (quick win) — aperçu de lien WhatsApp (OpenGraph) : les
    // navigations navigateur et les robots d'aperçu reçoivent une PAGE DE
    // GARDE avec balises OG (titre, taille, vignette) au lieu d'un fichier
    // brut que WhatsApp ne sait pas présenter. TOUT le reste continue de
    // recevoir le fichier inchangé : Range (lecteurs vidéo), HEAD (sondes de
    // la page épisodes), ?inline=true (page hébergée ffff), ?dl=1 (bouton de
    // la page), iframes (Sec-Fetch-Dest: iframe — téléchargements groupés de
    // la page épisodes) et clients sans Accept: text/html (curl, axios,
    // Baileys, fetch blob du dashboard).
    const acceptHeader = String(req.headers.accept || "");
    const secFetchDest = req.headers["sec-fetch-dest"];
    const wantsLandingPage =
      req.method === "GET" &&
      !req.headers.range &&
      req.query.inline !== "true" &&
      req.query.dl === undefined && // ?dl=1 (bouton de la page) → fichier brut
      acceptHeader.includes("text/html") &&
      (secFetchDest === undefined || String(secFetchDest) === "document");
    if (wantsLandingPage) {
      const escapeHtmlAttr = (v: string) =>
        String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
      const fname = escapeHtmlAttr(record.filename);
      const sizeMB = (record.sizeBytes / 1048576).toFixed(1).replace(".", ",");
      const isVideo = String(record.mimeType || "").startsWith("video/");
      const base = getServerBaseUrl();
      const baseForRaw = getServerBaseUrl();
      const rawUrl = `${baseForRaw || req.baseUrl || ""}/api/media/download/${token}`;
      const ogImage = base ? `${base}/apple-touch-icon.png` : "";
      const ogVideoTags = isVideo
        ? `<meta property="og:video" content="${escapeHtmlAttr(`${rawUrl}?inline=true`)}">\n` +
          `<meta property="og:video:secure_url" content="${escapeHtmlAttr(`${rawUrl}?inline=true`)}">\n` +
          `<meta property="og:video:type" content="${escapeHtmlAttr(record.mimeType || "video/mp4")}">\n`
        : "";
      const playBtn = isVideo
        ? `<a class="ghost" href="?inline=true">▶️ Lire dans le navigateur</a>`
        : "";
      return res.status(200).setHeader("Content-Type", "text/html; charset=utf-8").send(`<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${fname} — Nebula</title>
  <meta property="og:title" content="${fname}">
  <meta property="og:description" content="${sizeMB} Mo · lien temporaire Nebula — télécharge-le avant expiration.">
  <meta property="og:site_name" content="Nebula">
  ${ogVideoTags}<meta property="og:type" content="website">
  ${ogImage ? `<meta property="og:image" content="${escapeHtmlAttr(ogImage)}">\n  <meta name="twitter:card" content="summary">` : ""}
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0b1011; color: #f4f7f4; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 20px; }
    .card { background: #142022; border: 1px solid #263737; border-radius: 14px; padding: 36px; max-width: 520px; width: 100%; text-align: center; box-shadow: 0 20px 25px -5px rgba(0,0,0,0.5); }
    .icon { font-size: 44px; margin-bottom: 8px; }
    h1 { color: #a2e3cb; font-size: 20px; word-break: break-all; margin: 0 0 6px; }
    .meta { color: #b0bcb8; font-size: 14px; margin-bottom: 26px; }
    a.btn, a.ghost { display: block; box-sizing: border-box; width: 100%; padding: 14px; border-radius: 10px; text-decoration: none; font-weight: 600; font-size: 16px; margin-top: 10px; }
    a.btn { background: #a2e3cb; color: #0b1011; }
    a.ghost { background: transparent; border: 1px solid #263737; color: #b0bcb8; }
    .badge { display: inline-block; margin-top: 22px; background: #1d2b2d; color: #b0bcb8; padding: 5px 14px; border-radius: 9999px; font-size: 12px; font-family: monospace; }
  </style>
</head>
<body>
  <div class="card">
    <div class="icon">${isVideo ? "🎬" : "📦"}</div>
    <h1>${fname}</h1>
    <p class="meta">${sizeMB} Mo · lien temporaire</p>
    <a class="btn" href="?dl=1">⬇️ Télécharger</a>
    ${playBtn}
    <span class="badge">Nebula Secure Media Engine</span>
  </div>
</body>
</html>`);
    }

    const filePath = record.filePath;
    let fileSize = record.sizeBytes;
    try {
      const stat = fs.statSync(filePath);
      fileSize = stat.size;
    } catch {
      // Fallback to record.sizeBytes if already known
    }

    const range = req.headers.range;

    // 9.18dddd : débit réel servi, une ligne par téléchargement — c'est ce qui
    // dira quel maillon (tunnel Cloudflare, réseau, appareil) plafonne la
    // livraison vers le PC/téléphone (recherche vitesse livraison 18/10).
    const trackServeRate = (fileStream: fs.ReadStream) => {
      const serveStart = Date.now();
      let servedBytes = 0;
      fileStream.on("data", (chunk) => {
        servedBytes += chunk.length;
      });
      res.on("close", () => {
        if (servedBytes <= 0) return;
        const seconds = Math.max(0.001, (Date.now() - serveStart) / 1000);
        const servedMB = servedBytes / 1048576;
        const state = res.writableEnded ? "complet" : "interrompu";
        console.log(
          `[MEDIA] ${record.filename} : ${servedMB.toFixed(1)} Mo en ${seconds.toFixed(1)} s (${(servedMB / seconds).toFixed(1)} Mo/s, ${state}${range ? ", range" : ""})`
        );
      });
    };

    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Content-Type", record.mimeType || "application/octet-stream");
    res.setHeader("Cache-Control", "private, no-cache, no-store, must-revalidate");

    const encodedFilename = encodeURIComponent(record.filename).replace(/['()]/g, escape);
    const dispositionType = req.query.inline === "true" ? "inline" : "attachment";
    res.setHeader(
      "Content-Disposition",
      `${dispositionType}; filename="${record.filename}"; filename*=UTF-8''${encodedFilename}`
    );

    if (req.method === "HEAD") {
      res.setHeader("Content-Length", fileSize);
      return res.status(200).end();
    }

    if (range) {
      const parts = range.replace(/bytes=/, "").split("-");
      const start = parseInt(parts[0], 10);
      const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;

      if (isNaN(start) || start >= fileSize || end >= fileSize || start > end) {
        res.setHeader("Content-Range", `bytes */${fileSize}`);
        return res.status(416).end();
      }

      const chunksize = end - start + 1;
      const fileStream = fs.createReadStream(filePath, { start, end });
      trackServeRate(fileStream);

      res.writeHead(206, {
        "Content-Range": `bytes ${start}-${end}/${fileSize}`,
        "Content-Length": chunksize,
      });

      fileStream.pipe(res);
    } else {
      res.setHeader("Content-Length", fileSize);
      const fileStream = fs.createReadStream(filePath);
      trackServeRate(fileStream);
      fileStream.pipe(res);
    }
  };

  app.get("/api/media/download/:token", handleTempDownload);
  app.head("/api/media/download/:token", handleTempDownload);
  app.options("/api/media/download/:token", handleTempDownload);
  app.get("/d/:token", handleTempDownload);
  app.head("/d/:token", handleTempDownload);
  app.options("/d/:token", handleTempDownload);

  // JSON body / payload error handling as clean JSON instead of HTML
  app.use((err: any, req: Request, res: Response, next: NextFunction) => {
    if (err?.type === "entity.too.large") {
      return res.status(413).json({ error: "Request body too large." });
    }
    if (err?.type === "entity.parse.failed") {
      return res.status(400).json({ error: "Invalid JSON body." });
    }
    next(err);
  });

  return app;
}
