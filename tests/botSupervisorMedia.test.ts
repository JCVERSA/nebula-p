import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import path from "path";
import { PassThrough } from "stream";
import { BotSupervisor } from "../src/bot/botSupervisor.js";
import { parseBotsConfig } from "../src/bot/botsConfig.js";

/**
 * 9.27e (terrain 13/12 : « les liens du 2e bot disent toujours "expiré",
 * ceux du 1er marchent ») — sonde média multi-bots du panneau.
 *
 * Scénario réel reproduit : le panneau sonde le bot PAR DÉFAUT en premier ;
 * pour un jeton appartenant au 2e bot, le 1er moteur répond 410 « Download
 * Link Expired » (comportement normal du moteur pour un jeton inconnu).
 * L'ancienne sonde ne continuait que sur 404 → elle servait la page
 * « expiré » du 1er moteur sans jamais interroger le propriétaire du jeton.
 *
 * Deux VRAIS moteurs factices (process node + HTTP local), comme les tests
 * de sweep santé : nebula (410 sur tout /d/) et kit2 (200 vidéo sur
 * /d/tok-good, 410 sinon).
 */

const PORT_A = 4611; // nebula (bot par défaut)
const PORT_B = 4612; // kit2 (propriétaire du jeton)

const FAKE_MEDIA_ENGINE = `
const http = require("http");
const port = Number(process.env.NEBULA_ENGINE_PORT || 0);
const id = process.env.NEBULA_BOT_ID || "?";
const server = http.createServer((req, res) => {
  const url = req.url || "";
  if (url.startsWith("/api/health")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ok" }));
    return;
  }
  if (url.startsWith("/d/")) {
    if (id === "kit2" && url.startsWith("/d/tok-good")) {
      res.writeHead(200, { "content-type": "video/mp4", "content-length": "10" });
      res.end("VIDEO-DATA");
      return;
    }
    // Jeton inconnu pour CE moteur — comportement réel du moteur : 410.
    res.writeHead(410, { "content-type": "text/html" });
    res.end("Download Link Expired");
    return;
  }
  res.writeHead(404);
  res.end();
});
server.listen(port, "127.0.0.1", () => console.log("fake-media-engine ready"));
setInterval(() => {}, 1 << 30);
`;

let tmpDir: string;
let supervisor: BotSupervisor | null = null;

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(process.cwd(), ".test-tmp", "supervisor-media-"));
});

afterAll(async () => {
  if (supervisor) await supervisor.stopAll();
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {}
});

async function waitFor(cond: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timeout: ${label}`);
}

function runningCount(s: BotSupervisor): number {
  return s.getOverview().filter((b) => b.process === "running").length;
}

/** fausse réponse Express minimale (status + setHeader + json + pipe). */
function makeFakeRes() {
  const stream = new PassThrough();
  let statusCode = 0;
  const headers: Record<string, unknown> = {};
  const res: any = stream;
  res.status = (code: number) => {
    statusCode = code;
    return res;
  };
  res.setHeader = (name: string, value: unknown) => {
    headers[name] = value;
    return res;
  };
  res.json = (obj: unknown) => {
    res.end(JSON.stringify(obj));
    return res;
  };
  return { res, getStatusCode: () => statusCode, headers };
}

async function probe(sup: BotSupervisor, url: string) {
  const fakeReq: any = {
    originalUrl: url,
    method: "GET",
    get: (name: string) => (name === "host" ? "panel.example" : undefined),
  };
  const { res, getStatusCode } = makeFakeRes();
  const chunks: string[] = [];
  res.on("data", (c: Buffer) => chunks.push(c.toString()));
  const finished = new Promise<void>((resolve) => res.on("finish", () => resolve()));
  await sup.proxyMediaProbe(fakeReq, res as any);
  await Promise.race([finished, new Promise((r) => setTimeout(r, 3_000))]);
  return { statusCode: getStatusCode(), body: chunks.join("") };
}

describe("9.27e — sonde média multi-bots : un 410 du bot par défaut ne doit PAS masquer le propriétaire du jeton", () => {
  it("lien du 2e bot : le 1er moteur répond 410, la sonde continue et livre le fichier du 2e", async () => {
    const enginePath = path.join(tmpDir, "fake-media-engine.cjs");
    fs.writeFileSync(enginePath, FAKE_MEDIA_ENGINE, "utf-8");
    const config = parseBotsConfig(
      JSON.stringify({
        bots: [
          { id: "nebula", authDir: path.join(tmpDir, "auth-nebula"), enginePort: PORT_A },
          { id: "kit2", authDir: path.join(tmpDir, "auth-kit2"), enginePort: PORT_B },
        ],
      }),
    );
    if (config.error) throw new Error(config.error);
    supervisor = new BotSupervisor(config, { enginePath, token: "test-token" });

    await supervisor.start();
    await waitFor(() => runningCount(supervisor!) === 2, 25_000, "les deux moteurs tournent");

    // LE cas terrain : jeton de kit2, bot par défaut sondé en premier (410).
    const result = await probe(supervisor, "/d/tok-good");
    expect(result.statusCode).toBe(200);
    expect(result.body).toBe("VIDEO-DATA");
  }, 60_000);

  it("jeton réellement inconnu PARTOUT : 410/404 de tous les moteurs → 404 final du panneau", async () => {
    expect(supervisor).toBeTruthy();
    const result = await probe(supervisor!, "/d/tok-inconnu");
    expect(result.statusCode).toBe(404);
    expect(result.body).toContain("Lien média introuvable ou expiré");
  }, 30_000);
});
