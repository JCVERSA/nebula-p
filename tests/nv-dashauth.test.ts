import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import path from "path";
import {
  DASH_PERMISSIONS,
  ROLE_BASE,
  effectivePermissions,
  sanitizeOverrides,
  hashPassword,
  verifyPassword,
  accountStatusEffective,
  createAccount,
  updateAccount,
  deleteAccount,
  listAccounts,
  findAccount,
  findAccountByTgId,
  createAnnouncement,
  updateAnnouncement,
  listAnnouncements,
  maskId,
  sessionsToEvictForLimit,
  filterLoginEvents,
  loginsToCsv,
  loginsToMarkdown,
  buildBackup,
  parseBackup,
  applyBackup,
  parseUserAgent,
  pushNotification,
  listNotifications,
  markNotificationRead,
  loadNotifySettings,
  saveNotifySettings,
  loadDashSettings,
  saveDashSettings,
  type LoginEvent,
} from "../nv/src/dashauth.js";

/**
 * 9.54 — Dashboard multi-comptes : tests focalisés du domaine dashauth.
 *
 *   A. Mots de passe : scrypt natif (hash/salt distincts, timing-safe verify,
 *      mot de passe non défini = hash vide refusé).
 *   B. Permissions : liste CLOSE, profils de base, overrides (inconnus
 *      ignorés), permissions effectives.
 *   C. Comptes : création/validation, mise à jour (revue des changements),
 *      suppression, statut effectif (disabled / expired / no-password).
 *   D. Sessions & historique : politique d'éviction (plus ancienne),
 *      filtres, exports md/csv SANS identifiant de session.
 *   E. Backup : sha256 canonique, rejet d'une sauvegarde modifiée,
 *      restauration sans mot de passe + fusion d'audit.
 *   F. Notifications : cap catégories, sentinel owner, markRead par compte.
 *
 * Aucun réseau, aucun Telegram : fichiers isolés via NV_HOME.
 */

let tmpDir: string;

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(process.cwd(), ".test-tmp", "nv-dash-"));
  process.env.NV_HOME = tmpDir;
});

afterAll(() => {
  delete process.env.NV_HOME;
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {}
});

/* ── A. Mots de passe (scrypt natif node:crypto) ────────────────────────── */

describe("9.54 A — mots de passe scrypt", () => {
  it("deux hash du même mot de passe sont DISTINCTS (salt aléatoire)", () => {
    const a = hashPassword("motdepasse8");
    const b = hashPassword("motdepasse8");
    expect(a).not.toBe(b);
    expect(a.startsWith("scrypt$")).toBe(true);
    expect(a.split("$")).toHaveLength(3);
  });

  it("verifyPassword : accepte le bon, refuse le mauvais (timing-safe)", () => {
    const hash = hashPassword("motdepasse8");
    expect(verifyPassword("motdepasse8", hash)).toBe(true);
    expect(verifyPassword("motdepasse7", hash)).toBe(false);
    expect(verifyPassword("", hash)).toBe(false);
    expect(verifyPassword("motdepasse8", "")).toBe(false); // hash vide = non défini
    expect(verifyPassword("motdepasse8", "format-invalide")).toBe(false);
  });
});

/* ── B. Permissions ────────────────────────────────────────────────────── */

