import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import path from "path";
import { createBotsFileStore, slugifyBotId } from "../src/bot/botsFileStore.js";
import { DEFAULT_BOT_ID, parseBotsConfig } from "../src/bot/botsConfig.js";

/**
 * 9.27 — botsFileStore : écriture de bots.json pilotée par le panneau.
 *
 * Invariants testés (le déploiement existant ne doit JAMAIS pouvoir casser) :
 *   - sans bots.json → slot « nebula » (chemins historiques) TOUJOURS en tête ;
 *   - contenu candidat validé AVANT écriture (doublons, ports, limites) ;
 *   - bots.json invalide existant → refus, fichier inchangé ;
 *   - suppression : jamais le défaut, jamais le dernier bot, dossiers
 *     session/données jamais touchés.
 */

let tmpDir: string;
let file: string;

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(process.cwd(), ".test-tmp", "botsstore-"));
  file = path.join(tmpDir, "bots.json");
});

afterAll(() => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {}
});

describe("slugifyBotId", () => {
  it("normalise accents, casses et séparateurs", () => {
    expect(slugifyBotId("Kit2")).toBe("kit2");
    expect(slugifyBotId("Dark Neon")).toBe("dark-neon");
    expect(slugifyBotId("Étoile du Nord!")).toBe("etoile-du-nord");
    expect(slugifyBotId("  bot_x  ")).toBe("bot_x");
  });

  it("vide ou invalide → chaîne vide", () => {
    expect(slugifyBotId("")).toBe("");
    expect(slugifyBotId("---")).toBe("");
    expect(slugifyBotId("!!!")).toBe("");
  });
});

describe("9.27 — createBot", () => {
  it("SANS bots.json : « nebula » en tête + nouveau bot, port auto, dossiers dédiés, fichier re-validé", () => {
    const store = createBotsFileStore(file);
    expect(fs.existsSync(file)).toBe(false);

    const result = store.createBot({ name: "Kit2", persona: "Tu es Kit2, détendu." });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.slot?.id).toBe("kit2");
      expect(result.slot?.enginePort).toBe(4002);
      // Dossiers dédiés (défauts parseBotsConfig) : isolés du bot existant.
      expect(result.slot?.authDir).toContain(path.join("bots", "kit2", "auth"));
      expect(result.slot?.dataDir).toContain(path.join("bots", "kit2", "data"));
    }

    const onDisk = JSON.parse(fs.readFileSync(file, "utf-8"));
    expect(onDisk.bots).toHaveLength(2);
    expect(onDisk.bots[0]).toMatchObject({ id: DEFAULT_BOT_ID }); // JAMAIS déplacé/retiré
    expect(onDisk.bots[1]).toMatchObject({ id: "kit2", name: "Kit2", enginePort: 4002, persona: "Tu es Kit2, détendu." });

    // Le fichier écrit re-valide proprement (round-trip parse).
    const reparsed = parseBotsConfig(fs.readFileSync(file, "utf-8"));
    expect(reparsed.error).toBeUndefined();
    expect(reparsed.bots.map((b) => b.id)).toEqual([DEFAULT_BOT_ID, "kit2"]);
  });

  it("id déjà pris → refus, fichier inchangé", () => {
    const before = fs.readFileSync(file, "utf-8");
    const result = createBotsFileStore(file).createBot({ name: "Kit2" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("déjà");
    expect(fs.readFileSync(file, "utf-8")).toBe(before);
  });

  it("slug invalide → refus sans écriture", () => {
    const before = fs.readFileSync(file, "utf-8");
    const result = createBotsFileStore(file).createBot({ id: "!!!" });
    expect(result.ok).toBe(false);
    expect(fs.existsSync(file) && fs.readFileSync(file, "utf-8")).toBe(before);
  });

  it("port auto au-dessus du plus haut port existant", () => {
    const f2 = path.join(tmpDir, "ports.json");
    fs.writeFileSync(f2, JSON.stringify({ bots: [{ id: "nebula" }, { id: "a", enginePort: 4005 }] }), "utf-8");
    const result = createBotsFileStore(f2).createBot({ id: "b" });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.slot?.enginePort).toBe(4006);
  });

  it("bots.json existant invalide → refus, fichier inchangé (jamais d'écrasement d'une config cassée)", () => {
    const f3 = path.join(tmpDir, "corrompu.json");
    fs.writeFileSync(f3, "{corrompu", "utf-8");
    const result = createBotsFileStore(f3).createBot({ name: "X" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("corrige");
    expect(fs.readFileSync(f3, "utf-8")).toBe("{corrompu");
  });

  it("plafond MAX_BOTS respecté", () => {
    const f4 = path.join(tmpDir, "max.json");
    const store = createBotsFileStore(f4);
    for (let i = 2; i <= 8; i++) {
      const r = store.createBot({ id: `bot${i}` });
      expect(r.ok).toBe(true);
    }
    const ninth = store.createBot({ id: "bot9" });
    expect(ninth.ok).toBe(false);
    if (!ninth.ok) expect(ninth.error).toContain("Maximum");
  });
});

describe("9.27 — removeBot", () => {
  it("le bot par défaut « nebula » est intouchable", () => {
    const result = createBotsFileStore(file).removeBot(DEFAULT_BOT_ID);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("nebula");
  });

  it("sans bots.json → refus (seul le défaut existe)", () => {
    const f5 = path.join(tmpDir, "absent.json");
    const result = createBotsFileStore(f5).removeBot("kit2");
    expect(result.ok).toBe(false);
  });

  it("dernier bot d'un fichier → refus", () => {
    const f6 = path.join(tmpDir, "solo.json");
    fs.writeFileSync(f6, JSON.stringify({ bots: [{ id: "solo", enginePort: 4010 }] }), "utf-8");
    const result = createBotsFileStore(f6).removeBot("solo");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("dernier");
  });

  it("id inconnu → refus", () => {
    const result = createBotsFileStore(file).removeBot("fantome");
    expect(result.ok).toBe(false);
  });

  it("retrait nominal : slot retiré, les autres intacts, session/données annoncées conservées", () => {
    const result = createBotsFileStore(file).removeBot("kit2");
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.message).toContain("conservées");

    const onDisk = JSON.parse(fs.readFileSync(file, "utf-8"));
    expect(onDisk.bots).toHaveLength(1);
    expect(onDisk.bots[0]).toMatchObject({ id: DEFAULT_BOT_ID });
    expect(JSON.parse(fs.readFileSync(file, "utf-8")).bots.some((b: any) => b.id === "kit2")).toBe(false);
  });
});
