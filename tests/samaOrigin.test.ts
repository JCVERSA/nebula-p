import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import path from "path";
import { Readable } from "stream";

vi.mock("axios", () => ({ default: { get: vi.fn() } }));
import axios from "axios";
import {
  ensureSamaOrigin,
  normalizeSamaOrigin,
  parseLauncherOrigin,
  samaOrigin,
  samaPrimaryOrigin,
  samaTrustedHosts,
  __resetSamaOriginForTests,
  __setSamaOriginForTests,
  isOfficialSamaHost
} from "../src/bot/services/samaOrigin.js";

/**
 * 9.19h — origine DYNAMIQUE d'anime-sama.
 *
 * Terrain 01/11 : anime-sama.to renvoie 404 (déménagement habituel du site)
 * et Cloudflare bloque les IP datacenter (« you have been blocked »).
 * Technique des scrapers à jour (better-ani-scraped) : la page lanceur
 * anime-sama.pw porte un bouton vers le domaine COURANT. Le bot résout via
 * elle (cache 24 h, single-flight, repli .tv) et plus AUCUNE URL anime-sama
 * n'est codée en dur hors ce module.
 *
 * 9.34 (terrain 13/12, owner) : domaine PRINCIPAL = anime-sama.tv (nouveau
 * repli — l'ancien .to sert une coquille 200 vide) ; lanceur REFONDU :
 * bouton « Accéder à Anime-Sama » sans .btn-primary + tableau des domaines
 * → on accepte le bouton OU le premier lien OFFICIEL (tv/si/fr/to/org/eu).
 */

const mGet = vi.mocked(axios.get);
const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), "utf8");

const LAUNCHER_HTML = (href: string) =>
  `<html><body><a class="btn-primary" href="${href}">Entrer</a></body></html>`;

beforeEach(() => {
  vi.clearAllMocks();
  __resetSamaOriginForTests();
  delete process.env.NEBULA_SAMA_ORIGIN;
});

afterEach(() => {
  __resetSamaOriginForTests();
  delete process.env.NEBULA_SAMA_ORIGIN;
});

describe("9.19h — normalizeSamaOrigin / parseLauncherOrigin (purs)", () => {
  it("normalise protocole + hôte, sans slash final", () => {
    expect(normalizeSamaOrigin("https://anime-sama.si/")).toBe("https://anime-sama.si");
    expect(normalizeSamaOrigin("http://example.com/path/deep")).toBe("http://example.com");
    expect(normalizeSamaOrigin("ftp://example.com")).toBeNull();
    expect(normalizeSamaOrigin("n'importe quoi")).toBeNull();
    expect(normalizeSamaOrigin("")).toBeNull();
  });

  it("extrait l'origine du bouton lanceur (href relatif ou absolu)", () => {
    expect(parseLauncherOrigin(LAUNCHER_HTML("https://anime-sama.fr"), "https://anime-sama.pw")).toBe("https://anime-sama.fr");
    expect(parseLauncherOrigin(LAUNCHER_HTML("/go/site"), "https://anime-sama.pw")).toBe("https://anime-sama.pw");
  });

  it("pas de bouton, page vide ou HTML cassé → null", () => {
    expect(parseLauncherOrigin("<html>Pas de bouton</html>", "https://anime-sama.pw")).toBeNull();
    expect(parseLauncherOrigin("", "https://anime-sama.pw")).toBeNull();
    expect(parseLauncherOrigin(LAUNCHER_HTML("https://[::invalide"), "https://anime-sama.pw")).toBeNull(); // URL malformée
  });
});

describe("9.19h — samaOrigin : override owner > cache > repli", () => {
  it("repli = domaine PRINCIPAL anime-sama.tv (owner + tableau du lanceur, 13/12)", () => {
    expect(samaOrigin()).toBe("https://anime-sama.tv");
  });

  it("NEBULA_SAMA_ORIGIN fige l'origine (court-circuit total)", () => {
    process.env.NEBULA_SAMA_ORIGIN = "https://anime-sama.si/";
    expect(samaOrigin()).toBe("https://anime-sama.si");
    expect(samaTrustedHosts()).toContain("anime-sama.si");
  });

  it("le domaine résolu est servi et entre dans les hôtes de confiance", () => {
    __setSamaOriginForTests("https://anime-sama.fr");
    expect(samaOrigin()).toBe("https://anime-sama.fr");
    const hosts = samaTrustedHosts();
    expect(hosts).toContain("anime-sama.fr");
    expect(hosts).toContain("anime-sama.tv"); // le repli (principal) reste confiance
  });
});

