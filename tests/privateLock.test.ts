import { describe, it, expect, beforeEach } from "vitest";
import request from "supertest";
import express from "express";
import { existsSync, rmSync, writeFileSync, utimesSync } from "fs";
import { join } from "path";
import {
  isPrivateLockEnabledHot,
  privateLockFilePath,
  readPrivateLockState,
  selfMessageConversationAllowed,
  shouldIgnoreForPrivateLock,
  writePrivateLockState
} from "../src/bot/services/privateLock.js";
import { __resetSelfSentForTests, isSelfSentMessage, markSelfSent } from "../src/bot/services/selfSentMessages.js";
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

  it("9.26e — LE CAS TERRAIN : DM @lid de l'owner RÉSOLU → servi (…5378 @lid, numéro réel …3760 — l'ancien rejet « non-@s.whatsapp.net » jetait l'owner AVANT les commandes)", () => {
    expect(shouldIgnoreForPrivateLock(ctx("372153325378@lid", false, true))).toBe(false);
  });

  it("9.26e — self-chat @lid du compte bot (fromMe) → servi (…7282 = LID du bot, « Message toi-même »)", () => {
    expect(shouldIgnoreForPrivateLock(ctx("987654321098@lid", true, false))).toBe(false);
  });

  it("9.26e — TIERS @lid non owner → toujours ignoré (le silence total vaut AUSSI en @lid)", () => {
    expect(shouldIgnoreForPrivateLock(ctx("65112358123@lid", false, false))).toBe(true);
  });

  it("9.26e — pin : le verrou accepte les DM @lid (source du helper)", () => {
    const src = readSrc(join(__dirname, "../src/bot/services/privateLock.ts"), "utf-8");
    expect(src).toContain('jid.endsWith("@lid")');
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

// ---------------------------------------------------------------------------
// 9.26b — retour terrain 12/12 (« ça ne répond pas à mes messages ») : en
// mode privé, l'owner converse DEPUIS le compte du bot (texte simple, pas des
// commandes) → l'agent doit répondre. Anti-boucle : les échos des messages
// que le MOTEUR envoie sont traqués (selfSentMessages) et jamais conversés.
// ---------------------------------------------------------------------------

describe("9.26b/c — selfMessageConversationAllowed (pur, périmètre)", () => {
  const BOT = "237697527033:12@s.whatsapp.net"; // jid Baileys avec suffixe device
  const OWNER = "+23760005378";

  it("LE cas terrain : VRAI self-chat (« Message toi-même ») → conversation ouverte (suffixe device ignoré)", () => {
    expect(
      selfMessageConversationAllowed({
        jid: "237697527033@s.whatsapp.net",
        botJid: BOT,
        isGroup: false,
        isSelfEcho: false,
        lockOn: true
      })
    ).toBe(true);
  });

  it("DM avec le NUMÉRO OWNER → conversation ouverte (owner perso, sans botJid concerné)", () => {
    expect(
      selfMessageConversationAllowed({
        jid: "23760005378@s.whatsapp.net",
        ownerNumber: OWNER,
        isGroup: false,
        isSelfEcho: false,
        lockOn: true
      })
    ).toBe(true);
  });

  it("9.26d — LE CAS TERRAIN RÉEL : chat @lid résolu OWNER par le moteur (Dark Neo…5378 = LID, owner réel …3760) → OUVERTE", () => {
    // La comparaison brute de chiffres ne VOIT PAS ce chat (5378 ≠ 3760) ;
    // c'est l'identité résolue (resolveOwnerIdentity, LID→numéro) qui parle.
    expect(
      selfMessageConversationAllowed({
        jid: "372153325378@lid", // LID « numéro masqué » — se termine en …5378 dans les logs
        ownerNumber: "+237640143760", // le vrai numéro owner ne matche PAS le LID
        chatPartnerIsOwner: true, // …mais le moteur l'a résolu owner
        isGroup: false,
        isSelfEcho: false,
        lockOn: true
      })
    ).toBe(true);
  });

  it("9.26d — même chat @lid SANS résolution owner → refusé (échec de résolution = fail-safe)", () => {
    expect(
      selfMessageConversationAllowed({
        jid: "372153325378@lid",
        ownerNumber: "+237640143760",
        chatPartnerIsOwner: false,
        isGroup: false,
        isSelfEcho: false,
        lockOn: true
      })
    ).toBe(false);
  });

  it("9.26d — self-chat sous le LID du compte bot → OUVERTE (le self-chat peut aussi vivre en @lid)", () => {
    expect(
      selfMessageConversationAllowed({
        jid: "987654321098@lid",
        botLid: "987654321098@lid",
        chatPartnerIsOwner: false,
        isGroup: false,
        isSelfEcho: false,
        lockOn: true
      })
    ).toBe(true);
  });

  it("9.26c — chat avec un TIERS → REFUSÉ (l'agent ne répond jamais à la place de l'owner chez quelqu'un d'autre)", () => {
    expect(
      selfMessageConversationAllowed({
        jid: "23760003943@s.whatsapp.net", // « Its Love » du log terrain
        botJid: BOT,
        ownerNumber: OWNER,
        isGroup: false,
        isSelfEcho: false,
        lockOn: true
      })
    ).toBe(false);
  });

  it("OWNER_NUMBER non réglé + chat ≠ self-chat → refusé (fail-safe : périmètre minimum)", () => {
    expect(
      selfMessageConversationAllowed({
        jid: "23760005378@s.whatsapp.net",
        ownerNumber: "",
        isGroup: false,
        isSelfEcho: false,
        lockOn: true
      })
    ).toBe(false);
  });

  it("écho de nos propres envois → JAMAIS (anti-boucle : réponse → écho → réponse…)", () => {
    expect(
      selfMessageConversationAllowed({
        jid: "237697527033@s.whatsapp.net",
        botJid: BOT,
        isGroup: false,
        isSelfEcho: true,
        lockOn: true
      })
    ).toBe(false);
  });

  it("groupe → jamais (même en self, décision owner : groupes fermés)", () => {
    expect(
      selfMessageConversationAllowed({
        jid: "1234567890@g.us",
        botJid: BOT,
        isGroup: true,
        isSelfEcho: false,
        lockOn: true
      })
    ).toBe(false);
  });

  it("verrou OFF → jamais (comportement normal inchangé : self = commandes seules)", () => {
    expect(
      selfMessageConversationAllowed({
        jid: "237697527033@s.whatsapp.net",
        botJid: BOT,
        isGroup: false,
        isSelfEcho: false,
        lockOn: false
      })
    ).toBe(false);
  });
});

describe("9.26b — selfSentMessages (registre anti-boucle)", () => {
  beforeEach(() => {
    __resetSelfSentForTests();
  });

  it("aller-retour : un ID marqué est reconnu, un ID téléphone ne l'est pas", () => {
    markSelfSent("237600000000@s.whatsapp.net", "3EB0ENGINE1");
    expect(isSelfSentMessage("237600000000@s.whatsapp.net", "3EB0ENGINE1")).toBe(true);
    expect(isSelfSentMessage("237600000000@s.whatsapp.net", "3EB0PHONE1")).toBe(false);
    expect(isSelfSentMessage("9999999999@s.whatsapp.net", "3EB0ENGINE1")).toBe(false); // autre chat
  });

  it("IDs vides → ignorés sans crash (sendMessage raté, message sans id)", () => {
    markSelfSent("", "");
    expect(isSelfSentMessage("", "")).toBe(false);
    expect(isSelfSentMessage("jid", "")).toBe(false);
  });
});

describe("9.26b — câblage moteur (conversation de soi-même + anti-boucle)", () => {
  it("sock.sendMessage est ENVELOPPÉ : tout envoi du moteur est marqué (anti-boucle)", () => {
    const src = readSrc(join(__dirname, "../src/bot/botEngine.ts"), "utf-8");
    expect(src).toContain("origSendMessage");
    expect(src).toContain("markSelfSent(String(result?.key?.remoteJid || jid)");
    // l'enveloppe est posée AVANT l'affectation du socket vivant (tous les
    // envois passent par elle : commandes, agent, veille, digest).
    expect(src.indexOf("origSendMessage")).toBeLessThan(src.indexOf("botState.socket = sock;"));
  });

  it("le chemin agent DM accepte le fromMe conversant (et lui seul)", () => {
    const src = readSrc(join(__dirname, "../src/bot/botEngine.ts"), "utf-8");
    expect(src).toContain("if (!isGroup && (!isFromMe || selfConversing) && text.trim()");
  });

  it("la garde self-messages s'ouvre UNIQUEMENT pour selfConversing (sinon inchangée)", () => {
    const src = readSrc(join(__dirname, "../src/bot/botEngine.ts"), "utf-8");
    expect(src).toContain("if (isFromMe && !text.startsWith(prefix) && !selfConversing) {");
    expect(src).toContain("isSelfSentMessage(senderJid, String(msg.key?.id");
  });

  it("9.26d — breadcrumbs terrain + identité LID résolue passée au périmètre", () => {
    const src = readSrc(join(__dirname, "../src/bot/botEngine.ts"), "utf-8");
    expect(src).toContain("🔒 [9.26d] self-message");
    expect(src).toContain("owner résolu=");
    // LE point du terrain : l'identité résolue (LID) du partenaire de chat est
    // utilisée — pas la comparaison brute des chiffres du jid.
    expect(src).toContain("chatPartnerIsOwner: isOwner");
    expect(src).toContain("botLid: (sock as any)?.user?.lid");
    expect(src).toContain("botJid: sock?.user?.id");
    expect(src).toContain("ownerNumber: configuredOwner");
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
    // 9.26b : la garde s'ouvre pour la conversation de soi-même (mode privé)
    const echoGuard = src.indexOf("if (isFromMe && !text.startsWith(prefix) && !selfConversing)");
    const gate = src.indexOf("shouldIgnoreForPrivateLock({");
    expect(echoGuard).toBeGreaterThan(-1);
    expect(echoGuard).toBeLessThan(gate);
  });

  it("9.27b — le MOTEUR sert les routes, le PANNEAU proxifie vers le bot sélectionné, la carte est dans le tab Système", () => {
    // Terrain 13/12 : la bascule du 2e bot verrouillait le 1er — les routes
    // vivaient dans le PANNEAU (process superviseur sans NEBULA_DATA_DIR →
    // toujours le dossier du bot par défaut). Elles vivent désormais dans le
    // moteur (app.ts), par bot.
    const engine = readSrc(join(__dirname, "../app.ts"), "utf-8");
    expect(engine).toContain("registerPrivateLockRoutes(app");
    const panel = readSrc(join(__dirname, "../src/panel/panelApp.ts"), "utf-8");
    expect(panel).not.toContain("registerPrivateLockRoutes(app");
    expect(panel).toContain('app.all("/api/system/private-lock", proxyHandler)');
    const app = readSrc(join(__dirname, "../src/App.tsx"), "utf-8");
    expect(app).toContain("import PrivateLockCard from");
    const sysTab = app.slice(app.indexOf('activeTab === "system"'));
    expect(sysTab.indexOf("<PrivateLockCard />")).toBeGreaterThan(-1);
  });

  it("la carte vise les bonnes routes (GET état + POST bascule) SUIVANT LE BOT SÉLECTIONNÉ", () => {
    const comp = readSrc(join(__dirname, "../src/components/PrivateLockCard.tsx"), "utf-8");
    expect(comp).toContain('"/api/system/private-lock"');
    // 9.27b : chaque appel passe par botUrl (ajoute ?bot=<id>) — plus aucun
    // fetch brut qui tomberait sur le bot par défaut.
    expect(comp.match(/fetch\(botUrl\("\/api\/system\/private-lock"\)/g)?.length).toBeGreaterThanOrEqual(2);
    expect(comp).not.toMatch(/fetch\("\/api\/system\/private-lock"/);
    expect(comp).toContain("useBotUrl");
    // 9.27c : la route est déclarée par-bot dans botSelection (sinon ?bot=
    // n'est JAMAIS ajouté — bug terrain 13/12) et la carte AFFICHE le bot visé.
    const sel = readSrc(join(__dirname, "../src/lib/botSelection.ts"), "utf-8");
    expect(sel).toContain('"/api/system/private-lock"');
    expect(comp).toContain("useActiveBotId");
    expect(comp).toContain("@bot par défaut");
  });
});
