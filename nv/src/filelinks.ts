/**
 * nv — filelinks.ts : liens temporaires pour les FICHIERS REÇUS (9.62).
 *
 * Mission : quand un utilisateur envoie un fichier AU bot (zip, mp4, mp3,
 * photo, vocal…), le bot propose de générer un lien temporaire de
 * téléchargement — même coffre que les épisodes (/d/, TTL glissante, purge,
 * sidecars anti-crash : ZÉRO système parallèle).
 *
 * Ce module est PUR (testable sans réseau) :
 *   - attachmentOf : extrait la pièce jointe d'un message (photo → la plus
 *     GRANDE taille ; document/vidéo/audio/vocal/note vidéo) ;
 *   - sanitizeFileName : nom Windows-safe (noms réservés CON/PRN…, pièges de
 *     chemin, caractères de contrôle, troncature 80) ;
 *   - sniffFileType : type RÉEL par octets magiques — file-type (déjà
 *     dépendance du dépôt, import dynamique) avec repli maison (images,
 *     zip, pdf) si la lib est indisponible au runtime ;
 *   - finalizeIncomingName : renommage propre — nom d'origine nettoyé,
 *     extension CORRIGÉE d'après les octets réels (un faux .txt qui est un
 *     mp4 devient .mp4), photos sans nom → photo-2025-12-03-1425.jpg ;
 *   - dedupeFileName : collision → -2, -3… ;
 *   - basketQuestionText / basketResultText : textes HTML du panier et du
 *     résultat.
 *
 * Limites HONNÊTES (documentées, jamais contournées en silence) :
 *   - Bot API : un bot télécharge ≤ 20 Mo par fichier (20 971 520 octets,
 *     limite MESURÉE) → refus explicite, le reste du panier continue ;
 *   - file_size est OPTIONNEL dans l'update : l'échec de getFile reste
 *     l'autorité finale.
 *   - Le flux (panier, timers, upload) vit dans bot.ts (état de session).
 */
import { fmtMB } from "./ui.js";

/** Limite Bot API (mesurée au byte près) : 20 MiB = 20 971 520 octets. */
export const TG_FILE_MAX_BYTES = 20 * 1024 * 1024;
/**
 * Fenêtre du panier : 5 min sans nouveau fichier → fermeture (retour terrain
 * 9.62 : 2 min coupaient l'utilisateur en pleine préparation — les boutons
 * restaient affichés mais MORTS, et l'édition « panier fermé » pouvait être
 * ignorée par la porte anti-flood : cliquer ne faisait RIEN).
 */
export const BASKET_WINDOW_MS = 5 * 60_000;
/** Plafond du panier (au-delà : fichier ignoré, panier affiche l'info). */
export const BASKET_MAX_ITEMS = 20;
/** Longueur max du nom affiché (code units UTF-16, frontière sûre). */
export const FILE_NAME_MAX = 80;

// ─── Pièce jointe entrante ──────────────────────────────────────────────────

export interface IncomingAttachment {
  fileId: string;
  kind: "document" | "video" | "audio" | "voice" | "video_note" | "photo";
  /** Nom d'origine — ABSENT pour photos/vocaux/note vidéo (généré ensuite). */
  fileName: string | null;
  /** OPTIONNEL dans l'update (jamais une vérité). */
  sizeBytes: number | null;
  mimeType: string | null;
  mediaGroupId: string | null;
}

/**
 * PUR : pièce jointe d'un message (null si le message n'en porte pas).
 * Photo → la plus GRANDE taille (aire, à égalité la dernière) : meilleure
 * qualité disponible. Champs malformés → null (jamais d'invention).
 */