describe("9.54 B — permissions (liste close, profils, overrides)", () => {
  it("la liste est CLOSE : tout DASH_PERMISSIONS est un label connu", () => {
    expect(DASH_PERMISSIONS).toContain("users.view");
    expect(DASH_PERMISSIONS).toContain("logs.view");
    expect(DASH_PERMISSIONS).toContain("announcements.send");
    expect(DASH_PERMISSIONS.length).toBeGreaterThan(10);
  });

  it("operational = lecture large ; observer = rien ; custom = vide", () => {
    expect(ROLE_BASE.operational).toContain("dashboard.overview");
    expect(ROLE_BASE.operational).toContain("logs.view");
    expect(ROLE_BASE.observer).toHaveLength(0);
    expect(ROLE_BASE.custom).toHaveLength(0);
  });

  it("permissions effectives = base + overrides ; override inconnu IGNORÉ", () => {
    const base = effectivePermissions({ role: "observer", overrides: {} });
    expect(base).toHaveLength(0);
    const withOverride = effectivePermissions({ role: "observer", overrides: { "users.view": true } });
    expect(withOverride).toEqual(["users.view"]);
    const retired = effectivePermissions({ role: "operational", overrides: { "logs.view": false } });
    expect(retired).not.toContain("logs.view");
    expect(retired).toContain("dashboard.overview");
  });

  it("sanitizeOverrides ne garde que les permissions CONNUES", () => {
    const cleaned = sanitizeOverrides({
      "users.view": true,
      "admin.super": true, // inconnu → ignoré
      "logs.view": "yes", // booléen forcé
    });
    expect(Object.keys(cleaned).sort()).toEqual(["logs.view", "users.view"]);
    expect(cleaned["admin.super"]).toBeUndefined();
    expect(cleaned["logs.view"]).toBe(true);
  });
});

/* ── C. Comptes ────────────────────────────────────────────────────────── */

describe("9.54 C — comptes (création, mise à jour, statut effectif)", () => {
  it("création valide ; validations (username, mdp court, tgId non numérique)", () => {
    const ok = createAccount({ username: "ops1", password: "motdepasse8", tgId: "123456789", role: "operational" });
    expect(ok.ok).toBe(true);
    expect(ok.account!.passwordHash.startsWith("scrypt$")).toBe(true);

    expect(createAccount({ username: "ops 1", password: "motdepasse8", tgId: "123", role: "custom" }).error).toBeTruthy();
    expect(
      createAccount({ username: "ops2", password: "court", tgId: "123", role: "custom" }).error,
    ).toBeTruthy();
    expect(createAccount({ username: "ops3", password: "motdepasse8", tgId: "abc", role: "custom" }).error).toBeTruthy();
  });

  it("doublon de nom refusé (insensible à la casse) ; findAccount idem", () => {
    expect(createAccount({ username: "OPS1", password: "motdepasse8", tgId: "1", role: "custom" }).error).toContain(
      "existe",
    );
    expect(findAccount("OPS1")!.username).toBe("ops1");
  });

  it("updateAccount : changements SÛRS journalisés (jamais de hash) ; username intouchable", () => {
    const res = updateAccount("ops1", { role: "observer", sessionLimit: 5, tgId: "999" });
    expect(res.ok).toBe(true);
    const fields = res.changes!.map((c) => c.field);
    expect(fields).toContain("profil");
    expect(fields).toContain("limite de sessions");
    expect(fields).toContain("tgId");
    for (const change of res.changes!) {
      expect(JSON.stringify(change)).not.toContain("scrypt$");
    }
    // Le tgId est masqué dans les changements.
    const tgChange = res.changes!.find((c) => c.field === "tgId")!;
    expect(tgChange.to).toBe(maskId("999"));

    // Mise à jour impossible du username (patch sans username).
    expect(updateAccount("introuvable", { role: "custom" }).error).toContain("introuvable");
  });

  it("password \"\" (réinitialisation SANS nouveau mot de passe) → hash VIDE + mustChangePassword", () => {
    const res = updateAccount("ops1", { password: "" });
    expect(res.ok).toBe(true);
    expect(findAccount("ops1")!.passwordHash).toBe("");
    expect(findAccount("ops1")!.mustChangePassword).toBe(true);
    // Le compte n'est plus connectable : statut effectif no-password.
    expect(accountStatusEffective(findAccount("ops1"), Date.now())).toBe("no-password");
    // Un mdp trop court reste refusé.
    expect(updateAccount("ops1", { password: "court" }).error).toBeTruthy();
  });

  it("statut effectif : disabled ; expired (calcul depuis expiresAt) ; no-password", () => {
    createAccount({ username: "ops2", password: "motdepasse8", tgId: "12345", role: "observer" });
    updateAccount("ops2", { status: "disabled" });
    expect(accountStatusEffective(findAccount("ops2"), Date.now())).toBe("disabled");

    createAccount({ username: "ops3", password: "motdepasse8", tgId: "6789", role: "observer" });
    updateAccount("ops3", { expiresAt: Date.now() - 1000 });
    expect(accountStatusEffective(findAccount("ops3"), Date.now())).toBe("expired");
    // Sans expiration : actif.
    createAccount({ username: "ops4", password: "motdepasse8", tgId: "67890", role: "observer" });
    expect(accountStatusEffective(findAccount("ops4"), Date.now())).toBe("active");
  });

  it("deleteAccount retire le compte (audit/historique conservés, eux)", () => {
    createAccount({ username: "temp", password: "motdepasse8", tgId: "11", role: "custom" });
    expect(deleteAccount("temp").ok).toBe(true);
    expect(findAccount("temp")).toBeUndefined();
    expect(deleteAccount("temp").error).toBeTruthy();
  });

  it("9.54b — findAccountByTgId : association retrouv\u00e9e par l'id", () => {
    // ops1 a pris l'id "999" lors du test de mise a jour (ci-dessus).
    expect(findAccountByTgId("999")!.username).toBe("ops1");
    expect(findAccountByTgId(" 999 ")!.username).toBe("ops1"); // trim tol\u00e9r\u00e9
    expect(findAccountByTgId("123456789")).toBeUndefined();
    expect(findAccountByTgId("")).toBeUndefined();
  });

  it("9.54b — association UNIQUE : cr\u00e9ation et modification refusent un id d\u00e9j\u00e0 pris", () => {
    // Cr\u00e9ation : l'id de ops1 (123456789) est d\u00e9j\u00e0 associ\u00e9.
    const dup = createAccount({ username: "dup1", password: "motdepasse8", tgId: "999", role: "custom" });
    expect(dup.ok).toBe(false);
    expect(dup.error).toContain("ops1");

    // Id LIBRE : accept\u00e9.
    expect(createAccount({ username: "free1", password: "motdepasse8", tgId: "777001", role: "custom" }).ok).toBe(true);

    // Modification vers un id pris par un AUTRE compte : refus.
    const move = updateAccount("free1", { tgId: "999" });
    expect(move.ok).toBe(false);
    expect(move.error).toContain("ops1");

    // Vers un id libre : accept\u00e9.
    expect(updateAccount("free1", { tgId: "777002" }).ok).toBe(true);

    // RE-CONFIRMER son propre id (pas un changement) : accept\u00e9.
    expect(updateAccount("free1", { tgId: "777002", status: "active" }).ok).toBe(true);
  });
});

