import fs from "fs";
import path from "path";

/**
 * 9.27d (owner 13/12 : « chaque bot a ses paramètres, env et configuration,
 * ils ne doivent jamais être fusionnés ») — env PAR BOT.
 *
 * Le .env racine reste le défaut du DÉPLOIEMENT (clés partagées, PANEL_TOKEN,
 * proxy…) ; chaque bot peut posséder SES propres variables dans
 * <NEBULA_DATA_DIR>/bot.env (ex. bots/kit2/data/bot.env), chargées APRÈS le
 * .env racine et PRIORITAIRES sur lui. Sans ce fichier, le bot vit avec les
 * défauts du déploiement (comportement inchangé).
 *
 * Garde-fous :
 *   - les clés NEBULA_* ne sont JAMAIS surchargées (autorité du superviseur :
 *     port, dossiers, persona — un bot.env ne peut pas détourner son slot) ;
 *   - fichier absent/illisible → 0 application, jamais de crash ;
 *   - parser volontairement minimal (clé=valeur, # commentaires, guillemets) —
 *     pas de dépendance à dotenv et un comportement testable.
 *
 * Retourne le nombre de variables appliquées (log du démarrage moteur).
 */
export function loadBotEnvOverrides(dataDir: string, env: NodeJS.ProcessEnv = process.env): number {
  const file = path.join(dataDir, "bot.env");
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf-8");
  } catch {
    return 0; // Cas normal : ce bot n'a pas d'env dédié.
  }
  let applied = 0;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(trimmed);
    if (!match) continue;
    const key = match[1];
    if (key.startsWith("NEBULA_")) continue; // autorité du superviseur
    let value = match[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    env[key] = value;
    applied++;
  }
  return applied;
}
