/**
 * nv — emoji-deploy.ts : workflow de CRÉATION du set d'emojis custom Telegram
 * (9.56 — suite directe de emoji.ts / 9.55).
 *
 * Réutilise TOUT l'existant — aucun second client Telegram :
 *   - TelegramApi (tg.ts) : getMe, createNewStickerSet, addStickerToSet,
 *     getStickerSet, sendMessage (file sérialisée, timeout, retry flood) ;
 *   - readNvEnv (env.ts) : NV_TELEGRAM_TOKEN / NV_OWNER_ID / NV_HOME ;
 *   - nv/emoji/collection.json : le manifeste de la collection (clé, glyphe,
 *     fichier WebP, provenance, licence).
 *
 * CLI (bundlé en dist/nv-emoji.cjs, exposé par `nv emoji …`) :
 *   check   — tout vérifier SANS rien envoyer (jeton, bot, nom, fichiers) ;
 *   deploy  — créer le set (≤ 50 stickers), compléter (addStickerToSet),
 *             relever les custom_emoji_id, écrire nv/emoji/ids.json, envoyer
 *             un message de test à l'owner ;
 *   ids     — relire le set existant et régénérer la ligne NV_CUSTOM_EMOJIS.
 *
 * GARANTIES :
 *   - rien n'est inventé : les ids viennent de getStickerSet (Telegram) ;
 *   - la config n'est JAMAIS écrite automatiquement dans nv/.env —
 *     l'activation reste un geste conscient de l'owner (dashboard ou
 *     `nv env set NV_CUSTOM_EMOJIS …`) ;
 *   - sans collection.json / sans assets, des messages clairs, exit 1 ;
 *   - l'échec d'un sticker est NON FATAL pour les suivants (rapport final).
 *
 * ÉLIGIBILITÉ (Bot API 9.4, à relire AVANT deploy) :
 *   - CRÉER le set : n'importe quel bot (l'owner du set — user_id — doit
 *     avoir DÉMARRÉ le bot au moins une fois) ;
 *   - UTILISER les emojis custom dans les messages : owner du bot avec
 *     Telegram Premium (privé/groupes/supergroupes) OU bot avec username
 *     acheté sur Fragment — sinon Telegram rejette le message et le repli
 *     Unicode de tg.ts (9.55) prend le relais automatiquement.
 */
import fs from "fs";
import path from "path";
import { readNvEnv } from "./env.js";
import { repoRoot } from "./paths.js";
import { CUSTOM_EMOJI_REGISTRY, type CustomEmojiKey } from "./emoji.js";
import { TelegramApi, type TgStickerUpload } from "./tg.js";

// ─── Constantes du workflow ─────────────────────────────────────────────────

/** Préfixe du nom du set — le suffixe _by_<bot_username> est ajouté au runtime. */
export const NV_STICKER_SET_PREFIX = "nv_visual";
/** Titre lisible du set (1-64 caractères). */
export const NV_STICKER_SET_TITLE = "nv — identité visuelle";
/** createNewStickerSet : 1-50 stickers initiaux (docs Telegram). */
export const MAX_INITIAL_STICKERS = 50;
/** Fichier où deploy écrit la correspondance clé → custom_emoji_id. */
export const IDS_FILE = "ids.json";

export interface EmojiCollectionEntry {
  key: CustomEmojiKey;
  unicode: string;
  tgContent: string;
  emojiList: string[];
  keywords?: string[];
  file: string;
  sourceFile: string;
  category?: string;
  source?: { repo?: string; commit?: string; path?: string; cldr?: string; url?: string };
  license?: { spdx?: string; holder?: string };
}

export interface EmojiCollectionIssue {
  key: string;
  problem: string;
}

// ─── Pur : validation du nom du set (règles Telegram) ──────────────────────

/**
 * Nom du set : `<préfixe>_by_<bot_username>` — minuscules, commence par une
 * lettre, chiffres et underscores seulement, PAS de double underscore,
 * 1-64 caractères. Lève une erreur EXPLICITE dès qu'une règle est violée
 * (le message dit quoi corriger).
 */