/* ── D. Sessions & historique ──────────────────────────────────────────── */

describe("9.54 D — sessions (limite) & historique (filtres, exports)", () => {
  const now = 1_000_000;

  it("sessionsToEvictForLimit : les PLUS ANCIENNES sont révoquées ; incoming compté", () => {
    const mk = (id: string, createdAt: number) =>
      ({ id, kind: "subadmin", username: "ops1", createdAt, lastSeenAt: createdAt, expiresAt: now + 10_000, ip: "1.2.3.4", userAgent: "x" }) as any;
    const active = [mk("s-new", 900), mk("s-old", 100), mk("s-mid", 500)];
    const evict = sessionsToEvictForLimit(active, 2);
    expect(evict.map((s) => s.id)).toEqual(["s-old"]);
    expect(sessionsToEvictForLimit(active, 5)).toHaveLength(0);
    // LOGIN (incoming=1) : la limite doit tenir APRÈS création — avec limite 1
    // et déjà 1 session vivante, l'ancienne part (sinon on atteignait 2).
    expect(sessionsToEvictForLimit([mk("s-only", 100)], 1, 1).map((s) => s.id)).toEqual(["s-only"]);
    expect(sessionsToEvictForLimit([], 1, 1)).toHaveLength(0);
    expect(sessionsToEvictForLimit(active, 3, 1).map((s) => s.id)).toEqual(["s-old"]);
  });

  it("filterLoginEvents : compte/ip/statut/kind/dates", () => {
    const ev: LoginEvent[] = [
      { id: 1, at: 100, account: "ops1", kind: "subadmin", success: false, reason: "identifiants invalides", ip: "9.9.9.9" },
      { id: 2, at: 200, account: "ops1", kind: "subadmin", success: true, ip: "1.2.3.4", sessionId: "abc" },
      { id: 3, at: 300, account: "owner", kind: "owner", success: true, ip: "1.2.3.4", sessionId: "def" },
      { id: 4, at: 400, account: "ops2", kind: "subadmin", success: true, ip: "5.5.5.5", sessionId: "ghi", revokedAt: 500, revokedReason: "test" },
    ];
    expect(filterLoginEvents(ev, { account: "ops1" }).map((e) => e.id)).toEqual([1, 2]);
    expect(filterLoginEvents(ev, { ip: "1.2.3.4" }).map((e) => e.id)).toEqual([2, 3]);
    expect(filterLoginEvents(ev, { kind: "owner" }).map((e) => e.id)).toEqual([3]);
    expect(filterLoginEvents(ev, { status: "failed" }).map((e) => e.id)).toEqual([1]);
    expect(filterLoginEvents(ev, { status: "revoked" }).map((e) => e.id)).toEqual([4]);
    expect(filterLoginEvents(ev, { from: 250, to: 350 }).map((e) => e.id)).toEqual([3]);
  });

  it("exports md/csv : AUCUN identifiant de session (secret bearer)", () => {
    const ev: LoginEvent[] = [
      {
        id: 1,
        at: Date.now(),
        account: "ops1",
        tgId: "123456789",
        kind: "subadmin",
        success: true,
        ip: "1.2.3.4",
        ua: "Mozilla/5.0",
        browser: "Firefox",
        os: "Linux",
        device: "desktop",
        sessionId: "SECR3TSESSIONID999999",
        lastActivityAt: Date.now(),
      },
    ];
    const csv = loginsToCsv(ev);
    const md = loginsToMarkdown(ev);
    expect(csv).not.toContain("SECR3TSESSIONID999999");
    expect(md).not.toContain("SECR3TSESSIONID999999");
    expect(csv).toContain("ops1");
    expect(csv.split("\r\n")[0]).toContain("compte");
    // tgId masqué dans les exports.
    expect(csv).not.toContain("123456789");
    expect(csv).toContain(maskId("123456789"));
  });

  it("parseUserAgent honnête : navigateur/os/appareil reconnus, inconnu sinon", () => {
    const ff = parseUserAgent("Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0");
    expect(ff.browser).toContain("Firefox");
    expect(ff.os.toLowerCase()).toContain("linux");
    const cr = parseUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0 Safari/537.36");
    expect(cr.browser).toContain("Chrome");
    expect(cr.os).toContain("Windows");
    const empty = parseUserAgent("");
    expect(empty.browser).toBe("inconnu");
  });
});

