import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import http from "http";

/**
 * 9.51 — tests de RÉGRESSION des correctifs de l'audit qualité NV
 * (NV_CODE_QUALITY_AUDIT.md, roadmap complète) :
 *
 *   P1.A  backoff du polling Telegram (nextPollDelayMs) ;
 *   P1.B  timeout du sendDocument (fetchWithTimeout) ;
 *   P1.C  UPDATE non destructif (updateSafetyPlan, resolveUpdateBranch,
 *         stash AVANT reset) ;
 *   P2.D  peekTempDownload — consultation PURE (aucun compteur, aucune purge) ;
 *   P2.E  callbacks d'historique à identifiant STABLE (at) + décodage legacy ;
 *   P2.G  NV_UPDATE_BRANCH persisté et consommé ;
 *   P2.H  throttle du sidecar (shouldRewriteSidecar) ;
 *   4.x   serveur HTTP extrait (botserver.ts) — routes réelles, deps factices.
 */

let tmpHome: string;
/** Modules importés APRÈS la config (supervisor lit l'env au chargement). */
let tg: typeof import("../nv/src/tg.js");
let supervisor: typeof import("../nv/src/supervisor.js");
let tdm: typeof import("../src/bot/tempDownloadManager.js");
let cb: typeof import("../nv/src/cb.js");
let personal: typeof import("../nv/src/personal.js");
let envmod: typeof import("../nv/src/env.js");
let ui: typeof import("../nv/src/ui.js");
let watchlistMod: typeof import("../nv/src/watchlist.js");
let store: typeof import("../nv/src/store.js");
let botserver: typeof import("../nv/src/botserver.js");
let bp: typeof import("../nv/src/batchpages.js");

beforeAll(async () => {
  tmpHome = fs.mkdtempSync(path.join(process.cwd(), ".test-tmp", "nv-audit-"));
  process.env.NV_HOME = tmpHome;
  // supervisor : jeton + port libre + bot désactivé (modèle nv-supervisor.test.ts)
  const freePort = await new Promise<number>((resolve) => {
    const srv = http.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const p = (srv.address() as { port: number }).port;
      srv.close(() => resolve(p));
    });
  });
  fs.writeFileSync(
    path.join(tmpHome, ".env"),
    `NV_TOKEN=audit-test-token\nNV_PORT=${freePort}\nNV_MEDIA_PORT=${freePort + 1}\nNV_OWNER_ID=424242\n`,
    { mode: 0o600 },
  );
  process.env.NV_NO_BOT = "1";
  tg = (await import("../nv/src/tg.js")) as typeof import("../nv/src/tg.js");
  supervisor = (await import("../nv/src/supervisor.js")) as typeof import("../nv/src/supervisor.js");
  tdm = (await import("../src/bot/tempDownloadManager.js")) as typeof import("../src/bot/tempDownloadManager.js");
  cb = (await import("../nv/src/cb.js")) as typeof import("../nv/src/cb.js");
  personal = (await import("../nv/src/personal.js")) as typeof import("../nv/src/personal.js");
  envmod = (await import("../nv/src/env.js")) as typeof import("../nv/src/env.js");
  ui = (await import("../nv/src/ui.js")) as typeof import("../nv/src/ui.js");
  watchlistMod = (await import("../nv/src/watchlist.js")) as typeof import("../nv/src/watchlist.js");
  store = (await import("../nv/src/store.js")) as typeof import("../nv/src/store.js");
  botserver = (await import("../nv/src/botserver.js")) as typeof import("../nv/src/botserver.js");
  bp = (await import("../nv/src/batchpages.js")) as typeof import("../nv/src/batchpages.js");
});

afterAll(() => {
  try {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  } catch {}
});

// ─── P1.A — backoff du polling ───────────────────────────────────────────────

