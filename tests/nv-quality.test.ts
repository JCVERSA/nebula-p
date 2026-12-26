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
    expect(src).toContain("resolveCanonicalQualityTrack(");
    expect(src).toContain("executeDirectOrFfmpegDownload(");
    // L'ordre dans le fichier : la piste canonique précède le repli fallback.
    const iCanonical = src.indexOf("resolveCanonicalQualityTrack(");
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

  it("9.63c : chaîne owner 720→480→1080 — 480P EXACTE avant l'approximation 1080P (dernier recours)", () => {
    const src = read("delivery.ts");
    // Passe générale : pour 720P, seule l'étiquette EXACTE est acceptée ;
    // l'approximation est mémorisée en RÉSERVE (approxTrack).
    expect(src).toContain("!strictLane || canonical.exact");
    expect(src).toContain("approxTrack = canonical");
    // Chaîne : descendant exact (720→480, 480→360) tenté AVANT l'approximation.
    const iDown = src.indexOf("resolveCanonicalQualityTrack(tier, downshift, undefined, resolveOpts)");
    const iApprox = src.indexOf("approxTrack?.url");
    expect(iDown).toBeGreaterThan(-1);
    expect(iDown).toBeLessThan(iApprox);
    expect(src).toContain("${resolution} indisponible → ${downshift} servie (chaîne ${resolution}→${downshift}→approximation en dernier recours)");
    expect(src).toContain("720P et 480P introuvables — dernier recours");
  });

  it("9.63c : bouton 720P affiché SEULEMENT si voe confirme une piste exacte (sinon masquée)", () => {
    const src = read("bot.ts");
    expect(src).toContain('labels.includes("720P")');
    expect(src).toContain("isVoeStyleUrl(u)");
    expect(src).toContain('resolveCanonicalQualityTrack(voeMirrors, "720P"');
    expect(src).toContain("720P masquée — ${voeWhy}");
    expect(src).toContain('let voeWhy = "pas de piste 720P exacte sur voe"');
    expect(src).toContain("720P vérifiée sur voe");
  });

  it("9.63c : la livraison sonde avec le MÊME référent que la sonde (refererHint)", () => {
    const src = read("delivery.ts");
    const bot = read("bot.ts");
    expect(src).toContain("refererHint?: string");
    expect(src).toContain("params.refererHint ? { refererHint: params.refererHint } : {}");
    // Toutes les passes canoniques reçoivent les options (voe + générale +
    // 480P) — appels multi-lignes (prettier) : on compte les usages de
    // resolveOpts (définition + 3 appels) et on vérifie chaque appel.
    const uses = (src.match(/resolveOpts/g) || []).length;
    expect(uses).toBeGreaterThanOrEqual(4);
    expect(src).toContain("voeOnly,");
    expect(src).toContain("resolveCanonicalQualityTrack(tier, downshift, undefined, resolveOpts)");
    // Le lot porte le référent (page saison).
    expect(bot).toContain("refererHint: novabox.selectedSeason?.url ?? undefined");
  });

  it("9.63c : cache menteur écarté (fichier PLUS HAUT que la demande → retéléchargement)", () => {
    const src = read("delivery.ts");
    expect(src).toContain("qualityRankOf(realCache) > qualityRankOf(resolution)");
    expect(src).toContain("la qualité demandée est retéléchargée");
  });

  it("9.63c : qualityRankOf (pur) : comparaison demandé vs réel", async () => {
    const { qualityRankOf } = await import("../nv/src/delivery.js");
    expect(qualityRankOf("1080P")).toBeGreaterThan(qualityRankOf("720P"));
    expect(qualityRankOf("720P")).toBeGreaterThan(qualityRankOf("480P"));
    expect(qualityRankOf("480P")).toBeGreaterThan(qualityRankOf("360P"));
    expect(qualityRankOf("SOURCE")).toBe(0); // hauteur inconnue → jamais « plus haut »
    expect(qualityRankOf("")).toBe(0);
  });

  it("9.63c : passe voe JOURNALISÉE (aucun échec silencieux — diagnostic terrain)", () => {
    const src = read("delivery.ts");
    expect(src).toContain("aucun lecteur voe dans ce lot");
    expect(src).toContain("pas d'étiquette exacte (trouvé");
    expect(src).toContain("aucune piste extraite");
    expect(src).toContain("sonde échouée");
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
    const iGeneral = src.indexOf("let approxTrack");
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

  it("9.63d : étiquette synthétique JAMAIS acceptée comme exacte (requireRealLabel — master muet ≠ 720P)", () => {
    const src = read("delivery.ts");
    const bot = read("bot.ts");
    const ext = fs.readFileSync(path.join(process.cwd(), "src", "bot", "services", "animeStreamExtractor.ts"), "utf8");
    // l'option existe et le mode strict ignore un flux sans étiquette réelle
    expect(ext).toContain("requireRealLabel?: boolean");
    expect(ext).toContain("options.requireRealLabel && !(extracted.availableTracks && extracted.availableTracks.length > 0)");
    // les TROIS sondes 720P l'exigent : passe voe, passe générale, porte écran
    expect(src).toContain("requireRealLabel: true"); // ×2 (voe + générale 720P)
    expect((src.match(/requireRealLabel: true/g) || []).length).toBe(2);
    expect((bot.match(/requireRealLabel: true/g) || []).length).toBe(1);
  });

  it("9.63d : échec voe NOMMÉ — deux référents essayés, chaque issue journalisée", () => {
    const ext = fs.readFileSync(path.join(process.cwd(), "src", "bot", "services", "animeStreamExtractor.ts"), "utf8");
    const bot = read("bot.ts");
    // 2e tentative SANS référent (certains fronts voe rejettent les référents externes)
    expect(ext).toContain('options.refererHint || "https://nakanime.tv/"');
    expect(ext).toContain("voeRefererAttempts");
    // chaque échec est nommé : page non-200, fetch échoué, page muette, master illisible
    expect(ext).toContain("voe : page ${resp.status}");
    expect(ext).toContain("voe : fetch échoué sur ${voeHost}");
    expect(ext).toContain("lu mais aucun payload/m3u8 exploitable");
    expect(ext).toContain("pistes HLS ${voeTracks.length");
    expect(ext).toContain("ILLISIBLES (0 variante");
    expect(ext).toContain("repêché par scan générique");
    // la porte distingue « voe muet » et « voe sondé sans 720P »
    expect(bot).toContain("voe sondé mais sans piste 720P exacte");
    expect(bot).toContain("voe muet (extraction voe échouée");
  });

  it("9.63d : le masquage 720P est EXPLIQUÉ sur l'écran qualité (plus de « disparition »)", () => {
    const bot = read("bot.ts");
    expect(bot).toContain("masked720?: string");
    expect(bot).toContain("maskedNote");
    expect(bot).toContain("720P masquée</b> — ${esc(scan.masked720)}");
  });

  it("9.63e : audio séparé FUSIONNÉ — audioUrl propagé dans les 4 passes + fichier muet rejeté", () => {
    const src = read("delivery.ts");
    const ext = fs.readFileSync(path.join(process.cwd(), "src", "bot", "services", "animeStreamExtractor.ts"), "utf8");
    const hls = fs.readFileSync(path.join(process.cwd(), "src", "bot", "services", "hlsDownloader.ts"), "utf8");
    // le téléchargeur fusionne : paramètre audio, pool commun, mapping explicite
    expect(hls).toContain("audioPlaylistUrl?: string");
    expect(hls).toContain("deriveAudioPlaylistUrl(resolved.mediaPlaylistUrl)");
    expect(hls).toContain("allSegments");
    expect(hls).toContain('"-map", "0:v:0", "-map", "1:a:0"');
    expect(hls).toContain("un fichier muet n'est pas une livraison");
    // l'échec audio = échec du téléchargement (jamais de fichier muet servi)
    expect(hls).toContain("Playlist audio séparé INJOIGNABLE");
    // les pistes et le match canonique portent l'audioUrl jusqu'à la livraison
    expect(ext).toContain("audioUrl?: string");
    expect((ext.match(/audioUrl\?: string/g) || []).length).toBeGreaterThanOrEqual(2);
    expect(ext).toContain("deriveAudioPlaylistUrl(streamUrl)");
    expect(ext).toContain("stream.audioUrl");
    // les 4 passes de livraison passent l'audioUrl au téléchargeur
    expect(src).toContain("audioUrl: voeTrack.audioUrl");
    expect(src).toContain("audioUrl: canonical.audioUrl");
    expect(src).toContain("audioUrl: altDown.audioUrl");
    expect(src).toContain("audioUrl: approxTrack.audioUrl");
    // filet de sécurité : un fichier livré muet est REJETÉ (retour fail honnête)
    expect(src).toContain("hasAudio === false");
    expect(src).toContain("rejet honnête (honnêteté 9.63e)");
    expect(src).toContain('error: "fichier sans piste audio (variante vidéo-seule)"');
  });

  it("9.63f : « 720P légère » — bouton dédié, recette CRF, clé de cache séparée, repli source", () => {
    const src = read("delivery.ts");
    const bot = read("bot.ts");
    const tool = fs.readFileSync(path.join(process.cwd(), "src", "bot", "services", "mediaToolkit.ts"), "utf8");
    // recette : x264 CRF + audio COPIÉ + progression live (time=/durée)
    expect(tool).toContain("buildLight720Args");
    expect(tool).toContain("reencodeLight720");
    expect(tool).toContain('"-c:a", "copy"');
    expect(tool).toContain("time=(\\d+):(\\d+):(\\d+(?:\\.\\d+)?)");
    // livraison : jeton interne 720PL → demande 720P, clé dédiée 720PL
    expect(src).toContain('lightRequest = /^720PL$/i.test(params.resolution)');
    expect(src).toContain('const resolution = lightRequest ? "720P" : params.resolution;');
    expect(src).toContain('animeReuseKey(animeTitle, seasonTag, epNum, lang, "720PL")');
    // recompression UNIQUEMENT si le fichier servi est du 720P ;
    // échec d'encodage → la 720P source est livrée (jamais d'épisode perdu)
    expect(src).toContain("lightRequest && (!honestLabel || honestLabel === \"720P\")");
    expect(src).toContain("livraison de la 720P source (honnêteté)");
    expect(src).toContain("reencodeLight720(localPath, lightPath");
    expect(src).toContain("onProgress: (pct) => deps.onProgress?.(epNum, pct)");
    // la clé « 720P » garde la VRAIE source ; le léger vit sous SA clé
    expect(src).toContain("storeMediaReuse(storeKey, localPath, finalFilename)");
    expect(src).toContain("honestLabel && !lightRequest");
    // écran : bouton seulement quand la 720P est confirmée, promesse écrite
    expect(bot).toContain('scan.labels.includes("720P")');
    expect(bot).toContain('encodeCb({ scope: "dl", quality: "720PL" })');
    expect(bot).toContain("🪶 720P légère");
    expect(bot).toContain("720P légère = la même 720P recompressée");
    expect(bot).toContain('const qualityDisplay = (q: string): string');
  });

  it("9.63g : la course probeVideoInfo est morte — DEUX probes attendus, cache muet écarté", () => {
    const src = read("delivery.ts");
    const tool = fs.readFileSync(path.join(process.cwd(), "src", "bot", "services", "mediaToolkit.ts"), "utf8");
    // la sonde attend la fermeture des DEUX probes avant de conclure hasAudio
    expect(tool).toContain("closed >= 2");
    expect(tool).toContain("trackClosed(p, () => {");
    expect(tool).toContain("trackClosed(pa);");
    // l'ancien résolu-à-la-fermeture-vidéo n'existe plus
    expect(tool).not.toContain("p.on(\"close\", () => {\n        clearTimeout(timer);");
    // cache MUET (rangé avant la fusion audio) : écarté → retéléchargement
    expect(src).toContain("cacheMute = probedCache.height !== null && probedCache.hasAudio === false;");
    expect(src).toContain("fichier SANS piste audio (rangé avant la fusion audio) — retéléchargement.");
  });

  it("9.63i : chaîne descendante GÉNÉRALISÉE — 480P demandé ne livre plus de 1080P direct (Roshidere E05)", () => {
    const src = read("delivery.ts");
    // la règle 9.63c (exacte seule + réserve) couvre désormais 480P/360P
    expect(src).toContain('const strictLane = /^(720|480|360)P$/i.test(resolution);');
    expect(src).toContain('const downshiftOf: Record<string, string> = { "720P": "480P", "480P": "360P" };');
    expect(src).toContain("strictLane && downshift");
    // 1080P reste en approximation honnête immédiate (hors fast lanes)
    expect(src).toContain("1080P inchangé (approx honnête)");
  });

  it("9.63i : garde anti-poubelle — un « succès » de 36 Ko n'est pas un succès (sendvid E04/E06)", () => {
    const ext = fs.readFileSync(path.join(process.cwd(), "src", "bot", "services", "animeStreamExtractor.ts"), "utf8");
    expect(ext).toContain("export const MIN_PLAUSIBLE_MEDIA_BYTES = 2 * 1024 * 1024;");
    expect(ext).toContain("export function isPlausibleMediaBytes(n: number): boolean");
    // la boucle miroir : fichier dérisoire → miroir SUIVANT (nommé dans le log)
    expect(ext).toContain("if (dlSuccess && isPlausibleMediaBytes(finalSize))");
    expect(ext).toContain("a produit un fichier DÉRISOIRE");
    // la branche direct_mp4 : idem — jamais servi
    expect(ext).toContain("Fichier direct dérisoire");
  });

  it("message « Qualité réelle » inchangé (récap + étiquette corrigée)", () => {
    const src = read("delivery.ts");
    expect(src).toContain("Qualité réelle E${String(epNum).padStart(2, \"0\")} : ${real} (demandé ${resolution}");
    expect(src).toContain("étiquette corrigée honnêtement");
  });
});
