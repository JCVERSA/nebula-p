import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import path from "path";

/**
 * nv — file sérialisée + liens temporaires (TTL glissant 9.18dddd porté).
 */

let tmpDir: string;

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(process.cwd(), ".test-tmp", "nv-queue-"));
  process.env.NV_HOME = tmpDir;
});

afterAll(() => {
  delete process.env.NV_HOME;
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {}
});

describe("nv — DownloadQueue : STRICTEMENT sérialisée", () => {
  it("une seule tâche à la fois, ordre FIFO, progression propagée", async () => {
    const { DownloadQueue } = await import("../nv/src/queue.js");
    const queue = new DownloadQueue();
    const order: string[] = [];
    let concurrent = 0;
    let maxConcurrent = 0;

    const task = (id: string, ms: number) => ({
      id,
      label: id,
      run: async (report: (p: number) => void) => {
        concurrent++;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        await new Promise((r) => setTimeout(r, ms));
        report(100);
        order.push(id);
        concurrent--;
      },
    });

    queue.enqueue(task("a", 60));
    queue.enqueue(task("b", 20));
    queue.enqueue(task("c", 20));
    await new Promise((r) => setTimeout(r, 300));

    expect(order).toEqual(["a", "b", "c"]);
    expect(maxConcurrent).toBe(1); // LE contrat : jamais deux à la fois
    expect(queue.current).toBeNull();
    const recent = queue.list().recent;
    expect(recent.map((r) => r.id)).toEqual(["a", "b", "c"]);
    expect(recent.every((r) => r.state === "done" && r.percent === 100)).toBe(true);
  });

  it("P2 — clear() : vide les tâches en attente, l'active continue", async () => {
    const { DownloadQueue } = await import("../nv/src/queue.js");
    const q = new DownloadQueue(10);
    const done: string[] = [];
    const release: { fn: (() => void) | null } = { fn: null };
    q.enqueue({
      id: "active",
      label: "a",
      run: () =>
        new Promise<void>((r: () => void) => {
          release.fn = r;
        }),
    });
    q.enqueue({ id: "p1", label: "p1", run: async () => void done.push("p1") });
    q.enqueue({ id: "p2", label: "p2", run: async () => void done.push("p2") });
    await new Promise((r) => setTimeout(r, 20));
    expect(q.clear()).toBe(2); // les 2 en attente abandonnées
    release.fn?.();
    await new Promise((r) => setTimeout(r, 50));
    expect(done).toEqual([]); // jamais exécutées
    expect(q.list().queued).toHaveLength(0);
  });

  it("une tâche qui échoue ne bloque pas la file (erreur remontée)", async () => {
    const { DownloadQueue } = await import("../nv/src/queue.js");
    const queue = new DownloadQueue();
    const order: string[] = [];
    queue.enqueue({
      id: "boom",
      label: "boom",
      run: async () => {
        await new Promise((r) => setTimeout(r, 30));
        throw new Error("miroirs morts");
      },
    });
    queue.enqueue({
      id: "ok",
      label: "ok",
      run: async () => {
        await new Promise((r) => setTimeout(r, 10));
        order.push("ok");
      },
    });
    await new Promise((r) => setTimeout(r, 200));
    expect(order).toEqual(["ok"]);
    const recent = queue.list().recent;
    expect(recent.find((r) => r.id === "boom")?.state).toBe("failed");
    expect(recent.find((r) => r.id === "boom")?.error).toContain("miroirs morts");
    expect(recent.find((r) => r.id === "ok")?.state).toBe("done");
  });
});

describe("nv — TempLinkStore : TTL glissant + purge", () => {
  it("enregistre, touche (reset TTL), expire, purge le fichier", async () => {
    const { TempLinkStore } = await import("../nv/src/links.js");
    let clock = 1_000_000;
    const now = () => clock;
    const store = new TempLinkStore(30_000, now);

    const file = path.join(tmpDir, "ep.mp4");
    fs.writeFileSync(file, "video-data", "utf-8");

    const record = store.register(file, "Ep.mp4");
    expect(store.size()).toBe(1);

    // Consulté à +10 s → TTL repoussé à +40 s.
    clock += 10_000;
    expect(store.touch(record.token)?.filename).toBe("Ep.mp4");
    expect(record.downloadCount).toBe(1);

    // +35 s SANS nouvelle consultation → expiré (TTL glissant = 30 s depuis
    // le dernier accès).
    clock += 35_000;
    expect(store.touch(record.token)).toBeNull();
    expect(store.size()).toBe(0);
    // Le fichier a été purgé du disque.
    expect(fs.existsSync(file)).toBe(false);
  });

  it("P2 — purgeAll : retire tous les liens et supprime les fichiers", async () => {
    const { TempLinkStore } = await import("../nv/src/links.js");
    const file1 = path.join(tmpDir, "purge1.mp4");
    const file2 = path.join(tmpDir, "purge2.mp4");
    fs.writeFileSync(file1, "x".repeat(2048));
    fs.writeFileSync(file2, "y".repeat(4096));
    let now = 1000;
    const store = new TempLinkStore(60_000, () => now);
    store.register(file1, "a.mp4");
    store.register(file2, "b.mp4");
    expect(store.size()).toBe(2);
    const result = store.purgeAll();
    expect(result.links).toBe(2);
    expect(result.freedBytes).toBe(6144);
    expect(store.size()).toBe(0);
    expect(fs.existsSync(file1)).toBe(false);
    expect(fs.existsSync(file2)).toBe(false);
  });

  it("peek ne consomme pas le TTL (dashboard), touch oui (téléchargement)", async () => {
    const { TempLinkStore } = await import("../nv/src/links.js");
    let clock = 5_000_000;
    const store = new TempLinkStore(10_000, () => clock);
    const file = path.join(tmpDir, "ep2.mp4");
    fs.writeFileSync(file, "x", "utf-8");
    const record = store.register(file, "Ep2.mp4");
    clock += 9_000;
    expect(store.peek(record.token)).not.toBeNull(); // peek : pas de reset
    clock += 2_000; // 11 s depuis création, 2 s depuis peek
    expect(store.peek(record.token)).toBeNull(); // expiré : peek n'a pas repoussé
  });
});
