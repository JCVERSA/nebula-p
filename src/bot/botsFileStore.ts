import fs from "fs";
import {
  DEFAULT_BOT_ID,
  MAX_BOTS,
  SLUG_RE,
  getBotsFile,
  parseBotsConfig,
  type BotSlot,
} from "./botsConfig.js";

/**
 * 9.27 (owner 12/12) — création/suppression de bots DEPUIS le dashboard.
 *
 * Le multi-bots 8.75 reposait sur un bots.json écrit à la main : cette couche
 * rend le fichier pilotable par le panneau, sans jamais pouvoir casser le
 * déploiement existant :
 *   - SANS bots.json → le fichier créé commence TOUJOURS par le slot par
 *     défaut « nebula » (chemins historiques) : la session et les données du
 *     bot existant ne bougent pas d'un octet ;
 *   - le contenu candidat est VALIDÉ par parseBotsConfig AVANT toute écriture
 *     (un conflit de port/dossier/id est refusé, pas écrit) ;
 *   - écriture atomique (tmp + rename) : jamais de bots.json à moitié écrit ;
 *   - bots.json existant invalide → REFUS (aucune écriture) : l'opérateur le
 *     corrige d'abord au terminal ;
 *   - la suppression ne touche JAMAIS aux dossiers (session WhatsApp et
 *     données) : un bot retiré peut être recréé avec le même id et retrouve
 *     sa session.
 *
 * Pur côté logique, fs côté effets — injectable par chemin (tests).
 */

export interface CreateBotInput {
  /** Slug cible ; dérivé du nom si absent. */
  id?: string;
  /** Libellé affiché (≤ 40 caractères). */
  name?: string;
  /** Persona IA dédiée (≤ 4000 caractères, vide = persona par défaut). */
  persona?: string;
}

export type BotsStoreResult =
  | { ok: true; slot?: BotSlot; message: string }
  | { ok: false; error: string };

export interface BotsFileStore {
  readonly file: string;
  createBot(input: CreateBotInput): BotsStoreResult;
  removeBot(id: string): BotsStoreResult;
}

/** Slug minimal (minuscules, sans accents, a-z0-9_-) — cohérent avec SLUG_RE. */
export function slugifyBotId(raw: string): string {
  return String(raw ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24)
    .replace(/-+$/g, "");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function atomicWrite(file: string, content: string): void {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, content, "utf-8");
  fs.renameSync(tmp, file);
}

/**
 * Entrées BRUTES actuelles du fichier (préservées telles quelles à l'écriture)
 * — ou le slot par défaut matérialisé si aucun bots.json n'existe encore.
 * Échoue proprement si le fichier existant est illisible/invalide (jamais
 * d'écrasement d'une config cassée).
 */
function readRawEntries(file: string): { entries: unknown[]; source: "default" | "file" } | { error: string } {
  let raw: string;
  try {
    if (!fs.existsSync(file)) {
      return { entries: [{ id: DEFAULT_BOT_ID, name: "Nebula" }], source: "default" };
    }
    raw = fs.readFileSync(file, "utf-8");
  } catch (e: any) {
    return { error: `bots.json existant illisible (${e?.message || e}) — corrige-le d'abord, aucune écriture effectuée` };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed) || !Array.isArray(parsed.bots)) {
      return { error: `bots.json existant invalide (objet {"bots": [...]} attendu) — corrige-le d'abord, aucune écriture effectuée` };
    }
    return { entries: parsed.bots, source: "file" };
  } catch (e: any) {
    return { error: `bots.json existant illisible (JSON invalide : ${e?.message || e}) — corrige-le d'abord, aucune écriture effectuée` };
  }
}

