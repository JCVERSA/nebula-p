import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import path from "path";
import { execSync } from "child_process";

/**
 * nv P1b — manager CLI (nv/nv.sh) + installateur (scripts/install-nv.sh),
 * calqués sur manage.sh / install.sh de Nebula.
 *
 * Fonctionnel (subprocess réel avec NV_HOME isolé) :
 *   - `nv env set` écrit nv/.env en 600, valeur lisible par `nv env get` ;
 *   - secrets masqués dans `nv env list` (jamais le jeton en clair) ;
 *   - validation : jeton Telegram mal formé → refus ; OWNER_ID non numérique
 *     → refus (les valeurs invalides ne sont JAMAIS écrites).
 * Pins anti-régression sur l'installateur : curl-able, commande `nv` via
 * ln -sf, install npm PLAFONNÉE (jamais de npm ci brut — leçon OOM 9.22b),
 * zéro installation quand les dépendances existent déjà, assistant env.
 */

const repo = process.cwd();
const sh = (cmd: string, opts: Record<string, string> = {}): { stdout: string; stderr: string; status: number } => {
  try {
    const stdout = execSync(cmd, { cwd: repo, encoding: "utf-8", env: { ...process.env, ...opts }, timeout: 20_000 });
    return { stdout, stderr: "", status: 0 };
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; status?: number };
    return { stdout: String(err.stdout || ""), stderr: String(err.stderr || ""), status: err.status ?? 1 };
  }
};
// ESC construit dynamiquement : no-control-regex ne flaggue pas (et le test
// reste lisible).
const ANSI_RE = new RegExp(String.fromCharCode(27) + "\\[[0-9;]*m", "g");

let tmpHome: string;

beforeAll(() => {
  tmpHome = fs.mkdtempSync(path.join(repo, ".test-tmp", "nv-cli-"));
});

afterAll(() => {
  try {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  } catch {
    // nettoyage best-effort
  }
});

describe("nv — manager CLI : syntaxe et surface", () => {
  it("bash -n : syntaxe valide (nv.sh + install-nv.sh)", () => {
    expect(sh("bash -n nv/nv.sh").status).toBe(0);
    expect(sh("bash -n scripts/install-nv.sh").status).toBe(0);
  });

  it("sous-commandes complètes (parité manage.sh)", () => {
    const src = fs.readFileSync(path.join(repo, "nv/nv.sh"), "utf-8");
    for (const sub of ["start", "stop", "restart", "status", "logs", "update", "setup", "env"]) {
      expect(src, `sous-commande ${sub}`).toContain(`  ${sub})`);
    }
    // Assistant interactif + écritures directes.
    expect(src).toContain("cmd_env()");
    expect(src).toContain("env set CLE valeur");
    expect(src).toContain("Numéro de la clé à modifier");
    // Leçon 8.50 : arenas malloc bornées (conteneur ~1 Go).
    expect(src).toContain("MALLOC_ARENA_MAX");
  });

  it("update suit la branche réelle (NV_UPDATE_BRANCH ou branche courante, pas main en dur)", () => {
    const src = fs.readFileSync(path.join(repo, "nv/nv.sh"), "utf-8");
    // Résolution symlink (modèle manage.sh) — régression /usr/local/package.json.
    expect(src).toContain('while [ -L "${NV_SRC}" ]');
    expect(src).toContain('ref="$(env_value NV_UPDATE_BRANCH)"');
    expect(src).toContain('rev-parse --abbrev-ref HEAD');
    // Plus de `git fetch origin main` figé — la branche est résolue.
    expect(src).not.toContain("git fetch origin main");
  });
});

