import { describe, expect, it } from "vitest";
import { parseSamaCatalog, searchSamaCatalog, type SamaCatalogEntry } from "../src/bot/services/animeSources.js";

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
});