export function stickerSetName(prefix: string, botUsername: string): string {
  const user = String(botUsername || "")
    .trim()
    .replace(/^@/, "")
    .toLowerCase();
  if (!user)
    throw new Error("bot username inconnu (getMe requis) — nom du set impossible à construire");
  const name = `${prefix}_by_${user}`;
  if (name.length > 64) {
    throw new Error(`nom du set trop long (${name.length} > 64) — raccourcis le préfixe`);
  }
  if (!/^[a-z]/.test(name)) throw new Error("le nom du set doit commencer par une lettre");
  if (!/^[a-z0-9_]+$/.test(name)) throw new Error("le nom du set n'accepte que a-z, 0-9 et _");
  if (name.includes("__"))
    throw new Error("le nom du set ne peut pas contenir de double underscore");
  return name;
}

/** Pur : découpe la collection selon la limite de 50 stickers initiaux. */
export function buildDeployPlan<T>(entries: T[]): { initial: T[]; additions: T[] } {
  if (entries.length === 0) throw new Error("collection vide");
  return {
    initial: entries.slice(0, MAX_INITIAL_STICKERS),
    additions: entries.slice(MAX_INITIAL_STICKERS),
  };
}

/** Pur : la valeur NV_CUSTOM_EMOJIS à partir de la correspondance clé→id. */
export function customEmojisConfigValue(mapping: Record<string, string>): string {
  return Object.entries(mapping)
    .map(([key, id]) => `${key}=${id}`)
    .join(",");
}

// ─── Pur : lecture/validation du manifeste ─────────────────────────────────

/**
 * Charge nv/emoji/collection.json et le VALIDE :
 *   - chaque clé existe dans le registre 9.55 (CUSTOM_EMOJI_REGISTRY) ;
 *   - unicité des clés et des emojiList (la correspondance retour de
 *     getStickerSet se fait PAR GLYPHE — deux entrées ne peuvent pas le
 *     partager) ;
 *   - fichiers présents (option requireFiles : CLI oui, tests non).
 * Rend les ENTRÉES valides + les PROBLÈMES (jamais d'exception sur la
 * forme : le rapport dit tout).
 */
export function loadEmojiCollection(
  emojiDir: string,
  opts: { requireFiles?: boolean } = {},
): { entries: EmojiCollectionEntry[]; issues: EmojiCollectionIssue[] } {
  const issues: EmojiCollectionIssue[] = [];
  const manifestPath = path.join(emojiDir, "collection.json");
  let entries: EmojiCollectionEntry[] = [];
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    entries = Array.isArray(manifest.entries) ? manifest.entries : [];
  } catch (e: any) {
    throw new Error(`manifeste illisible (${manifestPath}) : ${e?.message || e}`, { cause: e });
  }
  const valid: EmojiCollectionEntry[] = [];
  const seenKeys = new Set<string>();
  const seenEmojis = new Set<string>();
  for (const e of entries) {
    const key = String(e?.key || "");
    if (!key || !(key in CUSTOM_EMOJI_REGISTRY)) {
      issues.push({ key: key || "(sans clé)", problem: "clé absente du registre 9.55" });
      continue;
    }
    if (seenKeys.has(key)) {
      issues.push({ key, problem: "doublon" });
      continue;
    }
    seenKeys.add(key);
    const emojiList = Array.isArray(e.emojiList)
      ? e.emojiList.filter((x: unknown) => typeof x === "string" && x)
      : [];
    if (emojiList.length === 0) {
      issues.push({ key, problem: "emojiList vide (requis par Telegram, 1-20)" });
      continue;
    }
    const glyph = emojiList[0];
    if (seenEmojis.has(glyph)) {
      issues.push({
        key,
        problem: `glyphe ${glyph} déjà pris (la correspondance se fait par glyphe)`,
      });
      continue;
    }
    seenEmojis.add(glyph);
    if (e.file?.endsWith(".webp") !== true) {
      issues.push({ key, problem: "format non statique (seul le WebP 100×100 est géré)" });
      continue;
    }
    if (opts.requireFiles) {
      const webp = path.join(emojiDir, e.file);
      if (!fs.existsSync(webp)) {
        issues.push({ key, problem: `WebP absent (${e.file}) — conversion non faite ?` });
        continue;
      }
    }
    valid.push(e);
  }
  // Complétude : toute clé du registre absente du manifeste est signalée.
  for (const key of Object.keys(CUSTOM_EMOJI_REGISTRY)) {
    if (!seenKeys.has(key))
      issues.push({ key, problem: "clé du registre sans entrée dans la collection" });
  }
  return { entries: valid, issues };
}

