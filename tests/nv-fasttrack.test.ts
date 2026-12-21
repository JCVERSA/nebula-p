import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import path from "path";
import { parseDirectRequest } from "../nv/src/directdl.js";
import { clearHistory, listDownloadHistory, recordDownload } from "../nv/src/personal.js";
import {
  batchPageNotFoundHtml,
  buildBatchManifest,
  getBatchManifest,
  listBatchManifests,
  pruneBatchManifests,
  renderBatchPage,
  saveBatchManifest,
  shouldSendBatchPage,
  tokenOf,
  type BatchManifest,
} from "../nv/src/batchpages.js";
import { encodeCb, decodeCb } from "../nv/src/cb.js";

/**
 * 9.50 (Fast Track) — tests focalisés des trois nouvelles briques :
 *
 *   A. Direct Download   : parseur STRICT (formats, casse, refus des
 *                          messages anodins, langue/qualité optionnelles) ;
 *   B. Historique        : références d'épisodes (tokens), scopage
 *                          propriétaire, entrées anciennes sans liens ;
 *   C. Page de lot       : manifeste (création, persistance, purge),
 *                          rendu HTML (XSS, états expiré/échoué, URLs
 *                          dl/inline), proxy superviseur (route /b/).
 *
 * Aucun Telegram, aucun réseau : les dépendances sont injectées.
 */

let tmpDir: string;

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(process.cwd(), ".test-tmp", "nv-ft-"));
  process.env.NV_HOME = tmpDir; // isole .env et data/ (comme les autres tests nv)
});

afterAll(() => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {}
});

// ─── A. Parseur de demande directe ───────────────────────────────────────────

describe("A · parseDirectRequest (demande directe)", () => {
  it("reconnaît les formats courants (saison+épisode+qualité)", () => {
    const r = parseDirectRequest("Black Clover S1 EP106 480p");
    expect(r).toEqual({ title: "Black Clover", season: 1, episode: 106, quality: "480P", lang: undefined });
  });

  it("reconnaît « season 1 episode 106 » en toutes lettres", () => {
    const r = parseDirectRequest("Black Clover season 1 episode 106 480p");
    expect(r?.season).toBe(1);
    expect(r?.episode).toBe(106);
    expect(r?.quality).toBe("480P");
    expect(r?.title).toBe("Black Clover");
  });

  it("reconnaît S1E106 collé et la casse/majuscules indifférentes", () => {
    expect(parseDirectRequest("Black Clover S1E106 480p")).toMatchObject({ season: 1, episode: 106, quality: "480P" });
    expect(parseDirectRequest("black clover  s1  ep106")).toMatchObject({ season: 1, episode: 106 });
  });

  it("9.63f : reconnaît le jeton léger — « 720pl » et « 720p légère » → 720PL", () => {
    expect(parseDirectRequest("Konosuba S3 E5 720pl")).toMatchObject({ season: 3, episode: 5, quality: "720PL" });
    expect(parseDirectRequest("Konosuba S3 E5 720p légère")).toMatchObject({ season: 3, episode: 5, quality: "720PL" });
    expect(parseDirectRequest("Konosuba S3 E5 720p legere")).toMatchObject({ season: 3, episode: 5, quality: "720PL" });
    // le mot « légère » ne pollue pas le titre
    expect(parseDirectRequest("Konosuba S3 E5 720p légère")?.title).toBe("Konosuba");
    // 720p normal reste 720P ; le L n'existe que pour 720
    expect(parseDirectRequest("Konosuba S3 E5 720p")).toMatchObject({ quality: "720P" });
    expect(parseDirectRequest("Konosuba S3 E5 1080pl")).toMatchObject({ quality: "1080P" });
  });

  it("reconnaît l'épisode seul, la langue VF/VOSTFR et la qualité 1080p", () => {
    expect(parseDirectRequest("Black Clover episode 106")).toEqual({
      title: "Black Clover",
      season: undefined,
      episode: 106,
      quality: undefined,
      lang: undefined,
    });
    const vf = parseDirectRequest("Black Clover S1 EP106 VF 720p");
    expect(vf).toMatchObject({ lang: "VF", quality: "720P" });
    const vost = parseDirectRequest("Black Clover S1 EP106 VOSTFR 1080p");
    expect(vost).toMatchObject({ lang: "VOSTFR", quality: "1080P" });
  });

  it("reconnaît « 1x106 » et « saison 2 épisode 5 » (accents compris)", () => {
    expect(parseDirectRequest("Naruto 1x106")).toMatchObject({ season: 1, episode: 106, title: "Naruto" });
    expect(parseDirectRequest("Frieren saison 2 épisode 5")).toMatchObject({ season: 2, episode: 5 });
  });

  it("NE déclenche PAS sur un message anodin (strictesse)", () => {
    expect(parseDirectRequest("naruto")).toBeNull();
    expect(parseDirectRequest("salut ça va ?")).toBeNull();
    expect(parseDirectRequest("1-12")).toBeNull(); // plage = conversation grille
    expect(parseDirectRequest("va naruto")).toBeNull(); // recherche normale avec drapeau
    expect(parseDirectRequest("Black Clover")).toBeNull(); // pas de marqueur d'épisode
    expect(parseDirectRequest("/start")).toBeNull(); // commande
    expect(parseDirectRequest("106")).toBeNull(); // chiffre seul : pas un titre
    expect(parseDirectRequest("ok ep 0")).toBeNull(); // épisode invalide
  });

  it("garde le drapeau de catalogue dans le titre (résolu plus loin comme la recherche)", () => {
    // Le parseur ne résout pas la source : « va » reste au titre, retiré par
    // parseLeadingSourceFlag dans le flux — même règle que startSearch.
    const r = parseDirectRequest("va Black Clover S1 EP106 480p");
    expect(r).toMatchObject({ episode: 106, quality: "480P" });
    expect(r?.title.toLowerCase().startsWith("va")).toBe(true);
  });
});

