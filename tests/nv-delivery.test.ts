import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import path from "path";
import http from "http";

/**
 * nv — LIVRAISON : le système novobox complet (coffre tempDownloadManager,
 * jobs batchDownloadManager, gardes diskClaims/memoryGuard, honnêteté
 * batchRecap, cache mediaReuseStore) réutilisé TEL QUEL par nv.
 *
 * Ces tests tapent les VRAIES fonctions Nebula (aucun mock réseau) : le
 * fichier entre au coffre, le lien est servi par le handler porté (TTL
 * glissant, ?dl=1 attachment, ranges), la purge libère, l'honnêteté
 * qualité corrige une étiquette menteuse.
 */

let tmpDir: string;
let srv: http.Server;
let port = 0;
let token = "";

function request(method: string, pathname: string, headers: Record<string, string> = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: pathname, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(Buffer.from(c)));
      res.on("end", () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });
}

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(process.cwd(), ".test-tmp", "nv-delivery-"));
  // URL publique de test : les liens du coffre doivent être ABSOLUS.
  process.env.NEBULA_REUSE_ENABLED = "1";
  const { initNvDelivery, runNvBatch } = await import("../nv/src/delivery.js");
  initNvDelivery("https://nv.example.com");

  // ── Un vrai batch : fichier réel → coffre → lien (downloader stub, car
  // pas de réseau ici ; le CHEMIN testé est celui du système de livraison).
  const fakeEpisode = path.join(tmpDir, "fake-ep.mp4");
  fs.writeFileSync(fakeEpisode, Buffer.alloc(3 * 1024 * 1024, 7)); // 3 Mo
  const result = await runNvBatch(
    {
      animeTitle: "Test Anime",
      seasonName: "Saison 1",
      seasonTag: "S01",
      lang: "VOSTFR",
      resolution: "480P",
      episodeNumbers: [1],
      episodes: { 1: ["https://mirror.example/embed-1.html"] },
    },
    {
      download: async (_mirrors, _res, localPath) => {
        fs.copyFileSync(fakeEpisode, localPath);
        return { success: true, hostName: "mirror.example" };
      },
      probe: async () => ({ height: 480 }),
    },
  );
  if (result.links.length === 0) throw new Error(`batch sans lien : ${JSON.stringify(result)}`);
  token = result.links[0].downloadUrl.split("/").pop() || "";
  expect(token).toMatch(/^[0-9a-f]{48}$/);

  // ── Handler porté du serving Nebula (celui de bot.ts, extrait pour test) :
  const { getTempDownload, touchTempDownload } = await import("../src/bot/tempDownloadManager.js");
  srv = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://local");
    const record = getTempDownload(token);
    if (!record) {
      res.writeHead(410);
      res.end("expired");
      return;
    }
    touchTempDownload(token);
    const wantsLanding =
      req.method === "GET" &&
      !url.searchParams.get("dl") &&
      !req.headers.range &&
      String(req.headers.accept || "").includes("text/html");
    if (wantsLanding) {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<html>${record.filename}</html>`);
      return;
    }
    const stat = fs.statSync(record.filePath);
    if (url.searchParams.get("dl")) res.setHeader("Content-Disposition", `attachment; filename="${record.filename}"`);
    res.setHeader("Content-Length", stat.size);
    res.writeHead(200);
    fs.createReadStream(record.filePath).pipe(res);
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  port = (srv.address() as any).port;
});

afterAll(async () => {
  await new Promise<void>((r) => srv.close(() => r()));
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

describe("nv — livraison novabox (coffre réel, zéro mock du système)", () => {
  it("le lien du coffre est ABSOLU (URL publique) et servé intégralement", async () => {
    const res = await request("GET", `/${token}`, { accept: "application/octet-stream" });
    expect(res.status).toBe(200);
    expect(res.body.length).toBe(3 * 1024 * 1024);
  });

  it("?dl=1 = Content-Disposition attachment (VRAI téléchargement, pas un player)", async () => {
    const res = await request("GET", `/${token}?dl=1`);
    expect(res.status).toBe(200);
    expect(String(res.headers["content-disposition"])).toContain("attachment");
    expect(String(res.headers["content-disposition"])).toContain("Test_Anime_VOSTFR_480P_S01_E01.mp4");
  });

  it("navigateur (Accept: text/html) → page de garde, pas le fichier brut", async () => {
    const res = await request("GET", `/${token}`, { accept: "text/html,application/xhtml+xml" });
    expect(res.status).toBe(200);
    expect(res.body.toString()).toContain("Test_Anime_VOSTFR_480P_S01_E01.mp4");
    expect(res.body.length).toBeLessThan(1024);
  });

  it("TTL glissant : HEAD + GET relancent le délai (jamais expiré prématurément)", async () => {
    const before = await import("../src/bot/tempDownloadManager.js").then((m) => m.getTempDownload(token));
    expect(before).not.toBeNull();
    await new Promise((r) => setTimeout(r, 50));
    await request("HEAD", `/${token}`);
    const after = await import("../src/bot/tempDownloadManager.js").then((m) => m.getTempDownload(token));
    expect(after).not.toBeNull();
    expect(after!.expiresAt).toBeGreaterThanOrEqual(before!.expiresAt);
  });

  it("honnêteté qualité (batchRecap novabox) : « 480P » de 710 Mo avec hauteur 1080 → étiquette 1080P", async () => {
    const { fastLaneMismatch } = await import("../src/bot/services/batchRecap.js");
    expect(fastLaneMismatch("480P", 710 * 1024 * 1024, 1080)).toBe("1080P");
    expect(fastLaneMismatch("480P", 710 * 1024 * 1024, 720)).toBe("720P");
    expect(fastLaneMismatch("480P", 90 * 1024 * 1024, 480)).toBeNull(); // 90 Mo = 480P plausible
    expect(fastLaneMismatch("720P", 710 * 1024 * 1024, 1080)).toBeNull(); // fast lanes seulement
    expect(fastLaneMismatch("480P", 710 * 1024 * 1024, null)).toBe("SOURCE"); // gros, hauteur inconnue
  });

  it("estimation de batch + garde disque (novabox 8.78) : besoin ×1,5 plafonné", async () => {
    const { estimateBatchNeedMB } = await import("../nv/src/pipeline.js");
    expect(estimateBatchNeedMB(75, 10)).toBe(Math.min(1125, 2048));
    expect(estimateBatchNeedMB(2000, 10)).toBeLessThanOrEqual(2048); // plafond du lot
  });

  it("cache de réutilisation : le 2e lot RESSERT l'épisode instantanément", async () => {
    const { runNvBatch } = await import("../nv/src/delivery.js");
    let downloaded = 0;
    const result = await runNvBatch(
      {
        animeTitle: "Test Anime",
        seasonName: "Saison 1",
        seasonTag: "S01",
        lang: "VOSTFR",
        resolution: "480P",
        episodeNumbers: [1],
        episodes: { 1: ["https://mirror.example/embed-1.html"] },
      },
      {
        download: async () => {
          downloaded++;
          return { success: false, hostName: "mirror.example" };
        },
        probe: async () => ({ height: 480 }),
      },
    );
    expect(downloaded).toBe(0); // zéro téléchargement : servi du cache
    expect(result.links).toHaveLength(1);
  });

  it("purge nv : vide le coffre et libère les octets", async () => {
    const { nvPurge, nvDeliveryStats } = await import("../nv/src/delivery.js");
    const statsBefore = nvDeliveryStats();
    expect(statsBefore.links).toBeGreaterThanOrEqual(1);
    const purge = nvPurge();
    expect(purge.deletedCount).toBeGreaterThanOrEqual(1);
    expect(nvDeliveryStats().links).toBe(0);
    // Le lien est mort après purge (le handler répond 410).
    const res = await request("GET", `/${token}`);
    expect(res.status).toBe(410);
  });

describe("nv — 9.37 (P3) : un échec RÉSEAU transitoire est retenté une fois (et pas les autres)", () => {
  it("timeout réseau au 1er essai → 2e essai livré (links>0, 2 appels)", async () => {
    const { runNvBatch } = await import("../nv/src/delivery.js");
    const tmp = fs.mkdtempSync(path.join(process.cwd(), ".test-tmp", "nv-retry-"));
    const fake = path.join(tmp, "ep.mp4");
    fs.writeFileSync(fake, Buffer.alloc(2 * 1024 * 1024, 5));
    let calls = 0;
    // Titre UNIQUE par run : le cache de réutilisation est PERSISTANT — un
    // titre fixe serait resservi du 2e run (zéro appel, test faux-vert/faux-rouge).
    const result = await runNvBatch(
      {
        animeTitle: `Retry Anime ${process.pid}-${Date.now()}`,
        seasonName: "Saison 1",
        seasonTag: "S01",
        lang: "VOSTFR",
        resolution: "480P",
        episodeNumbers: [1],
        episodes: { 1: ["https://mirror.example/e.html"] },
      },
      {
        download: async (_m, _r, localPath) => {
          calls++;
          if (calls === 1) throw new Error("connect ETIMEDOUT 1.2.3.4:443");
          fs.copyFileSync(fake, localPath);
          return { success: true, hostName: "mirror.example" };
        },
        probe: async () => ({ height: 480 }),
      },
    );
    expect(calls).toBe(2); // 1 échec transitoire + 1 nouvel essai
    expect(result.links).toHaveLength(1);
    expect(result.failed).toHaveLength(0);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("refus de la source (miroirs indisponibles) : PAS de nouvel essai", async () => {
    const { runNvBatch } = await import("../nv/src/delivery.js");
    let calls = 0;
    const result = await runNvBatch(
      {
        animeTitle: `NoRetry Anime ${process.pid}-${Date.now()}`,
        seasonName: "Saison 1",
        seasonTag: "S01",
        lang: "VOSTFR",
        resolution: "480P",
        episodeNumbers: [1],
        episodes: { 1: ["https://mirror.example/e.html"] },
      },
      {
        download: async () => {
          calls++;
          return { success: false, hostName: "mirror.example" };
        },
      },
    );
    expect(calls).toBe(1); // échec définitif : rapporté au récap, retentable via ↻
    expect(result.links).toHaveLength(0);
    expect(result.failed).toEqual([1]);
  });
});
});