export function attachmentOf(msg: unknown): IncomingAttachment | null {
  if (!msg || typeof msg !== "object") return null;
  const m = msg as {
    document?: unknown;
    video?: unknown;
    audio?: unknown;
    voice?: unknown;
    video_note?: unknown;
    photo?: unknown;
    media_group_id?: unknown;
  };
  const meta = (
    v: unknown,
  ): {
    fileId: string;
    fileName: string | null;
    sizeBytes: number | null;
    mimeType: string | null;
  } | null => {
    if (!v || typeof v !== "object") return null;
    const fileId = (v as { file_id?: unknown }).file_id;
    if (typeof fileId !== "string" || !fileId) return null;
    const fileName = (v as { file_name?: unknown }).file_name;
    const file_size = (v as { file_size?: unknown }).file_size;
    const mime = (v as { mime_type?: unknown }).mime_type;
    return {
      fileId,
      fileName: typeof fileName === "string" && fileName ? fileName : null,
      sizeBytes:
        typeof file_size === "number" && Number.isFinite(file_size) && file_size >= 0
          ? file_size
          : null,
      mimeType: typeof mime === "string" && mime ? mime : null,
    };
  };
  const mg = typeof m.media_group_id === "string" && m.media_group_id ? m.media_group_id : null;
  for (const kind of ["document", "video", "audio"] as const) {
    const info = meta(m[kind]);
    if (info) return { ...info, kind, mediaGroupId: mg };
  }
  // Vocaux et notes vidéo : pas de file_name.
  for (const kind of ["voice", "video_note"] as const) {
    const info = meta(m[kind]);
    if (info) return { ...info, fileName: null, kind, mediaGroupId: mg };
  }
  if (Array.isArray(m.photo) && m.photo.length > 0) {
    let best: { fileId: string; w: number; h: number } | null = null;
    for (const p of m.photo) {
      if (!p || typeof p !== "object") continue;
      const fileId = (p as { file_id?: unknown }).file_id;
      if (typeof fileId !== "string" || !fileId) continue;
      const w = Number((p as { width?: unknown }).width) || 0;
      const h = Number((p as { height?: unknown }).height) || 0;
      if (!best || w * h >= best.w * best.h) best = { fileId, w, h };
    }
    if (best) {
      const size = meta(m.photo[m.photo.length - 1]);
      return {
        fileId: best.fileId,
        kind: "photo",
        fileName: null,
        sizeBytes: size?.sizeBytes ?? null,
        mimeType: "image/jpeg", // Telegram : photos = JPEG
        mediaGroupId: mg,
      };
    }
  }
  return null;
}

// ─── Renommage ──────────────────────────────────────────────────────────────

/** Noms réservés Windows (avec ou sans extension) — jamais utilisables tels quels. */
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

/**
 * PUR : nom de fichier NETTOYÉ et sûr. Supprime caractères de contrôle et
 * séparateurs de chemin, resserre les blancs, retire points/espaces finaux,
 * neutralise les noms réservés Windows, tronque proprement (80), fallback
 * honnête si rien ne survit.
 */
export function sanitizeFileName(raw: string, maxLen: number = FILE_NAME_MAX): string {
  let name = String(raw || "");
  // Séparateurs de chemin et contrôles → espace (jamais de traversal).
  name = name.replace(/[\\\\/:\*\?"<>\|]/g, " ").replace(
    // eslint-disable-next-line no-control-regex -- contrôles → espace (voulu)
    /[\u0000-\u001f\u007f]/g,
    " ",
  );
  // Blancs resserrés + bordures.
  name = name
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/g, "")
    .replace(/^[. ]+/g, "");
  if (!name) return "fichier";
  if (WINDOWS_RESERVED.test(name)) name = `_${name}`;
  // Troncature : sur des CODE UNITS UTF-16 complets (pas dans un surrogate pair).
  if (name.length > maxLen) {
    let cut = name.slice(0, maxLen);
    const last = cut.charCodeAt(cut.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
    name = cut.trim().replace(/[. ]+$/g, "");
  }
  if (!name) return "fichier";
  return name;
}

/**
 * PUR : type de fichier par octets magiques (repli maison — file-type est
 * préféré au runtime via sniffFileType). Images, zip, pdf, mp3 : les pièges
 * réels des faux MIME Telegram.
 */
export function sniffHouseSignature(bytes: Buffer): { mime: string; ext: string } | null {
  if (!bytes || bytes.length < 4) return null;
  const b = bytes;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mime: "image/jpeg", ext: "jpg" };
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47)
    return { mime: "image/png", ext: "png" };
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return { mime: "image/gif", ext: "gif" };
  if (
    b[0] === 0x52 &&
    b[1] === 0x49 &&
    b[2] === 0x46 &&
    b[3] === 0x46 &&
    b[8] === 0x57 &&
    b[9] === 0x45
  )
    return { mime: "image/webp", ext: "webp" };
  if (b[0] === 0x50 && b[1] === 0x4b && (b[2] === 0x03 || b[2] === 0x05 || b[2] === 0x07))
    return { mime: "application/zip", ext: "zip" };
  if (b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46)
    return { mime: "application/pdf", ext: "pdf" };
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3)
    return { mime: "video/webm", ext: "webm" };
  if (b[0] === 0x4f && b[1] === 0x67 && b[2] === 0x67 && b[3] === 0x53)
    return { mime: "audio/ogg", ext: "ogg" }; // vocaux Telegram
  if (b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) return { mime: "audio/mpeg", ext: "mp3" };
  return null;
}

