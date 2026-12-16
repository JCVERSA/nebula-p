import { vi, describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
const repoRootDir = process.cwd();
import path from "path";

/**
 * nv — tests du noyau : callbacks (codec 64 octets, grille, pagination),
 * accès (bot privé), env (parser, masquage, liste blanche), pipeline pur
 * (panneauAnime, sous-chemin frère, page vivante, miroirs par épisode).
 */

let tmpDir: string;

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(process.cwd(), ".test-tmp", "nv-core-"));
  process.env.NV_HOME = tmpDir;
});

afterAll(() => {
  delete process.env.NV_HOME;
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {}
});

describe("nv — callbacks (Telegram, ≤ 64 octets)", () => {
  it("codec : aller-retour complet de chaque scope", async () => {
    const { encodeCb, decodeCb } = await import("../nv/src/cb.js");
    const cases = [
      { scope: "res", index: 7 },
      { scope: "lang", lang: "VF" as const },
      { scope: "sez", index: 3 },
      { scope: "ep", episode: 48 },
      { scope: "pg", page: 12 },
      { scope: "dl", quality: "480P" },
      { scope: "go" as const },
      { scope: "all" as const },
      // 9.62 : panier « fichiers → liens temporaires ».
      { scope: "flgo" as const },
      { scope: "flno" as const },
      { scope: "rng" as const },
      { scope: "clr" as const },
      { scope: "back", to: "grid" as const },
      { scope: "menu" as const },
      { scope: "status" as const },
      { scope: "purge" as const },
      { scope: "purge!" as const },
      { scope: "cancel" as const },
      // 9.26 : clavier permanent, trends/random, paramètres, suivis.
      { scope: "keyboard" as const },
      { scope: "hidekb" as const },
      { scope: "trends" as const },
      { scope: "trendspage", page: 4 },
      { scope: "random" as const },
      { scope: "library" as const },
      { scope: "settings" as const },
      { scope: "setlang", lang: "VOSTFR" as const },
      { scope: "notify" as const },
      { scope: "watch" as const },
      { scope: "unwatch" as const },
      { scope: "watchopen", index: 2 },
      { scope: "watchdel", index: 5 },
      { scope: "watchnotify", index: 1 },
      // 9.32 : favoris, historique, profil, relance.
      { scope: "fav" as const },
      { scope: "unfav" as const },
      { scope: "favmenu" as const },
      { scope: "favpage", page: 2 },
      { scope: "favopen", index: 4 },
      { scope: "favdel", index: 3 },
      { scope: "favset", key: "lang", value: "VF" },
      { scope: "favsearch" as const },
      { scope: "hist", tab: "dl" as const },
      { scope: "histopen", index: 2 },
      { scope: "histsearch", index: 1 },
      { scope: "histdel", index: 5 },
      { scope: "histclear" as const },
      { scope: "histclear!" as const },
      { scope: "profile" as const },
      { scope: "watchmenu" as const },
      { scope: "dlretry" as const },
    ];
    for (const cb of cases) {
      const encoded = encodeCb(cb as any);
      expect(encoded.length).toBeLessThanOrEqual(64);
      expect(decodeCb(encoded)).toEqual(cb);
    }
  });

  it("données malformées → null (jamais de crash sur un callback forgé)", async () => {
    const { decodeCb } = await import("../nv/src/cb.js");
    for (const bad of ["", "zzz", "r|", "r|abc", "l|XX", "d|", "d|x|480P", "b|nowhere", "||||"]) {
      expect(decodeCb(bad), bad).toBeNull();
    }
  });

  it("grille : 48 épisodes → pages de 30, rangées de 5", async () => {
    const { episodeGridRows, pageCountFor, paginationRow } = await import("../nv/src/cb.js");
    expect(pageCountFor(48)).toBe(2);
    const page0 = episodeGridRows(48, 0);
    expect(page0).toHaveLength(6);
    expect(page0[0]).toEqual(["1", "2", "3", "4", "5"]);
    expect(page0[5]).toEqual(["26", "27", "28", "29", "30"]);
    const page1 = episodeGridRows(48, 1);
    expect(page1).toHaveLength(4); // 18 épisodes restants → 4 rangées
    expect(page1[0]).toEqual(["31", "32", "33", "34", "35"]);
    expect(page1[3]).toEqual(["46", "47", "48"]);

    const nav = paginationRow(48, 0);
    expect(nav.map((b) => b.label)).toEqual(["1/2", "⏩"]);
    const navLast = paginationRow(48, 1);
    expect(navLast.map((b) => b.label)).toEqual(["⏪", "2/2"]);
    expect(paginationRow(10, 0)).toEqual([]); // une seule page → pas de nav
  });
});

describe("nv — accès : bot PRIVÉ (un seul id servi)", () => {
  it("owner configuré : lui seul passe", async () => {
    const { isOwnerFrom } = await import("../nv/src/access.js");
    expect(isOwnerFrom(111111, "111111")).toBe(true);
    expect(isOwnerFrom(222222, "111111")).toBe(false);
    expect(isOwnerFrom("111111", "111111")).toBe(true);
    expect(isOwnerFrom(undefined, "111111")).toBe(false);
  });

  it("NON configuré → personne (fail-safe, pas d'ouverte à tous)", async () => {
    const { isOwnerFrom } = await import("../nv/src/access.js");
    expect(isOwnerFrom(111111, "")).toBe(false);
    expect(isOwnerFrom(111111, undefined as any)).toBe(false);
  });
});

