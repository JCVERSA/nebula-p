import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

/**
 * nv — tests 9.53 (multi-utilisateurs) : rôles, bannissements, purge
 * personnelle/globale par propriétaire, effacement des données personnelles,
 * ENV NV_AUTHORIZED_USERS, compatibilité des anciennes données.
 *
 * Bac à sable TMPDIR privé AVANT l'import du coffre (TEMP_DOWNLOAD_DIR est
 * figée à l'import du module) + NV_HOME isolé pour users.json / .env / data.
 */

const hermeticTmp = fs.mkdtempSync(path.join(os.tmpdir(), "nv-users-"));
process.env.TMPDIR = hermeticTmp;

let home: string;

beforeAll(() => {
  home = fs.mkdtempSync(path.join(process.cwd(), ".test-tmp", "nv-users-home-"));
  process.env.NV_HOME = home;
  fs.mkdirSync(path.join(home, "data"), { recursive: true });
});

afterAll(() => {
  delete process.env.NV_HOME;
  try {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(hermeticTmp, { recursive: true, force: true });
  } catch {}
});

const OWNER = "100000001";
const SUB = "100000002";
const GUEST = "100000003";

describe("9.53 — rôles (access.ts, purs)", () => {
  it("parseAuthorizedIds : virgules ET espaces, invalides ignorés, doublons éliminés", async () => {
    const { parseAuthorizedIds } = await import("../nv/src/access.js");
    expect(parseAuthorizedIds("111, 222 333,,abc,,", OWNER)).toEqual(["111", "222", "333"]);
    expect(parseAuthorizedIds("", OWNER)).toEqual([]);
    expect(parseAuthorizedIds("abc,,@user", OWNER)).toEqual([]);
    expect(parseAuthorizedIds("111,111, 111", OWNER)).toEqual(["111"]);
  });

  it("l'owner présent dans la liste reste OWNER (jamais « sous-admin »)", async () => {
    const { parseAuthorizedIds, isOwnerFrom, isSubAdminFrom, isAdminFrom } = await import("../nv/src/access.js");
    const subs = parseAuthorizedIds(`${OWNER}, ${SUB}`, OWNER);
    expect(subs).toEqual([SUB]); // l'owner est exclu de la liste des sous-admins
    expect(isOwnerFrom(OWNER, OWNER)).toBe(true);
    expect(isSubAdminFrom(OWNER, subs)).toBe(false);
    expect(isAdminFrom(OWNER, OWNER, subs)).toBe(true); // owner = admin
    expect(isSubAdminFrom(SUB, subs)).toBe(true);
    expect(isAdminFrom(SUB, OWNER, subs)).toBe(true); // sous-admin = admin
    expect(isAdminFrom(GUEST, OWNER, subs)).toBe(false); // guest = pas admin
    expect(isOwnerFrom(GUEST, OWNER)).toBe(false);
  });

  it("fail-safe : owner non configuré = personne privilégié", async () => {
    const { isOwnerFrom, isAdminFrom } = await import("../nv/src/access.js");
    expect(isOwnerFrom(123, "")).toBe(false);
    expect(isAdminFrom(123, "", [])).toBe(false);
  });
});

