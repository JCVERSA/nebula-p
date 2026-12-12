import type { Express } from "express";
import {
  readPrivateLockState,
  writePrivateLockState
} from "../bot/services/privateLock.js";

/**
 * 9.26 (owner 08/12) — routes du mode privé (verrou d'interaction).
 *
 * GET  /api/system/private-lock  → { enabled }
 * POST /api/system/private-lock  → { enabled } (body { enabled: boolean })
 *
 * Le panneau (superviseur) écrit le fichier d'état ; le moteur (processus
 * enfant) le relit à chaud à chaque message — aucune communication directe
 * nécessaire, aucun redémarrage. Routes sous /api → derrière la session
 * panneau (protectApiRoutes) comme le reste de la section Système.
 */

export function registerPrivateLockRoutes(app: Express, options: { limiter?: any } = {}): void {
  app.get("/api/system/private-lock", (_req: any, res: any) => {
    res.json(readPrivateLockState());
  });

  const post = (req: any, res: any) => {
    // Tout ce qui n'est pas strictement true désactive : jamais de verrou
    // accidentel sur un body mal formé.
    const enabled = req.body?.enabled === true;
    res.json(writePrivateLockState(enabled));
  };

  if (options.limiter) app.post("/api/system/private-lock", options.limiter, post);
  else app.post("/api/system/private-lock", post);
}
