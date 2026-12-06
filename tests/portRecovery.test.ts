import { execFileSync } from "child_process";
import { describe, expect, it } from "vitest";
import {
  healthSignatureOk,
  parseEnvPort,
  planRecovery,
  resolvePanelPort
} from "../scripts/port-recovery.mjs";

/**
 * Auto Port Recovery (owner 06/12 — adapté du prompt « Nebula Craft — Auto
 * Port Recovery » à Nebula). Terrain : conteneur Railway, PORT ambient 8080
 * = terminal web ttyd (401) — le panneau partait sur 8080 et le health-check
 * historique validait n'importe quel code HTTP.
 *
 * Matrice (prompt Phase 3) : ambient sans config, PORT explicite jamais
 * écrasé, 3000 occupé par un étranger → arrêt sûr, .env absent, idempotence
 * (une relance), signature Nebula vs corps étranger (le « mock ttyd 401 »).
 */

const MJS = "scripts/port-recovery.mjs";

describe("parseEnvPort — lecture (jamais d'écriture)", () => {
  it("dernière ligne PORT= valide gagne ; quotes et espaces tolérés", () => {
    expect(parseEnvPort("PORT=8080\n")).toBe(8080);
    expect(parseEnvPort('PORT="3000"\n')).toBe(3000);
    expect(parseEnvPort("  PORT = 4000  \n")).toBe(4000);
    expect(parseEnvPort("PORT=9000\nPORT=3000\n")).toBe(3000); // la DERNIÈRE gagne (sémantique sed)
  });

  it("valeurs invalides ou absentes → null ; secrets jamais touchés (pur)", () => {
    expect(parseEnvPort("")).toBeNull();
    expect(parseEnvPort("PANEL_TOKEN=abc\nGEMINI_API_KEY=x\n")).toBeNull();
    expect(parseEnvPort("SUPPORT_PORT=3000\n")).toBeNull(); // préfixe ≠ clé PORT
    expect(parseEnvPort("PORT=\n")).toBeNull();
    expect(parseEnvPort("PORT=abc\n")).toBeNull();
  });

  it("le parse ne casse pas les valeurs multilignes quotes (lecture ligne par ligne)", () => {
    // Une valeur quoted multiligne exotique reste intacte : on ne lit que les
    // lignes qui MATCHENT exactement ^PORT= — et le module n'écrit jamais.
    const env = 'PERSONA="ligne1\nligne2"\nPORT=3000\n';
    expect(parseEnvPort(env)).toBe(3000);
  });
});

describe("resolvePanelPort — priorité .env > 3000, ambient jamais autoritaire", () => {
  it("LE CAS TERRAIN : Railway PORT=8080 ambient, .env sans PORT → 3000 par défaut", () => {
    const r = resolvePanelPort({ envPort: null, ambientPort: 8080, allowAmbient: false });
    expect(r).toEqual({ port: 3000, source: "default", ignoredAmbient: 8080 });
  });

  it("PORT explicite du .env gagne toujours (jamais écrasé par l'ambient)", () => {
    const r = resolvePanelPort({ envPort: 4000, ambientPort: 8080, allowAmbient: false });
    expect(r).toEqual({ port: 4000, source: "env", ignoredAmbient: 8080 });
  });

  it(".env absent + pas d'ambient → 3000, rien d'ignoré", () => {
    const r = resolvePanelPort({ envPort: null, ambientPort: null, allowAmbient: false });
    expect(r).toEqual({ port: 3000, source: "default", ignoredAmbient: null });
  });

  it("opt-in NEBULA_ALLOW_AMBIENT_PORT : l'ambient est accepté (déploiement service)", () => {
    const r = resolvePanelPort({ envPort: null, ambientPort: 8080, allowAmbient: true });
    expect(r).toEqual({ port: 8080, source: "ambient", ignoredAmbient: null });
  });

  it("ambient = 3000 : rien d'ignoré (pas de bruit informatif)", () => {
    const r = resolvePanelPort({ envPort: null, ambientPort: 3000, allowAmbient: false });
    expect(r.ignoredAmbient).toBeNull();
  });
});