describe("9.53 — bannissements (users.ts)", () => {
  it("bannissement temporaire expire automatiquement ; permanent non", async () => {
    const { banUser, unbanUser, findUserRecord, bannedStatus } = await import("../nv/src/users.js");
    const now = Date.now();
    expect(banUser(777, { kind: "temp", since: now, until: now + 60_000 }, [OWNER])).toEqual({ ok: true });
    expect(bannedStatus(findUserRecord(777), now + 30_000)).not.toBe(false); // pas encore expiré
    expect(bannedStatus(findUserRecord(777), now + 120_000)).toBe(false); // EXPIRÉ → libre
    expect(unbanUser(777, [OWNER])).toEqual({ ok: true });
    expect(banUser(777, { kind: "perm", since: now }, [OWNER])).toEqual({ ok: true });
    expect(bannedStatus(findUserRecord(777), now + 365 * 86400_000)).not.toBe(false); // permanent
  });

  it("le propriétaire ne peut JAMAIS être banni ni altéré", async () => {
    const { banUser, unbanUser } = await import("../nv/src/users.js");
    const res = banUser(Number(OWNER), { kind: "perm", since: Date.now() }, [OWNER]);
    expect(res.ok).toBe(false);
    expect(unbanUser(Number(OWNER), [OWNER]).ok).toBe(false);
  });

  it("parseBanDuration : 30m, 1h30, 2h, 7j, perm — et formats refusés", async () => {
    const { parseBanDuration } = await import("../nv/src/users.js");
    const now = 1_000_000;
    expect(parseBanDuration("30m", now)).toEqual({ kind: "temp", until: now + 30 * 60_000 });
    expect(parseBanDuration("1h30", now)).toEqual({ kind: "temp", until: now + 90 * 60_000 });
    expect(parseBanDuration("2h", now)).toEqual({ kind: "temp", until: now + 120 * 60_000 });
    expect(parseBanDuration("7j", now)).toEqual({ kind: "temp", until: now + 7 * 24 * 60 * 60_000 });
    expect(parseBanDuration("perm", now)).toEqual({ kind: "perm" });
    expect(parseBanDuration("permanent", now)).toEqual({ kind: "perm" });
    expect(parseBanDuration("abc", now)).toBeNull();
    expect(parseBanDuration("", now)).toBeNull();
    expect(parseBanDuration("0m", now)).toBeNull();
  });

  it("touchUser : identité observée + statistiques de fait ; rôle résolu à chaud", async () => {
    const { touchUser, bumpUserStats, findUserRecord, roleOf } = await import("../nv/src/users.js");
    touchUser({ id: Number(GUEST), first_name: "Alice", username: "alice" });
    bumpUserStats(Number(GUEST), { searches: 2, downloads: 1, episodes: 12 });
    const rec = findUserRecord(Number(GUEST))!;
    expect(rec.firstName).toBe("Alice");
    expect(rec.username).toBe("alice");
    expect(rec.searches).toBe(2);
    expect(rec.downloads).toBe(1);
    expect(rec.episodes).toBe(12);
    expect(roleOf(Number(GUEST), OWNER, [SUB])).toBe("guest");
    expect(roleOf(Number(SUB), OWNER, [SUB])).toBe("subadmin");
    expect(roleOf(Number(OWNER), OWNER, [SUB])).toBe("owner");
  });
});

describe("9.53 — purge personnelle / globale (attribution propriétaire)", () => {
  it("registerTempDownload porte ownerTgId ; /purge ne supprime QUE les fichiers du demandeur", async () => {
    const mgr = await import("../src/bot/tempDownloadManager.js");
    const { nvPurgeOwnedBy, nvPurgeAll } = await import("../nv/src/delivery.js");
    const dir = mgr.getTempDownloadDir();
    fs.mkdirSync(dir, { recursive: true });
    const mk = (n: string) => {
      const p = path.join(dir, `src-${n}.mp4`);
      fs.writeFileSync(p, Buffer.alloc(4096, 1));
      return p;
    };
    const mine = mgr.registerTempDownload(mk("mine"), "Mine_S01E01.mp4", { ownerTgId: 111 });
    const other = mgr.registerTempDownload(mk("other"), "Other_S01E01.mp4", { ownerTgId: 222 });
    const unknown = mgr.registerTempDownload(mk("legacy"), "Legacy_S01E01.mp4"); // pré-9.53

    const report = nvPurgeOwnedBy(111);
    expect(report.deletedCount).toBe(1);
    expect(fs.existsSync(mine.filePath)).toBe(false);
    expect(fs.existsSync(other.filePath)).toBe(true); // fichiers d'un AUTRE : intacts
    expect(fs.existsSync(unknown.filePath)).toBe(true); // sans propriétaire : intacts (purge globale seulement)
    expect(report.othersCount).toBe(1);
    expect(report.unknownCount).toBe(1);

    // purge globale : tout disparaît (y compris les sans-propriétaire)
    const all = nvPurgeAll();
    expect(all.deletedCount).toBeGreaterThanOrEqual(2);
    expect(fs.existsSync(other.filePath)).toBe(false);
    expect(fs.existsSync(unknown.filePath)).toBe(false);
  });

  it("les jobs EN COURS sont épargnés par les deux purges", async () => {
    const mgr = await import("../src/bot/tempDownloadManager.js");
    const { createBatchJob, updateJobStatus } = await import("../src/bot/batchDownloadManager.js");
    const { nvPurgeOwnedBy, nvPurgeAll } = await import("../nv/src/delivery.js");
    const dir = mgr.getTempDownloadDir();
    fs.mkdirSync(dir, { recursive: true });
    const src = path.join(dir, "active-src.mp4");
    fs.writeFileSync(src, Buffer.alloc(2048, 1));
    const job = createBatchJob({ animeTitle: "T", season: "S1", resolution: "480P", language: "VOSTFR", totalEpisodes: 1, episodeNumbers: [1] });
    updateJobStatus(job.id, "downloading", "test");
    const rec = mgr.registerTempDownload(src, "Active_E01.mp4", { ownerTgId: 333, jobId: job.id });
    const personal = nvPurgeOwnedBy(333);
    expect(personal.deletedCount).toBe(0);
    expect(personal.activeSkipped).toBe(1);
    expect(fs.existsSync(rec.filePath)).toBe(true);
    const global = nvPurgeAll();
    expect(global.deletedCount).toBe(0);
    expect(global.activeSkipped).toBe(1);
    expect(fs.existsSync(rec.filePath)).toBe(true);
    updateJobStatus(job.id, "completed", "test");
    const after = nvPurgeOwnedBy(333);
    expect(after.deletedCount).toBe(1); // job fini → purgeable
    expect(fs.existsSync(rec.filePath)).toBe(false);
  });
});

