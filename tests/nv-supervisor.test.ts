import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import path from "path";
import http from "http";

/**
 * nv — intégration du superviseur (serveur HTTP réel, bot désactivé) :
 * login jeton + cookie de session, routes protégées (401 sans session),
 * état, éditeur d'env (secrets masqués, écriture + relance simulée),
 * logs, métriques — et le proxy liens qui répond 503 quand le bot est
 * arrêté (jamais de faux lien servi).
 */

let tmpDir: string;
let port = 0;
let shutdown: (() => void) | null = null;

function request(
  method: string,
  pathname: string,
  body?: string,
  cookie?: string,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method, path: pathname, headers: { ...(cookie ? { cookie } : {}) } },
      (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => resolve({ status: res.statusCode || 0, headers: res.headers, body: raw }));
      },
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(process.cwd(), ".test-tmp", "nv-sup-"));
  process.env.NV_HOME = tmpDir;
  process.env.NV_NO_BOT = "1";
  // nv/.env de test : jeton connu + port éphémère.
  const used: number[] = [];
  const freePort = await new Promise<number>((resolve) => {
    const srv = http.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const p = (srv.address() as any).port;
      used.push(p);
      srv.close(() => resolve(p));
    });
  });
  port = freePort;
  fs.writeFileSync(
    path.join(tmpDir, ".env"),
    `NV_TOKEN=test-nv-token\nNV_PORT=${port}\nNV_MEDIA_PORT=${port + 1}\nNV_OWNER_ID=424242\n`,
    { mode: 0o600 },
  );
  // Import APRÈS la config : le superviseur lit l'env au chargement.
  await import("../nv/src/supervisor.js");
  await new Promise<void>((resolve) => {
    const probe = () => {
      const req = http.get({ host: "127.0.0.1", port, path: "/api/health" }, (res) => {
        res.resume();
        resolve();
      });
      req.on("error", () => setTimeout(probe, 150));
    };
    probe();
  });
  shutdown = () => process.emit("SIGUSR2" as any) as any; // (le process de test vit avec le serveur)
});

afterAll(() => {
  delete process.env.NV_HOME;
  delete process.env.NV_NO_BOT;
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {}
  void shutdown;
});

