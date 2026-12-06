#!/usr/bin/env node
/**
 * ============================================================================
 *  Auto Port Recovery — décision de port du panneau (owner 06/12)
 * ============================================================================
 *  Adapté du prompt « Nebula Craft — Auto Port Recovery » (n-craft) au bot
 *  Nebula : source UNIQUE de décision, appelée par manage.sh (résolution au
 *  démarrage + plan de récupération + vérification honnête de la santé).
 *
 *  Règles (terrain 06/12 : conteneur Railway, PORT ambient 8080 = terminal
 *  web ttyd qui répondait 401 — le panneau partait sur 8080 et le
 *  health-check historique validait N'IMPORTE quelle réponse HTTP) :
 *   1. PORT explicite du .env (jamais modifié automatiquement) ;
 *   2. sinon défaut dédié 3000 ;
 *   3. le PORT ambient du conteneur n'est JAMAIS autoritaire — opt-in
 *      NEBULA_ALLOW_AMBIENT_PORT=1 pour un déploiement « service » classique.
 *   4. le panneau n'est en ligne que si /api/health porte la signature
 *      Nebula {"status":"ok"} — pas n'importe quel code HTTP.
 *
 *  Sécurité : module en LECTURE SEULE (aucune écriture de fichier) ; les
 *  modifications du .env passent par env_upsert (manage.sh) après backup.
 *  Jamais de kill de processus étranger, jamais de boucle (une relance max,
 *  garde PORT_RECOVERY_DONE côté manage.sh).
 *
 *  CLI :
 *    resolve --env-file F --ambient N [--allow-ambient 0|1]
 *      → {"port":3000,"source":"default","ignoredAmbient":8080}
 *    plan --explicit B --current N --probe-3000 free|foreign|ours|unknown --healthy B
 *      → {"action":"recover-to-3000|conflict-stop|manual-config|none","reason":"…"}
 *    verify-health   (body sur stdin → exit 0 si signature Nebula)
 */

const DEFAULT_PORT = 3000;