describe("9.53 — ENV NV_AUTHORIZED_USERS", () => {
  it("chargée par readNvEnv ; writeNvEnvFile la CONSERVE (jamais effacée à la sauvegarde)", async () => {
    const envmod = await import("../nv/src/env.js");
    const envFile = path.join(home, ".env");
    fs.writeFileSync(envFile, `NV_TELEGRAM_TOKEN=1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\nNV_OWNER_ID=${OWNER}\nNV_AUTHORIZED_USERS=${SUB}, 999\nNV_TOKEN=secret\n`, { mode: 0o600 });
    const env = envmod.readNvEnv();
    expect(env.authorizedUsers).toBe(`${SUB}, 999`);
    expect(env.ownerId).toBe(OWNER);
    // sauvegarde complète (comme le dashboard) → la clé doit survivre
    const raw = envmod.readNvEnvFile();
    raw.NV_AUTHORIZED_USERS = `${SUB},888`;
    envmod.writeNvEnvFile(raw);
    const after = envmod.readNvEnvFile();
    expect(after.NV_AUTHORIZED_USERS).toBe(`${SUB},888`);
    expect(after.NV_OWNER_ID).toBe(OWNER);
    // liste blanche : la clé est acceptée par l'éditeur
    expect(envmod.NV_ENV_KEYS).toContain("NV_AUTHORIZED_USERS");
    // pas un secret : jamais masquée côté dashboard
    const masked = envmod.maskNvEnvForDashboard(after);
    expect(masked.NV_AUTHORIZED_USERS.secret).toBe(false);
    expect(masked.NV_AUTHORIZED_USERS.value).toBe(`${SUB},888`);
  });
});

