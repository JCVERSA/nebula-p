import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { describe, expect, it } from "vitest";
import {
  enrichSamaSeasons,
  samaSeasonPageLooksReal,
  samaSiblingLanguageSubPath,
  type PolicySeason
} from "../src/bot/commands/novabox.js";

/**
 * 9.23 — sonde de langue frère. Terrain 08/12 (owner) : `.a tokyo revengers
 * s4 e10 r3` répondait « Pas de VF pour ce titre » alors que le site porte
 * la VF (saison1/vf = 24 épisodes, saison4/vf = 11 épisodes — confirmé par
 * fetch direct). Cause : le panneauAnime du catalogue ne liste que les
 * sous-chemins vostfr (les liens VF vivent dans le planning et le sélecteur
 * de la page saison), et wireSessionSeasons faisait du panneau la seule
 * vérité langue. Le fix sonde les sous-chemins frères UNIQUEMENT quand la
 * langue demandée manque du panneau.
 */

/** Chemin ABSOLU — readFileSync relatif dépend du cwd du worker vitest. */
const novaboxSource = readFileSync(
  fileURLToPath(new URL("../src/bot/commands/novabox.ts", import.meta.url)),
  "utf8"
);

const season = (subPath: string, language: "VF" | "VOSTFR" | null): PolicySeason => ({
  name: subPath.startsWith("saison") ? `Saison ${subPath.replace(/^saison/, "").split("/")[0]}` : subPath,
  subPath,
  url: `https://anime-sama.to/catalogue/tokyo-revengers/${subPath}/`,
  language
});

const VOSTFR_PANEL: PolicySeason[] = [
  season("saison1/vostfr", "VOSTFR"),
  season("saison2/vostfr", "VOSTFR"),
  season("saison3/vostfr", "VOSTFR"),
  season("saison4/vostfr", "VOSTFR")
];

/** Page saison vivante (fixture minimale : refs + jeton, comme le vrai site). */
const REAL_SEASON_HTML =
  '<script data-source="bdd">var eps1 = ["lien:177881","lien:177887"]; var eps2 = ["lien:177882"];</script>' +
  '<script>var epsJeton = "4971.1797102000.57e5778e"; var epsOrdreFinal = true;</script>';
/** 404 du site (le même bloc que celui vu par sama-check sur episodes.js). */
const NOT_FOUND_HTML =
  '<!doctype html><html lang="fr"><head><meta name="robots" content="noindex">' +
  '<meta name="description" content="Page introuvable | Anime-Sama">' +
  "<title>Page introuvable | Anime-Sama</title></head></html>";

describe("9.23 — samaSiblingLanguageSubPath (pur)", () => {
  it("vostfr → vf ; vf → vostfr (sous-chemins multi-segments préservés)", () => {
    expect(samaSiblingLanguageSubPath("saison4/vostfr", "VF")).toBe("saison4/vf");
    expect(samaSiblingLanguageSubPath("saison1/vf", "VOSTFR")).toBe("saison1/vostfr");
    expect(samaSiblingLanguageSubPath("film/vostfr", "VF")).toBe("film/vf");
    expect(samaSiblingLanguageSubPath("oav/vf", "VOSTFR")).toBe("oav/vostfr");
  });

  it("sous-chemin sans langue → descendant direct ; même langue → null ; vide → null", () => {
    expect(samaSiblingLanguageSubPath("saison1", "VF")).toBe("saison1/vf");
    expect(samaSiblingLanguageSubPath("saison1", "VOSTFR")).toBe("saison1/vostfr");
    expect(samaSiblingLanguageSubPath("saison1/vf", "VF")).toBeNull();
    expect(samaSiblingLanguageSubPath("saison1/vostfr", "VOSTFR")).toBeNull();
    expect(samaSiblingLanguageSubPath("", "VF")).toBeNull();
  });
});

describe("9.23 — samaSeasonPageLooksReal (signature de page vivante)", () => {
  it("accepte une page saison avec refs/jeton (terrain)", () => {
    expect(samaSeasonPageLooksReal(REAL_SEASON_HTML)).toBe(true);
    expect(samaSeasonPageLooksReal('<script>var epsJeton = "x";</script>')).toBe(true);
    expect(samaSeasonPageLooksReal('panneauAnime("Saison 1", "saison1/vf")')).toBe(true);
  });

  it("refuse le 404 du site, une page vide ou un corps sans épisodes", () => {
    expect(samaSeasonPageLooksReal(NOT_FOUND_HTML)).toBe(false);
    expect(samaSeasonPageLooksReal("")).toBe(false);
    expect(samaSeasonPageLooksReal("<html>Synopsis seul, aucun épisode</html>")).toBe(false);
  });
});

