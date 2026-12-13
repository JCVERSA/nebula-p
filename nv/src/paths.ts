import fs from "fs";
import path from "path";

/**
 * nv — projet séparé (dossier dédié) : bot Telegram PRIVÉ de téléchargement
 * d'anime, réutilisant la pipeline NOVABOX éprouvée de Nebula (services
 * feuilles uniquement — jamais le moteur WhatsApp).
 *
 * Chemins : tout vit sous <racine du dépôt>/nv. La racine est résolue depuis
 * l'emplacement RÉEL de ce module (bundle CJS → dist/, vitest → nv/src/) —
 * JAMAIS depuis process.cwd() : terrain 13/12, `nv start` lancé depuis /root
 * cherchait /root/dist/nv-bot.cjs. NV_HOME surcharge la racine (tests).
 * .env et data/ sont git-ignorés.
 */

/** Dossier de CE module : dist/ (bundle CJS) ou nv/src/ (vitest). */
export function moduleDir(): string {
  if (typeof __dirname !== "undefined") return __dirname; // bundle CJS (esbuild)
  try {
    return path.dirname(decodeURIComponent(new URL(import.meta.url).pathname)); // vitest/ESM
  } catch {
    return process.cwd();
  }
}

/** Racine du déploiement (parent de dist/ ou de nv/). */
export function repoRoot(): string {
  const dir = moduleDir();
  if (dir.endsWith(path.join("dist"))) return path.resolve(dir, "..");
  if (dir.endsWith(path.join("nv", "src"))) return path.resolve(dir, "..", "..");
  return process.cwd(); // layout inconnu → ancien comportement
}

export function nvHome(): string {
  return process.env.NV_HOME || path.join(repoRoot(), "nv");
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
  return process.env.NV_DASHBOARD_DIR || path.join(repoRoot(), "nv", "dashboard");
}

export function ensureNvDirs(): void {
  fs.mkdirSync(nvDataDir(), { recursive: true });
  fs.mkdirSync(nvDownloadsDir(), { recursive: true });
}
