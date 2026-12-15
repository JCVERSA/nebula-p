/**
 * nv — accès : RÔLES (multi-utilisateurs).
 *
 * 9.53 : le bot n'est plus privé — trois rôles + un état banni :
 *   - OWNER (NV_OWNER_ID)      : propriétaire, priorité ABSOLUE ;
 *   - SOUS-ADMIN (NV_AUTHORIZED_USERS) : administrateurs opérationnels
 *     (consultation/gestion) — jamais la modération ni les actions OWNER ;
 *   - GUEST                    : tous les autres, fonctionnalités normales ;
 *   - BANNI                    : refusé partout (cf. users.ts).
 *
 * Les fonctions de RÔLE sont PURES (testées) ; le bannissement vit dans
 * users.ts (persistant). Fail-safe inchangé : non configuré = personne
 * privilégié (l'OWNER non configuré reste bloqué au boot par bot.ts).
 */

export function isOwnerFrom(fromId: number | string | undefined | null, ownerId: string): boolean {
  if (!ownerId) return false; // fail-safe : non configuré = personne
  return String(fromId ?? "") === String(ownerId.trim());
}

/**
 * Parse PUR de NV_AUTHORIZED_USERS : ids numériques séparés par virgules OU
 * espaces. Entrées vides/invalides ignorées (jamais de crash), doublons
 * éliminés, id de l'OWNER EXCLU (il reste OWNER, jamais « dégradé » en
 * sous-admin — même si son id apparaît accidentellement dans la liste).
 */
export function parseAuthorizedIds(raw: string, ownerId?: string): string[] {
  const owner = String(ownerId ?? "").trim();
  const out: string[] = [];
  for (const part of String(raw || "").split(/[,\s]+/)) {
    const id = part.trim();
    if (!id || !/^\d+$/.test(id)) continue; // entrée invalide : ignorée silencieusement
    if (owner && id === owner) continue; // l'owner reste distinct
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

/** Sous-admin ? (l'owner n'est JAMAIS « sous-admin » — rôle distinct). */
export function isSubAdminFrom(fromId: number | string | undefined | null, subAdminIds: string[]): boolean {
  const id = String(fromId ?? "");
  return subAdminIds.some((s) => String(s).trim() === id);
}

/** ADMIN = OWNER + sous-admins (consultation + gestion opérationnelle). */
export function isAdminFrom(
  fromId: number | string | undefined | null,
  ownerId: string,
  subAdminIds: string[],
): boolean {
  return isOwnerFrom(fromId, ownerId) || isSubAdminFrom(fromId, subAdminIds);
}
