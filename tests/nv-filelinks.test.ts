/**
 * 9.62 — liens temporaires pour les FICHIERS REÇUS par le bot.
 *
 * Testé SANS réseau et SANS vrai Telegram :
 *   - purs : attachmentOf (photo → plus grande taille, champs malformés),
 *     sanitizeFileName (réservés Windows, traversal, contrôles, troncature),
 *     sniffHouseSignature + sniffFileType (file-type réel du dépôt),
 *     finalizeIncomingName (extension corrigée par les octets, photos
 *     horodatées, vocaux), dedupeFileName (collision → -2), textes du
 *     panier/résultat (échappement HTML, TTL, refus > 20 Mo) ;
 *   - codec : flgo/flno en aller-retour (nv-core couvre le reste) ;
 *   - câblage : dispatchUpdate (privé uniquement, bots ignorés), boutons,
 *     getFile/downloadTgFile, plafond 20 Mo, coffre ownerTgId, progression
 *     éditée, fermeture 5 min (9.62b : plus de boutons morts).
 *
 * La limite 20 Mo est celle de la Bot API (mesurée : 20 971 520 octets) —
 * aucune interaction Telegram réelle n'est simulée comme validée.
 */
import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import * as fl from "../nv/src/filelinks.js";

const repoRootDir = path.join(process.cwd());
const read = (f: string) => fs.readFileSync(path.join(repoRootDir, "nv", "src", f), "utf8");

// ─── PURS : attachmentOf ────────────────────────────────────────────────────

describe("nv — 9.62 : attachmentOf (pièce jointe entrante)", () => {
  it("document / vidéo / audio : file_id, nom, taille OPTIONNELLE, mime", () => {
    const a = fl.attachmentOf({ document: { file_id: "D1", file_name: "pack.zip", file_size: 1500, mime_type: "application/zip" } });
    expect(a).toEqual({ fileId: "D1", kind: "document", fileName: "pack.zip", sizeBytes: 1500, mimeType: "application/zip", mediaGroupId: null });
    const v = fl.attachmentOf({ video: { file_id: "V1", file_name: "clip.mp4" }, media_group_id: "mg1" });
    expect(v?.kind).toBe("video");
    expect(v?.sizeBytes).toBeNull(); // absent → null (pas une vérité)
    expect(v?.mediaGroupId).toBe("mg1");
    const b = fl.attachmentOf({ audio: { file_id: "A1", file_name: "song.mp3", file_size: 9 } });
    expect(b?.kind).toBe("audio");
  });

  it("photo : la plus GRANDE taille gagne (aire) ; vocaux/note vidéo sans nom", () => {
    const p = fl.attachmentOf({ photo: [{ file_id: "S", width: 90, height: 90 }, { file_id: "M", width: 320, height: 320 }, { file_id: "L", width: 800, height: 1200 }] });
    expect(p?.fileId).toBe("L");
    expect(p?.kind).toBe("photo");
    expect(p?.fileName).toBeNull();
    expect(p?.mimeType).toBe("image/jpeg");
    const vo = fl.attachmentOf({ voice: { file_id: "VO1", duration: 12, mime_type: "audio/ogg" } });
    expect(vo?.kind).toBe("voice");
    expect(vo?.fileName).toBeNull();
    const vn = fl.attachmentOf({ video_note: { file_id: "VN1", length: 320 } });
    expect(vn?.kind).toBe("video_note");
  });

  it("sans pièce jointe / champs malformés → null (jamais d'invention)", () => {
    expect(fl.attachmentOf({ text: "salut" })).toBeNull();
    expect(fl.attachmentOf({})).toBeNull();
    expect(fl.attachmentOf(null)).toBeNull();
    expect(fl.attachmentOf({ document: { file_id: "" } })).toBeNull();
    expect(fl.attachmentOf({ document: { file_name: "x.zip" } })).toBeNull(); // pas de file_id
    expect(fl.attachmentOf({ photo: [] })).toBeNull();
    expect(fl.attachmentOf({ photo: [{ nope: 1 }] })).toBeNull(); // aucun file_id valide
    expect(fl.attachmentOf({ photo: [{ nope: 1 }, { file_id: "P" }] })?.fileId).toBe("P"); // un seul valide suffit
  });
});

// ─── PURS : sanitizeFileName ────────────────────────────────────────────────

