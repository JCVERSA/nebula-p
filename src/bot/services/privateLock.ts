import fs from "fs";
import path from "path";

/**
 * ============================================================================
 *  9.26 (owner 08/12) — Mode privé : verrou d'interaction complet
 * ============================================================================
 *  Demandé par l'owner : « si une personne écrit, ça ne va pas réagir, ni
 *  pour les commandes ni pour l'IA — seul le numéro du bot va pouvoir se
 *  répondre à lui-même cette fois ». Décisions owner (08/12) :
 *   - QUI garde la main : le compte du bot (fromMe) ET le numéro owner —
 *     en PRIVÉ seulement ;
 *   - COMMENT les autres sont ignorés : SILENCE TOTAL (aucune réponse,
 *     aucune réaction — le bot fait semblant d'être éteint) ;
 *   - GROUPES : ignorés comme les MPs (même si l'owner y écrit) ; les
 *     tâches de fond (veille épisodes, digest, backups) CONTINUENT — ce
 *     sont des envois proactifs, pas des réactions ;
 *   - PRISE D'EFFET : À CHAUD — le moteur relit l'état à chaque message.
 *
 *  Mécanique multi-process : le panneau (superviseur) et le moteur (enfant)
 *  ne partagent pas leur mémoire — l'état vit dans un petit fichier JSON du
 *  data dir, écrit atomiquement par le panneau, relu par le moteur à chaque
 *  message via un cache mtime (statSync par message : négligeable).
 *
 *  SÉCURITÉ : fichier absent/corrompu = verrou DÉSACTIVÉ (comportement
 *  normal — jamais de boutique fermée par accident), écriture atomique
 *  (tmp + rename), l'état survit aux redémarrages (prévisible).
 */

export interface PrivateLockState {
  enabled: boolean;
}

function lockFilePath(): string {
  const dataDir = process.env.NEBULA_DATA_DIR || path.join(process.cwd(), "database");
  return path.join(dataDir, "private-lock.json");
}

/** État actuel (lecture directe, tolérante). Absent/corrompu → désactivé. */
export function readPrivateLockState(): PrivateLockState {
  try {
    const raw = JSON.parse(fs.readFileSync(lockFilePath(), "utf-8"));
    return { enabled: raw?.enabled === true };
  } catch {
    return { enabled: false };
  }
}

/**
 * État pour le chemin PAR MESSAGE du moteur : cache mtime — on ne relit le
 * fichier que si sa date de modification a changé (le panneau écrit en
 * direct, le moteur voit la bascule au message suivant).
 */
let hotMtimeMs = -1;
let hotEnabled = false;

export function isPrivateLockEnabledHot(): boolean {
  try {
    const st = fs.statSync(lockFilePath());
    if (st.mtimeMs !== hotMtimeMs) {
      hotEnabled = readPrivateLockState().enabled;
      hotMtimeMs = st.mtimeMs;
    }
    return hotEnabled;
  } catch {
    hotMtimeMs = -1;
    hotEnabled = false;
    return false;
  }
}

/** Bascule (panneau) : écriture atomique, répertoire créé au besoin. */
export function writePrivateLockState(enabled: boolean): PrivateLockState {
  const file = lockFilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ enabled: enabled === true }, null, 2) + "\n", "utf-8");
  fs.renameSync(tmp, file);
  return { enabled: enabled === true };
}

/**
 * PUR — ce message doit-il être ignoré ?
 *   - verrou off → jamais (comportement normal) ;
 *   - groupe → oui, pour TOUT le monde (owner et fromMe compris — décision
 *     owner : les groupes sont fermés comme les MPs) ;
 *   - privé 1:1 (@s.whatsapp.net OU @lid) → seuls le compte du bot (fromMe)
 *     et l'owner passent ; 9.26e : les DM @lid (« numéro masqué ») suivent la
 *     MÊME règle — terrain 12/12 : le chat owner (…5378) et le self-chat du
 *     bot (…7282) sont des @lid, l'ancien rejet « non-@s.whatsapp.net »
 *     jetait l'owner résolu AVANT commandes et agent (silence total) ;
 *   - autre jid (broadcast, newsletter…) → ignoré (prudence).
 */
export function shouldIgnoreForPrivateLock(ctx: {
  jid: string;
  isFromMe: boolean;
  isOwner: boolean;
  enabled: boolean;
}): boolean {
  if (!ctx.enabled) return false;
  const jid = String(ctx.jid || "");
  if (jid.endsWith("@g.us")) return true;
  // 9.26e : DM 1:1 en @lid (« numéro masqué ») = même règle que @s.whatsapp.net.
  const oneToOne = jid.endsWith("@s.whatsapp.net") || jid.endsWith("@lid");
  if (!oneToOne) return true; // broadcast, newsletter… : hors périmètre
  return !(ctx.isFromMe || ctx.isOwner);
}

/**
 * 9.26b/c (retour terrain 12/12 : « ça ne répond pas à mes messages ») —
 * l'owner converse DEPUIS le compte du bot. En mode privé, les messages du
 * compte du bot en PRIVÉ rejoignent l'agent (conversation), pas seulement
 * les commandes préfixées. PÉRIMÈTRE (9.26c — le log terrain montrait des
 * self-messages vers des TIERS) : uniquement le VRAI self-chat (« Message
 * toi-même ») et la DM avec le numéro personnel de l'owner — jamais les
 * chats avec des tiers (l'agent n'irait pas répondre à la place de l'owner
 * dans une conversation privée avec quelqu'un d'autre).
 */
export function selfMessageConversationAllowed(ctx: {
  jid: string;
  botJid?: string;
  botLid?: string;
  /** 9.26d : identité RÉSOLUE du partenaire de chat (resolveOwnerIdentity —
   * gère les jids @lid « numéro masqué » : le chat apparaît sous un LID, pas
   * sous le numéro owner ; la comparaison brute de chiffres ne voit rien). */
  chatPartnerIsOwner?: boolean;
  ownerNumber?: string;
  isGroup: boolean;
  isSelfEcho: boolean;
  lockOn: boolean;
}): boolean {
  if (!ctx.lockOn || ctx.isGroup || ctx.isSelfEcho) return false;
  // Chat avec l'owner (déjà résolu LID→numéro par le moteur — terrain 12/12 :
  // le chat Dark Neon arrive en @lid …5378, OWNER_NUMBER réel = …3760).
  if (ctx.chatPartnerIsOwner) return true;
  const num = (j: unknown) => String(j ?? "").split(":")[0].split("@")[0].replace(/\D/g, "");
  const chat = num(ctx.jid);
  if (!chat) return false;
  // Vrai self-chat : jid téléphone OU LID du compte bot (le self-chat peut
  // lui aussi vivre sous un LID).
  if (num(ctx.botJid) === chat || num(ctx.botLid) === chat) return true;
  // Repli : DM dont le jid est le numéro owner en clair (pas de LID).
  const owner = num(ctx.ownerNumber);
  if (owner && chat === owner) return true;
  return false;
}

/** Chemin du fichier d'état (tests/diagnostics). */
export function privateLockFilePath(): string {
  return lockFilePath();
}