function intOrNull(v) {
  if (Number.isInteger(v)) return v;
  const n = parseInt(String(v ?? ""), 10);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Dernière ligne PORT= valide du .env (quotes et espaces tolérés) —
 * sémantique identique à l'ancien sed de manage.sh (la DERNIÈRE gagne).
 * Pur : ne touche jamais au fichier.
 */
export function parseEnvPort(envText) {
  let port = null;
  for (const raw of String(envText || "").split(/\r?\n/)) {
    const m = raw.match(/^\s*PORT\s*=\s*"?(\d{2,5})"?\s*$/);
    if (m) port = parseInt(m[1], 10);
  }
  return intOrNull(port);
}

/**
 * Priorité : PORT du .env > (ambient si opt-in) > 3000.
 * ignoredAmbient = port ambient présent mais écarté (informatif, jamais
 * autoritaire) — null quand il n'y en a pas ou qu'il coïncide.
 */
export function resolvePanelPort({ envPort, ambientPort, allowAmbient }) {
  const env = intOrNull(envPort);
  const ambient = intOrNull(ambientPort);
  if (env !== null) {
    return {
      port: env,
      source: "env",
      ignoredAmbient: ambient !== null && ambient !== env ? ambient : null
    };
  }
  if (allowAmbient && ambient !== null) {
    return { port: ambient, source: "ambient", ignoredAmbient: null };
  }
  return {
    port: DEFAULT_PORT,
    source: "default",
    ignoredAmbient: ambient !== null && ambient !== DEFAULT_PORT ? ambient : null
  };
}

const none = (reason) => ({ action: "none", reason });
const conflict = (reason) => ({ action: "conflict-stop", reason });

/**
 * Plan de récupération — uniquement pour des échecs de démarrage CONFIRMÉS
 * liés au port (portée du prompt : jamais pour deps/build/auth/réseau).
 *   healthy      : le panneau a répondu avec sa signature (on ne fait rien).
 *   explicit     : PORT explicite dans .env → jamais écrasé automatiquement.
 *   currentPort  : port sur lequel le panneau a échoué.
 *   probe3000    : "free" | "foreign" | "ours" | "unknown" (sonde manage.sh).
 */
export function planRecovery({ healthy, explicit, currentPort, probe3000 }) {
  if (healthy) return none("panneau sain — aucune action");
  const current = intOrNull(currentPort);
  if (explicit || current === null) {
    return {
      action: "manual-config",
      reason: `PORT=${current ?? "?"} explicite dans .env — jamais modifié automatiquement`
    };
  }
  if (current === DEFAULT_PORT) {
    // Le port dédié est déjà en place : l'échec n'est PAS un problème de port
    // (deps, build, crash…) — sauf s'il est occupé par un processus étranger.
    if (probe3000 === "foreign" || probe3000 === "unknown") {
      return conflict("port 3000 occupé ou non vérifiable — aucun processus touché");
    }
    return none("échec de démarrage non lié au port (3000 libre et dédié)");
  }
  // Port courant NON explicite (ambient hérité) : candidat à la récupération.
  if (probe3000 === "free") {
    return {
      action: "recover-to-3000",
      reason: `port ${current} (ambient) sans panneau — 3000 est libre`
    };
  }
  if (probe3000 === "ours") {
    return none(`un Nebula répond déjà sur 3000 (port courant ${current})`);
  }
  return conflict("port 3000 occupé par un processus étranger — aucun processus touché");
}

/**
 * Signature de santé du panneau Nebula : {"status":"ok",…}. Refuse tout le
 * reste (401 du terminal ttyd, page étrangère, corps vide) — c'est le point
 * « verify the actual dashboard, not any HTTP 200 » du prompt.
 */
export function healthSignatureOk(body) {
  const text = String(body || "");
  return /"status"\s*:\s*"ok"/.test(text);
}

// ─── CLI (lecture seule ; manage.sh consomme la sortie JSON / code retour) ──

import fs from "node:fs";

function parseArgs(rest) {
  const out = {};
  for (let i = 0; i < rest.length; i++) {
    if (rest[i].startsWith("--")) {
      const key = rest[i].slice(2);
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        out[key] = next;
        i++;
      } else {
        out[key] = "true";
      }
    }
  }
  return out;
}

const bool = (v) => v === "1" || v === "true";

function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);
  if (cmd === "resolve") {
    let envText = "";
    if (args["envfile"]) {
      try {
        envText = fs.readFileSync(args["envfile"], "utf8");
      } catch {
        envText = ""; // .env absent → aucune config explicite
      }
    }
    console.log(
      JSON.stringify(
        resolvePanelPort({
          envPort: parseEnvPort(envText),
          ambientPort: args.ambient,
          allowAmbient: bool(args["allow-ambient"])
        })
      )
    );
    return 0;
  }
  if (cmd === "plan") {
    console.log(
      JSON.stringify(
        planRecovery({
          healthy: bool(args.healthy),
          explicit: bool(args.explicit),
          currentPort: args.current,
          probe3000: args["probe-3000"]
        })
      )
    );
    return 0;
  }
  if (cmd === "verify-health") {
    let body = "";
    try {
      body = fs.readFileSync(0, "utf8"); // stdin
    } catch {
      body = "";
    }
    process.stderr.write(healthSignatureOk(body) ? "ok\n" : "signature absente\n");
    return healthSignatureOk(body) ? 0 : 1;
  }
  process.stderr.write(
    "usage: port-recovery.mjs resolve --envfile F --ambient N [--allow-ambient 1]" +
      " | plan --explicit B --current N --probe-3000 free|foreign|ours|unknown --healthy B" +
      " | verify-health < body\n"
  );
  return 2;
}

// Ne pas exécuter le CLI lors d'un import (tests).
if (process.argv[1] && process.argv[1].endsWith("port-recovery.mjs")) {
  process.exit(main());
}