describe("nv — 9.62 : sanitizeFileName (Windows-safe)", () => {
  it("noms réservés Windows neutralisés (CON, PRN, COM1…)", () => {
    expect(fl.sanitizeFileName("CON")).toBe("_CON");
    expect(fl.sanitizeFileName("con.txt")).toBe("_con.txt");
    expect(fl.sanitizeFileName("COM1.mp4")).toBe("_COM1.mp4");
    expect(fl.sanitizeFileName("prn")).toBe("_prn");
  });

  it("traversal et séparateurs neutralisés, contrôles supprimés, blancs resserrés", () => {
    // Séparateurs → espaces PUIS points/espaces de tête retirés : jamais de
    // composant « .. » en tête (traversal neutralisé deux fois).
    expect(fl.sanitizeFileName("..\\..\\windows\\evil.exe")).toBe("windows evil.exe");
    expect(fl.sanitizeFileName("../../etc/passwd")).toBe("etc passwd");
    expect(fl.sanitizeFileName("a/b:c*d?e\"f<g>h|i")).toBe("a b c d e f g h i");
    // Contrôle → espace (jamais supprimé silencieusement : le nom reste lisible).
    expect(fl.sanitizeFileName("fich\u0000ier\u0007.mp4")).toBe("fich ier .mp4");
    expect(fl.sanitizeFileName("  mon   vidéo  .mp4 ")).toBe("mon vidéo .mp4");
  });

  it("points/espaces finaux retirés, troncature 80 sur frontière sûre, fallback", () => {
    expect(fl.sanitizeFileName("nom...")).toBe("nom");
    expect(fl.sanitizeFileName("nom . ")).toBe("nom");
    const long = "a".repeat(200);
    expect(fl.sanitizeFileName(long).length).toBe(80);
    // Troncature qui coupe un surrogate pair : pas de demi-caractère orphelin.
    const emoji = "😀".repeat(51); // 102 code units → coupure à 80 sur un demi-pair
    const cut = fl.sanitizeFileName(emoji);
    const last = cut.charCodeAt(cut.length - 1);
    expect(last < 0xd800 || last > 0xdbff).toBe(true); // pas de HIGH orphelin en fin
    expect(cut.length % 2).toBe(0); // que des paires complètes
    expect(fl.sanitizeFileName("")).toBe("fichier");
    expect(fl.sanitizeFileName("???")).toBe("fichier");
  });
});

// ─── PURS : type réel par octets ────────────────────────────────────────────

describe("nv — 9.62 : type RÉEL des octets (file-type du dépôt + repli maison)", () => {
  it("sniffHouseSignature : zip, jpeg, png, pdf, ogg (vocaux), mp3, webp", () => {
    expect(fl.sniffHouseSignature(Buffer.from("PK\x03\x04rest", "latin1"))).toEqual({ mime: "application/zip", ext: "zip" });
    expect(fl.sniffHouseSignature(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]))?.ext).toBe("jpg");
    expect(fl.sniffHouseSignature(Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2]))?.ext).toBe("png");
    expect(fl.sniffHouseSignature(Buffer.from("%PDF-1.7", "latin1"))?.ext).toBe("pdf");
    expect(fl.sniffHouseSignature(Buffer.from("OggSxxxx", "latin1"))?.ext).toBe("ogg");
    expect(fl.sniffHouseSignature(Buffer.from("ID3tag", "latin1"))?.ext).toBe("mp3");
    expect(fl.sniffHouseSignature(Buffer.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45]))?.ext).toBe("webp");
    expect(fl.sniffHouseSignature(Buffer.from("<html>faux</html>"))).toBeNull();
    expect(fl.sniffHouseSignature(Buffer.alloc(2))).toBeNull();
  });

  it("sniffFileType : file-type RÉEL (déjà dans le dépôt) — zip détecté", async () => {
    const r = await fl.sniffFileType(Buffer.from("PK\x03\x04contenu-binaire-faux-mais-magique", "latin1"));
    expect(r?.mime).toBe("application/zip");
    expect(r?.ext).toBe("zip");
    // HTML (faux MIME Telegram classique) → inconnu des deux renifleurs.
    expect(await fl.sniffFileType(Buffer.from("<html>404</html>"))).toBeNull();
  });
});

// ─── PURS : renommage final + dédoublonnage ─────────────────────────────────

