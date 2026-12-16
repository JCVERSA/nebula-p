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
 *
 * 9.54 — dashboard MULTI-COMPTES par-dessus le même serveur :
 *   login sous-admin (3 champs, erreur unique), permissions par module
 *   (403), owner-only (comptes/env/update…), sessions révocables,
 *   historique des connexions + exports, audit, notifications, annonces,
 *   maintenance (503 sous-admin, owner intact), backup/restore.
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
  // 9.54 : la suite multi-comptes effectue des dizaines de logins depuis la
  // même IP de test — on relève la limite (le comportement 429 reste testé
  // par la constante LOGIN_MAX = 8 en production, inchangée).
  process.env.NV_LOGIN_MAX = "500";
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
    `NV_TOKEN=test-nv-token\nNV_PORT=${port}\nNV_MEDIA_PORT=${port + 1}\nNV_OWNER_ID=424242\nNV_AUTHORIZED_USERS=555001, 555002\n`,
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
  delete process.env.NV_LOGIN_MAX;
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {}
  void shutdown;
});

describe("nv — superviseur : auth + surface HTTP", () => {
  it("la PAGE dashboard est publique — l'API reste protégée", async () => {
    // 9.59 : application multi-pages. "/" (et "/index.html" historique)
    // servent la page tableau de bord ; le formulaire de connexion vit
    // dans login.html (publique). Les DEUX sont servies sans session.
    const page = await request("GET", "/");
    expect(page.status).toBe(200);
    expect(page.headers["content-type"]).toContain("text/html");
    expect(page.body).toContain("NV Control");
    // Pas de secret dans la page servie.
    expect(page.body).not.toContain("test-nv-token");

    const login = await request("GET", "/login.html");
    expect(login.status).toBe(200);
    expect(login.headers["content-type"]).toContain("text/html");
    expect(login.body).toContain("loginForm"); // le formulaire de connexion vit dans SA page
    expect(login.body).not.toContain("test-nv-token");

    const legacy = await request("GET", "/index.html"); // compat historique
    expect(legacy.status).toBe(200);
    expect(legacy.body).toContain("NV Control");
  });

  it("9.59 — pages multi-pages + assets partagés (cache immuable, HTML no-store)", async () => {
    // Chaque page protégée est un fichier HTML public SANS données : les
    // données ne sortent que par /api/* (401 sans session, testé ailleurs).
    for (const pg of [
      "/dashboard.html", "/downloads.html", "/links.html", "/users.html", "/env.html",
      "/metrics.html", "/logs.html", "/audit.html", "/admins.html", "/sessions.html",
      "/logins.html", "/announcements.html", "/notifications.html", "/backup.html",
      "/admin-settings.html", "/profile.html",
    ]) {
      const res = await request("GET", pg);
      expect(res.status, pg).toBe(200);
      expect(res.headers["content-type"], pg).toContain("text/html");
      expect(String(res.headers["cache-control"] || ""), pg).not.toContain("immutable");
      expect(res.body, pg).not.toContain("test-nv-token");
    }
    // Composants partagés : une seule écriture, servis avec cache.
    const css = await request("GET", "/assets/css/tokens.css");
    expect(css.status).toBe(200);
    expect(css.headers["content-type"]).toContain("text/css");
    expect(String(css.headers["cache-control"] || "")).toContain("immutable");
    const js = await request("GET", "/assets/js/core.js");
    expect(js.status).toBe(200);
    expect(js.headers["content-type"]).toContain("text/javascript");
    expect(String(js.headers["cache-control"] || "")).toContain("immutable");

    // Pas de traversée : /assets/../../src/... refusé (pas servi).
    const trav = await request("GET", "/assets/../..%2fsrc%2fpaths.ts");
    expect([401, 404]).toContain(trav.status);

    // Type inconnu hors liste blanche : pas servi comme fichier.
    const noMime = await request("GET", "/assets/../../package.json");
    expect([401, 404]).toContain(noMime.status);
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

  it("9.60 : images inline /t/<id> et /p/<id> proxyfiées vers le bot (503 bot arrêté) — AVANT : 401 (vignettes injoignables)", async () => {
    // Bug latent 9.57 : /t/ n'était PAS dans la liste de proxy publique du
    // superviseur → Telegram recevait 401 et les vignettes n'ont JAMAIS été
    // joignables publiquement. Désormais /t/ (vignette) et /p/ (affiche
    // photo) passent comme les liens médias (503 « bot arrêté » ici, car
    // NV_NO_BOT=1 — preuve qu'ils atteignent le chemin proxy, pas le 401).
    const thumb = await request("GET", "/t/0123456789abcdef");
    expect(thumb.status).toBe(503);
    expect(JSON.parse(thumb.body).error).toContain("arrêté");
    const photo = await request("GET", "/p/0123456789abcdef");
    expect(photo.status).toBe(503);
    expect(JSON.parse(photo.body).error).toContain("arrêté");
    // Étroitesse inchangée : un préfixe non autorisé n'est PAS proxyfié.
    const notProxied = await request("GET", "/img/0123456789abcdef");
    expect(notProxied.status).not.toBe(503);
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

describe("nv 9.54 — dashboard multi-comptes (auth, permissions, sessions)", () => {
  /** Cookie de session owner frais. */
  async function ownerCookie(): Promise<string> {
    const login = await request("POST", "/api/auth/login", JSON.stringify({ token: "test-nv-token" }));
    expect(login.status).toBe(200);
    return String(login.headers["set-cookie"]?.[0] || "").split(";")[0];
  }

  /** Crée un compte et effectue le changement de mot de passe obligatoire. */
  async function makeSubAccount(username: string, tgId: string, role: string, overrides?: Record<string, boolean>): Promise<void> {
    const cookie = await ownerCookie();
    const create = await request(
      "POST",
      "/api/dash/accounts",
      JSON.stringify({ username, password: "motdepasse8", tgId, role, overrides, sessionLimit: 5 }),
      cookie,
    );
    expect(create.status, `create ${username}`).toBe(200);
    // mustChangePassword=true à la création : premier login, puis changement.
    const login = await request("POST", "/api/auth/login", JSON.stringify({ username, password: "motdepasse8", tgId }));
    expect(login.status, `login ${username}`).toBe(200);
    const fresh = String(login.headers["set-cookie"]?.[0] || "").split(";")[0];
    const change = await request(
      "POST",
      "/api/auth/password",
      JSON.stringify({ current: "motdepasse8", next: "motdepasse9" }),
      fresh,
    );
    expect(change.status, `password ${username}`).toBe(200);
  }

  /** Login sous-admin avec le mot de passe DÉFINI (motdepasse9). */
  async function subLogin(username: string, tgId: string, password = "motdepasse9"): Promise<string> {
    const login = await request("POST", "/api/auth/login", JSON.stringify({ username, password, tgId }));
    expect(login.status, `subLogin ${username}`).toBe(200);
    return String(login.headers["set-cookie"]?.[0] || "").split(";")[0];
  }

  it("login sous-admin : erreur UNIQUE pour mauvais nom/mdp/tgId (aucun indice)", async () => {
    // Les trois variantes renvoient EXACTEMENT la même réponse 401.
    await makeSubAccount("ops9", "111222333", "observer");
    const attempts = [
      { username: "ghost", password: "motdepasse9", tgId: "424242" }, // compte inconnu
      { username: "ops9", password: "mauvais", tgId: "111222333" }, // mauvais mdp
      { username: "ops9", password: "motdepasse9", tgId: "999" }, // mauvais tgId
    ];
    for (const body of attempts) {
      const res = await request("POST", "/api/auth/login", JSON.stringify(body));
      expect(res.status).toBe(401);
      expect(JSON.parse(res.body).error).toBe("Identifiants invalides.");
    }
  });

  it("login sous-admin VALIDE (3 champs) → session + /api/auth/me avec permissions", async () => {
    const login = await request(
      "POST",
      "/api/auth/login",
      JSON.stringify({ username: "ops9", password: "motdepasse9", tgId: "111222333" }),
    );
    expect(login.status).toBe(200);
    const data = JSON.parse(login.body);
    expect(data.kind).toBe("subadmin");
    expect(data.mustChangePassword).toBe(false); // changé via makeSubAccount
    const cookie = String(login.headers["set-cookie"]?.[0] || "").split(";")[0];
    expect(cookie).toMatch(/^nv_session=[0-9a-f]{48}$/);

    const me = await request("GET", "/api/auth/me", undefined, cookie);
    expect(me.status).toBe(200);
    const meData = JSON.parse(me.body);
    expect(meData.kind).toBe("subadmin");
    expect(meData.username).toBe("ops9");
    expect(Array.isArray(meData.permissions)).toBe(true);
    expect(meData.maintenance).toBeTruthy();

    // Déconnexion : session révoquée → requête suivante 401.
    const out = await request("POST", "/api/auth/logout", "{}", cookie);
    expect(out.status).toBe(200);
    const after = await request("GET", "/api/status", undefined, cookie);
    expect(after.status).toBe(401);
  });

  it("isolation des modules : observer n'a PAS users.view/logs ; custom oui", async () => {
    const cookie = await ownerCookie();
    // S'assurer que ops9 est bien un OBSERVATEUR actif (tests suivants le réutilisent).
    await request(
      "POST",
      "/api/dash/accounts/update",
      JSON.stringify({ username: "ops9", role: "observer", status: "active", sessionLimit: 5, overrides: {} }),
      cookie,
    );
    const cookie9 = await subLogin("ops9", "111222333");

    const status9 = await request("GET", "/api/status", undefined, cookie9);
    expect(status9.status).toBe(403); // dashboard.overview manquant
    const users9 = await request("GET", "/api/users", undefined, cookie9);
    expect(users9.status).toBe(403);
    const logs9 = await request("GET", "/api/logs", undefined, cookie9);
    expect(logs9.status).toBe(403);

    // Un custom avec users.view (mais pas logs) : users OK, logs 403.
    await makeSubAccount("ops10", "222333444", "custom", { "users.view": true });
    const cookie10 = await subLogin("ops10", "222333444");
    const me10 = JSON.parse((await request("GET", "/api/auth/me", undefined, cookie10)).body);
    expect(me10.permissions).toContain("users.view");
    expect(me10.permissions).not.toContain("logs.view");
    const users10 = await request("GET", "/api/users", undefined, cookie10);
    // Autorisé (users.view) → la requête est PROXYFIÉE au bot ; bot arrêté
    // (NV_NO_BOT=1) → 503 « bot arrêté », PAS 403.
    expect(users10.status).toBe(503);
    const logs10 = await request("GET", "/api/logs", undefined, cookie10);
    expect(logs10.status).toBe(403);
  });

  it("owner-only : comptes dash, sessions, connexions, backup → 403 pour un sous-admin", async () => {
    const cookie = await subLogin("ops9", "111222333");
    for (const route of ["/api/dash/accounts", "/api/dash/sessions", "/api/dash/logins", "/api/dash/logins/export?format=csv", "/api/backup"]) {
      const res = await request("GET", route, undefined, cookie);
      expect(res.status, route).toBe(403);
    }
    const env = await request("GET", "/api/env", undefined, cookie);
    expect(env.status).toBe(403);
    const botStart = await request("POST", "/api/bot/start", "{}", cookie);
    expect(botStart.status).toBe(403);
    // Les POST users (ban etc.) aussi.
    const ban = await request("POST", "/api/users/ban", JSON.stringify({ tgId: 424242 }), cookie);
    expect(ban.status).toBe(403);
  });

  it("Admin Manager : CRUD comptes + révocation de sessions à la désactivation", async () => {
    const cookie = await ownerCookie();
    // Création.
    const create = await request(
      "POST",
      "/api/dash/accounts",
      JSON.stringify({ username: "ops11", password: "motdepasse8", tgId: "333444555", role: "operational", sessionLimit: 1 }),
      cookie,
    );
    expect(create.status).toBe(200);

    // Listing : owner voit tout.
    const list = await request("GET", "/api/dash/accounts", undefined, cookie);
    expect(list.status).toBe(200);
    const accounts = JSON.parse(list.body).accounts;
    expect(accounts.map((a: any) => a.username)).toContain("ops11");
    // AUCUN hash dans la réponse.
    expect(list.body).not.toContain("scrypt$");

    // Mise à jour : disable → sessions révoquées.
    const login11 = await request(
      "POST",
      "/api/auth/login",
      JSON.stringify({ username: "ops11", password: "motdepasse8", tgId: "333444555" }),
    );
    const cookie11 = String(login11.headers["set-cookie"]?.[0] || "").split(";")[0];
    expect((await request("GET", "/api/status", undefined, cookie11)).status).toBe(200); // operational → overview OK

    const disable = await request(
      "POST",
      "/api/dash/accounts/update",
      JSON.stringify({ username: "ops11", status: "disabled" }),
      cookie,
    );
    expect(disable.status).toBe(200);
    // La session en cours du sous-admin est morte à la requête suivante.
    expect((await request("GET", "/api/status", undefined, cookie11)).status).toBe(401);

    // Login d'un compte désactivé → 403 avec la raison (statut, pas un indice de champ).
    const disabledLogin = await request(
      "POST",
      "/api/auth/login",
      JSON.stringify({ username: "ops11", password: "motdepasse8", tgId: "333444555" }),
    );
    expect(disabledLogin.status).toBe(403);
    expect(JSON.parse(disabledLogin.body).error).toContain("désactivé");

    // Suppression.
    const del = await request("POST", "/api/dash/accounts/delete", JSON.stringify({ username: "ops11" }), cookie);
    expect(del.status).toBe(200);
  });

  it("réinitialisation mot de passe (chaîne vide) → compte non connectable (no-password)", async () => {
    const cookie = await ownerCookie();
    await makeSubAccount("ops12", "444555666", "observer");
    const reset = await request(
      "POST",
      "/api/dash/accounts/update",
      JSON.stringify({ username: "ops12", password: "" }),
      cookie,
    );
    expect(reset.status).toBe(200);
    // Plus AUCUN mot de passe ne fonctionne : le hash est VIDE, la vérification
    // échoue pour TOUTE valeur → 401 générique « Identifiants invalides. »
    // (aucune fuite d'information : on ne révèle ni l'existence du compte ni
    // l'état « sans mot de passe » à quelqu'un qui n'a pas les bons creds).
    for (const password of ["motdepasse8", "motdepasse9", ""]) {
      const login = await request(
        "POST",
        "/api/auth/login",
        JSON.stringify({ username: "ops12", password, tgId: "444555666" }),
      );
      expect(login.status, `login avec « ${password} »`).toBe(401);
      expect(JSON.parse(login.body).error).toBe("Identifiants invalides.");
    }
    // La fiche owner montre l'état réel (effectiveStatus no-password).
    const list = await request("GET", "/api/dash/accounts", undefined, cookie);
    const fiche = JSON.parse(list.body).accounts.find((a: any) => a.username === "ops12");
    expect(fiche.effectiveStatus).toBe("no-password");
  });

  it("historique des connexions + exports (md/csv) : échecs ET réussies, sans sessionId", async () => {
    const cookie = await ownerCookie();
    const logins = await request("GET", "/api/dash/logins?perPage=10", undefined, cookie);
    expect(logins.status).toBe(200);
    const data = JSON.parse(logins.body);
    expect(data.total).toBeGreaterThan(0);
    // Les échecs enregistrés pendant les tests de mauvaises creds sont là.
    const all = await request("GET", "/api/dash/logins?status=failed&perPage=10", undefined, cookie);
    expect(JSON.parse(all.body).events.length).toBeGreaterThan(0);

    for (const fmt of ["md", "csv"]) {
      const exportRes = await request("GET", `/api/dash/logins/export?format=${fmt}`, undefined, cookie);
      expect(exportRes.status, fmt).toBe(200);
      expect(exportRes.body).not.toMatch(/nv_session/);
      expect(exportRes.body.length).toBeGreaterThan(20);
    }
    // Sous-admin : refus.
    const cookie9 = await subLogin("ops9", "111222333");
    expect((await request("GET", "/api/dash/logins/export?format=csv", undefined, cookie9)).status).toBe(403);
  });

  it("journal d'audit : actions comptes visibles (owner) ; filtrage pagination", async () => {
    const cookie = await ownerCookie();
    const audit = await request("GET", "/api/dash/audit?perPage=10", undefined, cookie);
    expect(audit.status).toBe(200);
    const data = JSON.parse(audit.body);
    expect(data.total).toBeGreaterThan(0);
    // Les entrées récentes incluent les actions 9.54 (au moins une des nôtres).
    const actions = data.entries.map((e: any) => e.action);
    const expected = ["account_create", "account_update", "login_account", "login_owner", "session_revoke", "password_self_change"];
    expect(actions.some((a: string) => expected.includes(a))).toBe(true);
    expect(audit.body).not.toContain("scrypt$");
  });

  it("sessions : liste owner + révocation immédiate (la requête suivante est 401)", async () => {
    const cookie = await ownerCookie();
    const cookie9 = await subLogin("ops9", "111222333");

    const sessions = await request("GET", "/api/dash/sessions", undefined, cookie);
    expect(sessions.status).toBe(200);
    const list = JSON.parse(sessions.body).sessions;
    expect(list.find((s: any) => s.username === "ops9")).toBeTruthy();
    const sessionId = list.find((s: any) => s.username === "ops9").id;

    // Révocation ciblée.
    const revoke = await request(
      "POST",
      "/api/dash/sessions/revoke",
      JSON.stringify({ sessionId, reason: "test 9.54" }),
      cookie,
    );
    expect(revoke.status).toBe(200);
    expect((await request("GET", "/api/status", undefined, cookie9)).status).toBe(401);

    // all:true SANS username → 400 (la révocation massive exige un compte :
    // impossible de verrouiller l'owner dehors par mégarde).
    const revokeAll = await request("POST", "/api/dash/sessions/revoke", JSON.stringify({ all: true }), cookie);
    expect(revokeAll.status).toBe(400);
    expect((await request("GET", "/api/status", undefined, cookie)).status).toBe(200); // owner toujours là
  });

  it("limite de sessions (1) : la PLUS ANCIENNE est révoquée automatiquement", async () => {
    const cookie = await ownerCookie();
    await request(
      "POST",
      "/api/dash/accounts/update",
      JSON.stringify({ username: "ops9", sessionLimit: 1 }),
      cookie,
    );
    const cookie1 = await subLogin("ops9", "111222333");
    expect((await request("GET", "/api/auth/me", undefined, cookie1)).status).toBe(200);
    const cookie2 = await subLogin("ops9", "111222333");
    // La première session a été évincée (la plus ancienne) : 401.
    expect((await request("GET", "/api/auth/me", undefined, cookie1)).status).toBe(401);
    // La nouvelle est vivante.
    expect((await request("GET", "/api/auth/me", undefined, cookie2)).status).toBe(200);
    // Restaure une limite confortable pour la suite.
    await request("POST", "/api/dash/accounts/update", JSON.stringify({ username: "ops9", sessionLimit: 5 }), cookie);
  });

  it("mode maintenance : sous-admin 503, owner INTACT", async () => {
    const cookie = await ownerCookie();
    const cookie9 = await subLogin("ops9", "111222333");
    expect((await request("GET", "/api/auth/me", undefined, cookie9)).status).toBe(200);

    const on = await request(
      "POST",
      "/api/maintenance",
      JSON.stringify({ enabled: true, message: "Maintenance test 9.54" }),
      cookie,
    );
    expect(on.status).toBe(200);

    // Sous-admin : 503 avec maintenance:true.
    const blocked = await request("GET", "/api/auth/me", undefined, cookie9);
    expect(blocked.status).toBe(503);
    expect(JSON.parse(blocked.body).maintenance).toBe(true);

    // Owner : accès TOTAL pendant la maintenance.
    expect((await request("GET", "/api/status", undefined, cookie)).status).toBe(200);
    expect((await request("GET", "/api/dash/accounts", undefined, cookie)).status).toBe(200);

    // Un NOUVEAU login sous-admin pendant la maintenance : refusé (503 + message).
    const midLogin = await request(
      "POST",
      "/api/auth/login",
      JSON.stringify({ username: "ops9", password: "motdepasse9", tgId: "111222333" }),
    );
    expect(midLogin.status).toBe(503);
    expect(JSON.parse(midLogin.body).maintenance).toBe(true);

    const off = await request("POST", "/api/maintenance", JSON.stringify({ enabled: false }), cookie);
    expect(off.status).toBe(200);
    // L'accès du sous-admin est restauré (session non révoquée).
    expect((await request("GET", "/api/auth/me", undefined, cookie9)).status).toBe(200);
  });

  it("notifications : badge non-lus + markRead ; annonces (draft/send sans bot → failed honnête)", async () => {
    const cookie = await ownerCookie();
    const me = JSON.parse((await request("GET", "/api/auth/me", undefined, cookie)).body);
    expect(me.notifyCount).toBeGreaterThanOrEqual(0); // owner : chiffre réel

    const notify = await request("GET", "/api/notify", undefined, cookie);
    expect(notify.status).toBe(200);
    const items = JSON.parse(notify.body).items;
    if (items.length > 0) {
      const first = items[0];
      const read = await request("POST", "/api/notify/read", JSON.stringify({ id: first.id }), cookie);
      expect(read.status).toBe(200);
    }

    // Annonce : brouillon créé par l'owner.
    const ann = await request(
      "POST",
      "/api/announcements",
      JSON.stringify({ title: "Test 9.54", body: "Corps de test" }),
      cookie,
    );
    expect(ann.status).toBe(200);
    const annId = JSON.parse(ann.body).id;
    const list = await request("GET", "/api/announcements", undefined, cookie);
    expect(JSON.parse(list.body).items.map((a: any) => a.id)).toContain(annId);

    // Envoi : le bot est ARRÊTÉ (NV_NO_BOT=1) → échec honnête (pas de succès simulé).
    const send = await request(
      "POST",
      "/api/announcements/send",
      JSON.stringify({ id: annId, chatId: 424242 }),
      cookie,
    );
    expect(send.status).toBe(503);
  });

  it("backup : téléchargement (sans hash) ; restauration preview puis confirm", async () => {
    const cookie = await ownerCookie();
    const backup = await request("GET", "/api/backup", undefined, cookie);
    expect(backup.status).toBe(200);
    expect(backup.body).not.toContain("scrypt$");
    const parsed = JSON.parse(backup.body);
    expect(parsed.schema).toBe("nv-dash-backup-1");

    // Aperçu (sans confirm) : compte les comptes, n'applique RIEN.
    const data = JSON.stringify(parsed);
    const preview = await request("POST", "/api/backup/restore", JSON.stringify({ data }), cookie);
    expect(preview.status).toBe(200);
    expect(JSON.parse(preview.body).accounts).toBe(parsed.payload.accounts.length);

    // Sauvegarde ALTÉRÉE → rejet intégrité.
    const tampered = JSON.parse(data);
    tampered.payload.accounts.push({ username: "fake", tgId: "1" });
    const bad = await request("POST", "/api/backup/restore", JSON.stringify({ data: JSON.stringify(tampered) }), cookie);
    expect(bad.status).toBe(400);
    expect(JSON.parse(bad.body).error).toContain("Intégrité");

    // Confirmation : restaure (comptes sans mot de passe → logins refusés).
    const apply = await request("POST", "/api/backup/restore", JSON.stringify({ data, confirm: true }), cookie);
    expect(apply.status).toBe(200);
    const summary = JSON.parse(apply.body).summary;
    expect(summary.accounts).toBe(parsed.payload.accounts.length);
    // L'owner garde l'accès (jeton, hors fichiers).
    expect((await request("GET", "/api/status", undefined, cookie)).status).toBe(200);
  });
});


describe("nv 9.54b \u2014 s\u00e9lecteur d'ids Telegram autoris\u00e9s (NV_AUTHORIZED_USERS)", () => {
  async function ownerCookie(): Promise<string> {
    const login = await request("POST", "/api/auth/login", JSON.stringify({ token: "test-nv-token" }));
    expect(login.status).toBe(200);
    return String(login.headers["set-cookie"]?.[0] || "").split(";")[0];
  }

  it("endpoint owner-only : liste les ids autoris\u00e9s + association courante ; l'id de l'OWNER est exclu ; aucun secret ENV", async () => {
    const cookie = await ownerCookie();
    const res = await request("GET", "/api/dash/tgids", undefined, cookie);
    expect(res.status).toBe(200);
    const data = JSON.parse(res.body);
    expect(data.total).toBe(2);
    const ids = data.items.map((i: any) => i.tgId);
    expect(ids).toContain("555001");
    expect(ids).toContain("555002");
    expect(ids).not.toContain("424242"); // l'owner reste distinct
    // Aucune autre cl\u00e9 de l'ENV ne fuit (pas de token, pas de port interne).
    expect(res.body).not.toContain("test-nv-token");
    expect(res.body).not.toContain("NV_TELEGRAM_TOKEN");
    // Pour l'instant aucun compte ne les utilise.
    expect(data.items.every((i: any) => i.inUseBy === null)).toBe(true);

    // Sous-admin : 403 (owner-only, refus serveur) — avec un compte fraîchement
    // créé (la suite 9.54 restaure une sauvegarde qui vide les mots de passe).
    await request(
      "POST",
      "/api/dash/accounts",
      JSON.stringify({ username: "ops19", password: "motdepasse8", tgId: "555099", role: "observer" }),
      cookie,
    );
    const login = await request("POST", "/api/auth/login", JSON.stringify({ username: "ops19", password: "motdepasse8", tgId: "555099" }));
    expect(login.status).toBe(200);
    const sub = String(login.headers["set-cookie"]?.[0] || "").split(";")[0];
    expect((await request("GET", "/api/dash/tgids", undefined, sub)).status).toBe(403);
    // Sans session : 401.
    expect((await request("GET", "/api/dash/tgids")).status).toBe(401);
  });

  it("s\u00e9lection d'un id autoris\u00e9 \u2192 associ\u00e9 au compte ; l'endpoint le marque ensuite comme pris", async () => {
    const cookie = await ownerCookie();
    const create = await request(
      "POST",
      "/api/dash/accounts",
      JSON.stringify({ username: "ops20", password: "motdepasse8", tgId: "555001", role: "observer" }),
      cookie,
    );
    expect(create.status).toBe(200);
    const after = await request("GET", "/api/dash/tgids", undefined, cookie);
    const item = JSON.parse(after.body).items.find((i: any) => i.tgId === "555001");
    expect(item.inUseBy).toBe("ops20");
  });

  it("association UNIQUE : un 2e compte avec le m\u00eame id est REFUS\u00e9 (serveur) ; modification idem", async () => {
    const cookie = await ownerCookie();
    const dup = await request(
      "POST",
      "/api/dash/accounts",
      JSON.stringify({ username: "ops21", password: "motdepasse8", tgId: "555001", role: "observer" }),
      cookie,
    );
    expect(dup.status).toBe(400);
    expect(JSON.parse(dup.body).error).toContain("ops20");

    // Modification d'un compte existant vers l'id pris : refus aussi.
    await request(
      "POST",
      "/api/dash/accounts",
      JSON.stringify({ username: "ops22", password: "motdepasse8", tgId: "555002", role: "observer" }),
      cookie,
    );
    const move = await request(
      "POST",
      "/api/dash/accounts/update",
      JSON.stringify({ username: "ops22", tgId: "555001" }),
      cookie,
    );
    expect(move.status).toBe(400);
    expect(JSON.parse(move.body).error).toContain("ops20");

    // Nettoyage pour les tests suivants.
    await request("POST", "/api/dash/accounts/delete", JSON.stringify({ username: "ops22" }), cookie);
  });

  it("saisie MANUELLE d'un id hors liste : accept\u00e9 (syst\u00e8mes s\u00e9par\u00e9s \u2014 rien n'\u00e9crit dans NV_AUTHORIZED_USERS)", async () => {
    const cookie = await ownerCookie();
    const create = await request(
      "POST",
      "/api/dash/accounts",
      JSON.stringify({ username: "ops23", password: "motdepasse8", tgId: "888001", role: "observer" }),
      cookie,
    );
    expect(create.status).toBe(200);
    // L'id manuel n'appara\u00eet PAS dans la liste autoris\u00e9e (il n'y a pas \u00e9t\u00e9 ajout\u00e9).
    const res = await request("GET", "/api/dash/tgids", undefined, cookie);
    expect(JSON.parse(res.body).items.map((i: any) => i.tgId)).not.toContain("888001");
    // Et le .env est inchang\u00e9 (aucune \u00e9criture automatique).
    const onDisk = fs.readFileSync(path.join(tmpDir, ".env"), "utf8");
    expect(onDisk).toContain("NV_AUTHORIZED_USERS=555001, 555002");
    expect(onDisk).not.toContain("888001");
    await request("POST", "/api/dash/accounts/delete", JSON.stringify({ username: "ops23" }), cookie);
  });

  it("hot reload : un changement d'ENV sur disque est visible SANS red\u00e9marrage ; liste VIDE honn\u00eate", async () => {
    const cookie = await ownerCookie();
    // Le .env de test est r\u00e9\u00e9crit (\u00e0 la main, comme une \u00e9dition hors dashboard).
    const before = fs.readFileSync(path.join(tmpDir, ".env"), "utf8");
    fs.writeFileSync(
      path.join(tmpDir, ".env"),
      before.replace("NV_AUTHORIZED_USERS=555001, 555002", "NV_AUTHORIZED_USERS=666001,666002,666003"),
      { mode: 0o600 },
    );
    const res = await request("GET", "/api/dash/tgids", undefined, cookie);
    const data = JSON.parse(res.body);
    expect(data.total).toBe(3);
    expect(data.items.map((i: any) => i.tgId)).toEqual(["666001", "666002", "666003"]);

    // Liste VIDE (NV_AUTHORIZED_USERS absent) : [] honn\u00ete, pas d'erreur.
    fs.writeFileSync(
      path.join(tmpDir, ".env"),
      before.replace("NV_AUTHORIZED_USERS=555001, 555002", "NV_AUTHORIZED_USERS="),
      { mode: 0o600 },
    );
    const empty = await request("GET", "/api/dash/tgids", undefined, cookie);
    expect(empty.status).toBe(200);
    expect(JSON.parse(empty.body).items).toEqual([]);

    // Restauration de l'env de test.
    fs.writeFileSync(path.join(tmpDir, ".env"), before, { mode: 0o600 });
    const restored = await request("GET", "/api/dash/tgids", undefined, cookie);
    expect(JSON.parse(restored.body).total).toBe(2);
  });
});
