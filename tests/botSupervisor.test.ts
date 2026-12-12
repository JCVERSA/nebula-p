import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import path from "path";
import { PassThrough } from "stream";
import { BotSupervisor, buildChildEnv, computeBackoffMs, ensurePanelToken, pipeUpstreamToClient } from "../src/bot/botSupervisor.js";
import { defaultSingleBot, parseBotsConfig, type BotSlot } from "../src/bot/botsConfig.js";

/**
 * Multi-bots (8.75) — superviseur : parties pures (env enfant, backoff,
 * jeton panneau) + logique de liste/état SANS spawn réel de moteurs.
 */

let tmpDir: string;

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(process.cwd(), ".test-tmp", "supervisor-"));
});

afterAll(() => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {}
});

describe("computeBackoffMs", () => {
  it("suit un backoff exponentiel plafonné à 60 s", () => {
    expect(computeBackoffMs(1)).toBe(5_000);
    expect(computeBackoffMs(2)).toBe(10_000);
    expect(computeBackoffMs(3)).toBe(20_000);
    expect(computeBackoffMs(4)).toBe(40_000);
    expect(computeBackoffMs(5)).toBe(60_000);
    expect(computeBackoffMs(50)).toBe(60_000);
    expect(computeBackoffMs(0)).toBe(5_000);
  });
});

describe("buildChildEnv", () => {
  it("isole session, données, persona, port et auto-start du bot", () => {
    const slot = { ...defaultSingleBot(), id: "bot2", persona: "Tu es Bot 2." };
    const env = buildChildEnv(slot, { GEMINI_API_KEY: "k", PANEL_TOKEN: "t", HOME: "/home/x" });
    expect(env.NEBULA_BOT_ID).toBe("bot2");
    expect(env.NEBULA_ENGINE_PORT).toBe("4001");
    expect(env.NEBULA_AUTH_DIR).toBe(slot.authDir);
    expect(env.NEBULA_DATA_DIR).toBe(slot.dataDir);
    expect(env.NEBULA_AI_PERSONALITY).toBe("Tu es Bot 2.");
    expect(env.NEBULA_AUTO_START).toBe("1");
    // Le reste de l'environnement (clés partagées) est propagé.
    expect(env.GEMINI_API_KEY).toBe("k");
    expect(env.PANEL_TOKEN).toBe("t");
    // Le PORT du panneau parent ne doit PAS fuiter vers l'enfant.
    expect(env.PORT).toBeUndefined();
  });

  it("persona vide et autoStart désactivé", () => {
    const slot = { ...defaultSingleBot(), persona: "", autoStart: false };
    const env = buildChildEnv(slot, {});
    expect(env.NEBULA_AI_PERSONALITY).toBe("");
    expect(env.NEBULA_AUTO_START).toBe("0");
  });

  it("n'écrase pas l'objet env d'origine", () => {
    const base = { GEMINI_API_KEY: "k" };
    buildChildEnv(defaultSingleBot(), base);
    expect(base).toEqual({ GEMINI_API_KEY: "k" });
  });
  it("9.18uuu : l'enfant reçoit MALLOC_ARENA_MAX=2 même sans héritage (OOM 8.50)", () => {
    const slot = { ...defaultSingleBot() };
    const env = buildChildEnv(slot, { HOME: "/home/x" });
    expect(env.MALLOC_ARENA_MAX).toBe("2");
    const inherited = buildChildEnv(slot, { HOME: "/home/x", MALLOC_ARENA_MAX: "4" });
    expect(inherited.MALLOC_ARENA_MAX).toBe("4"); // la valeur explicite gagne
  });
});

describe("pipeUpstreamToClient (abort client — audit 8.76 / ARCH-01)", () => {
  it("détruit le flux amont quand le client coupe avant la fin", async () => {
    const upstream = new PassThrough();
    const res = new PassThrough();
    pipeUpstreamToClient(upstream, res);
    upstream.write("donnees partielles");
    expect(String(res.read())).toBe("donnees partielles");
    res.destroy(); // le client part
    await new Promise((resolve) => setImmediate(resolve));
    // L'amont n'était pas terminé (pas de end()) : seul notre handler a pu
    // le détruire — autoDestroy ne s'applique qu'après une fin naturelle.
    expect(upstream.destroyed).toBe(true);
    expect(upstream.readableEnded).toBe(false);
  });

  it("ne coupe rien quand la réponse se termine normalement (données complètes)", async () => {
    const upstream = new PassThrough();
    const res = new PassThrough();
    const received: string[] = [];
    res.on("data", (chunk) => received.push(String(chunk)));
    pipeUpstreamToClient(upstream, res);
    const closed = new Promise<void>((resolve) => res.on("close", () => resolve()));
    upstream.write("ok");
    upstream.end();
    await closed;
    // Le client a tout reçu et la réponse s'est terminée proprement — le
    // handler d'abort n'a rien interrompu (autoDestroy de Node marque
    // destroyed après une fin NATURELLE, ce n'est donc pas l'indicateur).
    expect(res.writableEnded).toBe(true);
    expect(received.join("")).toBe("ok");
  });
});