// ─── B. Historique : références d'épisodes + scopage ─────────────────────────

describe("B · Historique — liens individuels", () => {
  it("enregistre et relit les références d'épisodes (tokens) du bon owner", () => {
    clearHistory("all");
    recordDownload({
      title: "Black Clover",
      season: "Saison 1",
      lang: "VOSTFR",
      quality: "480P",
      episodes: 2,
      chatId: 42,
      eps: [
        { ep: 5, token: "aaaa1111bbbb2222cccc3333", filename: "bc-5.mp4", sizeMB: 70, expiresAt: Date.now() + 60_000 },
        { ep: 6, token: "dddd4444eeee5555", filename: "bc-6.mp4", sizeMB: 72, expiresAt: Date.now() + 60_000 },
      ],
      failedEps: [7],
      batchId: "0123456789abcdef0123456789abcdef",
      at: Date.now(),
    });
    const mine = listDownloadHistory(42);
    expect(mine).toHaveLength(1);
    expect(mine[0].eps?.map((e) => e.ep)).toEqual([5, 6]);
    expect(mine[0].batchId).toBe("0123456789abcdef0123456789abcdef");
    expect(mine[0].failedEps).toEqual([7]);
  });

  it("refuse l'accès croisé : un autre chat ne voit pas le lot", () => {
    expect(listDownloadHistory(999)).toHaveLength(0);
  });

  it("les entrées ANCIENNES (sans chatId ni liens) restent visibles et intactes", () => {
    const legacy = { title: "Naruto", season: "Saison 1", lang: "VF", quality: "720P", episodes: 12, at: 1234 };
    recordDownload(legacy as never);
    const seen = listDownloadHistory(42);
    expect(seen.some((e) => e.title === "Naruto" && e.chatId == null && !e.eps)).toBe(true);
    // … et un autre chat les voit aussi (bot privé mono-owner : héritage).
    expect(listDownloadHistory(7).some((e) => e.title === "Naruto")).toBe(true);
  });
});

// ─── C. Pages de lot : manifeste, persistance, rendu ─────────────────────────