describe("P1.A · nextPollDelayMs (backoff polling)", () => {
  it("exponentiel 3 s → 6 s → 12 s → 24 s → 48 s, plafonné à 60 s", () => {
    expect(tg.nextPollDelayMs(1)).toBe(3000);
    expect(tg.nextPollDelayMs(2)).toBe(6000);
    expect(tg.nextPollDelayMs(3)).toBe(12000);
    expect(tg.nextPollDelayMs(4)).toBe(24000);
    expect(tg.nextPollDelayMs(5)).toBe(48000);
    expect(tg.nextPollDelayMs(6)).toBe(60000); // plafond
    expect(tg.nextPollDelayMs(100)).toBe(60000);
  });

  it("bornes : 0 ou négatif = premier palier (jamais 0 ni négatif)", () => {
    expect(tg.nextPollDelayMs(0)).toBe(3000);
    expect(tg.nextPollDelayMs(-5)).toBe(3000);
  });

  it("croissant jusqu'au plafond puis CONSTANT (jamais de rafale)", () => {
    let prev = 0;
    for (let fails = 1; fails <= 8; fails++) {
      const d = tg.nextPollDelayMs(fails);
      expect(d).toBeGreaterThanOrEqual(prev);
      prev = d;
    }
    expect(prev).toBe(60000);
  });
});

// ─── P1.B — timeout des fetchs d'upload ─────────────────────────────────────

