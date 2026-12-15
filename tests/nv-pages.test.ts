/**
 * 9.59 — pages multi-pages du dashboard NV Control.
 *
 * Chaque page est un fichier HTML indépendant qui charge core.js (couche
 * /api + identité) puis chrome.js (coque sidebar/topbar construite selon
 * les permissions effectives) puis son script inline. Ici on exécute les
 * VRAIS scripts dans un DOM (jsdom) avec fetch stubbé :
 *   - la coque est montée et le balisage statique de la page est DÉPLACÉ
 *     dedans (jamais vidé — régression du double vidage) ;
 *   - la navigation n'affiche que les pages autorisées (confort UI : le
 *     serveur revalide chaque /api/*, testé dans nv-supervisor.test.ts) ;
 *   - une page non autorisée affiche le refus, pas les données ;
 *   - login.html : deux modes + orientation mustChangePassword.
 */
import { describe, it, expect, vi } from "vitest";
import fs from "fs";
import path from "path";
import { createRequire } from "node:module";

/**
 * jsdom sans @types (dépendance de test déjà installée) : import via
 * createRequire + interface locale minimale — le DOM lui-même est typé
 * par lib.dom du tsconfig.
 */
type FetchMock = ReturnType<typeof vi.fn>;
type NavWindow = {
  fetch: FetchMock;
  close: () => void;
  localStorage: Storage;
  document: Document;
  Event: typeof Event;
  MouseEvent: typeof MouseEvent;
};
interface JsdomInstance {
  window: NavWindow;
}
type JsdomCtor = new (html: string, opts: Record<string, unknown>) => JsdomInstance;
type VirtualConsoleLike = { on: (ev: string, cb: (e: unknown) => void) => void };
const require2 = createRequire(import.meta.url);
const { JSDOM, VirtualConsole } = require2("jsdom") as {
  JSDOM: JsdomCtor;
  VirtualConsole: new () => VirtualConsoleLike;
};

const dashDir = path.join(process.cwd(), "nv", "dashboard");
const coreJs = fs.readFileSync(path.join(dashDir, "assets", "js", "core.js"), "utf8");
const chromeJs = fs.readFileSync(path.join(dashDir, "assets", "js", "chrome.js"), "utf8");

const OWNER = { kind: "owner", username: "owner" };
const SUBADMIN_OPS = {
  kind: "admin",
  username: "ops1",
  role: "operational",
  permissions: ["dashboard.overview", "dashboard.statistics", "users.view", "downloads.view", "queue.view", "activity.view", "logs.view", "announcements.view", "announcements.history"],
  sessionLimit: 3,
  mustChangePassword: false,
};
const SUBADMIN_MIN = { kind: "admin", username: "obs1", role: "observer", permissions: [], sessionLimit: 1, mustChangePassword: false };

const API: Record<string, unknown> = {
  "/api/auth/me": OWNER,
  "/api/status": { bot: { state: "running", pid: 42, uptimeSeconds: 600 }, queue: 2, links: 3, jobs: [] },
  "/api/metrics": { supervisor: { rssMB: 60, heapMB: 30, pid: 42 }, host: { totalMB: 2000, freeMB: 900, loadavg1: 0.2 }, botRestarts: 1 },
  "/api/logs": { lines: ["[nv:sup] prêt", "[nv:bot] erreur de test"] },
  "/api/users": {
    users: [
      { tgId: 424242, firstName: "Owner", role: "owner", lastSeenAt: Date.now(), firstSeenAt: Date.now(), searches: 3, downloads: 1, episodes: 4, favorites: 2, watch: 1, tempFiles: { count: 2, mb: 12.5 } },
      { tgId: 555001, username: "sous", firstName: "Sous", role: "guest", lastSeenAt: Date.now(), downloads: 0, episodes: 0 },
    ],
  },
  "/api/env": { env: { NV_PORT: { value: "3002" } } },
  "/api/dash/audit": { entries: [], total: 0 },
  "/api/dash/sessions": { sessions: [] },
  "/api/dash/logins": { events: [], total: 0 },
  "/api/dash/accounts": { accounts: [] },
  "/api/dash/tgids": { items: [] },
  "/api/announcements": { items: [] },
  "/api/notify": { items: [] },
  "/api/maintenance": { enabled: false, message: "" },
  "/api/dash/notifysettings": { categories: {} },
};