describe("C · Pages de lot — manifeste et persistance", () => {
  const links = [
    { epNum: 105, downloadUrl: "https://pub.example/api/media/download/aaaa1111bbbb2222", filename: "a-105.mp4", sizeMB: 70, expiresAt: Date.now() + 600_000 },
    { epNum: 106, downloadUrl: "https://pub.example/api/media/download/cccc3333dddd4444", filename: "a-106.mp4", sizeMB: 72, expiresAt: Date.now() + 600_000 },
  ];

  it("extrait le token d'une downloadUrl (absolue ou relative)", () => {
    expect(tokenOf("https://x.io/api/media/download/ab12cd34")).toBe("ab12cd34");
    expect(tokenOf("/api/media/download/ab12cd34")).toBe("ab12cd34");
  });

  it("page seulement pour un lot MULTI-épisodes avec ≥ 1 succès", () => {
    expect(shouldSendBatchPage(1, 1)).toBe(false); // épisode seul → fiche existante
    expect(shouldSendBatchPage(4, 0)).toBe(false); // aucun succès → rien à montrer
    expect(shouldSendBatchPage(4, 2)).toBe(true);
  });

  it("construit le manifeste : id 32 hex, tokens référencés, échecs listés", () => {
    const m = buildBatchManifest({
      jobId: "job-7", chatId: 42, title: "Black Clover", seasonName: "Saison 1",
      seasonTag: "S01", lang: "VOSTFR", quality: "480P", links, failed: [108],
    });
    expect(m.id).toMatch(/^[0-9a-f]{32}$/);
    expect(m.jobId).toBe("job-7");
    expect(m.episodes.map((e) => e.token)).toEqual(["aaaa1111bbbb2222", "cccc3333dddd4444"]);
    expect(m.failed).toEqual([108]);
    expect(m.episodes[0].ep).toBe(105);
  });

  it("sauvegarde et relit le manifeste (redémarrage) — id invalide rejeté", () => {
    const m = buildBatchManifest({
      jobId: "job-8", chatId: 42, title: "T", seasonName: "S", seasonTag: "S01",
      lang: "VF", quality: "480P", links: [links[0]], failed: [],
    });
    saveBatchManifest(m);
    expect(getBatchManifest(m.id)?.id).toBe(m.id);
    expect(getBatchManifest("zzz")).toBeNull(); // id invalide → null (pas d'énumération)
    expect(getBatchManifest(m.id.slice(0, 31))).toBeNull();
  });

  it("scopage propriétaire : les manifestes d'un autre chat sont invisibles", () => {
    expect(listBatchManifests(42).length).toBeGreaterThan(0);
    expect(listBatchManifests(999)).toHaveLength(0);
  });

  it("purge les manifestes morts depuis 24 h, garde ceux qui ont un épisode vivant", () => {
    const dead = buildBatchManifest({
      jobId: "j", chatId: 42, title: "Vieux", seasonName: "S", seasonTag: "S01", lang: "VF", quality: "480P",
      links: [{ epNum: 1, downloadUrl: "https://x/api/media/download/dead0000dead0000", filename: "x.mp4", sizeMB: 1, expiresAt: Date.now() - 25 * 3600_000 }],
      failed: [],
    });
    dead.createdAt = Date.now() - 25 * 3600_000; // vieux ET tout-expiré → purge
    saveBatchManifest(dead);
    const removed = pruneBatchManifests();
    expect(removed).toBe(1);
    expect(getBatchManifest(dead.id)).toBeNull();
    // vivant (expiresAt +10 min) : conservé
    const alive = listBatchManifests(42);
    expect(alive.length).toBeGreaterThan(0);
  });
});

describe("C · Pages de lot — rendu HTML (revalidation, XSS, états)", () => {
  const base = {
    jobId: "job-9", chatId: 42, seasonName: "Saison 1", seasonTag: "S01", lang: "VOSTFR", quality: "480P",
  };

  const manifest = (over: Partial<BatchManifest> = {}) =>
    buildBatchManifest({
      ...base,
      title: 'Black <Clover> "S1"',
      links: [
        { epNum: 105, downloadUrl: "https://x/api/media/download/tok1050000000000", filename: "bc<105>.mp4", sizeMB: 70.4, expiresAt: Date.now() + 600_000 },
        { epNum: 106, downloadUrl: "https://x/api/media/download/tok1060000000000", filename: "bc-106.mp4", sizeMB: 72, expiresAt: Date.now() + 600_000 },
      ],
      failed: [107],
      ...over,
    } as never);

  it("épisode vivant : boutons dl=1 et inline=true — les MÊMES URLs que Telegram", () => {
    const m = manifest();
    const html = renderBatchPage(m, "https://pub.example", {
      resolve: () => ({ filePath: "/tmp/f.mp4" }),
      exists: () => true,
    });
    expect(html).toContain("https://pub.example/api/media/download/tok1050000000000?dl=1");
    expect(html).toContain("https://pub.example/api/media/download/tok1050000000000?inline=true");
    expect(html).toContain("Épisode 105");
    expect(html).not.toContain("Lien expiré");
  });

  it("épisode expiré : état affiché, AUCUN lien fabriqué pour lui", () => {
    const m = manifest();
    const html = renderBatchPage(m, "https://pub.example", {
      resolve: () => null, // coffre vide → expiré
      exists: () => true,
    });
    expect(html).toContain("Lien expiré");
    expect(html).not.toContain("?dl=1");
    expect(html).not.toContain("?inline=true");
    expect(html).toContain("Tous les liens de ce lot sont expirés");
  });

  it("revalide INDIVIDUELLEMENT : un vivant + un expiré cohabitent", () => {
    const m = manifest();
    const html = renderBatchPage(m, "https://pub.example", {
      resolve: (t) => (t === "tok1060000000000" ? { filePath: "/tmp/106.mp4" } : null),
      exists: () => true,
    });
    expect(html).toContain("tok1060000000000?dl=1");
    expect(html).not.toContain("tok1050000000000?dl=1");
    expect(html).toContain("1 lien(s) actif(s)");
  });

  it("échecs du lot : affichés honnêtement, jamais de lien", () => {
    const m = manifest();
    const html = renderBatchPage(m, "https://pub.example", { resolve: () => null, exists: () => false });
    expect(html).toContain("107");
    expect(html).toContain("échec(s) de la source");
  });

  it("XSS : titres et noms de fichiers échappés, aucun <script> ni attribut injecté", () => {
    const m = manifest();
    const html = renderBatchPage(m, "https://pub.example", {
      resolve: () => ({ filePath: "/x" }),
      exists: () => true,
    });
    expect(html).not.toContain("<Clover>"); // le titre brut n'apparaît pas
    expect(html).not.toContain("<script");
    expect(html).not.toContain('bc<105>');
    expect(html).not.toContain("onerror");
    expect(html).toContain("&lt;Clover&gt;"); // échappé
  });

  it("page « introuvable » pour un id inconnu (route publique)", () => {
    expect(batchPageNotFoundHtml()).toContain("Lot introuvable");
  });
});