describe("9.53 — données personnelles (wipe) et compat anciennes données", () => {
  it("wipeUserPersonalData : supprime UNIQUEMENT les données du compte, épargne bannissement et fichiers", async () => {
    const users = await import("../nv/src/users.js");
    const personal = await import("../nv/src/personal.js");
    const watch = await import("../nv/src/watchlist.js");
    const target = 555_000;
    // données du compte cible
    personal.addFavorite({ chatId: target, title: "A", url: "https://a.example/1" });
    personal.recordView({ chatId: target, title: "A", url: "https://a.example/1" });
    personal.recordSearch("a", target);
    personal.recordDownload({ title: "A", season: "S1", lang: "VOSTFR", quality: "480P", episodes: 2, chatId: target, at: Date.now() });
    // données d'un AUTRE utilisateur + entrées LEGACY (sans chatId)
    personal.addFavorite({ chatId: 777_000, title: "B", url: "https://b.example/1" });
    personal.recordView({ chatId: 777_000, title: "B", url: "https://b.example/2" });
    personal.recordSearch("legacy"); // sans chatId (ancien format)
    // Vue LEGACY (sans chatId — pré-9.53) : injectée au format historique.
    const histFile = path.join(home, "data", "history.json");
    const rawHist = JSON.parse(fs.readFileSync(histFile, "utf8"));
    rawHist.views.push({ title: "Legacy", url: "https://c.example/1", at: 12345 });
    fs.writeFileSync(histFile, JSON.stringify(rawHist));
    watch.addWatch(watch.listWatch(), { chatId: target, title: "A", url: "https://a.example/1", lang: "VOSTFR", notify: true });
    watch.addWatch(watch.listWatch(), { chatId: 777_000, title: "B", url: "https://b.example/1", lang: "VF", notify: true });
    // bannissement ACTIF : conservé par le wipe
    users.banUser(target, { kind: "temp", since: Date.now(), until: Date.now() + 3_600_000 }, [OWNER]);

    const report = users.wipeUserPersonalData(target, [OWNER], {
      removeFavoritesOf: personal.removeFavoritesOf,
      removeWatchOf: watch.removeWatchOf,
      wipeHistoryOf: personal.wipeHistoryOf,
    });
    expect(report.favorites).toBe(1);
    expect(report.watchlist).toBe(1);
    expect(report.historyViews).toBe(1);
    expect(report.historySearches).toBe(1);
    expect(report.historyDownloads).toBe(1);
    expect(report.userRecord).toBe("kept-banned"); // le ban actif survit
    expect(report.banStillActive).toBe(true);
    // les données de l'autre utilisateur + legacy : INTACTES
    expect(personal.countFavoritesOf(777_000)).toBe(1);
    expect(personal.viewsOf(777_000).map((v) => v.title)).toEqual(["B", "Legacy"]); // legacy visible (owner historique) mais INTACT
    expect(watch.countWatchOf(777_000)).toBe(1);
    const hist = personal.listHistory();
    expect(hist.searches.some((s) => s.q === "legacy")).toBe(true);
    expect(hist.views.some((v) => v.title === "Legacy")).toBe(true); // legacy intact
  });

  it("les entrées LEGACY (sans chatId) restent lisibles — back-compat complète", async () => {
    const personal = await import("../nv/src/personal.js");
    // Vues/recherches anciennes visibles pour l'owner historique (comme
    // listDownloadHistory le fait depuis 9.50).
    expect(personal.viewsOf(Number(OWNER)).some((v) => v.title === "Legacy")).toBe(true);
    expect(personal.searchesOf(Number(OWNER)).some((s) => s.q === "legacy")).toBe(true);
    expect(personal.listDownloadHistory(Number(OWNER)).length).toBeGreaterThanOrEqual(0);
  });

  it("effacer les données ne supprime AUCUN fichier temporaire (distinct de /purge)", async () => {
    const mgr = await import("../src/bot/tempDownloadManager.js");
    const users = await import("../nv/src/users.js");
    const dir = mgr.getTempDownloadDir();
    fs.mkdirSync(dir, { recursive: true });
    const src = path.join(dir, "wipe-src.mp4");
    fs.writeFileSync(src, Buffer.alloc(1024, 1));
    const rec = mgr.registerTempDownload(src, "Keep_E01.mp4", { ownerTgId: 555_000 });
    const report = users.wipeUserPersonalData(555_000, [OWNER], {
      removeFavoritesOf: () => 0,
      removeWatchOf: () => 0,
      wipeHistoryOf: () => ({ views: 0, searches: 0, downloads: 0 }),
    });
    expect(report.userRecord === "removed" || report.userRecord === "kept-banned").toBe(true);
    expect(fs.existsSync(rec.filePath)).toBe(true); // fichier temporaire INTACT
  });
});