describe("nv — superviseur : auth + surface HTTP", () => {
  it("la PAGE dashboard est publique (login dans la page) — l'API reste protégée", async () => {
    const page = await request("GET", "/");
    expect(page.status).toBe(200);
    expect(page.headers["content-type"]).toContain("text/html");
    expect(page.body).toContain("NV Control"); // 9.48 : nouvelle console (page unique, login intégré)
    expect(page.body).toContain("loginForm"); // le formulaire de connexion vit DANS la page
    // Pas de secret dans la page servie.
    expect(page.body).not.toContain("test-nv-token");
  });

  it("santé publique sans session ; API protégée sans session → 401", async () => {
    const health = await request("GET", "/api/health");
    expect(health.status).toBe(200);
    expect(JSON.parse(health.body).app).toBe("nv");

    for (const route of ["/api/status", "/api/env", "/api/logs", "/api/metrics"]) {
      const res = await request("GET", route);
      expect(res.status, route).toBe(401);
    }
  });

  it("9.50 : page de lot /b/<id> proxyfiée vers le bot (503 bot arrêté) — chemin ÉTROIT", async () => {
    // Bot arrêté (NV_NO_BOT=1) : la route publique /b/ est bien proxyfiée
    // (503 « bot arrêté », pas 404) — comme les liens médias.
    const page = await request("GET", "/b/0123456789abcdef0123456789abcdef");
    expect(page.status).toBe(503);
    expect(JSON.parse(page.body).error).toContain("arrêté");

    // Étroitesse : /batch/ (préfixe non autorisé) n'est PAS proxyfié → 404,
    // et /b/../api/status (traversée) est normalisé par l'URL parser → 401
    // (API protégée), jamais servi sans session via le proxy public.
    // Étroitesse : /batch/ (préfixe non autorisé) n'est PAS proxyfié —
    // il tombe dans le fail-closed (401/404), jamais 503 « bot arrêté ».
    const notProxied = await request("GET", "/batch/0123456789abcdef");
    expect([401, 404]).toContain(notProxied.status);
    expect(notProxied.status).not.toBe(503);
    const traversal = await request("GET", "/b/%2e%2e/api/status");
    expect([401, 404]).toContain(traversal.status);
    expect(traversal.status).not.toBe(503);
  });

  it("mauvais jeton → 401 ; bon jeton → cookie de session fonctionnel", async () => {
    const bad = await request("POST", "/api/auth/login", JSON.stringify({ token: "faux" }));
    expect(bad.status).toBe(401);

    const good = await request("POST", "/api/auth/login", JSON.stringify({ token: "test-nv-token" }));
    expect(good.status).toBe(200);
    const cookie = String(good.headers["set-cookie"]?.[0] || "").split(";")[0];
    expect(cookie).toMatch(/^nv_session=[0-9a-f]{48}$/);

    const status = await request("GET", "/api/status", undefined, cookie);
    expect(status.status).toBe(200);
    const data = JSON.parse(status.body);
    expect(data.bot.state).toBe("stopped"); // NV_NO_BOT=1
    expect(data.bot.configured.ownerId).toBe("✓");
  });

  it("éditeur d'env : secrets masqués en lecture, liste blanche en écriture", async () => {
    const login = await request("POST", "/api/auth/login", JSON.stringify({ token: "test-nv-token" }));
    const cookie = String(login.headers["set-cookie"]?.[0] || "").split(";")[0];

    // Écriture d'un secret + d'une clé publique.
    const write = await request(
      "POST",
      "/api/env",
      JSON.stringify({ NV_TELEGRAM_TOKEN: "123456:AbCdEfGhIjKlMnOpQrStUvWxYz012345", NV_PUBLIC_URL: "https://nv.example.com" }),
      cookie,
    );
    expect(write.status).toBe(200);
    const onDisk = fs.readFileSync(path.join(tmpDir, ".env"), "utf-8");
    expect(onDisk).toContain("NV_TELEGRAM_TOKEN=123456:AbCdEfGhIjKlMnOpQrStUvWxYz012345");
    expect(onDisk).toContain("NV_PUBLIC_URL=https://nv.example.com");

    // Lecture : le secret est masqué, jamais renvoyé.
    const read = await request("GET", "/api/env", undefined, cookie);
    expect(read.status).toBe(200);
    expect(read.body).not.toContain("KlMnOpQrSt");
    const { env } = JSON.parse(read.body);
    expect(env.NV_TELEGRAM_TOKEN.value).toBe("••••••••");
    expect(env.NV_PUBLIC_URL.value).toBe("https://nv.example.com");
  });

  it("secret VIDE à l'écriture = inchangé (on ne peut pas vider par accident)", async () => {
    const login = await request("POST", "/api/auth/login", JSON.stringify({ token: "test-nv-token" }));
    const cookie = String(login.headers["set-cookie"]?.[0] || "").split(";")[0];
    const write = await request("POST", "/api/env", JSON.stringify({ NV_TELEGRAM_TOKEN: "" }), cookie);
    expect(write.status).toBe(200);
    const onDisk = fs.readFileSync(path.join(tmpDir, ".env"), "utf-8");
    expect(onDisk).toContain("NV_TELEGRAM_TOKEN=123456:AbCdEfGhIjKlMnOpQrStUvWxYz012345");
  });

  it("9.31 — le MASQUE renvoyé par le dashboard n'est JAMAIS réécrit (bug terrain : token = 8 puces)", async () => {
    const login = await request("POST", "/api/auth/login", JSON.stringify({ token: "test-nv-token" }));
    const cookie = String(login.headers["set-cookie"]?.[0] || "").split(";")[0];
    // Un vieux dashboard en cache renvoie le masque pré-rempli : inchangé.
    const write = await request("POST", "/api/env", JSON.stringify({ NV_TELEGRAM_TOKEN: "••••••••", NV_TOKEN: "••" }), cookie);
    expect(write.status).toBe(200);
    const onDisk = fs.readFileSync(path.join(tmpDir, ".env"), "utf-8");
    expect(onDisk).toContain("NV_TELEGRAM_TOKEN=123456:AbCdEfGhIjKlMnOpQrStUvWxYz012345");
    expect(onDisk).not.toMatch(/•/);
  });

  it("9.31 — jeton Telegram manifestement invalide → refus franc (pas de bot mort au restart)", async () => {
    const login = await request("POST", "/api/auth/login", JSON.stringify({ token: "test-nv-token" }));
    const cookie = String(login.headers["set-cookie"]?.[0] || "").split(";")[0];
    const write = await request("POST", "/api/env", JSON.stringify({ NV_TELEGRAM_TOKEN: "123456:too-short" }), cookie);
    expect(write.status).toBe(400);
    expect(write.body).toContain("invalide");
    const onDisk = fs.readFileSync(path.join(tmpDir, ".env"), "utf-8");
    expect(onDisk).toContain("NV_TELEGRAM_TOKEN=123456:AbCdEfGhIjKlMnOpQrStUvWxYz012345");
  });

  it("logs + métriques vivants ; proxy liens → 503 propre quand le bot est arrêté", async () => {
    const login = await request("POST", "/api/auth/login", JSON.stringify({ token: "test-nv-token" }));
    const cookie = String(login.headers["set-cookie"]?.[0] || "").split(";")[0];

    const logs = await request("GET", "/api/logs", undefined, cookie);
    expect(logs.status).toBe(200);
    expect(JSON.parse(logs.body).lines.length).toBeGreaterThan(0);

    const metrics = await request("GET", "/api/metrics", undefined, cookie);
    expect(metrics.status).toBe(200);
    const m = JSON.parse(metrics.body);
    expect(m.supervisor.pid).toBe(process.pid);
    expect(m.host.totalMB).toBeGreaterThan(0);

    // Lien média public sans bot : 503 honnête (jamais de faux contenu).
    const link = await request("GET", "/d/sometoken1234567890abcdef");
    expect(link.status).toBe(503);
  });
});