let fileTypePromise: Promise<{
  fileTypeFromBuffer?: (b: Buffer) => Promise<{ mime: string; ext: string } | undefined>;
} | null> | null = null;

/**
 * Type RÉEL des octets : file-type (déjà dépendance du dépôt) par import
 * dynamique — si indisponible au runtime, repli maison (sniffHouseSignature).
 * Rend null si inconnu : on garde alors le nom d'origine tel quel.
 */
export async function sniffFileType(bytes: Buffer): Promise<{ mime: string; ext: string } | null> {
  try {
    if (!fileTypePromise) {
      // import dynamique : bundlé externe, résolu au runtime (précédent canvas).
      fileTypePromise = import("file-type").catch(() => null);
    }
    const ft = await fileTypePromise;
    if (ft?.fileTypeFromBuffer) {
      const r = await ft.fileTypeFromBuffer(bytes);
      if (r?.mime && r?.ext) return { mime: r.mime, ext: r.ext };
    }
  } catch {
    // repli maison ci-dessous
  }
  return sniffHouseSignature(bytes);
}

/** PUR : extension (minuscule, sans point) d'un nom, ou null. */
function extOf(name: string): string | null {
  const m = /\.([A-Za-z0-9]{1,10})$/.exec(name);
  return m ? m[1].toLowerCase() : null;
}

/** PUR : nom sans son extension finale. */
function baseOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(0, i) : name;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/**
 * PUR : date compacte locale « 2025-12-03-142530 » (photos/vocaux sans nom).
 */
export function compactStamp(now: Date): string {
  return (
    `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}` +
    `-${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`
  );
}

/**
 * PUR : nom FINAL du fichier livré.
 *  - photo (sans nom) → photo-2025-12-03-142530.jpg (ext des octets réels) ;
 *  - vocal/note vidéo (sans nom) → préfixe parlant + ext réelle ;
 *  - sinon : nom d'origine nettoyé, extension CORRIGÉE d'après les octets
 *    (absente → ajoutée ; incohérente → remplacée). Sans sniff : nom tel quel.
 */
export function finalizeIncomingName(opts: {
  originalName: string | null;
  sniffed: { mime: string; ext: string } | null;
  kind: IncomingAttachment["kind"] | "none";
  now?: Date;
}): string {
  const now = opts.now ?? new Date();
  const stamp = compactStamp(now);
  if (!opts.originalName) {
    const ext = opts.sniffed ? `.${opts.sniffed.ext}` : "";
    const prefix =
      opts.kind === "photo"
        ? "photo"
        : opts.kind === "voice"
          ? "message-vocal"
          : opts.kind === "video_note"
            ? "note-video"
            : opts.kind === "audio"
              ? "audio"
              : opts.kind === "video"
                ? "video"
                : "fichier";
    return sanitizeFileName(`${prefix}-${stamp}${ext}`);
  }
  const clean = sanitizeFileName(opts.originalName);
  if (!opts.sniffed) return clean;
  const ext = extOf(clean);
  if (!ext) return sanitizeFileName(`${clean}.${opts.sniffed.ext}`);
  if (ext === opts.sniffed.ext.toLowerCase()) return clean;
  // Extension incohérente avec les octets réels → corrigée.
  return sanitizeFileName(`${baseOf(clean)}.${opts.sniffed.ext}`);
}

/**
 * PUR : dédoublonnage dans un lot — collision → -2, -3… avant l'extension.
 * `taken` reçoit la clé SANITISÉE coffre (règle du tempDownloadManager :
 * [a-zA-Z0-9._-]) : deux noms jolis distincts mais identiques après
 * sanitisation coffre ne peuvent pas se télescoper sur le disque.
 */