describe("9.53 — câblage des permissions dans bot.ts (pins structurels)", () => {
  const botSrc = fs.readFileSync(path.join(process.cwd(), "nv/src/bot.ts"), "utf8");
  const deliverySrc = fs.readFileSync(path.join(process.cwd(), "nv/src/delivery.ts"), "utf8");

  it("le bannissement est vérifié AVANT tout traitement : messages, callbacks, inline", () => {
    // dispatchUpdate : porte unique (messages + callbacks)
    const dispatch = botSrc.indexOf("function dispatchUpdate");
    const banGate = botSrc.indexOf("isUserBanned(fromId, Date.now())", dispatch);
    const callbackGate = botSrc.indexOf("handleCallback(chatId, cb.message?.message_id ?? 0, data, cb.id, fromId)", dispatch);
    const messageGate = botSrc.indexOf("handleMessage(chatId, update.message!.text!, fromId)", dispatch);
    expect(dispatch).toBeGreaterThan(-1);
    expect(banGate).toBeGreaterThan(dispatch);
    expect(banGate).toBeLessThan(callbackGate); // refus AVANT le callback
    expect(banGate).toBeLessThan(messageGate); // refus AVANT le message
    // inline : réponse vide pour un banni
    const inline = botSrc.indexOf("async function handleInlineQuery");
    expect(botSrc.indexOf("isUserBanned(fromId, Date.now())", inline)).toBeGreaterThan(inline);
  });

  it("purge globale : OWNER uniquement, commande ET callback (double barrière serveur)", () => {
    expect(botSrc).toContain('if (role !== "owner") {');
    expect(botSrc).toContain('case "purgeall":');
    expect(botSrc).toContain('case "purgeall!":');
    // chaque case purgeall* est gardé par isOwner AVANT l'action
    const paIdx = botSrc.indexOf('case "purgeall":');
    expect(botSrc.indexOf("if (!isOwner(fromId))", paIdx)).toBeGreaterThan(paIdx);
    const paGoIdx = botSrc.indexOf('case "purgeall!":');
    expect(botSrc.indexOf("if (!isOwner(fromId))", paGoIdx)).toBeGreaterThan(paGoIdx);
    expect(botSrc).toContain("runPurgeAll");
  });

  it("modération réservée au owner : /ban, /unban, /subadmin refusent les non-owner", () => {
    for (const cmd of ['/ban', '/unban', "/subadmin"]) {
      const idx = botSrc.indexOf(`cmd === "${cmd}"`);
      expect(idx).toBeGreaterThan(-1);
      expect(botSrc.indexOf('role !== "owner"', idx)).toBeGreaterThan(idx);
    }
  });

  it("réglages globaux (setlang/notify) : admins uniquement côté serveur", () => {
    const setlang = botSrc.indexOf('case "setlang":');
    expect(botSrc.indexOf("if (!isAdmin(fromId))", setlang)).toBeGreaterThan(setlang);
    const notify = botSrc.indexOf('case "notify":');
    expect(botSrc.indexOf("if (!isAdmin(fromId))", notify)).toBeGreaterThan(notify);
  });

  it("chaque fichier livré est attribué à son propriétaire (from.id)", () => {
    // le lot porte le demandeur…
    expect(botSrc).toContain("{ ...params, ownerTgId: fromId }");
    // …et le moteur l'inscrit sur CHAQUE enregistrement du coffre.
    expect(deliverySrc).toContain("ownerTgId: params.ownerTgId");
    expect((deliverySrc.match(/ownerTgId: params\.ownerTgId/g) || []).length).toBe(3);
  });

  it("les purges sont filtrées par propriétaire et protègent les lots en cours", () => {
    expect(deliverySrc).toContain("export function nvPurgeOwnedBy");
    expect(deliverySrc).toContain("export function nvPurgeAll");
    expect(deliverySrc).toContain("r.ownerTgId === Math.floor(Number(ownerTgId))");
    expect(deliverySrc).toContain('j.status === "downloading" || j.status === "packaging"');
  });

  it("l'effacement des données personnelles est DISTINCT des fichiers temporaires", () => {
    const usersSrc = fs.readFileSync(path.join(process.cwd(), "nv/src/users.ts"), "utf8");
    expect(usersSrc).toContain("export function wipeUserPersonalData");
    expect(usersSrc.includes("purgeTempRecords")).toBe(false); // jamais de purge de fichiers ici
  });
});

describe("9.53 — codec : scopes purgeall et navigation admin", () => {
  it("aller-retour purgeall / purgeall! (aucune collision)", async () => {
    const { encodeCb, decodeCb } = await import("../nv/src/cb.js");
    expect(encodeCb({ scope: "purgeall" })).toBe("pa");
    expect(decodeCb("pa")).toEqual({ scope: "purgeall" });
    expect(encodeCb({ scope: "purgeall!" })).toBe("PA");
    expect(decodeCb("PA")).toEqual({ scope: "purgeall!" });
    expect(decodeCb("p")).toEqual({ scope: "purge" });
    expect(decodeCb("P")).toEqual({ scope: "purge!" });
  });

  it("scopes admin userlist/userstats/userpage + scopes existants intacts", async () => {
    const { encodeCb, decodeCb } = await import("../nv/src/cb.js");
    expect(decodeCb(encodeCb({ scope: "userlist" }))).toEqual({ scope: "userlist" });
    expect(decodeCb(encodeCb({ scope: "userstats" }))).toEqual({ scope: "userstats" });
    expect(decodeCb(encodeCb({ scope: "userpage", page: 3 }))).toEqual({ scope: "userpage", page: 3 });
    expect(decodeCb(encodeCb({ scope: "dl", quality: "480P" }))).toEqual({ scope: "dl", quality: "480P" });
  });
});