function mkResponse(body: unknown, status = 200) {
  const isJson = typeof body !== "string";
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (h: string) => (h.toLowerCase() === "content-type" ? (isJson ? "application/json" : "text/plain") : null) },
    json: async () => (isJson ? body : {}),
    text: async () => (isJson ? JSON.stringify(body) : String(body)),
  };
}

interface Loaded {
  dom: JsdomInstance;
  window: NavWindow;
  document: Document;
}

/** Charge une page : HTML sans scripts → DOM, puis évalue core/chrome/inline. */
function loadPage(
  page: string,
  me: unknown = OWNER,
  extraApi: Record<string, unknown> = {},
  onJsdomError?: (msg: string) => void,
  pageUrl?: string,
): Loaded {
  const raw = fs.readFileSync(path.join(dashDir, page + ".html"), "utf8");
  const inlineBlocks: string[] = [];
  // scripts externes (core/chrome) : évalués manuellement depuis le disque.
  const html = raw
    .replace(/<script[^>]*src="[^"]*"[^>]*><\/script>\s*/g, "")
    .replace(/<script>\s*([\s\S]*?)<\/script>\s*/g, (_m, code: string) => {
      inlineBlocks.push(code);
      return "";
    });
  const vc = new VirtualConsole(); // silence les erreurs de navigation jsdom…
  if (onJsdomError) vc.on("jsdomError", (e: unknown) => onJsdomError(String((e as { message?: string })?.message || e)));
  const dom = new JSDOM(html, {
    runScripts: "outside-only",
    url: pageUrl || "http://localhost/" + page + ".html",
    virtualConsole: vc,
    pretendToBeVisual: true,
  });
  const w = dom.window as unknown as Loaded["window"];
  const respond = (v: unknown) => (Array.isArray(v) ? mkResponse(v[1], Number(v[0])) : mkResponse(v));
  w.fetch = vi.fn(async (input: string | URL) => {
    const p = String(input);
    if (p.indexOf("/api/auth/login") !== -1) return respond(extraApi["/api/auth/login"] ?? { ok: true, kind: "owner" });
    if (p.indexOf("/api/auth/me") !== -1) return respond(me);
    if (p.indexOf("?") !== -1) {
      const base = p.slice(0, p.indexOf("?"));
      if (extraApi[base] !== undefined) return respond(extraApi[base]);
      if (API[base] !== undefined) return respond(API[base]);
    }
    if (extraApi[p] !== undefined) return respond(extraApi[p]);
    if (API[p] !== undefined) return respond(API[p]);
    return mkResponse({ error: "route inconnue" }, 404);
  });
  (w as unknown as { eval: (c: string) => unknown }).eval(coreJs);
  (w as unknown as { eval: (c: string) => unknown }).eval(chromeJs);
  inlineBlocks.forEach((code) => (w as unknown as { eval: (c: string) => unknown }).eval(code));
  return { dom, window: w, document: w.document };
}

async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timeout d'attente de condition");
    await new Promise((r) => setTimeout(r, 20));
  }
}

const PAGES = [
  "dashboard", "downloads", "links", "users", "env", "metrics", "logs", "audit",
  "admins", "sessions", "logins", "announcements", "notifications", "backup", "admin-settings", "profile",
];