describe("9.23 — enrichSamaSeasons (sonde DI, LE cas terrain)", () => {
  it("panneau vostfr-only + VF sondée existante → saisons VF ajoutées (Tokyo Revengers)", async () => {
    const probed: string[] = [];
    const out = await enrichSamaSeasons(VOSTFR_PANEL, "VF", "https://anime-sama.to/catalogue/tokyo-revengers/", async (url) => {
      probed.push(url);
      // terrain : saison1/vf et saison4/vf existent, pas la 2 ni la 3
      return /saison[14]\/vf\/?$/.test(url);
    });
    expect(out).toHaveLength(6);
    const vf = out.filter((s) => s.language === "VF");
    expect(vf.map((s) => s.subPath).sort()).toEqual(["saison1/vf", "saison4/vf"]);
    expect(vf[0].url).toBe("https://anime-sama.to/catalogue/tokyo-revengers/saison1/vf/");
    expect(probed).toHaveLength(4); // une sonde par saison du panneau
  });

  it("langue DÉJÀ listée → AUCUNE sonde (zéro requête, cas normal)", async () => {
    let calls = 0;
    const out = await enrichSamaSeasons(
      [...VOSTFR_PANEL, season("saison1/vf", "VF")],
      "VF",
      "https://anime-sama.to/catalogue/x/",
      async () => {
        calls++;
        return true;
      }
    );
    expect(calls).toBe(0);
    expect(out).toHaveLength(5);
  });

  it("sonde négative partout (404) → inchangé, aucune saison inventée", async () => {
    const out = await enrichSamaSeasons(VOSTFR_PANEL, "VF", "https://anime-sama.to/catalogue/x/", async () => false);
    expect(out).toEqual(VOSTFR_PANEL);
  });

  it("sonde qui JETTE → traitée comme absente (jamais de crash du wiring)", async () => {
    const out = await enrichSamaSeasons(
      VOSTFR_PANEL.slice(0, 1),
      "VF",
      "https://anime-sama.to/catalogue/x/",
      async () => {
        throw new Error("network down");
      }
    );
    expect(out).toEqual(VOSTFR_PANEL.slice(0, 1));
  });

  it("catalogue géant → plafond de sondes (pas de tempête de requêtes)", async () => {
    const many: PolicySeason[] = Array.from({ length: 40 }, (_, i) =>
      season(`saison${i + 1}/vostfr`, "VOSTFR")
    );
    let calls = 0;
    await enrichSamaSeasons(many, "VF", "https://anime-sama.to/catalogue/x/", async () => {
      calls++;
      return false;
    });
    // 9.23b : cap 24 (terrain Dreamland : 12 saisons — l'ancien cap 10 ne
    // couvrait pas). Toujours borné : 40 saisons → 24 sondes max.
    expect(calls).toBe(24);
  });

  it("9.23b — terrain Dreamland : 12 saisons → TOUTES sondées (l'ancien cap laissait 2 de côté)", async () => {
    const dreamland: PolicySeason[] = Array.from({ length: 12 }, (_, i) =>
      season(`saison${i + 1}/vostfr`, "VOSTFR")
    );
    const probed: string[] = [];
    const out = await enrichSamaSeasons(dreamland, "VF", "https://anime-sama.to/catalogue/dreamland/", async (url) => {
      probed.push(url);
      return true; // la VF existe pour chaque saison (confirmé par l'owner sur le site)
    });
    expect(probed).toHaveLength(12);
    expect(out.filter((x) => x.language === "VF")).toHaveLength(12);
  });

  it("saisons sans langue du panneau → descendant sondé (saison1 → saison1/vf)", async () => {
    const out = await enrichSamaSeasons(
      [season("saison1", null)],
      "VF",
      "https://anime-sama.to/catalogue/x/",
      async (url) => url.endsWith("saison1/vf/")
    );
    expect(out).toHaveLength(2);
    expect(out[1]).toMatchObject({ subPath: "saison1/vf", language: "VF" });
  });

  it("baseUrl sans slash final → URL frère correcte quand même", async () => {
    const seen: string[] = [];
    await enrichSamaSeasons([season("saison1/vostfr", "VOSTFR")], "VF", "https://anime-sama.to/catalogue/x", async (url) => {
      seen.push(url);
      return false;
    });
    expect(seen).toEqual(["https://anime-sama.to/catalogue/x/saison1/vf/"]);
  });
});

describe("9.23b — sonde réseau : pacing + retry + logs honnêtes (câblage)", () => {
  it("defaultSamaLanguageProbe : retry unique sur échec non-404 + pacing 350 ms", () => {
    expect(novaboxSource).toContain("lastSamaLanguageProbeAt");
    expect(novaboxSource).toContain("350 - (Date.now() - lastSamaLanguageProbeAt)");
    expect(novaboxSource).toContain("result.status !== 404"); // 404 = absence réelle, jamais retentée
    // Échec suspect → log honnête (jamais de « langue absente » silencieuse).
    expect(novaboxSource).toContain("(après retry) — saison non ajoutée");
    expect(novaboxSource).toContain("200 sans signature");
  });
});

describe("9.23 — câblage (leçon 8.49b : vert localement ≠ câblé en prod)", () => {
  it("wireSessionSeasons (branche as) passe bien par enrichSamaSeasons", () => {
    expect(novaboxSource).toContain("seasons = await enrichSamaSeasons(seasons, wantLang, chosen.url)");
  });

  it("la sonde n'est pas contournée : sourceSeasons reçoit les saisons enrichies", () => {
    const branch = novaboxSource.slice(novaboxSource.indexOf("const parsed = await parseSeasons(chosen.url);"));
    expect(branch.indexOf("enrichSamaSeasons")).toBeLessThan(branch.indexOf("session.sourceSeasons = seasons"));
  });
});