describe("9.19h — ensureSamaOrigin : résolution via le lanceur, jamais d'échec", () => {
  it("lanceur OK → bouton suivi jusqu'au domaine final, mis en cache", async () => {
    mGet.mockResolvedValueOnce({ data: LAUNCHER_HTML("https://anime-sama.si") } as any)
      .mockResolvedValueOnce({ request: { res: { responseUrl: "https://anime-sama.fr/catalogue/" } }, data: { destroy: vi.fn() } } as any);
    expect(await ensureSamaOrigin()).toBe("https://anime-sama.fr"); // la redirection finale gagne
    expect(samaOrigin()).toBe("https://anime-sama.fr");
    expect(mGet).toHaveBeenCalledTimes(2);
  });

  it("échec du suivi de redirection → PRINCIPAL déclaré (.tv), sans cache 24 h (9.35)", async () => {
    // Terrain 13/12 : la sonde du bouton (.si, domaine de REDIRECTION) fait
    // ECONNABORTED depuis le VPS. On ne sert plus un bouton invérifiable :
    // le PRINCIPAL déclaré par l'owner (.tv) gagne, et on NE cache pas
    // (retry de la résolution au prochain appel).
    mGet.mockResolvedValueOnce({ data: LAUNCHER_HTML("https://anime-sama.si") } as any)
      .mockRejectedValueOnce(new Error("timeout") as any);
    expect(await ensureSamaOrigin()).toBe("https://anime-sama.tv");
    expect(samaOrigin()).toBe("https://anime-sama.tv");
    // Pas de cache 24 h : la résolution est retentée au prochain appel.
    mGet.mockClear();
    await ensureSamaOrigin();
    expect(mGet).not.toHaveBeenCalledTimes(0);
  });

  it("9.35 : samaPrimaryOrigin = principal déclaré, servi partout en premier", () => {
    expect(samaPrimaryOrigin()).toBe("https://anime-sama.tv");
  });

  it("lanceur muet (403/timeout/vide) → repli sans JETER (jamais d'échec visible)", async () => {
    mGet.mockRejectedValue(new Error("getaddrinfo ENOTFOUND anime-sama.pw") as any);
    expect(await ensureSamaOrigin()).toBe("https://anime-sama.tv");
    mGet.mockResolvedValue({ status: 403, data: "Sorry, you have been blocked" } as any);
    __resetSamaOriginForTests();
    expect(await ensureSamaOrigin()).toBe("https://anime-sama.tv");
  });

  it("single-flight + cache : N appels → 2 requêtes réseau maximum", async () => {
    mGet.mockResolvedValueOnce({ data: LAUNCHER_HTML("https://anime-sama.si") } as any)
      .mockResolvedValueOnce({ request: { res: { responseUrl: "https://anime-sama.si" } }, data: { destroy: vi.fn() } } as any);
    const results = await Promise.all([ensureSamaOrigin(), ensureSamaOrigin(), ensureSamaOrigin()]);
    expect(new Set(results).size).toBe(1);
    await ensureSamaOrigin(); // cache
    expect(mGet).toHaveBeenCalledTimes(2);
  });
});

