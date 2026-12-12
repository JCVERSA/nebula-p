import type { Express } from "express";
import { DEFAULT_BOT_ID, type BotSlot } from "../bot/botsConfig.js";
import { createBotsFileStore, slugifyBotId, type BotsFileStore } from "../bot/botsFileStore.js";

/**
 * 9.27 (owner 12/12) — créer / retirer un bot DEPUIS le dashboard.
 *
 *   POST /api/bots/create     { name?, id?, persona? }
 *     → valide, écrit bots.json (slot « nebula » toujours en tête, port auto,
 *       dossiers dédiés bots/<id>/), puis lance le moteur À CHAUD.
 *   POST /api/bots/:id/remove
 *     → arrête le moteur, retire le slot du fichier ; session et données
 *       restent sur disque (le bot peut être recréé avec le même id).
 *
 * Ordre des effets, pensé échec sûr :
 *   - CRÉATION : fichier d'abord, spawn ensuite (un échec de spawn laisse un
 *     slot valide, démarrable au bouton Start du panneau) ;
 *   - SUPPRESSION : moteur arrêté d'abord, fichier ensuite (un échec
 *     d'écriture laisse le slot en config : un restart le ressuscite plutôt
 *     que de laisser tourner un bot absent du fichier).
 *
 * Routes sous /api → derrière la session panneau (protectApiRoutes) comme le
 * reste, avec limiteur dédié (4/min : spawn/arrêt de process).
 */

/** Surface du superviseur utilisée ici (structurel, stubable en tests). */
interface BotsRouteSupervisor {
  addBotSlot(slot: BotSlot): { ok: boolean; error?: string };
  removeBotSlot(id: string): Promise<{ ok: boolean; error?: string }>;
}

export function registerBotsRoutes(
  app: Express,
  options: { supervisor: BotsRouteSupervisor; store?: BotsFileStore; limiter?: any },
): void {
  const store = options.store ?? createBotsFileStore();

  const createHandler = async (req: any, res: any) => {
    try {
      const body = (req.body ?? {}) as { id?: unknown; name?: unknown; persona?: unknown };
      const rawName = typeof body.name === "string" ? body.name.trim() : "";
      const rawId = typeof body.id === "string" ? body.id.trim() : "";
      const persona = typeof body.persona === "string" ? body.persona.trim() : "";
      const id = rawId ? slugifyBotId(rawId) : slugifyBotId(rawName);
      if (!id) {
        res.status(400).json({ error: "Un nom (ou un identifiant) est requis pour créer un bot." });
        return;
      }
      const result = store.createBot({ id, name: rawName || undefined, persona });
      if (!result.ok) {
        res.status(400).json({ error: result.error });
        return;
      }
      const slot = result.slot as BotSlot;
      const spawn = options.supervisor.addBotSlot(slot);
      res.json({
        success: true,
        bot: { id: slot.id, name: slot.name, enginePort: slot.enginePort },
        message: result.message,
        ...(spawn.ok ? {} : { warning: `Bot enregistré dans bots.json mais son moteur n'a pas pu démarrer : ${spawn.error}` }),
      });
    } catch (e: any) {
      res.status(500).json({ error: `Création impossible : ${e?.message || e}` });
    }
  };

  const removeHandler = async (req: any, res: any) => {
    try {
      const id = String(req.params?.id || "").trim();
      if (id === DEFAULT_BOT_ID) {
        res
          .status(400)
          .json({ error: "Le bot par défaut « nebula » ne peut pas être retiré depuis le panneau (édite bots.json au terminal)." });
        return;
      }
      const stopped = await options.supervisor.removeBotSlot(id);
      if (!stopped.ok) {
        res.status(400).json({ error: stopped.error });
        return;
      }
      const result = store.removeBot(id);
      if (!result.ok) {
        res.status(500).json({
          error: `${result.error} — le moteur a été arrêté ; un restart relancera ce bot tant que le fichier n'est pas corrigé.`,
        });
        return;
      }
      res.json({ success: true, message: result.message });
    } catch (e: any) {
      res.status(500).json({ error: `Suppression impossible : ${e?.message || e}` });
    }
  };

  if (options.limiter) {
    app.post("/api/bots/create", options.limiter, createHandler);
    app.post("/api/bots/:id/remove", options.limiter, removeHandler);
  } else {
    app.post("/api/bots/create", createHandler);
    app.post("/api/bots/:id/remove", removeHandler);
  }
}