describe("nv — env CLI (fonctionnel, NV_HOME isolé)", () => {
  const home = () => ({ NV_HOME: tmpHome });

  it("env set écrit nv/.env (600) ; env get relit la valeur", () => {
    const res = sh(`bash nv/nv.sh env set NV_OWNER_ID 424242`, home());
    expect(res.status).toBe(0);
    const file = path.join(tmpHome, ".env");
    expect(fs.readFileSync(file, "utf-8")).toContain("NV_OWNER_ID=424242");
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);

    expect(sh(`bash nv/nv.sh env get NV_OWNER_ID`, home()).stdout.trim()).toBe("424242");
  });

  it("jeton Telegram valide accepté ; list le MASQUE (jamais en clair)", () => {
    const token = "123456789:AAHfAk3ll9xG0m2Q4x9qZ1bC7eF6gH5iJ4k";
    expect(sh(`bash nv/nv.sh env set NV_TELEGRAM_TOKEN '${token}'`, home()).status).toBe(0);
    const listing = sh(`bash nv/nv.sh env list`, home()).stdout;
    expect(listing).toContain("NV_TELEGRAM_TOKEN");
    expect(listing).not.toContain(token);
    expect(listing).toContain("••••••••");
    // La valeur reste lisible côté machine (superviseur).
    expect(sh(`bash nv/nv.sh env get NV_TELEGRAM_TOKEN`, home()).stdout.trim()).toBe(token);
  });

  it("valeurs INVALIDES refusées et non écrites (fail-safe)", () => {
    const before = fs.readFileSync(path.join(tmpHome, ".env"), "utf-8");
    // Jeton mal formé.
    const badToken = sh(`bash nv/nv.sh env set NV_TELEGRAM_TOKEN 'pas-un-jeton'`, home());
    expect(badToken.status).not.toBe(0);
    // OWNER_ID non numérique (@username au lieu de l'id).
    const badOwner = sh(`bash nv/nv.sh env set NV_OWNER_ID '@moi'`, home());
    expect(badOwner.status).not.toBe(0);
    const after = fs.readFileSync(path.join(tmpHome, ".env"), "utf-8");
    expect(after).toBe(before); // RIEN n'a bougé
  });

  it("NV_UPDATE_BRANCH : nom de branche accepté, valeur sale refusée", () => {
    expect(sh(`bash nv/nv.sh env set NV_UPDATE_BRANCH 'arena/01a05555-p'`, home()).status).toBe(0);
    expect(sh(`bash nv/nv.sh env get NV_UPDATE_BRANCH`, home()).stdout.trim()).toBe("arena/01a05555-p");
    expect(sh(`bash nv/nv.sh env set NV_UPDATE_BRANCH 'mauvaise branche!'`, home()).status).not.toBe(0);
  });

  it("RÉGRESSION serveur : résout le dossier RÉEL à travers le symlink (commande nv)", () => {
    // Bug terrain : installé en /usr/local/bin/nv (symlink), dirname($0)
    // pointait vers /usr/local → npm/PID/log cherchés au mauvais endroit.
    const binDir = path.join(repo, ".test-tmp", "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const link = path.join(binDir, "nv");
    try { fs.rmSync(link); } catch { /* lien absent */ }
    fs.symlinkSync(path.join(repo, "nv", "nv.sh"), link);
    // Sans NV_HOME, LOG_FILE = <vrai dépôt>/nv/data/nv.log — pas le dossier du lien.
    const res = sh(`bash ${link} logs`);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain(path.join(repo, "nv", "data", "nv.log"));
    expect(res.stderr).not.toContain(".test-tmp");
  });

  it("valeurs trimées (espace final collé au copier-coller — NV_PUBLIC_URL terrain)", () => {
    expect(sh(`bash nv/nv.sh env set NV_PUBLIC_URL ' https://x.example.io '`, home()).status).toBe(0);
    expect(sh(`bash nv/nv.sh env get NV_PUBLIC_URL`, home()).stdout.trim()).toBe("https://x.example.io");
    // Valeur de blancs pur → refusée (pas d'écriture).
    expect(sh(`bash nv/nv.sh env set NV_OWNER_ID '   '`, home()).status).not.toBe(0);
  });

  it("status fonctionne sans crash même à l'arrêt (état lisible)", () => {
    const res = sh(`bash nv/nv.sh status`, home());
    expect(res.status).toBe(0);
    const plain = res.stdout.replace(ANSI_RE, ""); // couleurs ANSI
    expect(plain).toContain("superviseur : arrêté");
    expect(plain).toContain("Telegram"); // état jeton/owner toujours affiché
  });
});

describe("nv — installateur (pins anti-régression, modèle install.sh)", () => {
  const src = () => fs.readFileSync(path.join(repo, "scripts/install-nv.sh"), "utf-8");

  it("curl-able : l'URL raw.githubusercontent figure en tête (usage documenté)", () => {
    const head = src().split("\n").slice(0, 20).join("\n");
    expect(head).toContain("https://raw.githubusercontent.com/JCVERSA/nebula-p/main/scripts/install-nv.sh");
  });

  it("installe la commande `nv` (ln -sf vers nv/nv.sh) + PATH", () => {
    const s = src();
    expect(s).toContain('ln -sf "$INSTALL_DIR/nv/nv.sh" "$BIN_DIR/nv"');
    expect(s).toContain("Commande \\`nv\\` installée");
  });

  it("install npm PLAFONNÉE — jamais de npm ci brut (leçon OOM 9.22b)", () => {
    const s = src();
    expect(s).toContain("--max-old-space-size=$NV_NPM_MEMORY_MB");
    expect(s).toContain("--maxsockets 3");
    expect(s).toContain("npm install --no-audit --no-fund --prefer-offline --no-progress --maxsockets 3");
    // Le CODE (hors commentaires) ne contient jamais de npm ci.
    const code = s.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
    expect(code).not.toContain("npm ci");
  });

  it("déploiement Nebula existant → ZÉRO installation (dépendances partagées)", () => {
    expect(src()).toContain("Dépendances déjà présentes — zéro installation");
  });

  it("configuration : nv/.env créé en 600 + assistant `nv env` proposé", () => {
    const s = src();
    expect(s).toContain('touch "$INSTALL_DIR/nv/.env"');
    expect(s).toContain("chmod 600");
    expect(s).toContain('"$INSTALL_DIR/nv/nv.sh" env');
  });

  it("cloudflared best-effort (jamais fatal — envoi direct sans tunnel)", () => {
    const s = src();
    expect(s).toContain("cloudflared");
    expect(s).toMatch(/optionnel/i);
  });
});