describe("nv — env (parser + masquage dashboard)", () => {
  it("parse commentaires, guillemets, espaces", async () => {
    const { parseNvEnvRaw } = await import("../nv/src/env.js");
    const parsed = parseNvEnvRaw(
      ["# commentaire", "NV_OWNER_ID=12345", 'NV_TELEGRAM_TOKEN="abc:def"', "NV_PORT = 3002 ", "INVALIDE"].join("\n"),
    );
    expect(parsed.NV_OWNER_ID).toBe("12345");
    expect(parsed.NV_TELEGRAM_TOKEN).toBe("abc:def");
    expect(parsed.NV_PORT).toBe("3002");
    expect(parsed.INVALIDE).toBeUndefined();
  });

  it("secrets masqués, jamais renvoyés en clair ; écriture 0600", async () => {
    const { maskNvEnvForDashboard, writeNvEnvFile, readNvEnvFile, NV_ENV_KEYS } = await import("../nv/src/env.js");
    writeNvEnvFile({ NV_TOKEN: "secret-panel", NV_OWNER_ID: "42" });
    const onDisk = readNvEnvFile();
    expect(onDisk.NV_TOKEN).toBe("secret-panel");
    const masked = maskNvEnvForDashboard(onDisk);
    expect(masked.NV_TOKEN.value).toBe("••••••••");
    expect(JSON.stringify(masked)).not.toContain("secret-panel");
    // Les clés hors liste blanche ne traversent pas l'écriture.
    expect(Object.keys(onDisk).every((k) => (NV_ENV_KEYS as readonly string[]).includes(k))).toBe(true);
    const mode = fs.statSync(path.join(tmpDir, ".env")).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it("9.44 : NEBULA_DEFAULT_ANIME_SOURCE traverse TOUTE la chaîne nv (menu → .env → moteur)", async () => {
    const { writeNvEnvFile, readNvEnv, NV_ENV_KEYS } = await import("../nv/src/env.js");
    // 1. Liste blanche : la clé est éditable depuis le dashboard.
    expect(NV_ENV_KEYS).toContain("NEBULA_DEFAULT_ANIME_SOURCE");
    // 2. Écriture/lecture : la valeur survit au cycle (normalisée).
    writeNvEnvFile({ NEBULA_DEFAULT_ANIME_SOURCE: "va" });
    expect(readNvEnv().defaultAnimeSource).toBe("va");
    // 3. Vide = pas réglée → le moteur garde as (défaut owner, 9.43).
    writeNvEnvFile({});
    expect(readNvEnv().defaultAnimeSource).toBe("");
    // 4. Propagation au process du bot (même mécanisme que les kill-switch).
    const botSrc = fs.readFileSync(path.join(repoRootDir, "nv", "src", "bot.ts"), "utf-8");
    expect(botSrc).toContain('process.env.NEBULA_DEFAULT_ANIME_SOURCE = env.defaultAnimeSource');
    // 5. Le menu `nv env` (nv.sh) propose la clé, avec validation as|va|jt.
    const shSrc = fs.readFileSync(path.join(repoRootDir, "nv", "nv.sh"), "utf-8");
    expect(shSrc).toContain("NEBULA_DEFAULT_ANIME_SOURCE|");
    expect(shSrc).toContain("NEBULA_DEFAULT_ANIME_SOURCE doit valoir as, va ou jt.");
  });
});

describe("nv — pipeline pur (portages exacts de novobox.ts)", () => {
  it("langue structurelle des sous-chemins sama (le VRAI parseur novobox)", async () => {
    const { samaSubPathLanguage } = await import("../nv/src/pipeline.js");
    expect(samaSubPathLanguage("saison1/vostfr")).toBe("VOSTFR");
    expect(samaSubPathLanguage("saison2/vf")).toBe("VF");
    expect(samaSubPathLanguage("saison1")).toBeNull();
  });

  it("policy de langue novobox : VF demandée → VF sinon VOSTFR + note honnête", async () => {
    const { applyLanguagePolicy } = await import("../nv/src/pipeline.js");
    const seasons = [
      { name: "S1", subPath: "saison1/vostfr", url: "u1", language: "VOSTFR" as const },
      { name: "S2", subPath: "saison2/vostfr", url: "u2", language: "VOSTFR" as const },
    ];
    const vf = applyLanguagePolicy(seasons, "VF", "as");
    expect(vf.status).toBe("ok");
    if (vf.status === "ok") {
      expect(vf.language).toBe("VOSTFR"); // honnête : pas de VF → VOSTFR + header
      expect(vf.header).toBeTruthy();
    }
    const vostfr = applyLanguagePolicy(seasons, "VOSTFR", "as");
    expect(vostfr.status).toBe("ok");
    if (vostfr.status === "ok") expect(vostfr.seasons).toHaveLength(2);
  });

  it("sous-chemin frère (9.23) : vf↔vostfr, et descendant direct", async () => {
    const { samaSiblingLanguageSubPath } = await import("../nv/src/pipeline.js");
    expect(samaSiblingLanguageSubPath("saison1/vostfr", "VF")).toBe("saison1/vf");
    expect(samaSiblingLanguageSubPath("saison1/vf", "VOSTFR")).toBe("saison1/vostfr");
    expect(samaSiblingLanguageSubPath("saison1", "VF")).toBe("saison1/vf");
    expect(samaSiblingLanguageSubPath("saison1/vf", "VF")).toBeNull();
  });

  it("signature d'une page saison vivante (vs 404)", async () => {
    const { samaSeasonPageLooksReal } = await import("../nv/src/pipeline.js");
    expect(samaSeasonPageLooksReal("var epsJeton = 'x'; lien:123")).toBe(true);
    expect(samaSeasonPageLooksReal("panneauAnime(...)")).toBe(true);
    expect(samaSeasonPageLooksReal("Page introuvable")).toBe(false);
    expect(samaSeasonPageLooksReal("")).toBe(false);
  });

  it("miroirs d'un épisode : tiroirs langue (splitMirrorsByLanguage novabox)", async () => {
    const { splitMirrorsByLanguage } = await import("../nv/src/pipeline.js");
    const lists: Record<number, string[]> = { 1: ["u1-1", "u1-2"], 2: ["", "u2-2"] };
    // sama (sans étiquettes) : tout en primary — position = épisode.
    expect(splitMirrorsByLanguage(lists, undefined, 1, "VF")).toEqual({ primary: ["u1-2", "u2-2"], secondary: [] });
    expect(splitMirrorsByLanguage(lists, undefined, 0, "VF")).toEqual({ primary: ["u1-1"], secondary: [] });
  });

  it("P2 — plage d'épisodes : 1-12 / listes / bornes / refus franc", async () => {
    const { parseEpisodeRange } = await import("../nv/src/cb.js");
    expect(parseEpisodeRange("1-12", 33)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
    expect(parseEpisodeRange("1,3,5-8", 33)).toEqual([1, 3, 5, 6, 7, 8]);
    expect(parseEpisodeRange("7", 33)).toEqual([7]);
    expect(parseEpisodeRange("30-40", 33)).toEqual([30, 31, 32, 33]); // bornée au total
    expect(parseEpisodeRange("0", 33)).toEqual([]); // 0 = pas un épisode
    expect(parseEpisodeRange("abc", 33)).toEqual([]); // incompris → vide (refus)
    expect(parseEpisodeRange("1;2 3", 33)).toEqual([1, 2, 3]); // séparateurs tolérés
  });

  it("P2 — grille : épisodes sélectionnés marqués ✅ (batch)", async () => {
    const { episodeGridRows } = await import("../nv/src/cb.js");
    const rows = episodeGridRows(7, 0, new Set([2, 5]));
    expect(rows[0]).toEqual(["1", "✅2", "3", "4", "✅5"]); // 2 et 5 cochés
    expect(rows[1]).toEqual(["6", "7"]);
    expect(episodeGridRows(7, 0, new Set())[0]).toEqual(["1", "2", "3", "4", "5"]); // décoché = nu
  });

  it("P2 — env : NV_DEFAULT_LANG=VF par défaut (owner 13/12)", async () => {
    const { parseNvEnvRaw } = await import("../nv/src/env.js");
    const raw = parseNvEnvRaw("NV_TELEGRAM_TOKEN=1:abc\nNV_DEFAULT_LANG=VOSTFR\n");
    expect(raw.NV_DEFAULT_LANG).toBe("VOSTFR");
  });

  it("P2 — chemins : racine résolue depuis le module (dist/ ou nv/src/), PAS cwd", async () => {
    const { moduleDir, repoRoot } = await import("../nv/src/paths.js");
    // En vitest, ce module vit dans nv/src → la racine est le dépôt, pas cwd/nv.
    expect(moduleDir()).toContain("nv");
    const root = repoRoot();
    expect(root.endsWith("nv")).toBe(false);
    expect(fs.existsSync(path.join(root, "package.json"))).toBe(true);
  });

  it("P2b — splitMirrorsByLanguage : portage exact novobox (tiroirs par langue)", async () => {
    const { splitMirrorsByLanguage } = await import("../nv/src/pipeline.js");
    const episodes = { 1: ["https://h1/ep"], 2: ["https://h2/ep"] };
    // Sans étiquettes (sama) : tout en primary — comportement WhatsApp.
    expect(splitMirrorsByLanguage(episodes, undefined, 0, "VF")).toEqual({
      primary: ["https://h1/ep", "https://h2/ep"],
      secondary: [],
    });
    // Avec étiquettes : VF d'abord si on veut la VF, sinon en secondary.
    const labels = { 2: { host: "h2", language: "VF" } };
    expect(splitMirrorsByLanguage(episodes, labels, 0, "VF")).toEqual({
      primary: ["https://h2/ep"],
      secondary: ["https://h1/ep"],
    });
    expect(splitMirrorsByLanguage(episodes, labels, 0, "VOSTFR")).toEqual({
      primary: ["https://h1/ep"],
      secondary: ["https://h2/ep"],
    });
  });

  it("P3 — « TOUT novabox » (décision owner 13/12) : imports du vrai système, zéro ré-écriture", async () => {
    const botSrc = fs.readFileSync(path.join(repoRootDir, "nv", "src", "bot.ts"), "utf-8");
    const pipelineSrc = fs.readFileSync(path.join(repoRootDir, "nv", "src", "pipeline.ts"), "utf-8");
    const deliverySrc = fs.readFileSync(path.join(repoRootDir, "nv", "src", "delivery.ts"), "utf-8");
    // Le pipeline nv EST novabox (ré-exports du bot WhatsApp, pas une copie).
    expect(pipelineSrc).toContain('from "../../src/bot/commands/novabox.js"');
    // Livraison : les VRAIS modules Nebula (coffre, jobs, gardes, honnêteté).
    expect(deliverySrc).toContain('from "../../src/bot/tempDownloadManager.js"');
    expect(deliverySrc).toContain('from "../../src/bot/batchDownloadManager.js"');
    expect(deliverySrc).toContain('from "../../src/bot/diskClaims.js"');
    expect(deliverySrc).toContain('from "../../src/bot/services/batchRecap.js"');
    expect(deliverySrc).toContain('from "../../src/bot/services/mediaReuseStore.js"');
    expect(deliverySrc).toContain('from "../../src/bot/services/memoryGuard.js"');
    // Wiring novabox + policy de langue (applyLanguagePolicy), pas de maison.
    expect(botSrc).toContain("wireSessionSeasons");
    expect(botSrc).toContain("applyLanguagePolicy");
    // « ça ne crash jamais » : getMe en boucle, erreurs loggées sans mourir.
    expect(botSrc).toContain("connectForever");
    expect(botSrc).toContain("uncaughtException");
    // Liens livrés IMMÉDIATEMENT, épisode par épisode (onEpisode).
    expect(botSrc).toContain("onEpisode");
    expect(deliverySrc).toContain("registerTempDownload");
  });

  it("9.24 — écran qualité : les VRAIES résolutions de la source (retour owner 13/12)", async () => {
    const botSrc = fs.readFileSync(path.join(repoRootDir, "nv", "src", "bot.ts"), "utf-8");
    // La sonde EST celle du flux WhatsApp (union des miroirs), pas une maison.
    expect(botSrc).toContain('from "../../src/bot/services/animeStreamExtractor.js"');
    expect(botSrc).toContain("collectMirrorQualityTracks(mirrorUrls, {");
    expect(botSrc).toContain("refererHint");
    // Un seul flux servi → un seul bouton, étiquette honnête AVANT le dl.
    expect(botSrc).toContain("(seul flux servi)");
    expect(botSrc).toContain("la source ne sert qu'UN flux pour cet épisode");
    // Plusieurs qualités → liste réelle sondée, avec tailles quand connues.
    expect(botSrc).toContain("Qualités réellement servies par la source (sondées)");
    // Sonde muette → repli honnête (pas de fausse liste présentée comme vraie).
    expect(botSrc).toContain("Qualités réelles non lisibles (playlist protégée)");
    // Cache : l'aller-retour épisodes/qualité ne re-sonde pas (10 min).
    expect(botSrc).toContain("qualityScan");
    expect(botSrc).toContain("10 * 60_000");
    // Écran transitoire pendant la sonde (jamais un silence inexpliqué).
    expect(botSrc).toContain("Inspection des flux réels de la source");
  });

  it("9.25 — fiche premium : affiche + écran vivant unique (câblage)", async () => {
    const botSrc = fs.readFileSync(path.join(repoRootDir, "nv", "src", "bot.ts"), "utf-8");
    // L'affiche est chargée en PARALLÈLE de l'analyse (jamais bloquante).
    expect(botSrc).toContain("fetchAnimePoster");
    expect(botSrc).toContain("Promise.all");
    // Fiche photo = écran vivant ; tout le parcours s'édite dans sa légende.
    expect(botSrc).toContain("sendPhotoUrl");
    expect(botSrc).toContain('kind: "photo"');
    expect(botSrc).toContain("editMessageCaption");
    // La recherche n'empile plus : la sonde devient l'écran, édité en résultats.
    expect(botSrc).toContain("Recherche");
    expect(botSrc).toContain("Choisis ton animé");
    // userSearchQuery conservé (le retour « ⬅️ Résultats » re-sauche la vraie requête).
    expect(botSrc).toContain("userSearchQuery: query");
  });

  it("9.25 — parcours premium : grille, qualité, lot (câblage, contrat intact)", async () => {
    const botSrc = fs.readFileSync(path.join(repoRootDir, "nv", "src", "bot.ts"), "utf8");
    // Grille : contrat 30/page · 5×6 TEL QUEL (cb.ts inchangé).
    expect(botSrc).toContain("episodeGridRows(total, safePage, chat.selected)");
    expect(botSrc).toContain("paginationRow(total, safePage)");
    // Compteur de sélection visible en permanence + action principale violette.
    expect(botSrc).toContain("🟣 Lancer ${sel}");
    expect(botSrc).toContain("sélectionné(s)");
    // Écran qualité : pastilles + honnêteté 9.24 conservée.
    expect(botSrc).toContain("qualityDot(label)");
    expect(botSrc).toContain("(seul flux servi)");
    // Lot : carte dédiée, progression ▰▰▰, récap honnête, épisodes en E07.
    expect(botSrc).toContain("Lot de ${sel.length} épisodes");
    expect(botSrc).toContain("${bar(pct)} ${Math.round(pct)} % · ${epTag(epNum)} en cours");
    expect(botSrc).toContain("lot terminé");
    expect(botSrc).toContain("Télécharger ${tag}");
    // L'écran qualité devient confirmation → pas de double lancement.
    expect(botSrc).toContain("startBatch(chatId, chat, cb.quality, messageId, fromId)"); // 9.53 : attribution
    expect(botSrc).toContain("Lot lancé — ${sel.length} épisode(s) en file");
  });

  it("9.26 — clavier permanent + trends/random + suivis (câblage)", async () => {
    const botSrc = fs.readFileSync(path.join(repoRootDir, "nv", "src", "bot.ts"), "utf-8");
    const tgSrc = fs.readFileSync(path.join(repoRootDir, "nv", "src", "tg.ts"), "utf-8");
    const watchSrc = fs.readFileSync(path.join(repoRootDir, "nv", "src", "watchlist.ts"), "utf-8");
    // Clavier de réponse officiel : resize + persistent + masquable.
    expect(tgSrc).toContain("resize_keyboard: true");
    expect(tgSrc).toContain("is_persistent: true");
    expect(tgSrc).toContain("remove_keyboard");
    expect(botSrc).toContain("menuReplyMarkup()");
    expect(botSrc).toContain("hiddenReplyMarkup()");
    // Les 8 boutons du menu, routés dans handleMessage.
    for (const b of ["🔎 Rechercher", "🔥 Trends", "🎲 Random", "📚 Bibliothèque", "🔔 Mes suivis", "📥 Téléchargements", "⚙️ Paramètres", "❔ Aide"]) {
      expect(botSrc).toContain(`case "${b}":`);
    }
    // Paramètres persistants (settings.json) + langue par défaut à chaud.
    expect(botSrc).toContain("loadSettings");
    expect(botSrc).toContain("saveSettings(rtConfig)");
    expect(botSrc).toContain("preferLang ?? rtConfig.defaultLang");
    // Trends : vivier RÉEL (planning), classement ordre de la page, pagination.
    expect(botSrc).toContain("planning anime-sama");
    expect(botSrc).toContain("TRENDS_PER_PAGE");
    expect(botSrc).toContain("trendspage");
    // Random : pioche dans le vivier, évite les dernières pioches.
    expect(botSrc).toContain("lastRandomPicks");
    expect(botSrc).toContain("pickRandom");
    // Suivis : boutons d'état réel (aucun doublon), persistance, notifications.
    expect(botSrc).toContain("🔔 Suivre ·");
    expect(botSrc).toContain("🔕 Suivi ·");
    expect(watchSrc).toContain("watchlist.json"); // persistance nv/data/
    expect(botSrc).toContain("watchlistTick");
    expect(botSrc).toContain("disponible sur la source");
  });

  it("nom de fichier : nettoyé et formaté (le VRAI buildEpisodeFilename novabox)", async () => {
    const { nvEpisodeFilename, buildEpisodeFilename } = await import("../nv/src/pipeline.js");
    expect(nvEpisodeFilename("Tougen Anki", "VF", "480P", 1, 21)).toBe("Tougen_Anki_VF_480P_S01_E21.mp4");
    expect(nvEpisodeFilename("Tougen Anki", "VF", "480P", "S01", 21)).toBe("Tougen_Anki_VF_480P_S01_E21.mp4");
    expect(nvEpisodeFilename('Bad/Name:*?"', "VF", "480P", 1, 3)).not.toMatch(/[/\\:*?"<>]/);
    // Signature novabox inchangée (5 chaînes).
    expect(buildEpisodeFilename("A", "VF", "480P", "S01", "E03")).toBe("A_VF_480P_S01_E03.mp4");
    expect(buildEpisodeFilename("Tougen Anki", "VF", "480P", "S01", "E03")).toBe("Tougen_Anki_VF_480P_S01_E03.mp4");
  });

describe("nv — affiches (poster.ts, pur)", () => {
  it("extractPosterUrl : og:image, img affiche, URLs relatives", async () => {
    const { extractPosterUrl } = await import("../nv/src/poster.js");
    expect(extractPosterUrl('<meta property="og:image" content="https://x/img/a.jpg">', "https://s.to/catalogue/a/")).toBe("https://x/img/a.jpg");
    expect(extractPosterUrl('<meta content="https://x/b.png" property="og:image">', "https://s.to/a/")).toBe("https://x/b.png");
    expect(extractPosterUrl('<img class="affiche" src="/img/c.webp">', "https://s.to/catalogue/a/")).toBe("https://s.to/img/c.webp");
    expect(extractPosterUrl("<html>sans image</html>", "https://s.to/a/")).toBeNull();
    expect(extractPosterUrl('<meta property="og:image" content="javascript:alert(1)">', "https://s.to/a/")).toBeNull();
  });
});

describe("nv — 9.26 : trends, random et suivis (logique pure)", () => {
  it("extractPlanningEntries : homepage « en cours » — affiches, statuts, langues, racines (9.33)", async () => {
    const { extractPlanningEntries } = await import("../nv/src/trends.js");
    // Structure RÉELLE de la homepage (terrain 13/12) : carte = affiche +
    // « Saison N en cours » + <h2> + liens de SAISON vostfr/vf.
    const html =
      '<div><img src="https://anime-sama.tv/img/grandes/firefly-wedding-1280.webp">' +
      "<p>Saison 1 en cours</p><h2>Firefly Wedding</h2>" +
      '<a href="https://anime-sama.tv/catalogue/firefly-wedding/saison1/vostfr/">Visionner en VOSTFR</a></div>' +
      '<div><img src="/img/grandes/overgeared-1280.webp"><p>Saison 1 en cours</p><h2>Overgeared</h2>' +
      '<a href="/catalogue/overgeared/saison1/vostfr/">VOSTFR</a>' +
      '<a href="/catalogue/overgeared/saison1/vf/">VF</a></div>' +
      '<a href="https://exterior.site/catalogue/fake/saison1/vostfr/">fake</a>';
    const out = extractPlanningEntries(html, "https://anime-sama.to/");
    expect(out).toHaveLength(2);
    // RACINE dérivée des liens de saison + origin des LIENS (suit les déménagements).
    expect(out[0]).toMatchObject({
      title: "Firefly Wedding",
      url: "https://anime-sama.tv/catalogue/firefly-wedding/",
      posterUrl: "https://anime-sama.tv/img/grandes/firefly-wedding-1280.webp",
      status: "Saison 1 en cours",
      langs: ["VOSTFR"],
    });
    expect(out[1]).toMatchObject({
      title: "Overgeared",
      url: "https://anime-sama.to/catalogue/overgeared/",
      posterUrl: "https://anime-sama.to/img/grandes/overgeared-1280.webp",
      status: "Saison 1 en cours",
      langs: ["VF", "VOSTFR"],
    });
    expect(extractPlanningEntries("<html>rien</html>", "https://anime-sama.to/")).toEqual([]);
  });

  it("pickRandom : évite les dernières pioches tant que possible", async () => {
    const { pickRandom } = await import("../nv/src/trends.js");
    const pool = [1, 2, 3, 4].map((n) => ({ title: `A${n}`, url: `https://x/${n}` }));
    for (let i = 0; i < 20; i++) {
      const pick = pickRandom(pool, ["https://x/1", "https://x/2"]);
      expect(pick).not.toBeNull();
      expect(pick!.url).toMatch(/^https:\/\/x\/[34]$/);
    }
    expect(pickRandom([], [])).toBeNull();
    // vivier réduit à l'évitement → on pioche quand même (jamais bloqué).
    expect(pickRandom(pool.slice(0, 1), ["https://x/1"])!.url).toBe("https://x/1");
  });

  it("watchlist : ajout dédoublonné, retrait, bascule notifications, persistance", async () => {
    const { addWatch, removeWatch, toggleWatchNotify, watchKey } = await import("../nv/src/watchlist.js");
    const dir = fs.mkdtempSync(path.join(process.cwd(), ".test-tmp", "nv-watch-"));
    process.env.NV_HOME = dir;
    const base = { chatId: 42, title: "Dreamland", url: "https://anime-sama.to/catalogue/dreamland/", lang: "VF" as const, seasonName: "Saison 2", seasonUrl: "https://anime-sama.to/catalogue/dreamland/saison2/vf/", notify: true };
    let entries: any[] = [];
    const r1 = addWatch(entries, base);
    expect(r1.added).toBe(true);
    const r2 = addWatch(r1.entries, base);
    expect(r2.added).toBe(false);
    expect(r2.entries).toHaveLength(1);
    const t = toggleWatchNotify(r2.entries, watchKey(base.url, "VF", "Saison 2"));
    expect(t.on).toBe(false);
    const t2 = toggleWatchNotify(t.entries, watchKey(base.url, "VF", "Saison 2"));
    expect(t2.on).toBe(true);
    const rm = removeWatch(t2.entries, watchKey(base.url, "VF", "Saison 2"));
    expect(rm.removed).toBe(true);
    expect(rm.entries).toHaveLength(0);
    delete process.env.NV_HOME;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("checkWatchUpdates : baseline sans notification, progrès notifié, recul silencieux", async () => {
    const { checkWatchUpdates, applyTotals } = await import("../nv/src/watchlist.js");
    const mk = (lastTotal?: number) => ({
      chatId: 1, key: "k", title: "T", url: "u", lang: "VF" as const,
      seasonName: "Saison 1", seasonUrl: "https://x/saison1/vf/", notify: true, addedAt: 0, lastTotal,
    });
    const parse = async () => ({ 1: new Array(13).fill("m") }); // la page porte 13 épisodes
    // baseline : aucun épisode annoncé au premier passage
    const b = await checkWatchUpdates([mk(undefined)], parse);
    expect(b).toHaveLength(1);
    expect(b[0].newEpisodes).toEqual([]);
    expect(b[0].total).toBe(13);
    // progrès réel : E13 uniquement
    const p = await checkWatchUpdates([mk(12)], parse);
    expect(p[0].newEpisodes).toEqual([13]);
    // recul (page reprise) : recalage SILENCIEUX
    const r = await checkWatchUpdates([mk(20)], parse);
    expect(r[0].newEpisodes).toEqual([]);
    expect(r[0].total).toBe(13);
    // page illisible : rien (ni notification ni perte)
    const broken = await checkWatchUpdates([mk(5)], async () => { throw new Error("net"); });
    expect(broken).toEqual([]);
    // totaux appliqués
    const after = applyTotals([mk(12)], p);
    expect(after[0].lastTotal).toBe(13);
  });
});

describe("nv — 9.27 : mode Inline Telegram (logique pure)", () => {
  it("inlineId : stable par URL, distinct entre animés (caching Telegram)", async () => {
    const { inlineId } = await import("../nv/src/inline.js");
    const a = inlineId("https://anime-sama.to/catalogue/naruto/");
    expect(a).toHaveLength(16);
    expect(inlineId("https://anime-sama.to/catalogue/naruto/")).toBe(a);
    expect(inlineId("https://anime-sama.to/catalogue/dreamland/")).not.toBe(a);
  });

  it("slugOf : racines de catalogue seulement (deep-link fiable)", async () => {
    const { slugOf } = await import("../nv/src/inline.js");
    expect(slugOf("https://anime-sama.to/catalogue/dreamland/")).toBe("dreamland");
    expect(slugOf("https://anime-sama.to/catalogue/One-Piece")).toBe("one-piece");
    expect(slugOf("https://anime-sama.to/catalogue/naruto/saison1/vostfr/")).toBeNull();
    expect(slugOf("https://exemple.fr/autre/chemin")).toBeNull();
    expect(slugOf("pas une url")).toBeNull();
  });

  it("inlinePage : next_offset correct, fin de liste, offsets invalides", async () => {
    const { inlinePage } = await import("../nv/src/inline.js");
    const items = Array.from({ length: 25 }, (_, i) => ({ title: `A${i}`, url: `https://x/${i}` }));
    expect(inlinePage(items, "0")).toEqual({ slice: items.slice(0, 10), nextOffset: "10" });
    expect(inlinePage(items, "10").nextOffset).toBe("20");
    expect(inlinePage(items, "20")).toEqual({ slice: items.slice(20), nextOffset: null });
    expect(inlinePage(items, "abc").slice).toHaveLength(10);
    expect(inlinePage([], "0").nextOffset).toBeNull();
  });

  it("buildInlineResults : fiche Premium Dark, affiche en vignette + grande prévisu, deep-link, HTML échappé", async () => {
    const { buildInlineResults } = await import("../nv/src/inline.js");
    const items = [
      { title: "Dream<land> & Co", url: "https://anime-sama.to/catalogue/dreamland/", subtitle: "VF & VOSTFR", posterUrl: "https://img/poster.jpg" },
      { title: "Autre", url: "https://autre.site/animé/123", posterUrl: null },
    ];
    const out = buildInlineResults(items, "nv_bot");
    expect(out).toHaveLength(2);
    if (out[0].type !== "article") throw new Error("attendu article");
    if (out[1].type !== "article") throw new Error("attendu article");
    const r1 = out[0];
    expect(r1.thumbnail_url).toBe("https://img/poster.jpg"); // 9.57 : champ renommé (Bot API 6.6)
    expect(r1.input_message_content.parse_mode).toBe("HTML");
    expect(r1.input_message_content.message_text).toContain("Dream&lt;land&gt; &amp; Co");
    expect(r1.input_message_content.link_preview_options).toEqual({ url: "https://img/poster.jpg", show_above_text: true });
    expect(r1.reply_markup?.inline_keyboard[0][0].url).toBe("https://t.me/nv_bot?start=dreamland");
    // Pas de slug catalogue → pas de deep-link ; pas d'affiche → prévisu coupée.
    expect(out[1].reply_markup).toBeUndefined();
    expect(out[1].input_message_content!.link_preview_options).toEqual({ is_disabled: true });
    // Confidentialité : aucune donnée personnelle dans le résultat partagé.
    const dump = JSON.stringify(out);
    expect(dump).not.toMatch(/owner|chatId|NV_OWNER/i);
  });
});

describe("nv — 9.27 : câblage du VRAI mode Inline", () => {
  it("answerInlineQuery + inline_query dans allowed_updates + switch_inline + deep-link /start", async () => {
    const tgSrc = fs.readFileSync(path.join(repoRootDir, "nv", "src", "tg.ts"), "utf-8");
    const botSrc = fs.readFileSync(path.join(repoRootDir, "nv", "src", "bot.ts"), "utf-8");
    // La VRAIE API Bot (pas une simulation par boutons).
    expect(tgSrc).toContain("answerInlineQuery");
    expect(tgSrc).toContain('"inline_query"');
    expect(botSrc).toContain("handleInlineQuery");
    expect(botSrc).toContain("api.answerInlineQuery(queryId, [])"); // non-owner → réponse vide
    // Bouton d'accès rapide (switch_inline) sur /start et le menu.
    expect(botSrc).toContain('switch_inline_query: ""');
    expect(botSrc).toContain("Mode Inline");
    // Deep-link : /start <slug> ouvre la fiche, reconstruit l'URL catalogue.
    expect(botSrc).toContain("catalogue/${payload.toLowerCase()}/");
    expect(botSrc).toContain("slugToTitle");
    // Recherche = LE moteur existant (zéro duplication), deadline bornée —
    // 9.37 : marqueur « resolved » (un timeout n'est jamais caché comme vide).
    // 9.42 : l'appel inline porte aussi le drapeau de catalogue.
    expect(botSrc).toContain("searchAnime(inlineRest, inlineSource).then((r) => {");
    expect(botSrc).toContain("resolved = true;");
    expect(botSrc).toContain("7500");
    expect(botSrc).toContain("next_offset");
    // Découverte vide = vivier trends réel (statut + langues + affiches de la page).
    expect(botSrc).toContain("[e.status, (e.langs ?? []).join(\"+\")]");
  });
});

describe("nv — 9.28 : flood Telegram (terrain 13/12 « retry after 11 »)", () => {
  it("parseRetryAfterMs : délai de Telegram respecté, borné, défaut sûr", async () => {
    const { parseRetryAfterMs } = await import("../nv/src/tg.js");
    expect(parseRetryAfterMs("Error: Too Many Requests: retry after 11")).toBe(11_000);
    expect(parseRetryAfterMs("Too Many Requests: retry after 1")).toBe(1_000);
    expect(parseRetryAfterMs("retry after 999")).toBe(20_000); // borné haut
    expect(parseRetryAfterMs("n'importe quoi")).toBe(3_000); // défaut
    expect(parseRetryAfterMs("")).toBe(3_000);
  });

  it("file d'envoi + retry 429 + retry de livraison (câblage)", async () => {
    const tgSrc = fs.readFileSync(path.join(repoRootDir, "nv", "src", "tg.ts"), "utf-8");
    const botSrc = fs.readFileSync(path.join(repoRootDir, "nv", "src", "bot.ts"), "utf-8");
    // Tous les ENVOIS passent par la file sérialisée (espacement).
    expect(tgSrc).toContain("SEND_SPACING_MS");
    expect(tgSrc).toContain("this.enqueue");
    // Flood → respect du Retry-Then annoncé + UN seul nouvel essai.
    expect(tgSrc).toContain("parseRetryAfterMs(e.message)");
    expect(tgSrc).toContain("e.httpStatus === 429");
    // Un lien n'est plus perdu : 2 tentatives espacées côté bot.
    expect(botSrc).toContain("deliverOutcomeOnce");
    expect(botSrc).toContain("tentative ${attempt}/2");
  });
});

describe("nv — 9.29 : @username du bot tapé dans son chat (terrain @Nvjcabot)", () => {
  it("conseil Inline au lieu d'une recherche perdue (câblage)", async () => {
    const botSrc = fs.readFileSync(path.join(repoRootDir, "nv", "src", "bot.ts"), "utf-8");
    // Détection du préfixe @<notre username> → pas de recherche catalogue.
    expect(botSrc).toContain('startsWith(`@${botUsername.toLowerCase()}`)');
    // Le reste du message PRÉ-REMPLIT le bouton switch_inline (zéro frappe perdue).
    expect(botSrc).toContain("switch_inline_query: inlineQuery");
    expect(botSrc).toContain("autres conversations");
  });
});

describe("nv — 9.30 : diagnostic getMe (terrain : 3 boots bloqués sans cause)", () => {
  it("chaque échec getMe porte sa CAUSE (jeton rejeté / flood / HTTP / réseau)", async () => {
    const botSrc = fs.readFileSync(path.join(repoRootDir, "nv", "src", "bot.ts"), "utf-8");
    expect(botSrc).toContain("TelegramError");
    expect(botSrc).toContain("jeton REJETÉ (HTTP ${e.httpStatus})");
    expect(botSrc).toContain("flood Telegram — ${e.message}");
    expect(botSrc).toContain("getMe indisponible : ${reason}");
    // La boucle ne meurt jamais (anti-crash intact).
    expect(botSrc).toContain("while (!stopping)");
  });
});

describe("nv — 9.32 : favoris et historique personnels (pur + persistant)", () => {
  it("favoris : ajout dédoublonné par URL, retrait, filtres réels, pagination", async () => {
    const dir = fs.mkdtempSync(path.join(process.cwd(), ".test-tmp", "nv-perso-"));
    process.env.NV_HOME = dir;
    const { addFavorite, removeFavorite, findFavorite, listFavorites, filterFavorites, favPage, formatFromSeasonName } =
      await import("../nv/src/personal.js");
    const base = { chatId: 7, title: "Dreamland", url: "https://anime-sama.to/catalogue/dreamland/", posterUrl: null, lang: "VOSTFR" as const, format: "saison" as const };
    expect(addFavorite(base).added).toBe(true);
    expect(addFavorite({ ...base, url: base.url + "" }).added).toBe(false); // même URL (slash près) → doublon refusé
    addFavorite({ ...base, title: "Film X", url: "https://anime-sama.to/catalogue/film-x/", lang: "VF", format: "film" });
    addFavorite({ ...base, title: "OAV Y", url: "https://anime-sama.to/catalogue/oav-y/", lang: "VF", format: "oav" });
    expect(listFavorites(7)).toHaveLength(3);
    // Filtres RÉELS : langue observée + format + tri.
    expect(filterFavorites(listFavorites(7), { lang: "VF", format: "ALL", sort: "recent" })).toHaveLength(2);
    expect(filterFavorites(listFavorites(7), { lang: "ALL", format: "film", sort: "recent" })[0].title).toBe("Film X");
    expect(filterFavorites(listFavorites(7), { lang: "ALL", format: "ALL", sort: "alpha" }).map((e) => e.title)).toEqual(["OAV Y", "Film X", "Dreamland"].sort((a, b) => a.localeCompare(b)));
    // Pagination : 6 par page.
    expect(favPage(listFavorites(7), 0)).toMatchObject({ page: 0, pages: 1 });
    expect(removeFavorite(7, base.url)).toBe(true);
    expect(removeFavorite(7, base.url)).toBe(false);
    expect(listFavorites(7)).toHaveLength(2);
    expect(findFavorite(7, "https://anime-sama.to/catalogue/film-x/")).toBeTruthy();
    // Format dérivé du nom de saison (fait observable).
    expect(formatFromSeasonName("Film 2")).toBe("film");
    expect(formatFromSeasonName("OAV")).toBe("oav");
    expect(formatFromSeasonName("Saison 3")).toBe("saison");
    expect(formatFromSeasonName(undefined)).toBeUndefined();
    delete process.env.NV_HOME;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("historique : caps, dédoublonnage des consultés, suppression, purge", async () => {
    const dir = fs.mkdtempSync(path.join(process.cwd(), ".test-tmp", "nv-hist-"));
    process.env.NV_HOME = dir;
    const { recordSearch, recordView, recordDownload, listHistory, deleteHistoryItem, clearHistory } =
      await import("../nv/src/personal.js");
    for (let i = 1; i <= 20; i++) recordSearch(`q${i}`);
    expect(listHistory().searches).toHaveLength(15); // cap
    expect(listHistory().searches[0].q).toBe("q20"); // plus récent d'abord
    recordView({ chatId: 7, title: "A", url: "https://x/a/", posterUrl: null });
    recordView({ chatId: 7, title: "B", url: "https://x/b/", posterUrl: null });
    recordView({ chatId: 7, title: "A2", url: "https://x/a/", posterUrl: null }); // même URL → dédoublonné, en tête
    expect(listHistory().views.map((v) => v.title)).toEqual(["A2", "B"]);
    recordDownload({ title: "T", season: "Saison 1", lang: "VF", quality: "480P", episodes: 3, at: Date.now() });
    expect(listHistory().downloads).toHaveLength(1);
    deleteHistoryItem("search", 0);
    expect(listHistory().searches[0].q).toBe("q19");
    clearHistory("all");
    expect(listHistory().searches).toHaveLength(0);
    expect(listHistory().views).toHaveLength(0);
    delete process.env.NV_HOME;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("9.32 — câblage : ⭐ fiche, hub, profil, historique enregistré, relance échecs", async () => {
    const botSrc = fs.readFileSync(path.join(repoRootDir, "nv", "src", "bot.ts"), "utf-8");
    // Favoris indépendants du suivi, bouton à état réel sur la fiche.
    expect(botSrc).toContain("⭐ Ajouter aux favoris");
    expect(botSrc).toContain("★ En favori — retirer");
    // Hub bibliothèque + profil.
    expect(botSrc).toContain("Bibliothèque = HUB de l'espace personnel");
    expect(botSrc).toContain("👤 Mon profil");
    // Historique alimenté aux points réels (recherche/fiche/lot).
    expect(botSrc).toContain("recordSearch(query, fromId)"); // 9.53 : attribution
    expect(botSrc).toContain("recordView({ chatId");
    expect(botSrc).toContain("recordDownload({");
    // Filtres RÉELS uniquement — les autres explicitement non publiés.
    expect(botSrc).toContain("non publiés par la source");
    // Relance réelle des échoués ; pas de pause/annulation simulées.
    expect(botSrc).toContain("case \"dlretry\"");
    expect(botSrc).toContain("Relancer ${result.failed.length} échoué(s)");
    expect(botSrc).toContain("aucun bouton simulé");
  });
});

describe("nv — 9.32 (phase 7) : Download Manager 2.0 (données du MOTEUR réel)", () => {
  it("écran organisé : en cours + barre, attente, terminés, échecs — zéro simulation", async () => {
    const botSrc = fs.readFileSync(path.join(repoRootDir, "nv", "src", "bot.ts"), "utf-8");
    expect(botSrc).toContain("Download Manager 2.0");
    expect(botSrc).toContain("<b>✅ Terminés</b>");
    expect(botSrc).toContain("<b>❌ Échecs</b>");
    expect(botSrc).toContain("en attente");
    // Les états viennent des jobs novabox (aucun état inventé).
    expect(botSrc).toContain('j.status === "downloading"');
    expect(botSrc).toContain('j.status === "failed"');
    // Pause/reprise/annulation non supportées → pas de boutons simulés.
    expect(botSrc).not.toContain("⏸ Mettre en pause");
    expect(botSrc).not.toContain("Annuler le lot");
  });
});

describe("nv — 9.33c : trends auto-résolution (lanceur refondu + coquille de domaine)", () => {
  it("candidats : résolution partagée PUIS lecture directe du lanceur anime-sama.pw", async () => {
    const trendsSrc = fs.readFileSync(path.join(repoRootDir, "nv", "src", "trends.ts"), "utf-8");
    // Terrain 17:50 : le lanceur a été refondu — .btn-primary introuvable → le
    // service partagé rend le repli .to, qui sert une COQUILLE 200 vide.
    // Trends lit donc le lanceur lui-même (bouton + redirections suivies).
    expect(trendsSrc).toContain("await ensureSamaOrigin()");
    expect(trendsSrc).toContain("launcherCandidateOrigins");
    expect(trendsSrc).toContain("anime-sama.pw");
    expect(trendsSrc).toContain("probeFinalOrigin"); // .si → 302 → .tv
    expect(trendsSrc).not.toContain("samaOrigin().replace"); // repli .to seul : interdit
    // Cause réelle à l'écran, avec la FORME de la page (octets/liens/images).
    const botSrc = fs.readFileSync(path.join(repoRootDir, "nv", "src", "bot.ts"), "utf-8");
    expect(botSrc).toContain("lastTrendsError()");
    expect(trendsSrc).toContain("pageShape");
    // Coquille 200 → UNE relance vers l'origine indiquée.
    expect(trendsSrc).toContain("got.next");
  });

  it("9.35 : le PRINCIPAL .tv est essayé EN PREMIER, directement (pas de résolution lente avant)", async () => {
    const trendsSrc = fs.readFileSync(path.join(repoRootDir, "nv", "src", "trends.ts"), "utf-8");
    // Terrain 17:5x : la sonde .si ECONNABORTED faisait perdre ~8 s AVANT
    // même d'essayer .tv. Le principal est maintenant le PREMIER fetch.
    expect(trendsSrc).toContain("samaPrimaryOrigin()");
    expect(trendsSrc).toContain("primaryGot");
    // Ordre mesuré dans le CORPS de fetchTrending (les commentaires
    // d'en-tête mentionnent aussi ensureSamaOrigin — pas le code).
    const body = trendsSrc.slice(trendsSrc.indexOf("export async function fetchTrending"));
    const iFetch = body.indexOf("const primaryGot = await fetchHomeAndExtract(primary);");
    const iEnsure = body.indexOf("await ensureSamaOrigin()");
    expect(iFetch).toBeGreaterThan(-1);
    expect(iEnsure).toBeGreaterThan(iFetch); // résolution = SECOURS, jamais avant
  });

  it("coquille 200 : meta refresh, redirection JS et lien officiel → origine suivante", async () => {
    const { extractNextOrigin } = await import("../nv/src/trends.js");
    expect(extractNextOrigin('<meta http-equiv="refresh" content="0; url=https://anime-sama.tv/">', "https://anime-sama.to/")).toBe("https://anime-sama.tv");
    expect(extractNextOrigin("<script>location.replace('https://anime-sama.tv/')</script>", "https://anime-sama.to/")).toBe("https://anime-sama.tv");
    expect(extractNextOrigin('<a class="btn" href="https://anime-sama.tv/">Entrer</a>', "https://anime-sama.to/")).toBe("https://anime-sama.tv");
    // Publicité ou site frauduleux : AUCUNE relance.
    expect(extractNextOrigin('<a href="https://korbo.fr/">ad</a><a href="https://anime-sama.com/">fake</a>', "https://anime-sama.to/")).toBeNull();
    expect(extractNextOrigin("<html>rien</html>", "https://anime-sama.to/")).toBeNull();
  });

  it("domaines officiels acceptés, sites FRAUDULEUX (liste du lanceur) rejetés", async () => {
    const { isOfficialSamaHost, extractPlanningEntries } = await import("../nv/src/trends.js");
    for (const h of ["anime-sama.tv", "anime-sama.si", "www.anime-sama.to"]) expect(isOfficialSamaHost(h)).toBe(true);
    for (const h of ["anime-sama.com", "anime-sama.net", "animesama.li", "anime-sama1.com", "anime-sama.org.uk", "korbo.fr"]) {
      expect(isOfficialSamaHost(h)).toBe(false);
    }
    const html =
      '<img src="/img/grandes/x-1280.webp"><h2>X</h2><a href="/catalogue/x/saison1/vostfr/">v</a>' +
      '<a href="https://anime-sama.com/catalogue/fake/saison1/vostfr/">fake</a>' +
      '<a href="https://animesama.li/catalogue/fake2/saison1/vostfr/">fake2</a>';
    const out = extractPlanningEntries(html, "https://anime-sama.to/");
    expect(out).toHaveLength(1);
    expect(out[0].url).toBe("https://anime-sama.to/catalogue/x/");
  });
});

describe("nv — 9.37 : performance & stabilité (P1 réactivité, P2 inline)", () => {
  it("P1 : les updates ne bloquent plus le polling (dispatch + file par chat + lot détaché)", async () => {
    const botSrc = fs.readFileSync(path.join(repoRootDir, "nv", "src", "bot.ts"), "utf-8");
    // Plus AUCUN await processUpdate dans la boucle : dispatchUpdate rend la main.
    expect(botSrc).toContain("dispatchUpdate(update);");
    expect(botSrc).not.toContain("await processUpdate(update);");
    // File FIFO par chat : ordre strict conservé, plafond anti-empilement.
    expect(botSrc).toContain("enqueueChatTask(chatId, () =>");
    expect(botSrc).toContain("MAX_CHAT_PENDING = 40");
    // Le lot tourne en tâche de fond ; double-lancement bloqué + double-tap ignoré.
    expect(botSrc).toContain("void runBatchTask(");
    expect(botSrc).toContain("chat.batchInFlight = true;");
    expect(botSrc).toContain("isDuplicateLaunch(chatId, data)");
    // Erreur du lot : capturée, carte honnête, jamais de crash du bot.
    expect(botSrc).toContain("lot « ${params.animeTitle} » interrompu");
    // Carte de lot : éditions de progression THROTTLÉES (débit laissé aux liens).
    expect(botSrc).toContain("now - lastCardEditAt < 2500");
  });

  it("P2 : réponse inline immédiate, affiches préchargées en fond, échec jamais caché", async () => {
    const botSrc = fs.readFileSync(path.join(repoRootDir, "nv", "src", "bot.ts"), "utf-8");
    // Plus d'attente de posters AVANT la réponse (l'ancien Promise.all 2,2 s est retiré).
    expect(botSrc).not.toContain("withDeadline(fetchAnimePoster(it.url), 2200, null)");
    expect(botSrc).toContain("runGuarded(\"préchargement affiches\",");
    // Timeout de recherche ≠ résultat vide : jamais mis en cache.
    expect(botSrc).toContain("resolved = true;");
    expect(botSrc).toContain("résultat non caché");
  });

  it("P2 : poster.ts — single-flight, échec réseau non caché, plafond mémoire", async () => {
    const posterSrc = fs.readFileSync(path.join(repoRootDir, "nv", "src", "poster.ts"), "utf-8");
    expect(posterSrc).toContain("posterInflight");
    expect(posterSrc).toContain("POSTER_CACHE_MAX = 300");
    // Seul un 200 est définitif : timeout/403/réseau → re-tentable au prochain appel.
    expect(posterSrc).toContain("definitive = true; // page lue");
    expect(posterSrc).toContain("PAS de cache négatif");
  });

  it("P2/P4 : tg.ts — file_id réutilisé (repli URL) + document en FLUX (plus de readFileSync)", async () => {
    const tgSrc = fs.readFileSync(path.join(repoRootDir, "nv", "src", "tg.ts"), "utf-8");
    expect(tgSrc).toContain("photoFileIds");
    expect(tgSrc).toContain("repli URL");
    expect(tgSrc).not.toContain("fs.readFileSync(filePath)");
    expect(tgSrc).toContain("Readable.toWeb");
    expect(tgSrc).toContain('"Content-Length"'); // multipart exact, mémoire constante
  });
});

describe("nv — 9.38 : recherche sur le PRINCIPAL d'abord + éditions sous budget", () => {
  it("recherche : .tv demandé DIRECTEMENT en premier (la résolution n'est qu'un secours)", async () => {
    const src = fs.readFileSync(path.join(repoRootDir, "src", "bot", "services", "animeSources.ts"), "utf-8");
    // Terrain : le cache de résolution portait un domaine coquille (9659 o)
    // → « Recherche impossible » alors que Trends (.tv direct) marchait.
    expect(src).toContain("const primary = samaPrimaryOrigin();");
    expect(src).toContain("bases.push(resolved)");
    expect(src).toContain('throw (lastError instanceof Error');
  });

  it("éditions : gel après 429 + espacement minimal (fin des cascades de flood)", async () => {
    const tgSrc = fs.readFileSync(path.join(repoRootDir, "nv", "src", "tg.ts"), "utf-8");
    expect(tgSrc).toContain("editsFrozenUntil");
    expect(tgSrc).toContain("EDIT_MIN_SPACING_MS = 300");
    expect(tgSrc).toContain("this.freezeEdits(description);");
    // Une édition gelée rend true : JAMAIS de repli sendMessage (ça
    // aggraverait le flood — terrain : ~70 « flood (editMessageText) »).
    // 9.47 : la porte distingue désormais navigation (essential → false,
    // repli sendMessage) et progression (droppée, true) — le contrat
    // « édition non essentielle ignorée » reste le défaut.
    expect(tgSrc).toContain("if (essential) return false;");
    expect(tgSrc).toContain("return true; // gel/espacement : édition non essentielle, ignorée");
    // La sonde du résolveur rejette une coquille 200 sans lien catalogue.
    const originSrc = fs.readFileSync(path.join(repoRootDir, "src", "bot", "services", "samaOrigin.ts"), "utf-8");
    expect(originSrc).toContain("probeSamaContent");
    expect(originSrc).toContain('verdict === "reject"');
  });
});

describe("nv — 9.39 : catalogue complet (sitemap) + gel immédiat des éditions floodées", () => {
  it("préchauffage au boot : l'index complet est prêt avant la 1re recherche", async () => {
    const botSrc = fs.readFileSync(path.join(repoRootDir, "nv", "src", "bot.ts"), "utf-8");
    expect(botSrc).toContain("warmSamaCatalog");
    expect(botSrc).toContain("préchauffage catalogue");
    const src = fs.readFileSync(path.join(repoRootDir, "src", "bot", "services", "animeSources.ts"), "utf-8");
    // Sitemap = source COMPLÈTE en une requête ; page paginée = repli.
    expect(src).toContain("parseSamaSitemap");
    expect(src).toContain("/sitemap.xml");
    expect(src).toContain("lecture sitemap");
  });

  it("édition floodée : gel IMMÉDIAT (plus de retry de 10-11 s par édition)", async () => {
    const tgSrc = fs.readFileSync(path.join(repoRootDir, "nv", "src", "tg.ts"), "utf-8");
    // Le 429 d'une édition est intercepté DANS call() : gel + throw (le
    // catch de l'appelant rend true) — jamais le retry générique.
    expect(tgSrc).toContain('method === "editMessageText" || method === "editMessageCaption"');
    expect(tgSrc).toContain("throw e; // le catch de l'appelant rend");
  });
});

describe("nv — 9.45 : parcours va (voiranime) COMPLET dans l'UI Telegram", () => {
  it("isVoiranimeEntryUrl (pur) : fiche DLE détectée quelle que soit la porte d'entrée", async () => {
    const { isVoiranimeEntryUrl } = await import("../nv/src/pipeline.js");
    expect(isVoiranimeEntryUrl("https://voiranime.homes/1499029-dragon-ball-super-saison-1.html")).toBe(true);
    expect(isVoiranimeEntryUrl("https://voir-anime.to/anime/x-vf/")).toBe(true); // déménagement gardant la marque
    expect(isVoiranimeEntryUrl("https://anime-sama.tv/catalogue/naruto/")).toBe(false);
    expect(isVoiranimeEntryUrl("pas une url")).toBe(false);
  });

  it("câblage : de la recherche au téléchargement, chaque maillon DLE est branché", async () => {
    const botSrc = fs.readFileSync(path.join(repoRootDir, "nv", "src", "bot.ts"), "utf-8");
    // Recherche : session posée AVANT la sélection unique, résultats COMPLETS
    // (langue + slug) — le câblage va s'en sert.
    expect(botSrc).toContain("language: r.language ?? undefined");
    expect(botSrc.indexOf("chat.novabox = {")).toBeLessThan(botSrc.indexOf("if (results.length === 1)"));
    // Sélection : la source vient de l'URL (historique/favoris compris),
    // les résultats de recherche sont conservés dans la nouvelle session.
    expect(botSrc).toContain('if (isVaEntry) novabox.source = "va";');
    expect(botSrc).toContain("novabox.searchResults = chat.novabox?.searchResults;");
    // Fiche va ouverte HORS recherche : entrées reconstruites depuis les
    // langues RÉELLES de la fiche (API episodes), jamais devinées.
    expect(botSrc).toContain("voiranimeSeasonLanguages(chosen.url)");
    // Épisodes : branche DLE + joueurs résolus au lancement du lot (miroirs).
    expect(botSrc).toContain("if (season.isVoiranime)");
    expect(botSrc).toContain("voiranimeEpisodes(season.url");
    expect(botSrc).toContain("fillVoiranimePlayers(novabox, sel.map((n) => n - 1))");
    // Livraison : les listes de miroirs ET leurs labels partent au moteur.
    expect(botSrc).toContain("labels: novabox.episodeListLabels");
    // Surveillance : un suivi va compte par l'API DLE, pas par la page saison.
    expect(botSrc).toContain('isVoiranimeEntryUrl(entry.seasonUrl || "")');
  });

  it("mécanisme partagé : fillVoiranimePlayers et voiranimeEpisodes sont exposés par le pipeline nv", async () => {
    const pipeline = await import("../nv/src/pipeline.js");
    expect(typeof pipeline.fillVoiranimePlayers).toBe("function");
    expect(typeof pipeline.voiranimeEpisodes).toBe("function");
    expect(typeof pipeline.voiranimeSelectableEpisodes).toBe("function");
    expect(typeof pipeline.voiranimeSeasonLanguages).toBe("function");
  });
});

describe("nv — 9.47 : écran de navigation gelé → NOUVEAU message (fin des écrans collés)", () => {
  it("fonctionnel : 429 → gel ; écran ESSENTIEL → false (repli sendMessage) SANS requête ; progression → true (droppée)", async () => {
    const { TelegramApi } = await import("../nv/src/tg.js");
    let fetchCalls = 0;
    const fetchMock = vi.fn(async () => {
      fetchCalls++;
      return {
        ok: false,
        status: 429,
        json: async () => ({ ok: false, description: "Too Many Requests: retry after 3" }),
      } as unknown as Response;
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const api = new TelegramApi("123:TEST");
      // 1) progression (non essentielle) : Telegram répond 429 → gel armé,
      //    rend true (« rien à faire ») — débit préservé, contrat 9.38.
      await expect(api.editMessageText(1, 10, "progression 45%")).resolves.toBe(true);
      expect(fetchCalls).toBe(1);
      // 2) écran de NAVIGATION pendant le gel : rend false SANS aucune
      //    requête → editScreen retombe sur sendScreen : l'utilisateur
      //    VOIT la grille (terrain : « épisodes DLE : 11 » puis écran collé).
      await expect(api.editMessageText(1, 10, "grille d'épisodes", undefined, true)).resolves.toBe(false);
      expect(fetchCalls).toBe(1);
      // 3) progression suivante : toujours droppée (true), zéro requête.
      await expect(api.editMessageText(1, 10, "progression 50%")).resolves.toBe(true);
      expect(fetchCalls).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("pins : editScreen marque ses écrans ESSENTIELS ; la porte distingue navigation et progression", async () => {
    const botSrc = fs.readFileSync(path.join(repoRootDir, "nv", "src", "bot.ts"), "utf-8");
    expect(botSrc).toContain("api.editMessageCaption(chatId, messageId, text, keyboard, true)");
    expect(botSrc).toContain("api.editMessageText(chatId, messageId, text, keyboard, true)");
    const tgSrc = fs.readFileSync(path.join(repoRootDir, "nv", "src", "tg.ts"), "utf-8");
    expect(tgSrc).toContain("essential = false");
    expect(tgSrc).toContain("return !essential;");
  });
});

describe("nv — 9.46 : plus jamais d'écran collé sans trace (terrain 13/12 23:42)", () => {
  it("branche DLE : succès ET échec loggés ; un échec API n'est pas « aucun épisode »", async () => {
    const botSrc = fs.readFileSync(path.join(repoRootDir, "nv", "src", "bot.ts"), "utf-8");
    expect(botSrc).toContain("[nv] épisodes DLE :");
    expect(botSrc).toContain("[nv] épisodes DLE indisponibles :");
    // La cause exacte (429/réseau) s'affiche — pas un faux « 0 épisode ».
    expect(botSrc).toContain("épisodes momentanément indisponibles");
    expect(botSrc).toContain("lastVoiranimeEpisodesFailure()");
  });

  it("coupe-circuit 429 DLE partagé + porte d'édition traçable", async () => {
    const clientSrc = fs.readFileSync(path.join(repoRootDir, "src", "bot", "services", "voiranimeClient.ts"), "utf-8");
    expect(clientSrc).toContain("vaPace");
    expect(clientSrc).toContain("VA_429_BACKOFF_MS");
    const tgSrc = fs.readFileSync(path.join(repoRootDir, "nv", "src", "tg.ts"), "utf-8");
    // Une édition ignorée par la porte anti-flood est désormais VISIBLE.
    expect(tgSrc).toContain("logDroppedEdit");
    expect(tgSrc).toContain("édition ignorée (gel/espacement anti-flood)");
  });
});

describe("nv — 9.42 : drapeau de catalogue dans l'UI Telegram (owner : « si anime-sama ne marche plus ? »)", () => {
  it("parseLeadingSourceFlag (pur) : « va naruto » → va ; sans drapeau → défaut, titre intact", async () => {
    const { parseLeadingSourceFlag } = await import("../src/bot/commands/novabox.js");
    const { effectiveDefaultSource } = await import("../src/bot/services/animeSources.js");
    const def = effectiveDefaultSource();

    expect(parseLeadingSourceFlag("va naruto")).toEqual({ source: "va", rest: "naruto" });
    expect(parseLeadingSourceFlag("JT Blue lock")).toEqual({ source: "jt", rest: "Blue lock" });
    // Sans drapeau : titre INTACT, source par défaut (owner 06/12 : as).
    expect(parseLeadingSourceFlag("Naruto")).toEqual({ source: def, rest: "Naruto" });
    expect(parseLeadingSourceFlag("as the gods will")).toEqual({ source: "as", rest: "the gods will" });
    // Drapeau seul / trop court : titre littéral, pas de source inventée.
    expect(parseLeadingSourceFlag("va")).toEqual({ source: def, rest: "va" });
    expect(parseLeadingSourceFlag("va n")).toEqual({ source: def, rest: "va n" });
  });

  it("câblage nv : recherche classique ET inline passent le drapeau ; l'échec affiche l'alternative", async () => {
    const botSrc = fs.readFileSync(path.join(repoRootDir, "nv", "src", "bot.ts"), "utf-8");
    // La recherche tapée et la recherche inline utilisent le parseur.
    expect(botSrc).toContain("parseLeadingSourceFlag(query)");
    expect(botSrc).toContain("parseLeadingSourceFlag(q)");
    // La source EXPLICITE est passée au moteur (pas juste le titre nettoyé).
    expect(botSrc).toContain("await searchAnime(rest, source)");
    // Échec du catalogue par défaut → l'autre catalogue est proposé
    // (neutre 8.42 : jamais le nom d'une source, juste le drapeau).
    expect(botSrc).toContain("Autre catalogue : retape avec « va » devant le titre.");
  });
});
});