describe("nv — 9.62 : finalizeIncomingName + dedupeFileName", () => {
  it("extension CORRIGÉE d'après les octets réels (faux .txt qui est un zip)", () => {
    expect(fl.finalizeIncomingName({ originalName: "clip.txt", sniffed: { mime: "video/mp4", ext: "mp4" }, kind: "document" })).toBe("clip.mp4");
    expect(fl.finalizeIncomingName({ originalName: "archive.zip", sniffed: { mime: "application/zip", ext: "zip" }, kind: "document" })).toBe("archive.zip"); // cohérent → inchangé
    expect(fl.finalizeIncomingName({ originalName: "sansext", sniffed: { mime: "application/zip", ext: "zip" }, kind: "document" })).toBe("sansext.zip");
    expect(fl.finalizeIncomingName({ originalName: "SONG.MP3", sniffed: { mime: "audio/mpeg", ext: "mp3" }, kind: "audio" })).toBe("SONG.MP3");
    expect(fl.finalizeIncomingName({ originalName: "nom.zip", sniffed: null, kind: "document" })).toBe("nom.zip"); // pas de sniff → tel quel
  });

  it("PHOTO sans nom → photo-<horodatage>.jpg ; vocal → message-vocal-… (ext des octets)", () => {
    const now = new Date(2025, 11, 3, 14, 25, 30);
    expect(fl.finalizeIncomingName({ originalName: null, sniffed: { mime: "image/jpeg", ext: "jpg" }, kind: "photo", now })).toBe("photo-2025-12-03-142530.jpg");
    expect(fl.finalizeIncomingName({ originalName: null, sniffed: { mime: "audio/ogg", ext: "opus" }, kind: "voice", now })).toBe("message-vocal-2025-12-03-142530.opus");
    expect(fl.finalizeIncomingName({ originalName: null, sniffed: { mime: "video/mp4", ext: "mp4" }, kind: "video_note", now })).toBe("note-video-2025-12-03-142530.mp4");
    expect(fl.compactStamp(now)).toBe("2025-12-03-142530");
  });

  it("collision dans le lot → -2, -3 (clé = forme coffre [a-zA-Z0-9._-])", () => {
    const taken = new Set<string>();
    expect(fl.dedupeFileName("mon.mp4", taken)).toBe("mon.mp4");
    expect(fl.dedupeFileName("mon.mp4", taken)).toBe("mon-2.mp4");
    expect(fl.dedupeFileName("mon.mp4", taken)).toBe("mon-3.mp4");
    // Deux noms JOLIS distincts mais IDENTIQUES en forme coffre (espace → _)
    // → dédoublonnés : pas de télescopage disque.
    const taken2 = new Set<string>();
    expect(fl.dedupeFileName("mon fichier.mp4", taken2)).toBe("mon fichier.mp4");
    expect(fl.dedupeFileName("mon_fichier.mp4", taken2)).toBe("mon_fichier-2.mp4");
    // Sans extension.
    const taken3 = new Set<string>();
    expect(fl.dedupeFileName("nom", taken3)).toBe("nom");
    expect(fl.dedupeFileName("nom", taken3)).toBe("nom-2");
  });
});

// ─── PURS : textes du panier et du résultat ─────────────────────────────────

