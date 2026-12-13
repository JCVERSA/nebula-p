/**
 * nv — accès : bot PRIVÉ. Un seul utilisateur est servi (NV_OWNER_ID) ;
 * toute autre personne est ignorée en silence total (même philosophie que le
 * mode privé Nebula, mais trivial : pas de LID sur Telegram, l'id est stable).
 */

export function isOwnerFrom(fromId: number | string | undefined | null, ownerId: string): boolean {
  if (!ownerId) return false; // fail-safe : non configuré = personne
  return String(fromId ?? "") === String(ownerId.trim());
}
