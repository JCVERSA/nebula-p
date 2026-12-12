import { describe, it, expect, beforeEach } from "vitest";
import request from "supertest";
import express from "express";
import { existsSync, rmSync, writeFileSync, utimesSync } from "fs";
import { join } from "path";
import {
  isPrivateLockEnabledHot,
  privateLockFilePath,
  readPrivateLockState,
  shouldIgnoreForPrivateLock,
  writePrivateLockState
} from "../src/bot/services/privateLock.js";
import { registerPrivateLockRoutes } from "../src/panel/privateLockRoutes.js";
import { readFileSync as readSrc } from "fs";

/**
 * 9.26 — Mode privé (verrou d'interaction, owner 08/12) : commandes ET agent
 * muets pour tous — silence total ; seuls le compte du bot (fromMe) et
 * l'owner restent servis, en privé ; groupes fermés (même l'owner) ;
 * veille/digest/backups non concernés (envois proactifs) ; bascule À CHAUD
 * (fichier d'état relu par message, mtime cache).
 */

const LOCK_FILE = privateLockFilePath();
const DM = "237600000000@s.whatsapp.net";
const BOT_SELF = "237697527033@s.whatsapp.net";
const GROUP = "1234567890@g.us";

function buildApp() {
  const app = express();
  app.use(express.json());
  registerPrivateLockRoutes(app);
  return app;
}

beforeEach(() => {
  rmSync(LOCK_FILE, { force: true });
});

describe("9.26 — shouldIgnoreForPrivateLock (pur, matrice owner)", () => {
  const ctx = (jid: string, isFromMe = false, isOwner = false) =>
    ({ jid, isFromMe, isOwner, enabled: true });

  it("verrou OFF → personne n'est ignoré (comportement normal intact)", () => {
    for (const jid of [DM, GROUP, "x@newsletter"]) {
      expect(shouldIgnoreForPrivateLock({ jid, isFromMe: false, isOwner: false, enabled: false })).toBe(false);
      expect(shouldIgnoreForPrivateLock({ jid, isFromMe: true, isOwner: true, enabled: false })).toBe(false);
    }
  });

  it("verrou ON, PRIVÉ : le compte du bot (fromMe) passe — LE cas « seul le numéro du bot peut se répondre »", () => {
    expect(shouldIgnoreForPrivateLock(ctx(BOT_SELF, true, false))).toBe(false);
  });

  it("verrou ON, PRIVÉ : l'owner passe ; les autres → silence total", () => {
    expect(shouldIgnoreForPrivateLock(ctx(DM, false, true))).toBe(false);
    expect(shouldIgnoreForPrivateLock(ctx(DM, false, false))).toBe(true);
  });

  it("verrou ON, GROUPE : TOUT le monde ignoré, même l'owner et même fromMe (décision owner)", () => {
    expect(shouldIgnoreForPrivateLock(ctx(GROUP, false, false))).toBe(true);
    expect(shouldIgnoreForPrivateLock(ctx(GROUP, false, true))).toBe(true);
    expect(shouldIgnoreForPrivateLock(ctx(GROUP, true, false))).toBe(true);
    expect(shouldIgnoreForPrivateLock(ctx(GROUP, true, true))).toBe(true);
  });

  it("verrou ON : broadcast/newsletter et jid vide → ignorés (prudence)", () => {
    expect(shouldIgnoreForPrivateLock(ctx("status@broadcast"))).toBe(true);
    expect(shouldIgnoreForPrivateLock(ctx("123@newsletter"))).toBe(true);
    expect(shouldIgnoreForPrivateLock(ctx(""))).toBe(true);
  });
});

describe("9.26 — état (fichier, tolérance, atomicité)", () => {
  it("fichier absent → désactivé (jamais de boutique fermée par accident)", () => {
    expect(existsSync(LOCK_FILE)).toBe(false);
    expect(readPrivateLockState()).toEqual({ enabled: false });
  });

  it("aller-retour write → read ; l'état SURVIT au re-read (persistant)", () => {
    expect(writePrivateLockState(true)).toEqual({ enabled: true });
    expect(readPrivateLockState()).toEqual({ enabled: true });
    expect(writePrivateLockState(false)).toEqual({ enabled: false });
    expect(readPrivateLockState()).toEqual({ enabled: false });
  });

  it("JSON corrompu → désactivé (fail-open), pas de crash", () => {
    writePrivateLockState(true);
    writeFileSync(LOCK_FILE, "{corrompu", "utf-8");
    expect(readPrivateLockState()).toEqual({ enabled: false });
  });
});