/* ── E. Backup / restauration ──────────────────────────────────────────── */

describe("9.54 E — sauvegarde manuelle (sha256, sans secrets)", () => {
  it("buildBackup : sha256 canonique, JAMAIS de hash de mot de passe", () => {
    createAccount({ username: "bk1", password: "motdepasse8", tgId: "111", role: "operational" });
    const backup = buildBackup();
    expect(backup.schema).toBe("nv-dash-backup-1");
    expect(backup.sha256).toMatch(/^[0-9a-f]{64}$/);
    const raw = JSON.stringify(backup);
    expect(raw).not.toContain("scrypt$");
    expect(backup.payload.accounts.find((a) => a.username === "bk1")).toBeTruthy();
  });

  it("parseBackup : OK intact ; REJETTE une sauvegarde modifiée (sha256 ≠)", () => {
    const backup = buildBackup();
    const good = parseBackup(JSON.stringify(backup));
    expect(good.ok).toBe(true);

    const tampered = JSON.parse(JSON.stringify(backup));
    tampered.payload.accounts[0].role = "owner"; // falsification
    const bad = parseBackup(JSON.stringify(tampered));
    expect(bad.ok).toBe(false);
    expect(bad.error).toContain("Intégrité");

    expect(parseBackup("{ pas json").ok).toBe(false);
    const noSchema = JSON.parse(JSON.stringify(backup));
    delete noSchema.schema;
    expect(parseBackup(JSON.stringify(noSchema)).ok).toBe(false);
  });

  it("applyBackup : comptes restaurés SANS mot de passe, audit fusionné par id", () => {
    const backup = buildBackup();
    const accountCount = backup.payload.accounts.length;
    // Le compte owner ne peut pas exister dans les comptes dash : aucun
    // mécanisme ici n'ajoute "owner" — la sauvegarde reflète dashaccounts.
    const summary = applyBackup(backup);
    expect(summary.accounts).toBe(accountCount);
    const restored = listAccounts();
    for (const account of restored) expect(account.passwordHash).toBe("");
    expect(restored.length).toBe(accountCount);
    // Fusion d'audit : les entrées actuelles sont conservées.
    expect(summary.auditMerged).toBeGreaterThanOrEqual(0);
    // Réglages notifications restaurés sans erreur.
    const notify = loadNotifySettings();
    expect(Object.keys(notify.categories)).toContain("security");
  });
});

