import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import path from "path";
import { loadBotEnvOverrides } from "../src/bot/botEnvOverrides.js";
import { isPerBotUrl } from "../src/lib/botSelection.js";

/**
 * 9.27d (owner 13/12 : « chaque bot a ses paramètres, env et configuration,
 * ils ne doivent jamais être fusionnés ») — isolation multi-bots GARANTIE.
 *
 * Trois verrous anti-régression :
 *
 *  1. FRONT : aucun composant ne peut appeler une route PAR BOT en direct —
 *     tout fetch d'une route moteur doit passer par botUrl() (sinon la
 *     requête part vers le bot PAR DÉFAUT, sélection ou non : la classe exacte
 *     du bug terrain 9.27c « le mode privé du 2e bot verrouille le 1er ») ;
 *  2. ROUTAGE : les routes par-bot (verrou privé inclus) sont déclarées dans
 *     botSelection, le reste de /api/system/* reste au panneau ;
 *  3. ENV : chaque bot peut surcharger le .env racine via SON
 *     <dataDir>/bot.env (prioritaire), sans jamais pouvoir détourner les
 *     variables NEBULA_* du superviseur (slot, port, dossiers).
 */

const read = (p: string) => fs.readFileSync(path.resolve(process.cwd(), p), "utf-8");
const componentFiles = [
  "src/App.tsx",
  ...fs.readdirSync("src/components").filter((f) => f.endsWith(".tsx")).map((f) => `src/components/${f}`),
];

describe("9.27d — FRONT : routes par-bot TOUJOURS routées via botUrl()", () => {
  it("aucun fetch direct d'une route moteur (le bug 9.27c ne doit jamais revenir)", () => {
    // fetch("/api/bot/…") littéral = requête vers le bot PAR DÉFAUT, quel que
    // soit le bot sélectionné. Deux formes correctes uniquement :
    //   fetch(botUrl("/api/bot/…"))                      — sélection du panneau
    //   fetch(`/api/bot/pair-code?bot=${id}`)            — sélecteur explicite
    // Tout autre fetch d'une route par-bot est un bug d'isolation.
    const offenders: string[] = [];
    for (const file of componentFiles) {
      const src = read(file);
      const pattern = /fetch\(\s*["'`]([^"'`\n]*\/api\/(?:bot\/|gemini\/|batch-downloads|system\/private-lock)[^"'`\n]*)["'`]/g;
      let m: RegExpExecArray | null;
      while ((m = pattern.exec(src)) !== null) {
        const url = m[1];
        const explicitlyRouted = url.includes("?bot=") || url.includes("bot=${");
        if (!explicitlyRouted) offenders.push(`${file} → ${url}`);
      }
    }
    expect(offenders, `fetch non routé vers une route par-bot :\n${offenders.join("\n")}`).toEqual([]);
  });

  it("les routes PANNEAU restent appelables en direct (aucune régression inverse)", () => {
    // /api/bots, /api/system/env, /api/health, /api/auth… sont des routes du
    // superviseur : elles n'ont PAS de sélecteur — vérifie que la convention
    // coexiste (le test interdit ci-dessus ne doit pas avoir « corrigé » en
    // routant des routes panneau).
    const app = read("src/App.tsx");
    expect(app).toContain('fetch("/api/bots"');
    expect(read("src/components/SystemPanel.tsx")).toContain('fetch("/api/system/env"');
  });
});

describe("9.27d — ROUTAGE : la frontière par-bot/panneau est explicite", () => {
  it("routes moteur (préfixes + verrou privé) reçoivent le sélecteur", () => {
    for (const url of [
      "/api/bot/status",
      "/api/bot/config",
      "/api/bot/agent-metrics",
      "/api/bot/agent-health",
      "/api/gemini/transcribe",
      "/api/batch-downloads",
      "/api/system/private-lock", // terrain 9.27c
    ]) {
      expect(isPerBotUrl(url), url).toBe(true);
    }
  });

  it("routes panneau : jamais de sélecteur (env, actions système, supervision)", () => {
    for (const url of [
      "/api/system/env",
      "/api/system/env/import",
      "/api/system/restart",
      "/api/system/metrics",
      "/api/system/update-status",
      "/api/system/yt-cookies",
      "/api/bots",
      "/api/bots/create",
      "/api/health",
      "/api/auth/login",
    ]) {
      expect(isPerBotUrl(url), url).toBe(false);
    }
  });

  it("pin : le moteur charge l'env dédié AVANT createApp, la config suit NEBULA_DATA_DIR", () => {
    const engine = read("engine.ts");
    const before = engine.indexOf("loadBotEnvOverrides(DATA_DIR)");
    const appStart = engine.indexOf("const app = createApp()");
    expect(before).toBeGreaterThan(-1);
    expect(appStart).toBeGreaterThan(before); // env final visible par toute l'app
    // config.json (nom, préfixe, owner…) : UN fichier par dossier de données.
    expect(read("src/bot/config.ts")).toContain("NEBULA_DATA_DIR");
    // le verrou privé aussi (dossier de données du bot).
    expect(read("src/bot/services/privateLock.ts")).toContain("NEBULA_DATA_DIR");
  });
});

describe("9.27d — ENV par bot (bot.env prioritaire, NEBULA_* intouchable)", () => {
  let tmpDir: string;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(process.cwd(), ".test-tmp", "botenv-"));
  });

  afterAll(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  });

  it("surcharge le .env racine, ignore les NEBULA_*, gère commentaires et guillemets", () => {
    fs.writeFileSync(
      path.join(tmpDir, "bot.env"),
      [
        "# env dédié du bot (prioritaire sur le .env racine)",
        "GEMINI_API_KEY=cle-du-bot-2",
        'NVIDIA_API_KEY="nvidia-exact"',
        "HTTPS_PROXY=http://proxy-bot-2:8080",
        "NEBULA_ENGINE_PORT=9999",   // tentative de détournement de slot
        "NEBULA_DATA_DIR=/tmp/evil", // idem
        "LIGNE_INVALIDE_SANS_EGAL",
      ].join("\n"),
      "utf-8",
    );
    const env: NodeJS.ProcessEnv = {
      GEMINI_API_KEY: "cle-racine",
      NEBULA_ENGINE_PORT: "4002",
      NEBULA_DATA_DIR: tmpDir,
    };
    const applied = loadBotEnvOverrides(tmpDir, env);
    expect(applied).toBe(3); // GEMINI + NVIDIA + HTTPS_PROXY
    expect(env.GEMINI_API_KEY).toBe("cle-du-bot-2"); // prioritaire sur la racine
    expect(env.NVIDIA_API_KEY).toBe("nvidia-exact"); // guillemets retirés
    expect(env.HTTPS_PROXY).toBe("http://proxy-bot-2:8080");
    // Autorité du superviseur : JAMAIS surchargée par bot.env.
    expect(env.NEBULA_ENGINE_PORT).toBe("4002");
    expect(env.NEBULA_DATA_DIR).toBe(tmpDir);
  });

  it("fichier absent → 0 application, aucun crash, env intact", () => {
    const emptyDir = path.join(tmpDir, "sans-env");
    fs.mkdirSync(emptyDir, { recursive: true });
    const env: NodeJS.ProcessEnv = { GEMINI_API_KEY: "cle-racine" };
    expect(loadBotEnvOverrides(emptyDir, env)).toBe(0);
    expect(env.GEMINI_API_KEY).toBe("cle-racine");
  });
});
