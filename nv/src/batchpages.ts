/**
 * nv — batchpages.ts : PAGE DE LOT (Fast Track 9.50).
 *
 * Après un lot multi-épisodes, le bot envoie UN message final :
 * « 📦 Tous les épisodes sont prêts ! » avec le bouton « 🌐 Ouvrir tous les
 * téléchargements ». Ce bouton ouvre une page web listant les épisodes
 * RÉUSSIS du lot (⬇️ Télécharger / ▶️ Lire en ligne) et les échoués (état
 * honnête, aucun faux lien).
 *
 * Architecture — identique aux liens individuels existants :
 *   - un manifeste PAR LOT, persisté en JSON (nv/data/batchpages.json,
 *     borné — comme history.json) : il RÉFÉRENCE les tokens existants du
 *     coffre (tempDownloadManager), ne copie aucun fichier ;
 *   - identifiant de page = 32 hex crypto-aléatoires, DISTINCT des tokens
 *     média (un token de page ne peut pas télécharger un fichier, et
 *     inversement) ;
 *   - à CHAQUE rendu, chaque épisode est REVALIDÉ côté serveur (record du
 *     coffre vivant + fichier présent) : ouvrir/rafraîchir la page n'étend
 *     JAMAIS la durée de vie des liens (la page ne touche pas les TTL) ;
 *   - échecs = état affiché, jamais de lien fabriqué.
 *
 * Pur + injectable pour les tests (resolve/exists) ; l'I/O disque est
 * défensive comme personal.ts (fichier corrompu → liste vide).
 */

import fs from "fs";
import path from "path";
import { randomBytes } from "crypto";
import { nvDataDir } from "./paths.js";
import { peekTempDownload } from "../../src/bot/tempDownloadManager.js";

// ─── Types ───────────────────────────────────────────────────────────────────

/** Référence à UN épisode livré : le token EXISTANT du coffre, rien de copié. */
export interface BatchEpisodeRef {
  ep: number;
  token: string;
  filename: string;
  sizeMB: number;
  /** Expiration d'origine (au moment de la livraison) — informative. */
  expiresAt: number;
}

export interface BatchManifest {
  /** Identifiant de page (32 hex) — distinct des tokens média. */
  id: string;
  /** Identifiant du job batch existant (batchDownloadManager). */
  jobId: string;
  /** Propriétaire Telegram (l'historique et les pages sont scopés). */
  chatId: number;
  title: string;
  seasonName: string;
  seasonTag: string;
  lang: string;
  quality: string;
  createdAt: number;
  /** Épisodes RÉUSSIS (références vers le coffre). */
  episodes: BatchEpisodeRef[];
  /** Épisodes ÉCHOUÉS (nombres seuls — affichés comme indisponibles). */
  failed: number[];
}

/** Limite de manifestes conservés (les plus récents d'abord). */
const MANIFESTS_CAP = 30;
/** Un manifeste dont TOUS les épisodes sont expirés depuis > 24 h est purgé. */
const STALE_MS = 24 * 60 * 60 * 1000;

// ─── Identifiants et URL ────────────────────────────────────────────────────

/** Identifiant de page : 32 hex crypto (même alphabet que les tokens coffre). */
export function newBatchId(): string {
  return randomBytes(16).toString("hex");
}

/** Token coffre depuis une downloadUrl livrée (dernier segment du chemin). */
export function tokenOf(downloadUrl: string): string {
  try {
    return String(downloadUrl || "").split("/").filter(Boolean).pop() || "";
  } catch {
    return "";
  }
}

/** URL publique de la page de lot. */
export function batchPageUrl(publicUrl: string, id: string): string {
  return `${String(publicUrl || "").replace(/\/+$/, "")}/b/${id}`;
}

/** URL d'action d'un épisode — dl=1 / inline=true, exactement comme les boutons Telegram. */
export function episodeUrl(publicUrl: string, token: string, mode: "dl" | "inline"): string {
  const q = mode === "dl" ? "dl=1" : "inline=true";
  return `${String(publicUrl || "").replace(/\/+$/, "")}/api/media/download/${token}?${q}`;
}

