import { describe, expect, it } from "vitest";
import fs from "fs";
import path from "path";
import {
  parseSamaCatalog,
  parseSamaSitemap,
  searchSamaCatalog,
  titleFromSlug,
  type SamaCatalogEntry,
} from "../src/bot/services/animeSources.js";

/**
 * 9.36 — recherche anime-sama par la page /catalogue/ RÉELLE.
 *
 * Terrain 13/12 (owner) : « sa dit que sa existe pas alors que sur
 * anime-sama.tv je les vois » — l'endpoint historique (fetch.php) est mort
 * (HTTP 500 vérifié) ; la recherche lit désormais la page catalogue et
 * filtre localement. Ces tests épingle le parseur pur (structure réelle
 * des cartes) et la pertinence locale.
 */

const CDN = "https://cdn.jsdelivr.net/gh/Anime-Sama/IMG@img";

const CATALOG_HTML = `
  <a href="https://anime-sama.tv/catalogue/tougen-anki/">
    <img src="${CDN}/contenu/thumb/tougen-anki.webp">
    <span>Anime</span>
    <img src="${CDN}/autres/flag_jp.png">
    <p>Tougen Anki</p>
  </a>
  <a href="https://anime-sama.tv/catalogue/firefly-wedding/">
    <img src="${CDN}/contenu/thumb/firefly-wedding.webp">
    <span>Anime</span>
    <img src="${CDN}/autres/flag_jp.png">
    <p>Firefly Wedding</p>
  </a>
  <a href="https://anime-sama.tv/catalogue/overgeared/">
    <img src="${CDN}/contenu/thumb/overgeared.webp">
    <span>Anime</span>
    <img src="${CDN}/autres/flag_jp.png"><img src="${CDN}/autres/flag_fr.png">
    <p>Overgeared</p>
  </a>
  <a href="https://anime-sama.tv/catalogue/5-cm-per-second/">
    <img src="${CDN}/contenu/thumb/5-cm-per-second.webp">
    <span>Anime</span><span>Film</span>
    <img src="${CDN}/autres/flag_jp.png"><img src="${CDN}/autres/flag_fr.png">
    <p>5cm per second</p>
  </a>
  <!-- doublon (même slug) -->
  <a href="https://anime-sama.tv/catalogue/tougen-anki/"><span>Anime</span><p>Tougen Anki</p></a>
  <!-- publicité + site frauduleux listé par le lanceur : ignorés -->
  <a href="https://korbo.fr/jeux/animedle"><span>Pub</span><p>Korbo</p></a>
  <a href="https://anime-sama.com/catalogue/fake/"><span>Anime</span><p>Fake</p></a>
  <!-- pas de <p> : titre dérivé du slug -->
  <a href="https://anime-sama.tv/catalogue/reincarnated-as-a-sword/">
    <img src="${CDN}/contenu/thumb/reincarnated-as-a-sword.webp">
    <span>Anime</span>
  </a>`;

const PAGE_URL = "https://anime-sama.tv/catalogue/";

describe("9.36 — parseSamaCatalog (pur) : fiches réelles de la page catalogue", () => {
  it("cartes complètes : titre, racine, type, langues des drapeaux, vignette", () => {
    const entries = parseSamaCatalog(CATALOG_HTML, PAGE_URL);
    expect(entries).toHaveLength(5); // doublon + pub + fraude exclus
    const overgeared = entries.find((e) => e.url.includes("overgeared"))!;
    expect(overgeared.title).toBe("Overgeared");
    expect(overgeared.url).toBe("https://anime-sama.tv/catalogue/overgeared/");
    expect(overgeared.subtitle).toBe("Anime · VOSTFR/VF"); // langues RÉELLES lues
    expect(overgeared.posterUrl).toContain("thumb/overgeared.webp");
    const film = entries.find((e) => e.url.includes("5-cm"))!;
    expect(film.subtitle).toBe("AnimeFilm · VOSTFR/VF");
  });

  it("sans élément titre : dérivé du slug (jamais vide, jamais inventé)", () => {
    const entries = parseSamaCatalog(CATALOG_HTML, PAGE_URL);
    const sword = entries.find((e) => e.url.includes("reincarnated-as-a-sword"))!;
    expect(sword.title).toBe("Reincarnated As A Sword");
  });

  it("page vide ou inconnue → [] (la cause est loggée par l'appelant)", () => {
    expect(parseSamaCatalog("<html>rien</html>", PAGE_URL)).toEqual([]);
    expect(parseSamaCatalog("", PAGE_URL)).toEqual([]);
  });
});