export function createBotsFileStore(file: string = getBotsFile()): BotsFileStore {
  const createBot = (input: CreateBotInput): BotsStoreResult => {
    // id fourni, sinon dérivé du nom (contrat du docblock).
    const id = slugifyBotId(String(input.id ?? input.name ?? ""));
    if (!id) return { ok: false, error: "Identifiant (ou nom) requis pour créer un bot." };
    if (!SLUG_RE.test(id)) {
      return { ok: false, error: `Identifiant « ${id} » invalide — slug de 1 à 24 caractères (a-z, 0-9, - et _).` };
    }

    const raw = readRawEntries(file);
    if ("error" in raw) return { ok: false, error: raw.error };

    // Le candidat est validé sur l'ÉTAT ACTUEL complet (slots résolus : ports
    // effectifs, doublons, dossiers) avant toute écriture.
    const current = parseBotsConfig(JSON.stringify({ bots: raw.entries }));
    if (current.error) return { ok: false, error: `bots.json actuel invalide : ${current.error}` };
    if (current.bots.some((b) => b.id === id)) return { ok: false, error: `Un bot « ${id} » existe déjà.` };
    if (current.bots.length >= MAX_BOTS) {
      return { ok: false, error: `Maximum ${MAX_BOTS} bots par déploiement (bots.json).` };
    }

    // Port moteur : au-dessus du plus haut port utilisé (jamais de collision).
    const highestPort = current.bots.reduce((max, b) => Math.max(max, b.enginePort), 4000);
    const enginePort = highestPort + 1;
    if (enginePort > 65535) {
      return { ok: false, error: "Plus de port moteur disponible (65535 atteint) — nettoie bots.json." };
    }

    const name = String(input.name ?? "").trim().slice(0, 40) || id;
    const persona = typeof input.persona === "string" ? input.persona.trim().slice(0, 4000) : "";

    // authDir/dataDir absents → défauts gérés par parseBotsConfig
    // (bots/<id>/auth, bots/<id>/data) : le nouveau bot est isolé.
    const entry: Record<string, unknown> = { id, name, enginePort, maxOldSpaceMb: 192 };
    if (persona) entry.persona = persona;

    const nextRaw = `${JSON.stringify({ bots: [...raw.entries, entry] }, null, 2)}\n`;
    const validated = parseBotsConfig(nextRaw);
    if (validated.error) {
      return { ok: false, error: `Configuration refusée avant écriture : ${validated.error}` };
    }

    atomicWrite(file, nextRaw);
    const slot = validated.bots.find((b) => b.id === id);
    const ramNote =
      validated.bots.length > 3
        ? " Attention : plus de 3 bots — surveille la RAM du conteneur (~200 Mo par moteur)."
        : "";
    return {
      ok: true,
      slot,
      message: `Bot « ${name} » créé (port moteur ${enginePort}, dossier bots/${id}/).${ramNote}`,
    };
  };

  const removeBot = (id: string): BotsStoreResult => {
    if (id === DEFAULT_BOT_ID) {
      return { ok: false, error: "Le bot par défaut « nebula » ne peut pas être retiré depuis le panneau (édite bots.json au terminal)." };
    }
    const raw = readRawEntries(file);
    if ("error" in raw) return { ok: false, error: raw.error };
    if (raw.source === "default") {
      return { ok: false, error: "Aucun bots.json : seul le bot par défaut existe." };
    }
    const current = parseBotsConfig(JSON.stringify({ bots: raw.entries }));
    if (current.error) return { ok: false, error: `bots.json actuel invalide : ${current.error}` };
    if (!current.bots.some((b) => b.id === id)) return { ok: false, error: `Bot inconnu : « ${id} ».` };
    if (current.bots.length <= 1) {
      return { ok: false, error: "Impossible de retirer le dernier bot — un déploiement a au moins un bot." };
    }

    const index = raw.entries.findIndex((e) => isPlainObject(e) && e.id === id);
    if (index < 0) return { ok: false, error: `Bot inconnu : « ${id} ».` };
    const nextEntries = [...raw.entries];
    nextEntries.splice(index, 1);

    const nextRaw = `${JSON.stringify({ bots: nextEntries }, null, 2)}\n`;
    const validated = parseBotsConfig(nextRaw);
    if (validated.error) {
      return { ok: false, error: `Configuration refusée avant écriture : ${validated.error}` };
    }

    atomicWrite(file, nextRaw);
    return {
      ok: true,
      message: `Bot « ${id} » retiré de bots.json — session et données conservées sur disque (bots/${id}/).`,
    };
  };

  return { file, createBot, removeBot };
}
