/**
 * 9.63 — la qualité CLIQUÉE est la qualité TÉLÉCHARGÉE (+ honnêteté 720P/1080P).
 *
 * Retour terrain (Konosuba S03, Railway) : 480P et 720P demandés livraient le
 * MÊME flux 1080P de 680 922 554 octets (byte-identique), étiquette « 720P »
 * sans le moindre avertissement — la vérification d'honnêteté ne surveillait
 * que les fast lanes 480P/360P, et le téléchargement prenait la piste du
 * PREMIER miroir extractible (ansembed) sans jamais consulter le miroir qui
 * porte la piste demandée.
 *
 * Testé ici :
 *   - purs : honestQualityLabel (720→1080 détecté, 1080→720 détecté,
 *     720→720 honnête, hauteur inconnue → null, 480→720, 360) ;
 *   - câblage : piste canonique AVANT le fallback (resolveCanonicalQualityTrack
 *     + executeDirectOrFfmpegDownload), repli fallback inchangé, honnêteté
 *     TOUTE qualité (probe systématique), stockage de réutilisation sous
 *     l'étiquette RÉELLE, message « Qualité réelle » inchangé.
 */
import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";

const read = (f: string) => fs.readFileSync(path.join(process.cwd(), "nv", "src", f), "utf8");

describe("nv — 9.63 : honestQualityLabel (pur)", () => {
  it("720P demandé, hauteur 1080 détectée → « 1080P » (le mensonge du terrain)", async () => {
    const { honestQualityLabel } = await import("../nv/src/delivery.js");
    expect(honestQualityLabel("720P", 1080)).toBe("1080P");
    expect(honestQualityLabel("720P", 1920)).toBe("1080P");
    expect(honestQualityLabel("480P", 1080)).toBe("1080P");
    expect(honestQualityLabel("480P", 720)).toBe("720P");
  });

  it("écart DESCENDANT détecté aussi (1080P demandé, 720P servi)", async () => {
    const { honestQualityLabel } = await import("../nv/src/delivery.js");
    expect(honestQualityLabel("1080P", 720)).toBe("720P");
    expect(honestQualityLabel("1080P", 640)).toBe("480P");
  });

  it("honnête = null : qualité exacte, petite variation, hauteur inconnue", async () => {
    const { honestQualityLabel } = await import("../nv/src/delivery.js");
    expect(honestQualityLabel("720P", 716)).toBeNull(); // 716 px = du 720P réel
    expect(honestQualityLabel("480P", 480)).toBeNull();
    expect(honestQualityLabel("480P", 430)).toBeNull();
    expect(honestQualityLabel("360P", 350)).toBeNull();
    expect(honestQualityLabel("720P", null)).toBeNull(); // inconnu : jamais deviné
    expect(honestQualityLabel("720P", 0)).toBeNull();
    expect(honestQualityLabel("", null)).toBeNull();
  });
});

describe("nv — 9.63 : câblage de la livraison", () => {
  it("PISTE EXACTE d'abord : resolveCanonicalQualityTrack AVANT le fallback, download de CETTE URL", () => {
    const src = read("delivery.ts");
    expect(src).toContain("resolveCanonicalQualityTrack(tier, resolution)");
    expect(src).toContain("executeDirectOrFfmpegDownload(");
    // L'ordre dans le fichier : la piste canonique précède le repli fallback.
    const iCanonical = src.indexOf("resolveCanonicalQualityTrack(tier");
    const iFallback = src.indexOf("download(tier, resolution, localPath");
    expect(iCanonical).toBeGreaterThan(-1);
    expect(iCanonical).toBeLessThan(iFallback);
    // Le repli historique reste intact (disponibilité).
    expect(src).toContain("downloadWithAllMirrorsFallback(mirrors, resolution, localPath, timeoutMs, onProgress)");
  });

  it("honnêteté TOUTE qualité : probe systématique + honestQualityLabel (le 720P→1080P est rattrapé)", () => {
    const src = read("delivery.ts");
    expect(src).toContain("honestQualityLabel(resolution, probedFast.height)");
    expect(src).toContain("honestQualityLabel(resolution, probedCache.height)");
    // Le garde 480P/360P historique (hauteur inconnue → taille) est conservé.
    expect(src).toContain("fastLaneMismatch(resolution, stSize, null)");
    // L'écran qualité honnête (sonde multi-miroirs) est intact.
    const bot = read("bot.ts");
    expect(bot).toContain("Qualités réellement servies par la source (sondées)");
  });

  it("réutilisation : l'entrée est AUSSI rangée sous la qualité RÉELLE (plus de faux 720P resservi)", () => {
    const src = read("delivery.ts");
    expect(src).toContain("animeReuseKey(animeTitle, seasonTag, epNum, lang, honestLabel)");
  });

  it("9.63b : 720P → VOE D'ABORD (étiquette exacte du file_tag), avant la passe générale", () => {
    const src = read("delivery.ts");
    // Passe voe dédiée, gardée à 720P uniquement, exigeant l'étiquette EXACTE
    // (une approximation voe ne doit PAS court-circuiter la passe générale).
    expect(src).toContain("/^720P$/i.test(resolution)");
    expect(src).toContain("isVoeStyleUrl(u)");
    expect(src).toContain("voeTrack?.url && voeTrack.exact");
    // Ordre : la passe voe précède la passe canonique générale.
    const iVoe = src.indexOf("voeOnly");
    const iGeneral = src.indexOf("resolveCanonicalQualityTrack(tier, resolution)");
    expect(iVoe).toBeGreaterThan(-1);
    expect(iVoe).toBeLessThan(iGeneral);
    // La passe générale et le repli historique restent en place.
    expect(src).toContain('if (!success) {');
    expect(src).toContain("download(tier, resolution, localPath");
  });

  it("9.63b : isVoeStyleUrl (partagé) reconnaît voe/voembed et écarte les autres", async () => {
    const { isVoeStyleUrl } = await import("../src/bot/services/animeStreamExtractor.js");
    expect(isVoeStyleUrl("https://voe.sx/e/abc123")).toBe(true);
    expect(isVoeStyleUrl("https://voembed.net/e/xyz")).toBe(true);
    expect(isVoeStyleUrl("https://uqload.vc/embed-abc.html")).toBe(false);
    expect(isVoeStyleUrl("https://ansembed.net/embed-abc.html")).toBe(false);
    expect(isVoeStyleUrl("")).toBe(false);
  });

  it("message « Qualité réelle » inchangé (récap + étiquette corrigée)", () => {
    const src = read("delivery.ts");
    expect(src).toContain("Qualité réelle E${String(epNum).padStart(2, \"0\")} : ${real} (demandé ${resolution}");
    expect(src).toContain("étiquette corrigée honnêtement");
  });
});