/** Validation stricte d'un identifiant de page (route publique). */
export function isValidBatchId(id: string): boolean {
  return /^[0-9a-f]{32}$/.test(String(id || ""));
}

// ─── Construction (depuis le résultat du lot existant) ──────────────────────

export interface BatchLinksInput {
  epNum: number;
  downloadUrl: string;
  filename: string;
  sizeMB: number;
  expiresAt: number;
}

/**
 * Construit le manifeste d'un lot TERMINÉ. Échoués/différés honnêtes :
 * seuls les épisodes livrés portent une référence ; les échecs sont listés.
 */
export function buildBatchManifest(input: {
  jobId: string;
  chatId: number;
  title: string;
  seasonName: string;
  seasonTag: string;
  lang: string;
  quality: string;
  links: BatchLinksInput[];
  failed: number[];
}): BatchManifest {
  return {
    id: newBatchId(),
    jobId: String(input.jobId || ""),
    chatId: Number(input.chatId),
    title: String(input.title || "Animé"),
    seasonName: String(input.seasonName || ""),
    seasonTag: String(input.seasonTag || ""),
    lang: String(input.lang || ""),
    quality: String(input.quality || ""),
    createdAt: Date.now(),
    episodes: input.links.map((l) => ({
      ep: Number(l.epNum),
      token: tokenOf(l.downloadUrl),
      filename: String(l.filename || ""),
      sizeMB: Number(l.sizeMB) || 0,
      expiresAt: Number(l.expiresAt) || 0,
    })),
    failed: (input.failed || []).slice(0, 200),
  };
}

/** La page de lot n'a de sens que pour un lot MULTI-épisodes avec ≥ 1 succès. */
export function shouldSendBatchPage(requestedEpisodes: number, successCount: number): boolean {
  return requestedEpisodes >= 2 && successCount >= 1;
}

// ─── Persistance (JSON borné, défensive) ────────────────────────────────────

function manifestsFile(): string {
  return path.join(nvDataDir(), "batchpages.json");
}

function readManifests(): BatchManifest[] {
  try {
    const raw = JSON.parse(fs.readFileSync(manifestsFile(), "utf8"));
    return Array.isArray(raw) ? raw.filter((m) => m && m.id && Array.isArray(m.episodes)) : [];
  } catch {
    return [];
  }
}

function writeManifests(list: BatchManifest[]): void {
  try {
    fs.mkdirSync(nvDataDir(), { recursive: true });
    fs.writeFileSync(manifestsFile(), JSON.stringify(list, null, 2));
  } catch (e: unknown) {
    console.warn(`[nv] persistance pages de lot impossible : ${(e as Error)?.message || e}`);
  }
}

/** Sauvegarde un manifeste (dédoublonné par id, borné aux 30 plus récents). */
export function saveBatchManifest(manifest: BatchManifest): void {
  const list = readManifests().filter((m) => m.id !== manifest.id);
  list.unshift(manifest);
  writeManifests(list.slice(0, MANIFESTS_CAP));
}

/** Retourne le manifeste demandé — null si id invalide/inconnu. */
export function getBatchManifest(id: string): BatchManifest | null {
  if (!isValidBatchId(id)) return null;
  return readManifests().find((m) => m.id === id) ?? null;
}

/** Manifestes d'un chat (scopage propriétaire, côté serveur). */
export function listBatchManifests(chatId: number): BatchManifest[] {
  return readManifests().filter((m) => Number(m.chatId) === Number(chatId));
}

/**
 * Purge : manifestes dont TOUS les épisodes sont expirés depuis plus de 24 h.
 * Un manifeste avec un épisode vivant reste (sa page affiche les états réels).
 */