describe("9.36 — searchSamaCatalog (pur) : filtrage local + pertinence", () => {
  const entries: SamaCatalogEntry[] = parseSamaCatalog(CATALOG_HTML, PAGE_URL);

  it("le cas terrain : « tougen anki » et « firefly wedding » sont TROUVÉS", () => {
    expect(searchSamaCatalog(entries, "tougen anki")).toHaveLength(1);
    expect(searchSamaCatalog(entries, "firefly wedding")[0].title).toBe("Firefly Wedding");
  });

  it("casse, accents et ponctuation neutralisés ; tous les mots requis", () => {
    expect(searchSamaCatalog(entries, "TOUGEN ANKI")).toHaveLength(1);
    expect(searchSamaCatalog(entries, "5cm per second")).toHaveLength(1);
    expect(searchSamaCatalog(entries, "tougen anki wedding")).toHaveLength(0); // ET, pas OU
    expect(searchSamaCatalog(entries, "zzz")).toHaveLength(0);
  });

  it("préfixe d'abord, puis le reste ; cap 20 ; langue structurelle absente (as)", () => {
    const res = searchSamaCatalog(entries, "f");
    expect(res[0].title).toBe("Firefly Wedding"); // « firefly » commence par f
    expect(res.every((r) => r.language === null)).toBe(true);
    const many: SamaCatalogEntry[] = Array.from({ length: 60 }, (_, i) => ({
      title: `Xyz ${i}`,
      url: `https://anime-sama.tv/catalogue/xyz-${i}/`,
      subtitle: "Anime"
    }));
    expect(searchSamaCatalog(many, "xyz")).toHaveLength(20);
  });

describe("9.63h — tolérance de frappe (terrain 31/08 : « kekkai sesen » → 0 alors que Kekkai Sensen existe)", () => {
  const fuzzyEntries: SamaCatalogEntry[] = [
    { title: "Kekkai Sensen", url: "https://anime-sama.tv/catalogue/kekkai-sensen/", subtitle: "Anime · VOSTFR" },
    { title: "Tokyo Revengers", url: "https://anime-sama.tv/catalogue/tokyo-revengers/", subtitle: "Anime · VOSTFR/VF" },
    { title: "Solo Leveling", url: "https://anime-sama.tv/catalogue/solo-leveling/", subtitle: "Anime · VOSTFR/VF" }
  ];

  it("le cas terrain : une lettre manquante (« sesen ») est rattrapée", () => {
    const res = searchSamaCatalog(fuzzyEntries, "kekkai sesen");
    expect(res).toHaveLength(1);
    expect(res[0].title).toBe("Kekkai Sensen");
  });

  it("une lettre manquante dans le PREMIER mot (« kekai ») est rattrapée aussi", () => {
    const res = searchSamaCatalog(fuzzyEntries, "kekai");
    expect(res).toHaveLength(1);
    expect(res[0].title).toBe("Kekkai Sensen");
  });

  it("l'orthographe exacte reste du STRICT (onFuzzy non appelé)", () => {
    let fuzzyUsed = false;
    const res = searchSamaCatalog(fuzzyEntries, "kekkai sensen", {
      onFuzzy: () => {
        fuzzyUsed = true;
      }
    });
    expect(res).toHaveLength(1);
    expect(fuzzyUsed).toBe(false);
  });

  it("onFuzzy est appelé quand le rattrapage sert (observabilité terrain)", () => {
    let count = -1;
    searchSamaCatalog(fuzzyEntries, "kekkai sesen", {
      onFuzzy: (n) => {
        count = n;
      }
    });
    expect(count).toBe(1);
  });

  it("faux positifs bornés : requête inconnue → 0 ; mots courts non fléchés", () => {
    expect(searchSamaCatalog(fuzzyEntries, "zzz")).toHaveLength(0);
    expect(searchSamaCatalog(fuzzyEntries, "attack on titan")).toHaveLength(0);
    // « ice » (3 lettres) : tolérance 0 — la faute sur un mot court n'est pas rattrapée
    expect(searchSamaCatalog(fuzzyEntries, "solo ice")).toHaveLength(0);
  });

  it("la pertinence fuzzy ordonne : le plus proche d'abord", () => {
    const res = searchSamaCatalog(fuzzyEntries, "tokyo revengerz");
    expect(res[0].title).toBe("Tokyo Revengers");
  });

  it("le strict n'est JAMAIS pollué par le fuzzy (une recherche qui marche reste intacte)", () => {
    expect(searchSamaCatalog(fuzzyEntries, "solo leveling")).toHaveLength(1);
    expect(searchSamaCatalog(fuzzyEntries, "solo leveling")[0].title).toBe("Solo Leveling");
  });
});

describe("9.63h — câblage : variantes de requête + fuzzy DANS la recherche anime-sama", () => {
  it("searchAnimeSama essaie les variantes (comme va/jt) et loggue le rattrapage", () => {
    const src = fs.readFileSync(path.join(process.cwd(), "src", "bot", "services", "animeSources.ts"), "utf8");
    const fnStart = src.indexOf("async function searchAnimeSama");
    const fnEnd = src.indexOf("throw (lastError", fnStart);
    const fn = src.slice(fnStart, fnEnd);
    expect(fn).toContain("searchQueryVariants(foldTitleDiacritics(query))");
    expect(fn).toContain("recherche élargie");
    expect(fn).toContain("recherche approximative");
    // les variantes ne remplacent JAMAIS la requête d'origine (elle est première)
    expect(fn).toContain("if (i > 0)");
  });
});

describe("9.39 — sitemap : TOUT le catalogue en UNE requête (terrain : pagination)", () => {
  const SITEMAP = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://anime-sama.tv/</loc><lastmod>2026-12-11</lastmod></url>
  <url><loc>https://anime-sama.tv/catalogue/</loc></url>
  <url><loc>https://anime-sama.tv/catalogue/tokyo-revengers/</loc></url>
  <url><loc>https://anime-sama.tv/catalogue/naruto/</loc></url>
  <url><loc>https://anime-sama.tv/catalogue/soul-eater/</loc></url>
  <!-- URLs de saison/langue : exclues (seules les RACINES sont des fiches) -->
  <url><loc>https://anime-sama.tv/catalogue/tokyo-revengers/saison4/vf/</loc></url>
  <url><loc>https://anime-sama.tv/catalogue/tougen-anki/saison1/vostfr/</loc></url>
  <url><loc>https://anime-sama.tv/catalogue/the-tunnel-to-summer-the-exit-of-goodbye/film/vf/</loc></url>
  <!-- slug avec point (constaté : 2.43-seiin-koukou-danshi-volley-bu) -->
  <url><loc>https://anime-sama.tv/catalogue/2.43-seiin-koukou-danshi-volley-bu/</loc></url>
  <!-- doublon + domaine frauduleux -->
  <url><loc>https://anime-sama.tv/catalogue/naruto/</loc></url>
  <url><loc>https://anime-sama.com/catalogue/fake/</loc></url>
</urlset>`;

  it("racines officielles uniquement : saisons/films/langues exclus, doublons et fraude rejetés", () => {
    const entries = parseSamaSitemap(SITEMAP, "https://anime-sama.tv");
    expect(entries.map((e) => e.url)).toEqual([
      "https://anime-sama.tv/catalogue/tokyo-revengers/",
      "https://anime-sama.tv/catalogue/naruto/",
      "https://anime-sama.tv/catalogue/soul-eater/",
      "https://anime-sama.tv/catalogue/2.43-seiin-koukou-danshi-volley-bu/",
    ]);
    expect(titleFromSlug("tokyo-revengers")).toBe("Tokyo Revengers");
    expect(titleFromSlug("2.43-seiin-koukou-danshi-volley-bu")).toBe("2.43 Seiin Koukou Danshi Volley Bu");
  });

  it("LE cas terrain : « tokyo revengers », « naruto », « soul eater » TROUVÉS (lettres N/S/T)", () => {
    const entries = parseSamaSitemap(SITEMAP, "https://anime-sama.tv");
    expect(searchSamaCatalog(entries, "tokyo revengers")).toHaveLength(1);
    expect(searchSamaCatalog(entries, "naruto")).toHaveLength(1);
    expect(searchSamaCatalog(entries, "soul eater")).toHaveLength(1);
    expect(searchSamaCatalog(entries, "zzz")).toHaveLength(0);
  });

  it("sitemap vide/cassé → [] (le repli page catalogue prend le relais)", () => {
    expect(parseSamaSitemap("", "https://anime-sama.tv")).toEqual([]);
    expect(parseSamaSitemap("<html>pas un sitemap</html>", "https://anime-sama.tv")).toEqual([]);
  });
});
});
