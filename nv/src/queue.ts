/**
 * nv — file de téléchargements : STRICTEMENT sérialisée (une seule livraison
 * à la fois — le conteneur partage sa RAM/bande passante avec Nebula).
 * Progression notifiée au bot (édition du message Telegram), erreurs
 * remontées sans casser la file.
 */

export interface QueueTask {
  id: string;
  label: string;
  run: (report: (percent: number, detail?: string) => void) => Promise<void>;
}

export interface QueueItemStatus {
  id: string;
  label: string;
  state: "queued" | "running" | "done" | "failed";
  percent: number;
  detail?: string;
  startedAt?: number;
  endedAt?: number;
  error?: string;
}

export class DownloadQueue {
  private readonly pending: QueueTask[] = [];
  private readonly history: QueueItemStatus[] = [];
  private running: QueueTask | null = null;
  private runningStatus: QueueItemStatus | null = null;
  private draining = false;

  constructor(private readonly historyLimit = 50) {}

  get current(): QueueItemStatus | null {
    return this.runningStatus ? { ...this.runningStatus } : null;
  }

  list(): { current: QueueItemStatus | null; queued: QueueItemStatus[]; recent: QueueItemStatus[] } {
    return {
      current: this.current,
      queued: this.pending.map((t) => ({ id: t.id, label: t.label, state: "queued" as const, percent: 0 })),
      recent: this.history.slice(-this.historyLimit).map((h) => ({ ...h })),
    };
  }

  enqueue(task: QueueTask): void {
    this.pending.push(task);
    void this.drain();
  }

  /** Purge : abandonne les tâches en attente (l'active continue). */
  clear(): number {
    const dropped = this.pending.length;
    this.pending.length = 0;
    return dropped;
  }

  positionOf(id: string): number {
    if (this.running?.id === id) return 0;
    return this.pending.findIndex((t) => t.id === id) + 1;
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.pending.length > 0) {
        const task = this.pending.shift()!;
        this.running = task;
        this.runningStatus = { id: task.id, label: task.label, state: "running", percent: 0, startedAt: Date.now() };
        try {
          await task.run((percent, detail) => {
            if (this.runningStatus && this.runningStatus.id === task.id) {
              this.runningStatus.percent = Math.max(0, Math.min(100, Math.round(percent)));
              this.runningStatus.detail = detail;
            }
          });
          const done: QueueItemStatus = {
            ...(this.runningStatus ?? { id: task.id, label: task.label, state: "done" as const, percent: 100 }),
            state: "done",
            percent: 100,
            endedAt: Date.now(),
          };
          this.history.push(done);
        } catch (e: any) {
          this.history.push({
            id: task.id,
            label: task.label,
            state: "failed",
            percent: this.runningStatus?.percent ?? 0,
            startedAt: this.runningStatus?.startedAt,
            endedAt: Date.now(),
            error: String(e?.message || e),
          });
        } finally {
          this.running = null;
          this.runningStatus = null;
        }
      }
    } finally {
      this.draining = false;
    }
  }
}