export function dedupeFileName(name: string, taken: ReadonlySet<string>): string {
  const vaultKey = (n: string) => n.replace(/[^a-zA-Z0-9._-]/g, "_");
  if (!taken.has(vaultKey(name))) {
    (taken as Set<string>).add(vaultKey(name));
    return name;
  }
  const ext = extOf(name);
  const base = ext ? baseOf(name) : name;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base}-${i}${ext ? `.${ext}` : ""}`;
    if (!taken.has(vaultKey(candidate))) {
      (taken as Set<string>).add(vaultKey(candidate));
      return candidate;
    }
  }
  const last = `${base}-${Date.now()}${ext ? `.${ext}` : ""}`;
  (taken as Set<string>).add(vaultKey(last));
  return last;
}

// ─── Panier & textes (HTML, échappés ici — PUR) ─────────────────────────────

export interface BasketItem {
  att: IncomingAttachment;
  /** Dépassé 20 Mo (file_size connu) — sera refusé honnêtement. */
  tooBig: boolean;
}

export interface BasketOutcome {
  name: string;
  ok: boolean;
  url?: string;
  /** Taille RÉELLE du fichier livré (octets — précise, pas arrondie en Mo). */
  sizeBytes?: number;
  reason?: string;
}

function escHtml(s: string): string {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * PUR : taille lisible — octets / Ko / Mo / Go. fmtMB du dépôt arrondit aux
 * Mo entiers (un fichier de 4 Ko s'affichait « 0 Mo », retour terrain) ;
 * ici les petits fichiers gardent leur taille VISIBLE.
 */
export function fmtSize(bytes: number): string {
  const v = Number(bytes);
  if (!Number.isFinite(v) || v < 0) return "?";
  if (v < 1000) return `${Math.round(v)} o`;
  if (v < 1e6) return `${Math.round(v / 1000)} Ko`;
  return fmtMB(v / 1e6);
}

/** PUR : libellé d'un item sans nom (photo/vocal…). */
export function basketItemLabel(att: IncomingAttachment): string {
  if (att.fileName) return sanitizeFileName(att.fileName);
  if (att.kind === "photo") return "photo";
  if (att.kind === "voice") return "message vocal";
  if (att.kind === "video_note") return "note vidéo";
  return att.kind;
}

/**
 * PUR : texte de la QUESTION (message édité à chaque nouveau fichier).
 * Compte, poids, avertissement « trop volumineux », fenêtre du panier.
 */
export function basketQuestionText(
  items: BasketItem[],
  ttlMinutes: number,
  extra?: string,
): string {
  const ok = items.filter((i) => !i.tooBig);
  const big = items.filter((i) => i.tooBig);
  const known = ok.filter((i) => i.att.sizeBytes != null);
  const totalBytes = known.reduce((acc, i) => acc + (i.att.sizeBytes ?? 0), 0);
  // file_size est OPTIONNEL dans l'update : taille inconnue ≠ « 0 Mo ».
  const sizeLabel = known.length === 0 ? "taille inconnue" : fmtSize(totalBytes);
  const lines: string[] = [`📦 <b>${items.length} fichier(s) reçu(s)</b> — ${sizeLabel}`];
  if (big.length > 0) {
    const labels = big
      .map(
        (i) =>
          `${escHtml(basketItemLabel(i.att))}${i.att.sizeBytes != null ? ` (${fmtSize(i.att.sizeBytes)})` : ""}`,
      )
      .join(", ");
    lines.push(`⚠️ ${big.length} trop volumineux (limite Telegram : 20 Mo) — ${labels}`);
  }
  lines.push(
    "",
    `Générer des liens temporaires de téléchargement (${ttlMinutes} min glissantes — chaque téléchargement relance le délai) ?`,
    "👉 Appuie sur le bouton ci-dessous pour obtenir les liens.",
    "Tu peux envoyer d'autres fichiers d'abord pour les ajouter (5 min).",
  );
  if (extra) lines.push(extra);
  return lines.join("\n");
}

/**
 * PUR : texte du RÉSULTAT final — liens cliquables + échecs avec RAISON.
 */
export function basketResultText(outcomes: BasketOutcome[], ttlMinutes: number): string {
  const ok = outcomes.filter((o) => o.ok);
  const bad = outcomes.filter((o) => !o.ok);
  const lines: string[] = [];
  if (ok.length > 0) {
    lines.push(
      `🔗 <b>${ok.length} lien(s) généré(s)</b> — valables ${ttlMinutes} min (chaque téléchargement relance le délai) :`,
    );
    for (const o of ok) {
      const size = typeof o.sizeBytes === "number" ? ` — ${fmtSize(o.sizeBytes)}` : "";
      lines.push(`• <a href="${escHtml(String(o.url))}">${escHtml(o.name)}</a>${size}`);
    }
  }
  if (bad.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push(`❌ <b>${bad.length} refusé(s)</b> :`);
    for (const o of bad)
      lines.push(`• ${escHtml(o.name)} — ${escHtml(String(o.reason ?? "échec"))}`);
  }
  if (ok.length === 0) lines.push("", "Aucun lien généré — réessaie avec des fichiers ≤ 20 Mo.");
  return lines.join("\n");
}