describe("nv — 9.62 : textes (question, résultat, échappement, 20 Mo)", () => {
  it("question : compte, poids, avertissement trop volumineux, TTL réel", () => {
    const items = [
      { att: { fileId: "a", kind: "video" as const, fileName: "clip.mp4", sizeBytes: 8_500_000, mimeType: null, mediaGroupId: null }, tooBig: false },
      { att: { fileId: "b", kind: "document" as const, fileName: "gros.zip", sizeBytes: 90_000_000, mimeType: null, mediaGroupId: null }, tooBig: true },
    ];
    const text = fl.basketQuestionText(items, 30);
    expect(text).toContain("<b>2 fichier(s) reçu(s)</b>");
    expect(text).toContain("9 Mo"); // fmtSize → fmtMB du dépôt : Mo entiers
    // Taille inconnue (file_size OPTIONNEL) ≠ « 0 Mo » (retour terrain).
    const inconnu = fl.basketQuestionText(
      [{ att: { fileId: "z", kind: "video" as const, fileName: "x.mp4", sizeBytes: null, mimeType: null, mediaGroupId: null }, tooBig: false }],
      30,
    );
    expect(inconnu).toContain("taille inconnue");
    expect(text).toContain("1 trop volumineux");
    expect(text).toContain("gros.zip");
    expect(text).toContain("30 min glissantes");
    expect(text).toContain("Appuie sur le bouton ci-dessous");
    expect(text).toContain("5 min");
  });

  it("résultat : liens cliquables échappés + refus avec RAISON + TTL", () => {
    const outcomes = [
      { name: "mon <clip>.mp4", ok: true, url: "https://nv.example/d/abc", sizeBytes: 8_200_000 },
      { name: "gros.zip", ok: false, reason: "trop volumineux (90 Mo — limite Telegram Bot API : 20 Mo)" },
    ];
    const text = fl.basketResultText(outcomes, 30);
    expect(text).toContain("<b>1 lien(s) généré(s)</b>");
    expect(text).toContain('<a href="https://nv.example/d/abc">mon &lt;clip&gt;.mp4</a>');
    expect(text).toContain("8 Mo");
    expect(text).toContain("1 refusé(s)");
    expect(text).toContain("limite Telegram Bot API : 20 Mo");
    // Petit fichier : Ko visibles, jamais « 0 Mo ».
    const petit = fl.basketResultText([{ name: "note.txt", ok: true, url: "https://nv.example/d/x", sizeBytes: 4000 }], 30);
    expect(petit).toContain("4 Ko");
    // Tout échec → message honnête, pas de faux succès.
    const vide = fl.basketResultText([{ name: "x", ok: false, reason: "indisponible" }], 30);
    expect(vide).toContain("Aucun lien généré");
    expect(vide).not.toContain("lien(s) généré(s)");
  });

  it("fmtSize : petits fichiers VISIBLES (4 Ko ≠ « 0 Mo », retour terrain)", () => {
    expect(fl.fmtSize(4000)).toBe("4 Ko");
    expect(fl.fmtSize(500)).toBe("500 o");
    expect(fl.fmtSize(4_000_000)).toBe("4 Mo");
    expect(fl.fmtSize(8_500_000)).toBe("9 Mo");
    expect(fl.fmtSize(-1)).toBe("?");
    expect(fl.fmtSize(Number.NaN)).toBe("?");
  });

  it("basketItemLabel : nom propre, sinon libellé parlant par type", () => {
    expect(fl.basketItemLabel({ fileId: "x", kind: "document", fileName: "a??b.zip", sizeBytes: null, mimeType: null, mediaGroupId: null })).toBe("a b.zip");
    expect(fl.basketItemLabel({ fileId: "x", kind: "voice", fileName: null, sizeBytes: null, mimeType: null, mediaGroupId: null })).toBe("message vocal");
    expect(fl.basketItemLabel({ fileId: "x", kind: "photo", fileName: null, sizeBytes: null, mimeType: null, mediaGroupId: null })).toBe("photo");
  });
});

// ─── Codec callbacks ────────────────────────────────────────────────────────

describe("nv — 9.62 : codec panier (flgo/flno)", () => {
  it("aller-retour + codes courts distincts (≤ 64 octets)", async () => {
    const { encodeCb, decodeCb } = await import("../nv/src/cb.js");
    expect(encodeCb({ scope: "flgo" })).toBe("fl");
    expect(encodeCb({ scope: "flno" })).toBe("flx");
    expect(decodeCb("fl")).toEqual({ scope: "flgo" });
    expect(decodeCb("flx")).toEqual({ scope: "flno" });
    expect(decodeCb("fl|1")).toBeNull(); // pas de payload
    expect(encodeCb({ scope: "flgo" }).length).toBeLessThanOrEqual(64);
  });
});

// ─── Câblage (sources) ──────────────────────────────────────────────────────