// ─── Codec callbacks : nouvelles actions historique ─────────────────────────

describe("Codec callbacks — histdl / histdlpage", () => {
  it("roundtrip encode/decode + compacité (≤ 64 octets)", () => {
    const a = encodeCb({ scope: "histdl", index: 3 });
    expect(a).toBe("HD|3");
    expect(decodeCb(a)).toEqual({ scope: "histdl", index: 3 });
    const b = encodeCb({ scope: "histdlpage", index: 3, page: 12 });
    expect(b.length).toBeLessThanOrEqual(64);
    expect(decodeCb(b)).toEqual({ scope: "histdlpage", index: 3, page: 12 });
  });

  it("rejette les payloads corrompus (null, pas d'exception)", () => {
    expect(decodeCb("HD|abc")).toBeNull();
    expect(decodeCb("HD")).toBeNull();
    expect(decodeCb("HP|1")).toBeNull();
    expect(decodeCb("HP|a|b")).toBeNull();
  });
});

// ─── Intégration : les points de câblage existent dans les sources ──────────

describe("Intégration — câblage dans bot.ts et supervisor.ts", () => {
  const botSrc = fs.readFileSync(path.join(process.cwd(), "nv/src/bot.ts"), "utf8");
  const supSrc = fs.readFileSync(path.join(process.cwd(), "nv/src/supervisor.ts"), "utf8");

  it("le parseur direct est branché APRÈS les états d'attente, AVANT la recherche", () => {
    const directHook = botSrc.indexOf("parseDirectRequest(trimmed)");
    const searchHook = botSrc.indexOf("await startSearch(chatId, trimmed.slice(0, 80), fromId);");
    const rangeHook = botSrc.indexOf("if (chat.awaitRange) {");
    expect(directHook).toBeGreaterThan(-1);
    expect(directHook).toBeGreaterThan(rangeHook); // jamais au-dessus des attentes
    expect(directHook).toBeLessThan(searchHook); // avant la recherche normale
  });

  it("le lot crée la page + message final UNE fois, et l'historique porte les tokens", () => {
    expect(botSrc).toContain("shouldSendBatchPage(sel.length, result.links.length)");
    expect(botSrc).toContain("Tous les épisodes sont prêts");
    expect(botSrc).toContain("saveBatchManifest(manifest)");
    expect(botSrc).toContain("tokenOf(l.downloadUrl)");
    expect(botSrc).toContain("batchPageUrl(env.publicUrl, manifest.id)");
  });

  it("la page de lot revalide au rendu (route /b/ du serveur extrait, proxy ÉTROIT du superviseur)", () => {
    // 9.51 : le serveur HTTP du bot vit dans botserver.ts (déps injectées).
    const serverSrc = fs.readFileSync(path.join(process.cwd(), "nv/src/botserver.ts"), "utf8");
    expect(serverSrc).toContain("serveBatchPage(batch[1], res, deps)");
    expect(botSrc).toContain("startBotServer({");
    // 9.60 : + t (vignettes) et p (affiches photo) — images inline publiques.
    expect(supSrc).toContain("(?:d|api\\/media\\/download|b|t|p)");
    // le proxy reste étroit : pas de /batch/, pas de joker
    expect(supSrc).not.toContain("(?:d|api\\/media\\/download|b|batch)");
    expect(supSrc).not.toContain("|*)");
  });

  it("l'historique des liens vérifie la propriété côté serveur", () => {
    // 9.51 (audit B5) : résolution par identifiant STABLE (at), pas par indice.
    expect(botSrc).toContain("findDownloadByAt(chatId, ref.at)");
    expect(botSrc).toContain("n'est pas accessible depuis ce compte");
  });
});