describe("P1.B · fetchWithTimeout (file d'envois libérée)", () => {
  it("un fetch qui ne répond JAMAIS est annulé par le timeout (rejet rapide)", async () => {
    // Socket noir : ne répond rien — mais respecte le signal d'annulation
    // (comme le vrai fetch, qui rejette sur abort).
    const never = ((_u: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      })) as unknown as typeof fetch;
    const t0 = Date.now();
    await expect(
      tg.fetchWithTimeout("https://example.invalid/x", { method: "POST" }, 150, never),
    ).rejects.toThrow();
    expect(Date.now() - t0).toBeLessThan(2000); // annulé, pas attendu à vie
  });

  it("un fetch qui répond passe intact (aucun timeout parasite)", async () => {
    const ok = (async () => ({ ok: true, status: 200 }) as unknown as Response)();
    const res = await tg.fetchWithTimeout(
      "https://example.invalid/x",
      { method: "GET" },
      5000,
      (async () => (await ok)) as unknown as typeof fetch,
    );
    expect(res.status).toBe(200);
  });

  it("le signal d'annulation est bien transmis au fetch (AbortController)", async () => {
    let seenSignal: AbortSignal | undefined;
    const stub = ((_url: string, init?: RequestInit) => {
      seenSignal = (init as { signal?: AbortSignal })?.signal;
      return new Promise<Response>((_r, reject) => {
        seenSignal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    }) as unknown as typeof fetch;
    await expect(
      tg.fetchWithTimeout("https://x/", {}, 100, stub),
    ).rejects.toThrow();
    expect(seenSignal?.aborted).toBe(true);
  });
});

// ─── P1.C — UPDATE non destructif + branche configurée ──────────────────────

describe("P1.C · plan de sécurité UPDATE (updateSafetyPlan / resolveUpdateBranch)", () => {
  const supSrc = fs.readFileSync(path.join(process.cwd(), "nv/src/supervisor.ts"), "utf8");
  const shSrc = fs.readFileSync(path.join(process.cwd(), "nv/nv.sh"), "utf8");

  it("arbre propre → reset direct (rien à protéger)", () => {
    expect(supervisor.updateSafetyPlan("")).toEqual({ mode: "clean", files: [] });
    expect(supervisor.updateSafetyPlan("   \n  ")).toEqual({ mode: "clean", files: [] });
  });

  it("arbre sale → STASH (jamais un reset destructeur direct)", () => {
    const plan = supervisor.updateSafetyPlan(" M src/bot/commands/novobox.ts\n?? rapport.txt");
    expect(plan.mode).toBe("stash");
    expect(plan.files).toHaveLength(2);
  });

  it("le script d'update STASH AVANT le reset, et restaure APRÈS le build", () => {
    const stashPos = supSrc.indexOf("git stash push");
    const resetPos = supSrc.indexOf("git reset --hard FETCH_HEAD");
    const popPos = supSrc.lastIndexOf("git stash pop");
    expect(stashPos).toBeGreaterThan(-1);
    expect(resetPos).toBeGreaterThan(stashPos); // jamais de reset avant le stash
    expect(popPos).toBeGreaterThan(resetPos); // restauration après
    expect(supSrc).toContain("update REFUS"); // stash impossible → refus explicite
  });

  it("nv.sh (CLI) : même protection — stash avant reset, pop après build", () => {
    const stashPos = shSrc.indexOf("git -C \"$APP_DIR\" stash push");
    const resetPos = shSrc.indexOf('git reset --hard "FETCH_HEAD"');
    expect(stashPos).toBeGreaterThan(-1);
    expect(resetPos).toBeGreaterThan(stashPos);
    expect(shSrc.indexOf("stash pop")).toBeGreaterThan(resetPos);
  });

  it("resolveUpdateBranch : configurée valide l'emporte, sinon branche courante, sinon main", () => {
    expect(supervisor.resolveUpdateBranch("release/9.x", "main")).toBe("release/9.x");
    expect(supervisor.resolveUpdateBranch("", "arena/01a05555-p")).toBe("arena/01a05555-p");
    expect(supervisor.resolveUpdateBranch("", "HEAD")).toBe("main");
    expect(supervisor.resolveUpdateBranch("", "")).toBe("main");
    // valeur sale (injection) → ignorée, repli branche courante
    expect(supervisor.resolveUpdateBranch("main; rm -rf /", "main")).toBe("main");
  });

  it("la branche configurée est bien PASSÉE au script (env du child)", () => {
    expect(supSrc).toContain("NV_UPDATE_REF: resolveUpdateBranch(env.updateBranch");
  });
});

// ─── P2.D — peekTempDownload : consultation PURE ────────────────────────────

describe("P2.D · peekTempDownload (rendu sans effet de bord)", () => {
  function makeTempFile(name: string, bytes = 4096): string {
    const p = path.join(os.tmpdir(), `nv-audit-peek-${Date.now()}-${name}`);
    fs.writeFileSync(p, Buffer.alloc(bytes, 7));
    return p;
  }

  it("peek ne compte PAS un téléchargement, ne purge PAS — getTempDownload si", () => {
    const src = makeTempFile("a.mp4");
    try {
      const rec = tdm.registerTempDownload(src, "peek-a.mp4", { noCopy: true, ttlMinutes: 30 });
      // RENDU : peek deux fois — compteur inchangé
      const p1 = tdm.peekTempDownload(rec.token);
      const p2 = tdm.peekTempDownload(rec.token);
      expect(p1?.filename).toBe("peek-a.mp4");
      expect(p2?.filename).toBe("peek-a.mp4");
      expect(tdm.getTempDownload(rec.token)?.downloadCount).toBe(1); // premier ACCÈS réel
      expect(tdm.peekTempDownload(rec.token)?.filename).toBe("peek-a.mp4");
      expect(tdm.getTempDownload(rec.token)?.downloadCount).toBe(2); // peek n'a rien compté
      tdm.purgeTempRecords([rec.token]);
    } finally {
      try { fs.unlinkSync(src); } catch {}
    }
  });

  it("peek d'un expiré rend null SANS supprimer le record (lecture non destructive)", () => {
    const src = makeTempFile("b.mp4");
    try {
      const rec = tdm.registerTempDownload(src, "peek-b.mp4", { noCopy: true, ttlMinutes: 5 });
      // vieillir le record en place (simule l'expiration)
      const records = tdm.listTempRecords();
      const target = records.find((r) => r.token === rec.token);
      expect(target).toBeTruthy();
      (target as { expiresAt: number }).expiresAt = Date.now() - 1000;
      expect(tdm.peekTempDownload(rec.token)).toBeNull(); // expiré : signalé…
      expect(tdm.listTempRecords().some((r) => r.token === rec.token)).toBe(true); // …mais INTACT
      tdm.purgeTempRecords([rec.token]); // nettoyage explicite
    } finally {
      try { fs.unlinkSync(src); } catch {}
    }
  });

  it("token inconnu → null (les deux)", () => {
    expect(tdm.peekTempDownload("deadbeefdeadbeefdeadbeefdeadbeef")).toBeNull();
    expect(tdm.getTempDownload("deadbeefdeadbeefdeadbeef")).toBeNull();
  });
});

// ─── P2.H — throttle d'écriture du sidecar ──────────────────────────────────

describe("P2.H · shouldRewriteSidecar (écritures bornées pendant le streaming)", () => {
  it("B8 · getLinkTtlMinutes : défaut 30, borné [5, 120] (le récap affiche la vérité)", () => {
    const prev = process.env.NEBULA_LINK_TTL_MIN;
    try {
      delete process.env.NEBULA_LINK_TTL_MIN;
      expect(tdm.getLinkTtlMinutes()).toBe(30);
      process.env.NEBULA_LINK_TTL_MIN = "3";
      expect(tdm.getLinkTtlMinutes()).toBe(5); // plancher
      process.env.NEBULA_LINK_TTL_MIN = "500";
      expect(tdm.getLinkTtlMinutes()).toBe(120); // plafond
      process.env.NEBULA_LINK_TTL_MIN = "45";
      expect(tdm.getLinkTtlMinutes()).toBe(45);
    } finally {
      if (prev === undefined) delete process.env.NEBULA_LINK_TTL_MIN;
      else process.env.NEBULA_LINK_TTL_MIN = prev;
    }
  });

  it("jamais écrit deux fois à moins d'une minute d'écart", () => {
    const now = 1_000_000;
    expect(tdm.shouldRewriteSidecar(undefined, now)).toBe(true); // première fois (restauration)
    expect(tdm.shouldRewriteSidecar(now, now)).toBe(false); // même instant (range request suivant)
    expect(tdm.shouldRewriteSidecar(now + 30_000, now + 30_000)).toBe(false); // 30 s plus tard
    expect(tdm.shouldRewriteSidecar(now, now + 61_000)).toBe(true); // > 1 min : ok
  });
});

// ─── P2.E — callbacks à identifiant stable + décodage legacy ────────────────

describe("P2.E · codec hist* : identifiant stable (at) + legacy (index)", () => {
  const AT = 1_735_000_000_000; // horodatage réaliste (13 chiffres)

  it("roundtrip par at : encode → decode restitue l'identifiant stable", () => {
    expect(cb.encodeCb({ scope: "histdl", at: AT })).toBe(`HD|${AT}`);
    expect(cb.decodeCb(`HD|${AT}`)).toEqual({ scope: "histdl", at: AT });
    expect(cb.decodeCb(`HP|${AT}|3`)).toEqual({ scope: "histdlpage", at: AT, page: 3 });
    expect(cb.decodeCb(`Ho|${AT}`)).toEqual({ scope: "histopen", at: AT });
    expect(cb.decodeCb(`Hq|${AT}`)).toEqual({ scope: "histsearch", at: AT });
    expect(cb.decodeCb(`Hx|s|${AT}`)).toEqual({ scope: "histdel", tab: "search", at: AT });
    expect(cb.decodeCb(`Hx|v|${AT}`)).toEqual({ scope: "histdel", tab: "view", at: AT });
  });

  it("les VIEUX boutons (indices) restent décodables — dégradation gracieuse", () => {
    expect(cb.decodeCb("HD|3")).toEqual({ scope: "histdl", index: 3 });
    expect(cb.decodeCb("HP|2|1")).toEqual({ scope: "histdlpage", index: 2, page: 1 });
    expect(cb.decodeCb("Ho|5")).toEqual({ scope: "histopen", index: 5 });
    expect(cb.decodeCb("Hq|1")).toEqual({ scope: "histsearch", index: 1 });
    expect(cb.decodeCb("Hx|4")).toEqual({ scope: "histdel", index: 4 });
  });

  it("encode accepte aussi l'indice legacy (compat codec)", () => {
    expect(cb.encodeCb({ scope: "histdl", index: 3 })).toBe("HD|3");
    expect(cb.encodeCb({ scope: "histdlpage", index: 3, page: 12 })).toBe("HP|3|12");
  });

  it("payloads corrompus → null, jamais d'exception", () => {
    for (const bad of ["HD|abc", "HD", "HP|1", "HP|a|b", "Hx|x|123", "Hx|s|abc", "Ho|", "Hq|-3"]) {
      expect(cb.decodeCb(bad), bad).toBeNull();
    }
  });
});

describe("P2.E · résolution stable de l'historique (personal.ts)", () => {
  it("un NOUVEAU lot arrivé en tête ne décale PAS la résolution par at", () => {
    personal.clearHistory("all");
    personal.recordDownload({
      title: "Ancien", season: "S1", lang: "VF", quality: "480P", episodes: 1,
      chatId: 42, eps: [], failedEps: [], batchId: "x",
    } as never);
    // `at` est posé par recordDownload (horodatage réel de l'entrée). Les
    // deux enregistrements tombant dans la même milliseconde en test, on
    // impose un `at` distinct au PREMIER via le fichier (situation réelle :
    // deux lots à des minutes d'écart).
    const histFile = path.join(tmpHome, "data", "history.json");
    const AT_OLD = 1_234_567_890_123;
    const patched = JSON.parse(fs.readFileSync(histFile, "utf-8"));
    patched.downloads[0].at = AT_OLD;
    fs.writeFileSync(histFile, JSON.stringify(patched, null, 2));
    // le scénario du bug : un lot termine PENDANT la consultation → unshift
    personal.recordDownload({
      title: "Nouveau", season: "S1", lang: "VF", quality: "480P", episodes: 1,
      chatId: 42, eps: [], failedEps: [],
    } as never);
    // l'indice 0 désigne désormais « Nouveau »… mais l'IDENTIFIANT ne bouge pas :
    const found = personal.findDownloadByAt(42, AT_OLD);
    expect(found?.title).toBe("Ancien");
    // (avant le fix, l'indice 0 pointait « Ancien » puis glissait vers « Nouveau »)
    expect(personal.listDownloadHistory(42)[0].title).toBe("Nouveau");
  });

  it("recherches/vues : findSearchByAt/findViewByAt + suppression par at", () => {
    personal.clearHistory("all");
    const atSearch = Date.now();
    // recherche + vue avec at distincts (recordSearch/recordView posent Date.now())
    personal.recordSearch("frieren");
    personal.recordView({ chatId: 42, title: "Frieren", url: "https://x/frieren" });
    const searches = personal.listHistory().searches;
    const views = personal.listHistory().views;
    expect(personal.findSearchByAt(searches[0].at)?.q).toBe("frieren");
    expect(personal.findViewByAt(views[0].at)?.title).toBe("Frieren");
    expect(personal.deleteHistoryByAt("search", searches[0].at)).toBe(true);
    expect(personal.deleteHistoryByAt("search", searches[0].at)).toBe(false); // déjà supprimée
    expect(personal.findSearchByAt(atSearch + 999)).toBeUndefined(); // at inconnu : rien
  });
});

// ─── P2.G — NV_UPDATE_BRANCH persisté ───────────────────────────────────────

describe("P2.G · NV_UPDATE_BRANCH : persisté et lu", () => {
  it("la clé fait partie de la liste blanche (persistance par le dashboard)", () => {
    expect(envmod.NV_ENV_KEYS).toContain("NV_UPDATE_BRANCH");
  });

  it("roundtrip : écrit → relit ; absent → vide (défaut = branche courante)", () => {
    const file = path.join(tmpHome, ".env");
    envmod.writeNvEnvFile({ NV_UPDATE_BRANCH: "release/9.x", NV_PORT: "3002" });
    const raw = envmod.parseNvEnvRaw(fs.readFileSync(file, "utf-8"));
    expect(raw.NV_UPDATE_BRANCH).toBe("release/9.x");
    expect(envmod.readNvEnv().updateBranch).toBe("release/9.x");
    envmod.writeNvEnvFile({ NV_PORT: "3002" });
    expect(envmod.readNvEnv().updateBranch).toBe("");
  });
});

// ─── P3 — ui.ts / store.ts (fonctions pures jamais testées) ─────────────────

describe("P3 · ui.ts (design system — pur)", () => {
  it("esc échappe HTML, cut tronque avec ellipse, bar progresse, epTag padde", () => {
    expect(ui.esc("<b>&\"'")).toBe("&lt;b&gt;&amp;\"'");
    expect(ui.cut("abcdefghij", 5)).toBe("abcd…");
    expect(ui.bar(0)).toContain("▱");
    expect(ui.bar(100)).not.toContain("▱");
    expect(ui.bar(50, 10)).toMatch(/▰{5}▱{5}/);
    expect(ui.epTag(7)).toBe("E07");
    expect(ui.epTag(106)).toBe("E106");
  });
});

describe("P3 · store.ts (paramètres persistés — défensif)", () => {
  it("fichier absent → défauts de l'appelant ; roundtrip complet ; corrompu → défauts", () => {
    expect(store.loadSettings({ defaultLang: "VOSTFR", notify: false })).toEqual({ defaultLang: "VOSTFR", notify: false });
    store.saveSettings({ defaultLang: "VF", notify: true });
    expect(store.loadSettings({ defaultLang: "VOSTFR", notify: false })).toEqual({ defaultLang: "VF", notify: true });
    fs.writeFileSync(store.settingsFile(), "{corrompu", "utf-8");
    expect(store.loadSettings({ defaultLang: "VOSTFR", notify: true })).toEqual({ defaultLang: "VOSTFR", notify: true });
  });
});

// ─── 9.52 — NV_WATCH_INTERVAL_MIN + NV_WATCH_TZ ─────────────────────────────

describe("9.52 · watchTickMs (cadence bornée, source protégée)", () => {
  it("défaut 30 min ; bornes dures [5, 120] ; absurdités → défaut", () => {
    expect(watchlistMod.watchTickMs(0)).toBe(30 * 60_000);
    expect(watchlistMod.watchTickMs(NaN)).toBe(30 * 60_000);
    expect(watchlistMod.watchTickMs(-10)).toBe(30 * 60_000);
    expect(watchlistMod.watchTickMs(1)).toBe(5 * 60_000); // plancher
    expect(watchlistMod.watchTickMs(1000)).toBe(120 * 60_000); // plafond
    expect(watchlistMod.watchTickMs(15)).toBe(15 * 60_000);
    expect(watchlistMod.watchTickMs(45)).toBe(45 * 60_000);
  });
});

describe("9.52 · watchStamp (fuseau IANA, repli sûr)", () => {
  const TS = Date.UTC(2026, 5, 15, 10, 30); // 15/06 10:30 UTC

  it("UTC et Africa/Douala diffèrent d'une heure (fuseau APPLIQUÉ)", () => {
    const utc = ui.watchStamp(TS, "UTC");
    const douala = ui.watchStamp(TS, "Africa/Douala");
    expect(utc).toContain("10:30");
    expect(douala).toContain("11:30"); // WAT = UTC+1
  });

  it("fuseau VIDE = heure du serveur (comportement d'avant)", () => {
    expect(ui.watchStamp(TS, "")).toBe(ui.watchStamp(TS, undefined));
  });

  it("fuseau INCONNU : pas d'exception, repli heure serveur", () => {
    expect(() => ui.watchStamp(TS, "Pas/Un_Fuseau")).not.toThrow();
    expect(ui.watchStamp(TS, "Pas/Un_Fuseau")).toBe(ui.watchStamp(TS, ""));
  });

  it("format jj/mm HH:mm (lisible en notification)", () => {
    expect(ui.watchStamp(TS, "UTC")).toMatch(/^\d{2}\/\d{2} \d{2}:\d{2}$/);
    expect(ui.watchStamp(TS, "UTC")).toContain("15/06");
  });
});

describe("9.52 · env : NV_WATCH_INTERVAL_MIN et NV_WATCH_TZ persistés", () => {
  it("clés dans la liste blanche (dashboard + CLI) et roundtrip complet", () => {
    expect(envmod.NV_ENV_KEYS).toContain("NV_WATCH_INTERVAL_MIN");
    expect(envmod.NV_ENV_KEYS).toContain("NV_WATCH_TZ");
    envmod.writeNvEnvFile({ NV_WATCH_INTERVAL_MIN: "15", NV_WATCH_TZ: "Africa/Douala", NV_PORT: "3002" });
    const env = envmod.readNvEnv();
    expect(env.watchIntervalMin).toBe(15);
    expect(env.watchTz).toBe("Africa/Douala");
    envmod.writeNvEnvFile({ NV_PORT: "3002" });
    expect(envmod.readNvEnv().watchIntervalMin).toBe(0); // absent = défaut
    expect(envmod.readNvEnv().watchTz).toBe("");
  });

  it("valeur non numérique → 0 (défaut), jamais de NaN dans la config", () => {
    envmod.writeNvEnvFile({ NV_WATCH_INTERVAL_MIN: "abc", NV_PORT: "3002" });
    expect(envmod.readNvEnv().watchIntervalMin).toBe(0);
    expect(watchlistMod.watchTickMs(envmod.readNvEnv().watchIntervalMin)).toBe(30 * 60_000);
  });
});

// ─── 4.x — botserver.ts : le serveur HTTP extrait, TESTABLE ─────────────────

describe("4.x · botserver.ts (serveur interne extrait, deps injectées)", () => {
  let server: http.Server;
  let port: number;
  let manifestId = "";
  const mediaFile = path.join(os.tmpdir(), `nv-audit-media-${Date.now()}.mp4`);

  beforeAll(async () => {
    fs.writeFileSync(mediaFile, Buffer.alloc(8192, 1));
    const manifest = bp.buildBatchManifest({
      jobId: "j-server", chatId: 42, title: "Test", seasonName: "S1", seasonTag: "S01",
      lang: "VF", quality: "480P",
      links: [{ epNum: 1, downloadUrl: "https://x/api/media/download/aaaa1111aaaa1111", filename: "t.mp4", sizeMB: 8, expiresAt: Date.now() + 600_000 }],
      failed: [],
    });
    manifestId = manifest.id;
    server = botserver.startBotServer({
      mediaPort: 0,
      publicUrl: "https://pub.example",
      getTempDownload: (t) =>
        t === "aaaa1111aaaa1111"
          ? { token: t, filename: "t.mp4", filePath: mediaFile, mimeType: "video/mp4", sizeBytes: 8192, downloadCount: 0, expiresAt: Date.now() + 600_000 }
          : null,
      touchTempDownload: () => true,
      getBatchManifest: (id) => (id === manifest.id ? manifest : null),
      recentJobs: () => [],
      listTempRecords: () => [],
      log: () => {},
    });
    await new Promise<void>((resolve) => {
      server.on("listening", () => {
        port = (server.address() as { port: number }).port;
        resolve();
      });
    });
  });

  afterAll(() => {
    server?.close();
    try { fs.unlinkSync(mediaFile); } catch {}
  });

  function get(p: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
    return new Promise((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: p, headers }, (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: raw, headers: res.headers }));
      }).on("error", reject);
    });
  }

  it("santé : /api/health répond 200 (supervisor s'appuie dessus)", async () => {
    const r = await get("/api/health");
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body).app).toBe("nv-bot");
  });

  it("file : /api/downloads répond le format dashboard", async () => {
    const r = await get("/api/downloads");
    expect(r.status).toBe(200);
    const d = JSON.parse(r.body);
    expect(Array.isArray(d.links)).toBe(true);
  });

  it("page de lot : manifeste connu → 200 HTML anti-cache ; inconnu → 404 dédié", async () => {
    // Le manifeste est servi par la dépendance INJECTÉE (pas de persistance).
    expect(manifestId).toMatch(/^[0-9a-f]{32}$/);
    const r = await get(`/b/${manifestId}`);
    expect(r.status).toBe(200);
    expect(r.headers["content-type"]).toContain("text/html");
    expect(r.headers["cache-control"]).toContain("no-store");
    const r404 = await get("/b/00000000000000000000000000000000");
    expect(r404.status).toBe(404);
    expect(r404.body).toContain("Lot introuvable");
  });

  it("média : token vivant → 200 ; Range → 206 partiel ; inconnu → 410", async () => {
    const r = await get("/d/aaaa1111aaaa1111");
    expect(r.status).toBe(200);
    expect(r.headers["accept-ranges"]).toBe("bytes");
    const r206 = await get("/d/aaaa1111aaaa1111", { range: "bytes=0-99" });
    expect(r206.status).toBe(206);
    expect(r206.headers["content-range"]).toBe(`bytes 0-99/8192`);
    const r410 = await get("/d/ffff0000ffff0000");
    expect(r410.status).toBe(410);
  });

  it("chemins inconnus → 404 JSON (surface inchangée)", async () => {
    const r = await get("/autre/chose");
    expect(r.status).toBe(404);
    expect(JSON.parse(r.body).error).toBe("not found");
  });
});
