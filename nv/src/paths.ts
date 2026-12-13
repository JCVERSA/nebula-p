import fs from "fs";
import path from "path";

/**
 * nv — projet séparé (dossier dédié) : bot Telegram PRIVÉ de téléchargement
 * d'anime, réutilisant la pipeline NOVABOX éprouvée de Nebula (services
 * feuilles uniquement — jamais le moteur WhatsApp).
 *
 * Chemins : tout vit sous <cwd>/nv (le conteneur exécute depuis /root/p).
 * NV_HOME surcharge la racine (tests). .env et data/ sont git-ignorés.
 */

export function nvHome(): string {
  return process.env.NV_HOME || path.join(process.cwd(), "nv");
}

export function nvEnvFile(): string {
  return path.join(nvHome(), ".env");
}

export function nvDataDir(): string {
  return path.join(nvHome(), "data");
}

export function nvDownloadsDir(): string {
  return path.join(nvDataDir(), "downloads");
}

/**
 * Dashboard = ACTIF du dépôt (committé), pas une donnée runtime : toujours
 * résolu depuis le répertoire de travail, indépendamment de NV_HOME (qui
 n'isole que .env et data/ — terrain du smoke test : page 500).
 */
export function nvDashboardDir(): string {
  return process.env.NV_DASHBOARD_DIR || path.join(process.cwd(), "nv", "dashboard");
}

export function ensureNvDirs(): void {
  fs.mkdirSync(nvDataDir(), { recursive: true });
  fs.mkdirSync(nvDownloadsDir(), { recursive: true });
}