describe("9.34 — lanceur REFONDU + domaines officiels (owner : .tv pour tout)", () => {
  it("bouton sans .btn-primary : premier lien OFFICIEL extrait (→ .si, redirection vers .tv)", () => {
    const refondu =
      "<h1>Anime-Sama - Adresse officielle</h1>" +
      '<a href="https://anime-sama.si/">Accéder à Anime-Sama</a>' +
      '<table><tr><td><a href="https://anime-sama.tv/">tv</a></td>' +
      '<td><a href="https://anime-sama.fr/">fr</a></td></tr></table>';
    expect(parseLauncherOrigin(refondu, "https://anime-sama.pw")).toBe("https://anime-sama.si");
  });

  it("sites FRAUDULEUX listés par le lanceur : jamais extraits", () => {
    const frauduleux =
      '<a href="https://anime-sama.com/">fake</a><a href="https://animesama.li/">fake2</a>' +
      '<a href="https://anime-sama1.com/">fake3</a><a href="https://korbo.fr/">pub</a>';
    expect(parseLauncherOrigin(frauduleux, "https://anime-sama.pw")).toBeNull();
  });

  it("isOfficialSamaHost : officiels oui, fraude non", () => {
    for (const h of ["anime-sama.tv", "anime-sama.si", "www.anime-sama.to"]) expect(isOfficialSamaHost(h)).toBe(true);
    for (const h of ["anime-sama.com", "anime-sama.net", "animesama.li", "anime-sama1.com", "anime-sama.org.uk"]) {
      expect(isOfficialSamaHost(h)).toBe(false);
    }
  });

  it("allowlist statique : .tv et .si sont de confiance", () => {
    expect(read("src/bot/urlSafety.ts")).toContain('"anime-sama.tv"');
    expect(read("src/bot/urlSafety.ts")).toContain('"anime-sama.si"');
  });
});

describe("9.38 — la sonde REJETTE une coquille 200 (jamais mise en cache)", () => {
  it("domaine final sans AUCUN lien catalogue → principal servi, rien de caché (terrain : 9659 o vides)", async () => {
    // Terrain 13/12 : le bouton .si suit des redirections vers un domaine
    // coquille (200, ~9,6 Ko, 0 lien) qui se faisait cacher 24 h — toute la
    // recherche tombait dessus (« catalogue illisible »).
    mGet.mockResolvedValueOnce({ data: LAUNCHER_HTML("https://anime-sama.si") } as any)
      .mockResolvedValueOnce({
        request: { res: { responseUrl: "https://anime-sama.to/" } },
        data: Readable.from(["<html>coquille sans aucun lien</html>"]),
      } as any);
    expect(await ensureSamaOrigin()).toBe("https://anime-sama.tv");
    expect(samaOrigin()).toBe("https://anime-sama.tv"); // PAS de cache coquille
  });

  it("domaine final AVEC liens catalogue → validé et mis en cache (comportement conservé)", async () => {
    mGet.mockResolvedValueOnce({ data: LAUNCHER_HTML("https://anime-sama.si") } as any)
      .mockResolvedValueOnce({
        request: { res: { responseUrl: "https://anime-sama.fr/" } },
        data: Readable.from(['<a href="/catalogue/x/">x</a>']),
      } as any);
    expect(await ensureSamaOrigin()).toBe("https://anime-sama.fr");
    expect(samaOrigin()).toBe("https://anime-sama.fr");
  });
});

describe("9.19h — câblage : plus aucune URL anime-sama codée en dur", () => {
  it("seul samaOrigin.ts contient le domaine littéral (repli)", () => {
    const files = [
      "src/bot/services/animeSources.ts",
      "src/bot/commands/novabox.ts",
      "src/bot/services/animeStreamExtractor.ts",
      "src/bot/services/hlsDownloader.ts",
      "src/bot/urlSafety.ts"
    ];
    for (const f of files) {
      expect(read(f)).not.toContain('"https://anime-sama');
    }
    expect(read("src/bot/services/samaOrigin.ts")).toContain("https://anime-sama.tv"); // le repli (principal) vit ICI
  });

  it("la recherche utilise le domaine résolu ; referers et allowlist sont dynamiques", () => {
    expect(read("src/bot/services/animeSources.ts")).toContain("await ensureSamaOrigin()");
    expect(read("src/bot/services/animeSources.ts")).toContain("${samaBase}/catalogue/"); // 9.36 : page catalogue réelle
    expect(read("src/bot/commands/novabox.ts")).toContain("`${samaOrigin()}/`");
    expect(read("src/bot/services/hlsDownloader.ts")).toContain("`${samaOrigin()}/`");
    expect(read("src/bot/services/animeStreamExtractor.ts")).toContain("await ensureSamaOrigin()");
    expect(read("src/bot/urlSafety.ts")).toContain("...samaTrustedHosts()");
    expect(read(".env.example")).toContain("NEBULA_SAMA_ORIGIN");
  });
});