export function pruneBatchManifests(now = Date.now()): number {
  const list = readManifests();
  const keep = list.filter((m) => {
    const allExpired = (m.episodes || []).every((e) => Number(e.expiresAt) < now);
    if (!allExpired) return true;
    return now - Number(m.createdAt) < STALE_MS;
  });
  if (keep.length !== list.length) writeManifests(keep.slice(0, MANIFESTS_CAP));
  return list.length - keep.length;
}

// ─── Rendu HTML (Premium Dark, accent violet NV, zéro dépendance) ───────────

/** Échappement HTML complet (titres/fichiers/noms de saison → anti-XSS). */
export function escapeHtml(text: string): string {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Dépendances injectables (tests) — défauts : le coffre réel. */
export interface PageDeps {
  /** Record vivant du coffre pour un token (null = expiré/supprimé). */
  resolve?: (token: string) => { filePath: string } | null;
  exists?: (filePath: string) => boolean;
}

interface RenderedEpisode {
  ep: number;
  state: "active" | "expired";
  filename: string;
  sizeMB: number;
}

/** Revalide chaque épisode — l'état affiché ne ment jamais. */
export function revalidateEpisodes(
  manifest: BatchManifest,
  deps: PageDeps = {},
): RenderedEpisode[] {
  // 9.51 (audit B4) : PEEK (pur) — rendre la page ne compte plus comme un
  // téléchargement (downloadCount) et ne purge plus les records expirés.
  const resolve = deps.resolve ?? ((t: string) => peekTempDownload(t) as { filePath: string } | null);
  const exists = deps.exists ?? ((p: string) => fs.existsSync(p));
  return (manifest.episodes || []).map((ref) => {
    const rec = resolve(ref.token);
    const alive = !!rec && !!rec.filePath && exists(rec.filePath);
    return { ep: ref.ep, state: alive ? "active" : "expired", filename: ref.filename, sizeMB: ref.sizeMB };
  });
}

function fmtMBs(mb: number): string {
  return `${(Math.round(mb * 10) / 10).toString().replace(".", ",")} Mo`;
}

function fmtDate(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")}/${d.getFullYear()} ${String(
    d.getHours(),
  ).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/**
 * Rend la page complète. Chaque épisode : ⬇️ Télécharger (dl=1) et
 * ▶️ Lire en ligne (inline=true) — les MÊMES URLs que les boutons Telegram.
 * Ouverture/rafraîchissement : aucune extension de TTL (aucun touch).
 */
export function renderBatchPage(
  manifest: BatchManifest,
  publicUrl: string,
  deps: PageDeps = {},
): string {
  const eps = revalidateEpisodes(manifest, deps);
  const active = eps.filter((e) => e.state === "active");
  const expired = eps.filter((e) => e.state === "expired");
  const failed = manifest.failed || [];

  const byEp = new Map(manifest.episodes.map((ref) => [ref.ep, ref]));
  const cards = eps
    .map((e) => {
      const num = `Épisode ${e.ep}`;
      const ref = byEp.get(e.ep);
      if (e.state === "active" && ref) {
        const safeToken = encodeURIComponent(ref.token);
        return `<div class="card ok"><div class="epnum">${escapeHtml(num)}</div><div class="meta">${escapeHtml(
          e.filename,
        )} · ${fmtMBs(e.sizeMB)}</div><div class="actions"><a class="btn" href="${episodeUrl(
          publicUrl,
          safeToken,
          "dl",
        )}">⬇️ Télécharger</a><a class="btn ghost" href="${episodeUrl(
          publicUrl,
          safeToken,
          "inline",
        )}">▶️ Lire en ligne</a></div></div>`;
      }
      return `<div class="card dead"><div class="epnum">${escapeHtml(num)}</div><div class="meta">⏳ Lien expiré — demande un nouveau téléchargement au bot.</div></div>`;
    })
    .join("\n");

  const failedCard =
    failed.length > 0
      ? `<div class="card dead"><div class="epnum">Épisodes non livrés</div><div class="meta">❌ ${escapeHtml(
          failed.join(", "),
        )} — échec(s) de la source lors du lot. Aucun lien n'est fabriqué pour eux.</div></div>`
      : "";

  const status =
    active.length > 0
      ? `<p class="summary">✅ ${active.length} lien(s) actif(s)${
          expired.length > 0 ? ` · ⏳ ${expired.length} expiré(s)` : ""
        }${failed.length > 0 ? ` · ❌ ${failed.length} échoué(s)` : ""} — chaque lien suit sa propre expiration (30 min glissantes par téléchargement).</p>`
      : `<p class="summary">⏳ Tous les liens de ce lot sont expirés — demande un nouveau téléchargement au bot pour en obtenir d'autres.</p>`;

  const title = escapeHtml(manifest.title);
  const season = escapeHtml(manifest.seasonName);
  const lang = escapeHtml(manifest.lang);
  const quality = escapeHtml(manifest.quality);

  return `<!DOCTYPE html><html lang="fr"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>${title} — lot nv</title><style>
:root{--bg:#0B0912;--surface:#1C1728;--accent:#8B5CF6;--accent2:#69E5EA;--text:#F4F2FA;--muted:#9C96B0;--line:#2A2340;--danger:#F0705A;--ok:#4ADE80}
*{box-sizing:border-box}body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:var(--bg);color:var(--text);margin:0;padding:24px 14px;line-height:1.45}
.wrap{max-width:640px;margin:0 auto}
h1{font-size:22px;margin:0 0 4px;word-break:break-word}
.sub{color:var(--muted);font-size:14px;margin:0 0 18px}
.summary{font-size:14px;color:var(--muted);margin:0 0 18px}
.card{background:var(--surface);border:1px solid var(--line);border-radius:14px;padding:16px;margin-bottom:12px}
.card.ok{border-left:3px solid var(--accent)}
.card.dead{opacity:.75}
.epnum{font-weight:700;font-size:16px;margin-bottom:2px}
.meta{color:var(--muted);font-size:13px;word-break:break-all;margin-bottom:12px}
.card.dead .meta{margin-bottom:0}
.actions{display:flex;gap:10px;flex-wrap:wrap}
.btn{flex:1 1 140px;text-align:center;padding:12px 14px;border-radius:10px;text-decoration:none;font-weight:600;font-size:15px;background:var(--accent);color:#fff}
.btn.ghost{background:transparent;color:var(--accent2);border:1px solid var(--line)}
.badge{display:inline-block;padding:2px 8px;border-radius:99px;font-size:12px;border:1px solid var(--line);color:var(--muted);margin-right:6px}
footer{margin-top:22px;color:var(--muted);font-size:12px;text-align:center}
</style></head><body><div class="wrap">
<h1>${title}</h1>
<p class="sub">${season ? `📖 ${season} · ` : ""}${lang ? `${lang} · ` : ""}${quality ? `${quality} · ` : ""}lot du ${fmtDate(manifest.createdAt)}</p>
${status}
${cards}
${failedCard}
<footer>◆ nv — liens temporaires du coffre, expiration propre à chaque épisode. Rien n'est stocké ici : la page ne fait que référencer les liens livrés par le bot.</footer>
</div></body></html>`;
}

/** Page « inconnu/expiré » pour un id invalide ou absent (route publique). */
export function batchPageNotFoundHtml(): string {
  return `<!DOCTYPE html><html lang="fr"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Lot introuvable — nv</title><style>body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#0B0912;color:#F4F2FA;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:20px}.card{background:#1C1728;border:1px solid #2A2340;border-radius:14px;padding:36px;max-width:420px;width:100%;text-align:center}h1{font-size:20px;color:#F0705A;margin:0 0 8px}p{color:#9C96B0;font-size:14px}</style></head><body><div class="card"><div style="font-size:40px">📦</div><h1>Lot introuvable</h1><p>Cette page de lot n'existe pas (ou a été purgée).<br>Demande un nouveau téléchargement au bot.</p></div></body></html>`;
}