describe("BotSupervisor (sans spawn)", () => {
  function makeSupervisor(botsJson: string, opts: { enginePath?: string } = {}) {
    const config = parseBotsConfig(botsJson);
    if (config.error) throw new Error(config.error);
    return new BotSupervisor(config, {
      enginePath: opts.enginePath ?? path.join(tmpDir, "engine-fantome.cjs"),
      token: "test-token",
    });
  }

  it("liste les bots à l'état arrêté avant démarrage", () => {
    const supervisor = makeSupervisor('{"bots":[{"id":"nebula"},{"id":"bot2"}]}');
    const overview = supervisor.getOverview();
    expect(overview.map((b) => b.id)).toEqual(["nebula", "bot2"]);
    expect(overview.every((b) => b.process === "stopped" && b.pid === null && b.restarts === 0)).toBe(true);
  });

  it("le premier bot activé est le bot par défaut", () => {
    const supervisor = makeSupervisor('{"bots":[{"id":"a","enabled":false},{"id":"b"},{"id":"c"}]}');
    expect(supervisor.getDefaultBotId()).toBe("b");
    expect(supervisor.hasBot("c")).toBe(true);
    expect(supervisor.hasBot("zzz")).toBe(false);
  });

  it("aucun bot activé = pas de bot par défaut", () => {
    const supervisor = makeSupervisor('{"bots":[{"id":"a","enabled":false}]}');
    expect(supervisor.getDefaultBotId()).toBeNull();
  });

  it("startBot sur un bot inconnu ou désactivé est refusé", async () => {
    const supervisor = makeSupervisor('{"bots":[{"id":"a"},{"id":"b","enabled":false}]}');
    expect((await supervisor.startBot("zzz")).ok).toBe(false);
    expect((await supervisor.startBot("b")).ok).toBe(false);
  });

  it("startBot échoue explicitement si le binaire moteur est absent", async () => {
    const supervisor = makeSupervisor('{"bots":[{"id":"a"}]}', { enginePath: path.join(tmpDir, "nexiste-pas.cjs") });
    const result = await supervisor.startBot("a");
    expect(result.ok).toBe(false);
    expect(result.error).toContain("Moteur introuvable");
    expect(supervisor.getOverview()[0].process).toBe("stopped");
  });

  it("stopBot sur un bot inconnu est refusé", async () => {
    const supervisor = makeSupervisor('{"bots":[{"id":"a"}]}');
    expect((await supervisor.stopBot("zzz")).ok).toBe(false);
  });

  it("describeConfig résume source et erreur de configuration", () => {
    const config = parseBotsConfig('{"bots":[{"id":"a"},{"id":"b","enabled":false}]}');
    const supervisor = new BotSupervisor(config, { enginePath: "/x" });
    const described = supervisor.describeConfig();
    expect(described.source).toBe("file");
    expect(described.total).toBe(2);
    expect(described.enabled).toBe(1);
    expect(described.error).toBeUndefined();

    const broken = new BotSupervisor({ bots: [], source: "file", error: "boom" }, { enginePath: "/x" });
    expect(broken.describeConfig().error).toBe("boom");
    expect(broken.getOverview()).toHaveLength(0);
  });

  it("fetchWhatsAppStatus retourne null sans enfant lancé", async () => {
    const supervisor = makeSupervisor('{"bots":[{"id":"a"}]}');
    expect(await supervisor.fetchWhatsAppStatus("a")).toBeNull();
    const statuses = await supervisor.fetchWhatsAppStatuses();
    expect(statuses.a).toBeNull();
  });
});

