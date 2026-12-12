/**
 * 9.26b — registre borné des IDs de messages envoyés par CE moteur.
 *
 * Retour terrain 12/12 : en mode privé, l'owner converse DEPUIS le compte du
 * bot (« seul le numéro du bot va pouvoir se répondre à lui-même »). Pour ne
 * jamais répondre à nos PROPREs réponses (boucle infinie : réponse → écho
 * fromMe → agent → réponse…), on marque l'ID de chaque message que le moteur
 * envoie (hook unique sur sock.sendMessage) et l'écho correspondant est
 * ignoré. Les messages tapés sur le téléphone ont d'autres IDs → conversés.
 *
 * Même esprit que recentMessages : borné (500), caduc (2 h), mémoire chaude,
 * jamais sur disque.
 */

const TTL_MS = 2 * 60 * 60 * 1000;
const MAX_ENTRIES = 500;

const store = new Map<string, number>();

function key(jid: string, id: string): string {
  return `${jid}:${id}`;
}

function prune(): void {
  const now = Date.now();
  for (const [k, at] of store) {
    if (now - at > TTL_MS) store.delete(k);
  }
}

/** Marque un message comme envoyé par le moteur (anti-boucle 9.26b). */
export function markSelfSent(jid: string, id: string): void {
  if (!jid || !id) return;
  prune();
  store.set(key(jid, id), Date.now());
  while (store.size > MAX_ENTRIES) {
    const oldest = store.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
}

/** Ce message (jid+id) a-t-il été envoyé par le moteur ? */
export function isSelfSentMessage(jid: string, id: string): boolean {
  if (!jid || !id) return false;
  prune();
  return store.has(key(jid, id));
}

/** Tests uniquement. */
export function __resetSelfSentForTests(): void {
  store.clear();
}