describe("planRecovery — matrice de décision (récupération UNIQUEMENT liée au port)", () => {
  it("panneau sain → aucune action (même si le reste semble suspect)", () => {
    expect(planRecovery({ healthy: true, explicit: false, currentPort: 8080, probe3000: "free" }))
      .toMatchObject({ action: "none" });
  });

  it("ambient sans panneau + 3000 libre → recover-to-3000 (LE cas Railway)", () => {
    const p = planRecovery({ healthy: false, explicit: false, currentPort: 8080, probe3000: "free" });
    expect(p.action).toBe("recover-to-3000");
    expect(p.reason).toContain("8080");
  });

  it("PORT explicite → manual-config, JAMAIS de modification automatique", () => {
    const p = planRecovery({ healthy: false, explicit: true, currentPort: 4000, probe3000: "free" });
    expect(p.action).toBe("manual-config");
    expect(p.reason).toContain("explicite");
  });

  it("MOCK TTYD : courant 3000, corps étranger (401) sur 3000 → conflit, arrêt sûr", () => {
    const p = planRecovery({ healthy: false, explicit: false, currentPort: 3000, probe3000: "foreign" });
    expect(p.action).toBe("conflict-stop");
    expect(p.reason).toContain("occupé");
  });

  it("3000 libre mais échec au démarrage → NONE : pas de récupération hors du périmètre port", () => {
    // (deps/build/auth/réseau — le prompt interdit la récupération pour ça)
    const p = planRecovery({ healthy: false, explicit: false, currentPort: 3000, probe3000: "free" });
    expect(p.action).toBe("none");
    expect(p.reason).toContain("non lié au port");
  });

  it("ambient + 3000 occupé par un étranger → conflit (aucun processus touché)", () => {
    const p = planRecovery({ healthy: false, explicit: false, currentPort: 8080, probe3000: "foreign" });
    expect(p.action).toBe("conflict-stop");
  });

  it("ambient + un AUTRE Nebula répond sur 3000 → none (rien à récupérer)", () => {
    const p = planRecovery({ healthy: false, explicit: false, currentPort: 8080, probe3000: "ours" });
    expect(p.action).toBe("none");
    expect(p.reason).toContain("Nebula");
  });

  it("sonde indécidable (unknown) → conservateur : jamais recover-to-3000", () => {
    const p = planRecovery({ healthy: false, explicit: false, currentPort: 8080, probe3000: "unknown" });
    expect(p.action).toBe("conflict-stop");
  });

  it("idempotence par état : après récupération (PORT=3000 en .env), un nouvel échec → plus jamais recover", () => {
    // Après la relance unique, PORT est explicite dans .env → manual-config.
    const p = planRecovery({ healthy: false, explicit: true, currentPort: 3000, probe3000: "foreign" });
    expect(p.action).toBe("manual-config");
  });
});

describe("healthSignatureOk — vérifier le VRAI panneau (fin des faux « en ligne »)", () => {
  it("signature Nebula acceptée (compacte et espacée)", () => {
    expect(healthSignatureOk('{"status":"ok","uptimeSeconds":12}')).toBe(true);
    expect(healthSignatureOk('{ "status": "ok", "commands": 53 }')).toBe(true);
  });

  it("MOCK TTYD 401 : corps vide ou page étrangère → REFUS (le bug du jour)", () => {
    expect(healthSignatureOk("")).toBe(false);
    expect(healthSignatureOk("<html>401 Unauthorized</html>")).toBe(false);
    expect(healthSignatureOk('{"error":"unauthorized"}')).toBe(false);
    expect(healthSignatureOk('{"status":"error"}')).toBe(false);
  });
});

describe("CLI — câblage manage.sh (lecture seule)", () => {
  it("resolve : .env sans PORT + ambient 8080 → JSON {port:3000, source:default}", () => {
    const out = JSON.parse(
      execFileSync("node", [MJS, "resolve", "--envfile", "package.json", "--ambient", "8080"], {
        cwd: process.cwd(),
        encoding: "utf8"
      })
    );
    expect(out).toEqual({ port: 3000, source: "default", ignoredAmbient: 8080 });
  });

  it("resolve : .env ABSENT → défaut 3000, aucune erreur (fichier créé par l'appelant)", () => {
    const out = JSON.parse(
      execFileSync("node", [MJS, "resolve", "--envfile", "/tmp/.env.inexistant.nebula", "--ambient", ""], {
        encoding: "utf8"
      })
    );
    expect(out.port).toBe(3000);
    expect(out.source).toBe("default");
  });

  it("verify-health : exit 0 sur la signature, exit 1 sur le corps ttyd (code retour consommé par manage.sh)", () => {
    const run = (input: string) => {
      try {
        execFileSync("node", [MJS, "verify-health"], { input, encoding: "utf8" });
        return 0;
      } catch (e: unknown) {
        return (e as { status?: number }).status ?? 1;
      }
    };
    expect(run('{"status":"ok"}')).toBe(0);
    expect(run("<html>401</html>")).toBe(1);
    expect(run("")).toBe(1);
  });

  it("plan : sortie JSON action+reason exploitable en bash", () => {
    const out = JSON.parse(
      execFileSync(
        "node",
        [MJS, "plan", "--explicit", "0", "--current", "8080", "--probe-3000", "free", "--healthy", "0"],
        { encoding: "utf8" }
      )
    );
    expect(out.action).toBe("recover-to-3000");
    expect(typeof out.reason).toBe("string");
  });
});