describe("ensurePanelToken (jeton partagé panneau/enfants)", () => {
  const savedToken = process.env.PANEL_TOKEN;

  afterAll(() => {
    if (savedToken === undefined) delete process.env.PANEL_TOKEN;
    else process.env.PANEL_TOKEN = savedToken;
  });

  it("retourne le PANEL_TOKEN déjà présent dans l'environnement", () => {
    process.env.PANEL_TOKEN = "deja-la";
    const envFile = path.join(tmpDir, "env-existant.env");
    expect(ensurePanelToken(envFile)).toBe("deja-la");
    expect(fs.existsSync(envFile)).toBe(false);
  });

  it("resserre les perms d'un .env existant même quand le jeton vient de l'environnement (dotenv)", () => {
    // Chemin prod réel : dotenv charge .env AVANT ensurePanelToken →
    // early-return. Le chmod ne doit pas être court-circuité (E2E 8.76).
    const envFile = path.join(tmpDir, "env-dotenv.env");
    fs.writeFileSync(envFile, "PANEL_TOKEN=depuis-dotenv\n", { mode: 0o644 });
    process.env.PANEL_TOKEN = "depuis-dotenv";
    expect(ensurePanelToken(envFile)).toBe("depuis-dotenv");
    expect(fs.statSync(envFile).mode & 0o777).toBe(0o600);
  });

  it("lit et adopte le PANEL_TOKEN du .env", () => {
    delete process.env.PANEL_TOKEN;
    const envFile = path.join(tmpDir, "env-lu.env");
    fs.writeFileSync(envFile, "GEMINI_API_KEY=x\nPANEL_TOKEN=venv\n");
    expect(ensurePanelToken(envFile)).toBe("venv");
    expect(process.env.PANEL_TOKEN).toBe("venv");
    // 8.76 / SEC-04 : adoption d'un .env existant → perms resserrées aussi.
    expect(fs.statSync(envFile).mode & 0o777).toBe(0o600);
  });

  it("génère et persiste un jeton quand rien n'existe", () => {
    delete process.env.PANEL_TOKEN;
    const envFile = path.join(tmpDir, "env-genere.env");
    const token = ensurePanelToken(envFile);
    expect(token).toMatch(/^[0-9a-f]{48}$/);
    expect(process.env.PANEL_TOKEN).toBe(token);
    const content = fs.readFileSync(envFile, "utf-8");
    expect(content).toContain(`PANEL_TOKEN=${token}`);
    // 8.76 / SEC-04 : le .env contient les clés → permissions 0600.
    expect(fs.statSync(envFile).mode & 0o777).toBe(0o600);
    // Le fichier réutilise le jeton persisté à l'appel suivant.
    delete process.env.PANEL_TOKEN;
    expect(ensurePanelToken(envFile)).toBe(token);
  });

  it("génère quand le .env est illisible sans lever", () => {
    delete process.env.PANEL_TOKEN;
    const token = ensurePanelToken(path.join(tmpDir, "sous-dossier-inexistant", "x.env"));
    expect(token).toMatch(/^[0-9a-f]{48}$/);
  });
});

describe("9.27 — addBotSlot / removeBotSlot (à chaud, sans spawn réel)", () => {
  const makeConfig = () => parseBotsConfig(JSON.stringify({ bots: [{ id: "nebula" }, { id: "bot2" }] }));
  const slot3: BotSlot = {
    ...defaultSingleBot(),
    id: "bot3",
    name: "Bot 3",
    enginePort: 4003,
    authDir: "bots/bot3/auth",
    dataDir: "bots/bot3/data",
  };

  it("addBotSlot enregistre le slot (overview + describeConfig) et refuse le doublon", () => {
    const supervisor = new BotSupervisor(makeConfig(), { enginePath: "/x" });
    expect(supervisor.hasBot("bot3")).toBe(false);
    expect(supervisor.addBotSlot(slot3).ok).toBe(true);
    expect(supervisor.hasBot("bot3")).toBe(true);
    expect(supervisor.getOverview().map((b) => b.id)).toContain("bot3");
    expect(supervisor.describeConfig().total).toBe(3);
    expect(supervisor.addBotSlot(slot3).ok).toBe(false); // doublon refusé
  });

  it("superviseur inactif : le runtime ajouté reste stopped, sans PID (aucun spawn)", () => {
    const supervisor = new BotSupervisor(makeConfig(), { enginePath: "/x" });
    supervisor.addBotSlot(slot3);
    const overview = supervisor.getOverview().find((b) => b.id === "bot3");
    expect(overview?.process).toBe("stopped");
    expect(overview?.pid).toBeNull();
  });

  it("removeBotSlot retire le slot (arrêt intentionnel) ; bot inconnu → erreur", async () => {
    const supervisor = new BotSupervisor(makeConfig(), { enginePath: "/x" });
    supervisor.addBotSlot(slot3);
    const rm = await supervisor.removeBotSlot("bot3");
    expect(rm.ok).toBe(true);
    expect(supervisor.hasBot("bot3")).toBe(false);
    expect(supervisor.describeConfig().total).toBe(2);
    const unknown = await supervisor.removeBotSlot("nope");
    expect(unknown.ok).toBe(false);
  });

  it("pin : le sweep santé couvre les runtimes ajoutés à chaud (itération this.runtimes)", () => {
    // Un bot ajouté APRÈS start() doit être couvert par le sweep : le test
    // pin vérifie la source — sweepHealthOnce itère this.runtimes.values().
    const src = fs.readFileSync(path.join(process.cwd(), "src/bot/botSupervisor.ts"), "utf-8");
    expect(src).toContain("for (const rt of this.runtimes.values())");
    expect(src).toContain("addBotSlot(slot: BotSlot)");
    expect(src).toContain("removeBotSlot(id: string)");
  });
});