describe("nv — 9.62 : câblage des sources", () => {
  it("dispatchUpdate : fichiers en PRIVÉ uniquement, jamais d'un autre bot, avant le texte", () => {
    const src = read("bot.ts");
    expect(src).toContain('update.message.chat?.type === "private"');
    expect(src).toContain("!from?.is_bot");
    expect(src).toContain("handleIncomingFile(chatId, msg, fromId)");
  });

  it("panier : question éditée en place, boutons flgo/flno, fenêtre 5 min, plafond 20", () => {
    const src = read("bot.ts");
    expect(src).toContain("BASKET_WINDOW_MS");
    expect(src).toContain("BASKET_MAX_ITEMS");
    expect(src).toContain('encodeCb({ scope: "flgo" })');
    expect(src).toContain('encodeCb({ scope: "flno" })');
    expect(src).toContain("✖️ Annuler");
    expect(src).toContain("5 min sans nouveau fichier");
  });

  it("génération : SÉQUENTIELLE, coffre avec ownerTgId, moveFile, progression éditée", () => {
    const src = read("bot.ts");
    expect(src).toContain("processBasketItem(item, fromId, taken)");
    expect(src).toContain("registerTempDownload(tmpPath, finalName");
    expect(src).toContain("moveFile: true");
    expect(src).toContain("ownerTgId: fromId");
    expect(src).toContain("⏳ Préparation des");
    expect(src).toContain("generateFileLinks(chatId, messageId, fromId, callbackId)");
  });

  it("limites honnêtes : 20 Mo exacts (20 971 520), refus file_size ET getFile, repli sans URL publique", () => {
    const src = read("bot.ts");
    const fl = read("filelinks.ts");
    expect(fl).toContain("TG_FILE_MAX_BYTES = 20 * 1024 * 1024");
    expect(src).toContain("api.getFile(att.fileId)");
    expect(src).toContain("api.downloadTgFile(ref.file_path, TG_FILE_MAX_BYTES)");
    expect(src).toContain("indisponible côté Telegram");
    expect(src).toContain("NV_PUBLIC_URL n'est pas configuré — aucun fichier conservé");
  });

  it("tg.ts : getFile + downloadTgFile (plafond sur les OCTETS, pas le content-length)", () => {
    const src = read("tg.ts");
    expect(src).toContain('this.call<TgFileRef>("getFile"');
    expect(src).toContain("file/bot${this.token}/${filePath}");
    expect(src).toContain("buf.length > maxBytes");
    expect(src).toContain("interface TgFileRef");
  });

  it("9.62c : les boutons ne DISPARAISSENT plus — édition avec clavier renvoyé, 1er fichier PAS d'édition", () => {
    const src = read("bot.ts");
    // Bot API : une édition sans reply_markup RETIRE les boutons → toute
    // édition du panier renvoie basketKeyboard() (symptôme terrain : boutons
    // partis en < 1 s juste après l'envoi de la question).
    expect(src).toContain("function basketKeyboard()");
    expect(src).toContain("basketQuestionText(basket.items, getLinkTtlMinutes(), extra), basketKeyboard()");
    // Le 1er fichier vient d'être envoyé avec le bon texte : RIEN n'est
    // édité (l'ancienne édition immédiate retirait les boutons).
    expect(src).toContain("basket.items.length > 1 || extra");
    // Tailles réelles transmises au résultat (plus d'arrondi « 0 Mo »).
    expect(src).toContain("sizeBytes: rec.sizeBytes");
  });

  it("9.62b : AUCUN SILENCE — toast au clic, fermeture/expération essentielles avec boutons retirés, échecs loggés", () => {
    const src = read("bot.ts");
    // Retour VISUEL immédiat au clic (jamais l'impression d'un bouton mort).
    expect(src).toContain('answerCallbackQuery(callbackId, "⏳ Génération des liens…")');
    // Panier fermé/expiré : édition ESSENTIELLE + boutons RETIRÉS + repli.
    expect(src).toContain('closeFileBasket(chatId, "⏹️ Panier fermé (5 min sans nouveau fichier)');
    expect(src).toContain('"⏹️ Panier expiré — renvoie le fichier pour recommencer."');
    expect(src).toContain("{ inline_keyboard: [] }, true");
    // Chaque échec d'item est loggé (diagnostic terrain), le silence total est CRITIQUE.
    expect(src).toContain("getFile refusé pour");
    expect(src).toContain("téléchargement échoué pour");
    expect(src).toContain("échec «");
    expect(src).toContain("CRITIQUE — livraison impossible");
  });

  it("téléchargements jamais parallèles : boucle await séquentielle", () => {
    const src = read("bot.ts");
    const bloc = src.slice(src.indexOf("async function generateFileLinks"), src.indexOf("async function handleCallback"));
    expect(bloc).toContain("for (const item of basket.items)");
    expect(bloc).toContain("outcomes.push(await processBasketItem");
    expect(bloc).not.toContain("Promise.all");
  });
});