describe("9.59 — pages multi-pages : coque + permissions (owner)", () => {
  for (const page of PAGES) {
    it(page + ".html — coque montée, balisage conservé, nav complète", async () => {
      const { dom, window, document } = loadPage(page, OWNER);
      try {
        await until(() => !!document.getElementById("app"));
        const app = document.getElementById("app");
        expect(app, "coque #app").toBeTruthy();
        expect(app!.querySelector(".sidebar"), "sidebar").toBeTruthy();
        expect(app!.querySelectorAll(".topbar").length).toBe(1);
        // le balisage statique de la page vit DANS la coque, NON vidé.
        const host = document.querySelector('.view[data-page="' + page + '"]') as HTMLElement | null;
        expect(host, "hôte de page").toBeTruthy();
        expect(app!.contains(host!), "hôte déplacé dans la coque").toBe(true);
        expect(host!.children.length, "contenu statique conservé (régression vidage)").toBeGreaterThan(1);
        expect(host!.querySelector("h1"), "titre de page conservé").toBeTruthy();
        // nav : toutes les pages pour l'owner + page courante marquée.
        const links = Array.from(app!.querySelectorAll("a.nav-item")) as HTMLAnchorElement[];
        expect(links.length).toBe(16);
        const on = links.find((l) => l.getAttribute("href") === page + ".html");
        expect(on, "lien de la page courante").toBeTruthy();
        expect(on!.className).toContain("on");
        expect(document.getElementById("backdrop"), "backdrop du tiroir mobile").toBeTruthy();
        // déconnexion présente.
        const out = app!.querySelector(".side-foot button");
        expect(out && out.textContent).toContain("Déconnexion");
        // au moins la requête d'identité a bien eu lieu (couche /api active).
        expect((window.fetch as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThanOrEqual(1);
        void dom;
      } finally {
        window.close();
      }
    });
  }
});

describe("9.59 — permissions effectives par page (sous-admin)", () => {
  it("nav filtrée : l'opérationnel voit son périmètre, pas les modules owner", async () => {
    const { window, document } = loadPage("dashboard", SUBADMIN_OPS);
    try {
      await until(() => !!document.getElementById("app"));
      const links = Array.from(document.querySelectorAll("a.nav-item")) as HTMLAnchorElement[];
      const hrefs = links.map((l) => l.getAttribute("href"));
      expect(hrefs).toContain("dashboard.html");
      expect(hrefs).toContain("users.html");
      expect(hrefs).toContain("profile.html");
      expect(hrefs).toContain("notifications.html");
      // owner-only : jamais affichés (le serveur les refuse de toute façon).
      expect(hrefs).not.toContain("env.html");
      expect(hrefs).not.toContain("admins.html");
      expect(hrefs).not.toContain("sessions.html");
      expect(hrefs).not.toContain("backup.html");
      expect(hrefs).not.toContain("admin-settings.html");
      expect(hrefs).not.toContain("logins.html");
    } finally {
      window.close();
    }
  });

  it("users.html — module autorisé : données rendues (User Manager)", async () => {
    const { window, document } = loadPage("users", SUBADMIN_OPS);
    try {
      await until(() => !!document.getElementById("app"));
      await until(() => (document.getElementById("umList") as HTMLElement).children.length > 0);
      expect(document.getElementById("umTotal")!.textContent).toBe("2");
      expect(document.getElementById("umList")!.textContent).toContain("@sous");
    } finally {
      window.close();
    }
  });

  it("users.html — module REFUSÉ (observateur) : garde affichée, aucune donnée", async () => {
    const { window, document } = loadPage("users", SUBADMIN_MIN);
    try {
      await until(() => !!document.getElementById("app"));
      await until(() => document.body.textContent!.indexOf("Accès refusé") !== -1);
      // la liste a été remplacée par la garde : aucune donnée ne sort sans perm.
      expect(document.getElementById("umList")).toBeNull();
      expect(document.querySelectorAll("#app a.nav-item").length).toBeLessThan(5);
    } finally {
      window.close();
    }
  });

  it("env.html — owner-only : un sous-admin (même opérationnel) voit le refus", async () => {
    const { window, document } = loadPage("env", SUBADMIN_OPS);
    try {
      await until(() => !!document.getElementById("app"));
      await until(() => document.body.textContent!.indexOf("Accès refusé") !== -1);
      expect(document.getElementById("envForm")).toBeNull();
    } finally {
      window.close();
    }
  });
});

describe("9.59b — login.html : PAS de boucle de rechargement (régression terrain)", () => {
  it("sans session : la sonde /api/status reçoit 401 et ne redirige JAMAIS", async () => {
    const nav: string[] = [];
    const { window, document } = loadPage(
      "login",
      OWNER,
      { "/api/status": [401, { error: "Authentification requise." }] },
      (m) => nav.push(m),
      // ?ctx : depuis cette URL, une redirection buggy vers login.html est
      // INTER-document → jsdom l'émet → le test échoue. La garde, elle, se
      // base sur le pathname (/login.html) et bloque la redirection.
      "http://localhost/login.html?ctx=pages",
    );
    try {
      // la sonde part immédiatement au chargement ; on laisse la promesse
      // se résoudre (401 = cas normal : pas encore de session).
      await until(() => (window.fetch as ReturnType<typeof vi.fn>).mock.calls.some((c) => String(c[0]).indexOf("/api/status") !== -1));
      await new Promise((r) => setTimeout(r, 120));
      // AUCUNE navigation tentée (jsdom l'émettrait) → pas de rechargement.
      expect(nav.filter((m) => m.indexOf("navigation") !== -1)).toEqual([]);
      // le formulaire est toujours là, utilisable.
      expect(document.getElementById("loginForm")).toBeTruthy();
      expect(document.getElementById("loginErr")!.textContent).toBe("");
    } finally {
      window.close();
    }
  });

  it("garde goLogin : un 401 via la couche api() SUR login.html ne redirige pas", async () => {
    const nav: string[] = [];
    const { window } = loadPage(
      "login",
      OWNER,
      { "/api/status": [401, {}], "/api/notify": [401, { error: "Authentification requise." }] },
      (m) => nav.push(m),
      "http://localhost/login.html?ctx=pages",
    );
    try {
      const NVC = (window as unknown as { NVC: { jget: (p: string) => Promise<{ ok: boolean; status: number }> } }).NVC;
      const res = await NVC.jget("/api/notify"); // 401 → goLogin() → garde
      expect(res.ok).toBe(false);
      expect(res.status).toBe(401);
      await new Promise((r) => setTimeout(r, 60));
      expect(nav.filter((m) => m.indexOf("navigation") !== -1)).toEqual([]);
    } finally {
      window.close();
    }
  });

  it("session valide : la sonde redirige bien vers dashboard.html (une seule fois)", async () => {
    const nav: string[] = [];
    const { window } = loadPage("login", OWNER, {}, (m) => nav.push(m));
    try {
      await until(() => (window.fetch as ReturnType<typeof vi.fn>).mock.calls.some((c) => String(c[0]).indexOf("/api/status") !== -1));
      await until(() => nav.some((m) => m.indexOf("navigation") !== -1)); // UNE navigation → dashboard
      expect(nav.filter((m) => m.indexOf("navigation") !== -1).length).toBe(1);
    } finally {
      window.close();
    }
  });
});

describe("9.59 — login.html : deux modes, orientation mustChangePassword", () => {
  it("onglets propriétaire/sous-admin + soumission → /api/auth/login", async () => {
    const { window, document } = loadPage("login", OWNER, { "/api/auth/me": { kind: "owner", mustChangePassword: true } });
    try {
      const form = document.getElementById("loginForm") as HTMLFormElement;
      expect(form).toBeTruthy();
      expect(document.getElementById("tabOwner")).toBeTruthy();
      expect(document.getElementById("tabAdmin")).toBeTruthy();
      (document.getElementById("tokenInput") as HTMLInputElement).value = "jeton-test";
      form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      await until(() => (window.fetch as ReturnType<typeof vi.fn>).mock.calls.some((c) => String(c[0]).indexOf("/api/auth/login") !== -1));
      const loginCall = (window.fetch as ReturnType<typeof vi.fn>).mock.calls.find((c) => String(c[0]).indexOf("/api/auth/login") !== -1)!;
      const opts = loginCall[1] as { method: string; body: string };
      expect(opts.method).toBe("POST");
      expect(JSON.parse(opts.body).token).toBe("jeton-test");
      // après login, l'identité est relue pour orienter (mot de passe à définir).
      await until(() => (window.fetch as ReturnType<typeof vi.fn>).mock.calls.some((c) => String(c[0]).indexOf("/api/auth/me") !== -1));
    } finally {
      window.close();
    }
  });

  it("mode sous-admin persisté : les trois champs (user/pass/tg) soumis", async () => {
    const { window, document } = loadPage("login", OWNER, { "/api/auth/me": { kind: "admin", mustChangePassword: false } });
    try {
      (document.getElementById("tabAdmin") as HTMLElement).dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
      (document.getElementById("admUser") as HTMLInputElement).value = "ops1";
      (document.getElementById("admPass") as HTMLInputElement).value = "motdepasse";
      (document.getElementById("admTg") as HTMLInputElement).value = "555001";
      const form = document.getElementById("loginForm") as HTMLFormElement;
      form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      await until(() => (window.fetch as ReturnType<typeof vi.fn>).mock.calls.some((c) => String(c[0]).indexOf("/api/auth/login") !== -1));
      const loginCall = (window.fetch as ReturnType<typeof vi.fn>).mock.calls.find((c) => String(c[0]).indexOf("/api/auth/login") !== -1)!;
      const body = JSON.parse((loginCall[1] as { body: string }).body);
      expect(body).toEqual({ username: "ops1", password: "motdepasse", tgId: "555001" });
      expect(window.localStorage.getItem("nv-me-pref-loginmode")).toBe("admin");
    } finally {
      window.close();
    }
  });
});
