/**
 * Multi-bots (8.77) — sélection du bot actif côté panneau.
 *
 * Le panneau superviseur proxifie les routes par-bot vers le moteur demandé
 * via le paramètre `?bot=<id>` (ou l'en-tête x-nebula-bot). Sans sélecteur,
 * les requêtes partent vers le bot par défaut (premier slot activé) —
 * comportement historique préservé à l'identique.
 */

/** Routes servies par le moteur d'un bot précis (pas par le panneau). */
const PER_BOT_PREFIXES = ["/api/bot/", "/api/gemini/", "/api/batch-downloads"];

/**
 * Routes EXACTES servies par le moteur (9.27c). Terrain 13/12 : la bascule du
 * mode privé restait sur le bot par défaut même bot sélectionné — la carte
 * passait bien par botUrl(), mais withBotParam ne reconnaissait PAS cette
 * route comme par-bot et n'ajoutait jamais ?bot=. S'ajoutent ici UNIQUEMENT
 * des routes servies par le moteur (le reste de /api/system/* reste panneau).
 */
const PER_BOT_EXACT = ["/api/system/private-lock"];

export function isPerBotUrl(url: string): boolean {
  if (url === "/api/bot") return true;
  if (PER_BOT_EXACT.includes(url)) return true;
  return PER_BOT_PREFIXES.some((prefix) => url.startsWith(prefix));
}

/**
 * Ajoute le sélecteur de bot à une URL d'API si (et seulement si) un bot
 * non-défaut est sélectionné et que la route est bien une route par-bot.
 * Les routes du panneau (/api/auth, /api/bots, /api/health, /d/…) et les
 * URL externes ne sont jamais modifiées.
 */
export function withBotParam(url: string, botId: string | null | undefined): string {
  if (!botId) return url;
  if (!isPerBotUrl(url)) return url;
  const separator = url.includes("?") ? "&" : "?";
  return `${url}${separator}bot=${encodeURIComponent(botId)}`;
}