describe("9.26 — lecture CHAUDE (mtime cache — bascule visible au message suivant)", () => {
  it("bascule désactivé → activé → désactivé : le lecteur hot suit SANS redémarrage", () => {
    // Les writes s'enchaînent en < 1 ms : on simule le temps qui passe avec
    // une horloge STRICTEMENT croissante (en prod les bascules du panneau
    // sont espacées de secondes — le mtime change toujours).
    let clock = Date.now() + 1000;
    const tick = () => {
      clock += 1000;
      const t = new Date(clock);
      utimesSync(LOCK_FILE, t, t);
    };
    expect(isPrivateLockEnabledHot()).toBe(false);
    writePrivateLockState(true);
    expect(isPrivateLockEnabledHot()).toBe(true);
    writePrivateLockState(false);
    tick();
    expect(isPrivateLockEnabledHot()).toBe(false);
    writePrivateLockState(true);
    tick();
    expect(isPrivateLockEnabledHot()).toBe(true);
  });

  it("fichier supprimé pendant l'exécution → hot retombe à false", () => {
    writePrivateLockState(true);
    expect(isPrivateLockEnabledHot()).toBe(true);
    rmSync(LOCK_FILE, { force: true });
    expect(isPrivateLockEnabledHot()).toBe(false);
  });
});

describe("9.26 — routes du panneau (GET/POST /api/system/private-lock)", () => {
  it("GET : état par défaut désactivé", async () => {
    const res = await request(buildApp()).get("/api/system/private-lock").expect(200);
    expect(res.body).toEqual({ enabled: false });
  });

  it("POST {enabled:true} → activé (persisté), GET le confirme", async () => {
    await request(buildApp()).post("/api/system/private-lock").send({ enabled: true }).expect(200)
      .expect((res) => expect(res.body).toEqual({ enabled: true }));
    const res = await request(buildApp()).get("/api/system/private-lock").expect(200);
    expect(res.body).toEqual({ enabled: true });
  });

  it("POST avec body mal formé (« yes », absent) → désactivé (jamais de verrou accidentel)", async () => {
    writePrivateLockState(true);
    await request(buildApp()).post("/api/system/private-lock").send({ enabled: "yes" }).expect(200)
      .expect((res) => expect(res.body).toEqual({ enabled: false }));
    await request(buildApp()).post("/api/system/private-lock").send({}).expect(200)
      .expect((res) => expect(res.body).toEqual({ enabled: false }));
  });
});

describe("9.26 — câblage (leçon 8.49b : vert localement ≠ câblé en prod)", () => {
  it("botEngine : le verrou est AVANT dispatchInfo (commandes ET agent couverts d'un coup)", () => {
    const src = readSrc(join(__dirname, "../src/bot/botEngine.ts"), "utf-8");
    const gate = src.indexOf("shouldIgnoreForPrivateLock({");
    const dispatch = src.indexOf("const dispatchInfo: DispatchInfo = {");
    expect(gate).toBeGreaterThan(-1);
    expect(dispatch).toBeGreaterThan(-1);
    expect(gate).toBeLessThan(dispatch);
    // log de bascule : une ligne par changement, pas par message
    expect(src).toContain("lastPrivateLockSeen");
  });

  it("botEngine : le verrou est APRÈS la garde fromMe/préfixe (les échos restent ignorés)", () => {
    const src = readSrc(join(__dirname, "../src/bot/botEngine.ts"), "utf-8");
    const echoGuard = src.indexOf('if (isFromMe && !text.startsWith(prefix))');
    const gate = src.indexOf("shouldIgnoreForPrivateLock({");
    expect(echoGuard).toBeGreaterThan(-1);
    expect(echoGuard).toBeLessThan(gate);
  });

  it("panelApp enregistre les routes + la carte est dans le tab Système", () => {
    const panel = readSrc(join(__dirname, "../src/panel/panelApp.ts"), "utf-8");
    expect(panel).toContain("registerPrivateLockRoutes(app");
    const app = readSrc(join(__dirname, "../src/App.tsx"), "utf-8");
    expect(app).toContain("import PrivateLockCard from");
    const sysTab = app.slice(app.indexOf('activeTab === "system"'));
    expect(sysTab.indexOf("<PrivateLockCard />")).toBeGreaterThan(-1);
  });

  it("la carte vise les bonnes routes (GET état + POST bascule)", () => {
    const comp = readSrc(join(__dirname, "../src/components/PrivateLockCard.tsx"), "utf-8");
    expect(comp).toContain('"/api/system/private-lock"');
    expect(comp.match(/fetch\("\/api\/system\/private-lock"/g)?.length).toBeGreaterThanOrEqual(2);
  });
});