/* ── F. Notifications ──────────────────────────────────────────────────── */

describe("9.54 F — notifications (catégories, sentinel owner, markRead)", () => {
  it("pushNotification : le OWNER est TOUJOURS destinataire ; markRead par compte", () => {
    const item = pushNotification("security", "Titre test", "Message test");
    expect(item).toBeTruthy();
    expect(item!.recipients).toContain("__owner__");

    // Catégorie désactivée + non-security → PAS de notification.
    const settings = loadNotifySettings();
    settings.categories.botOffline.enabled = false;
    saveNotifySettings(settings);
    expect(pushNotification("botOffline", "x", "y")).toBeNull();

    // markRead : lu pour UN compte, pas pour les autres.
    const before = listNotifications().find((n) => n.id === item!.id)!;
    expect(before.readBy).toHaveLength(0);
    markNotificationRead(item!.id, "__owner__");
    const after = listNotifications().find((n) => n.id === item!.id)!;
    expect(after.readBy).toContain("__owner__");
    expect(after.readBy).not.toContain("ops1");
  });

  it("security reste active MÊME si la catégorie est désactivée", () => {
    const settings = loadNotifySettings();
    settings.categories.security.enabled = false;
    saveNotifySettings(settings);
    expect(pushNotification("security", "toujours", "actif")).toBeTruthy();
    // Nettoyage : réactivation.
    settings.categories.security.enabled = true;
    saveNotifySettings(settings);
  });
});

/* ── G. Annonces ───────────────────────────────────────────────────────── */

describe("9.54 G — annonces (brouillon, envoi, cap)", () => {
  it("création + mise à jour d'état ; validation titres/corps", () => {
    const created = createAnnouncement({ title: "Maintenance prévue", body: "Message <b>simple</b>.", createdBy: "owner" });
    expect(created.ok).toBe(true);
    expect(created.item!.status).toBe("draft");

    updateAnnouncement(created.item!.id, { status: "sent", sentAt: Date.now(), sentTo: "424242" });
    const sent = listAnnouncements().find((a) => a.id === created.item!.id)!;
    expect(sent.status).toBe("sent");
    expect(sent.sentTo).toBe("424242");

    expect(createAnnouncement({ title: "", body: "x", createdBy: "owner" }).error).toBeTruthy();
    expect(createAnnouncement({ title: "ok", body: "", createdBy: "owner" }).error).toBeTruthy();
  });
});

/* ── H. Réglages maintenance ───────────────────────────────────────────── */

describe("9.54 H — mode maintenance (persisté)", () => {
  it("toggle + message, réglages rélus à chaque lecture", () => {
    const settings = loadDashSettings();
    settings.maintenance = { enabled: true, message: "Test maintenance 9.54" };
    saveDashSettings(settings);
    const reloaded = loadDashSettings();
    expect(reloaded.maintenance.enabled).toBe(true);
    expect(reloaded.maintenance.message).toBe("Test maintenance 9.54");
    // Restore
    reloaded.maintenance = { enabled: false, message: "" };
    saveDashSettings(reloaded);
    expect(loadDashSettings().maintenance.enabled).toBe(false);
  });
});
