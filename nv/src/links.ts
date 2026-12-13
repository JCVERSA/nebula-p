import fs from "fs";
import crypto from "crypto";

/**
 * nv — liens temporaires : même contrat éprouvé que Nebula (TempDownload) :
 * jeton aléatoire, TTL glissant (chaque téléchargement relance le délai),
 * purge périodique, fichier servi avec page de garde.
 *
 * Horloge injectable (now()) pour les tests.
 */

export interface TempLinkRecord {
  token: string;
  filePath: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: number;
  expiresAt: number;
  downloadCount: number;
}

export class TempLinkStore {
  private readonly records = new Map<string, TempLinkRecord>();
  private purgeTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly ttlMs: number = 30 * 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  register(filePath: string, filename: string, mimeType = "video/mp4"): TempLinkRecord {
    const token = crypto.randomBytes(24).toString("hex");
    let sizeBytes = 0;
    try {
      sizeBytes = fs.statSync(filePath).size;
    } catch {}
    const record: TempLinkRecord = {
      token,
      filePath,
      filename,
      mimeType,
      sizeBytes,
      createdAt: this.now(),
      expiresAt: this.now() + this.ttlMs,
      downloadCount: 0,
    };
    this.records.set(token, record);
    return record;
  }

  /** Retrait complet : record + fichier (un lien expiré purge son fichier). */
  private removeExpired(record: TempLinkRecord): void {
    this.records.delete(record.token);
    try {
      if (record.filePath && fs.existsSync(record.filePath)) fs.unlinkSync(record.filePath);
    } catch {}
  }

  /** TTL glissant : un lien consulté vit encore TTL. */
  touch(token: string): TempLinkRecord | null {
    const record = this.records.get(token);
    if (!record) return null;
    if (this.now() >= record.expiresAt) {
      this.removeExpired(record);
      return null;
    }
    record.expiresAt = this.now() + this.ttlMs;
    record.downloadCount += 1;
    return record;
  }

  peek(token: string): TempLinkRecord | null {
    const record = this.records.get(token);
    if (!record) return null;
    if (this.now() >= record.expiresAt) {
      this.removeExpired(record);
      return null;
    }
    return record;
  }

  purgeExpired(): number {
    let purged = 0;
    for (const [token, record] of this.records) {
      if (this.now() >= record.expiresAt) {
        try {
          if (record.filePath && fs.existsSync(record.filePath)) fs.unlinkSync(record.filePath);
        } catch {}
        this.records.delete(token);
        purged++;
      }
    }
    return purged;
  }

  /** Purge totale (commande /purge) : retire tous les liens + leurs fichiers. */
  purgeAll(): { links: number; freedBytes: number } {
    let links = 0;
    let freedBytes = 0;
    for (const [token, record] of this.records) {
      links++;
      try {
        if (record.filePath && fs.existsSync(record.filePath)) {
          freedBytes += fs.statSync(record.filePath).size;
          fs.unlinkSync(record.filePath);
        }
      } catch {}
      this.records.delete(token);
    }
    return { links, freedBytes };
  }

  startPurgeLoop(intervalMs = 60_000): void {
    if (this.purgeTimer) return;
    this.purgeTimer = setInterval(() => this.purgeExpired(), intervalMs);
    this.purgeTimer.unref?.();
  }

  list(): TempLinkRecord[] {
    return Array.from(this.records.values()).map((r) => ({ ...r }));
  }

  size(): number {
    return this.records.size;
  }
}