/** Correspondance glyphe → clé (pour relire getStickerSet). */
export function glyphIndex(entries: EmojiCollectionEntry[]): Map<string, string> {
  const index = new Map<string, string>();
  for (const e of entries) index.set(e.emojiList[0], e.key);
  return index;
}

/** Prépare les uploads (buffers lus, noms sûrs). */
export function toStickerUploads(
  entries: EmojiCollectionEntry[],
  emojiDir: string,
): TgStickerUpload[] {
  return entries.map((e) => ({
    data: fs.readFileSync(path.join(emojiDir, e.file)),
    fileName: `${e.key}.webp`,
    emojiList: e.emojiList,
    keywords: e.keywords,
  }));
}

// ─── CLI ────────────────────────────────────────────────────────────────────

function die(message: string): never {
  console.error(`✖ ${message}`);
  process.exit(1);
}

function emojiDir(): string {
  // nv/emoji/ vit dans le DÉPÔT (provenance + assets), pas dans NV_HOME —
  // résolution via paths.ts (identique bundle CJS / vitest / nv start).
  return path.join(repoRoot(), "nv", "emoji");
}

export async function runEmojiDeployCli(argv: string[]): Promise<void> {
  const command = argv[0] || "check";
  const env = readNvEnv();
  const dir = emojiDir();
  const token = env.telegramToken;
  const ownerId = Number(env.ownerId);
  if (!token) die("NV_TELEGRAM_TOKEN absent de nv/.env (nv env set NV_TELEGRAM_TOKEN …)");
  if (!ownerId) die("NV_OWNER_ID absent de nv/.env (nv env set NV_OWNER_ID …)");

  console.log(`◆ nv — emojis custom (${command}) — collection : ${dir}`);
  const { entries, issues } = loadEmojiCollection(dir, { requireFiles: command !== "none" });
  for (const i of issues) console.warn(`  ! ${i.key} : ${i.problem}`);
  if (entries.length === 0) die("aucune entrée exploitable dans collection.json");
  console.log(`  ${entries.length} emojis valides (${issues.length} problème(s))`);

  const api = new TelegramApi(token);
  let me: { id: number; username?: string };
  try {
    me = await api.getMe();
  } catch (e: any) {
    die(`getMe a échoué (${e?.message || e}) — jeton invalide ou réseau coupé`);
  }
  const name = stickerSetName(NV_STICKER_SET_PREFIX, me.username ?? "");
  console.log(`  bot @${me.username} → set : ${name} (t.me/addstickers/${name})`);

  if (command === "check") {
    const plan = buildDeployPlan(entries);
    console.log(
      `  plan : ${plan.initial.length} stickers initiaux + ${plan.additions.length} addStickerToSet`,
    );
    console.log("  ── ÉLIGIBILITÉ (Bot API 9.4) — à vérifier AVANT deploy :");
    console.log(
      "     • CRÉER le set : aucun abonnement requis (l'owner doit avoir démarré le bot)",
    );
    console.log(
      "     • UTILISER dans les messages : owner avec Telegram Premium OU bot avec username Fragment",
    );
    console.log(
      "       sinon Telegram rejette → repli Unicode automatique (9.55), identité sans effet",
    );
    console.log("  Rien n'a été envoyé (mode check).");
    return;
  }

  if (command === "ids") {
    const { stickers } = await api.getStickerSet(name);
    const index = glyphIndex(entries);
    const mapping: Record<string, string> = {};
    let sansId = 0;
    for (const s of stickers) {
      const key = index.get(s.emoji);
      if (key && s.custom_emoji_id) mapping[key] = s.custom_emoji_id;
      else sansId++;
    }
    console.log(
      `  ${Object.keys(mapping).length}/${entries.length} emojis reliés (${sansId} sans correspondance)`,
    );
    console.log("\nLigne à reporter (dashboard → Emojis custom, ou nv env set) :");
    console.log(`NV_CUSTOM_EMOJIS=${customEmojisConfigValue(mapping)}`);
    return;
  }

  if (command === "deploy") {
    const plan = buildDeployPlan(entries);
    const initialUploads = toStickerUploads(plan.initial, dir);
    console.log(`  1/4 createNewStickerSet (${initialUploads.length} stickers)…`);
    try {
      await api.createNewStickerSet(ownerId, name, NV_STICKER_SET_TITLE, initialUploads);
    } catch (e: any) {
      die(
        `createNewStickerSet a échoué : ${e?.message || e} (set déjà existant ? réessaie : nv emoji ids)`,
      );
    }
    console.log("  2/4 complément au-delà de 50 (addStickerToSet)…");
    let failures = 0;
    for (const e of plan.additions) {
      const upload = toStickerUploads([e], dir)[0];
      try {
        await api.addStickerToSet(ownerId, name, upload);
      } catch (e2: any) {
        failures++;
        console.warn(`  ! ${e.key} non ajouté : ${e2?.message || e2}`);
      }
    }
    console.log(`  3/4 getStickerSet → ids (${failures} échec(s) d'ajout)…`);
    const { stickers } = await api.getStickerSet(name);
    const index = glyphIndex(entries);
    const mapping: Record<string, string> = {};
    for (const s of stickers) {
      const key = index.get(s.emoji);
      if (key && s.custom_emoji_id) mapping[key] = s.custom_emoji_id;
    }
    fs.writeFileSync(
      path.join(dir, IDS_FILE),
      JSON.stringify({ setName: name, createdAt: new Date().toISOString(), mapping }, null, 2) +
        "\n",
    );
    console.log(`  ${Object.keys(mapping).length}/${entries.length} ids relevés → ${IDS_FILE}`);
    console.log("\nLigne à reporter (dashboard → Emojis custom, ou nv env set) :");
    console.log(`NV_CUSTOM_EMOJIS=${customEmojisConfigValue(mapping)}`);
    console.log("\n  4/4 message de test envoyé à l'owner (éligibilité)…");
    const probe = Object.entries(mapping)[0];
    const [probeKey, probeId] = probe ?? ["search", ""];
    const probeGlyph = CUSTOM_EMOJI_REGISTRY[probeKey as CustomEmojiKey]?.fallback ?? "🔎";
    await api.sendMessage(
      ownerId,
      `<tg-emoji emoji-id="${probeId}">${probeGlyph}</tg-emoji> <b>Identité visuelle armée</b>\nSi tu vois l'emoji Unicode classique à la place, l'éligibilité Premium/Fragment manque (voir les logs nv : « emojis custom refusés »).`,
    );
    console.log("  message de test parti (replis Unicode automatique si l'éligibilité manque).");
    console.log("\n✔ set créé — l'ACTIVATION reste volontaire : reporter la ligne ci-dessus.");
    return;
  }

  die(`sous-commande inconnue : ${command} (check | deploy | ids)`);
}

// Le point d'entrée CLI vit dans emoji-deploy-cli.ts (bundle dist/nv-emoji.cjs) —
// CE module reste importable par les tests sans déclencher quoi que ce soit.
