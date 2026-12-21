/**
 * 9.63g — régression de la course probeVideoInfo (terrain 31/08).
 *
 * Symptôme owner : « E12 échoué — fichier sans piste audio » alors que le
 * fichier fusionné CONTENAIT l'audio (+45 Mo vs la version vidéo-seule du
 * même épisode). Cause : probeVideoInfo résolvait à la fermeture du seul
 * probe VIDÉO — le probe AUDIO est un spawn séparé démarré juste après, et
 * s'il n'avait pas encore écrit, hasAudio valait FAUX. Le filet 9.63e
 * rejetait alors un fichier SAIN, aléatoirement (Fool Night passé,
 * Ramparts rejeté).
 *
 * Ici, child_process est mocké et les deux ffprobe pilotés à la main :
 * le cas adversaire (vidéo ferme AVANT la réponse audio) doit rendre
 * hasAudio=true ; un fichier réellement muet doit rendre false ; un probe
 * muet à jamais doit rester borné par le timeout.
 */
import { describe, expect, it, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => {
  type Fn = (...args: unknown[]) => void;
  class Emitter {
    private listeners = new Map<string, Fn[]>();
    on(ev: string, fn: Fn): this {
      const list = this.listeners.get(ev) ?? [];
      list.push(fn);
      this.listeners.set(ev, list);
      return this;
    }
    once(ev: string, fn: Fn): this {
      const wrap: Fn = (...args: unknown[]) => {
        this.off(ev, wrap);
        fn(...args);
      };
      return this.on(ev, wrap);
    }
    off(ev: string, fn: Fn): this {
      const list = this.listeners.get(ev) ?? [];
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
      return this;
    }
    emit(ev: string, ...args: unknown[]): boolean {
      const list = [...(this.listeners.get(ev) ?? [])];
      for (const fn of list) fn(...args);
      return list.length > 0;
    }
  }
  class FakeProc extends Emitter {
    stdout = new Emitter();
    stderr = new Emitter();
    pid = 4242;
    kill(): boolean {
      return true;
    }
  }
  const procs: FakeProc[] = [];
  const spawn = vi.fn(() => {
    const p = new FakeProc();
    procs.push(p);
    return p;
  });
  return { procs, spawn };
});

vi.mock("child_process", () => ({
  spawn: h.spawn,
  // ffmpeg.ts teste le binaire système à l'import via execSync — mocké en
  // échec, il retombe proprement sur son repli (aucun spawn réel).
  execSync: () => {
    throw new Error("mock: pas de ffmpeg système");
  }
}));

import { probeVideoInfo } from "../src/bot/services/mediaToolkit.js";

describe("9.63g — probeVideoInfo attend les DEUX probes (course vid/aud)", () => {
  beforeEach(() => {
    h.procs.length = 0;
    h.spawn.mockClear();
  });

  it("cas adversaire : la vidéo ferme AVANT la réponse audio → hasAudio=true quand même", async () => {
    const result = probeVideoInfo("/fake/merged.mp4");
    expect(h.spawn).toHaveBeenCalledTimes(2);
    const video = h.procs[0];
    const audio = h.procs[1];

    // le probe vidéo répond et ferme…
    video.stdout.emit("data", "height=720\nduration=1420.5\n");
    video.emit("close", 0);
    // …l'audio n'a TOUJOURS pas répondu (l'ancien code concluait ici : faux)
    await new Promise((r) => setTimeout(r, 25));
    expect((result as unknown as { then?: unknown }).then).toBeTypeOf("function");

    // l'audio répond APRÈS la fermeture de la vidéo
    audio.stdout.emit("data", "audio\n");
    audio.emit("close", 0);

    const info = await result;
    expect(info.height).toBe(720);
    expect(info.durationSec).toBe(1420.5);
    expect(info.hasAudio).toBe(true);
  });

  it("fichier réellement muet : sonde audio vide → hasAudio=false (filet 9.63e intact)", async () => {
    const result = probeVideoInfo("/fake/mute.mp4");
    h.procs[0].stdout.emit("data", "height=720\n");
    h.procs[0].emit("close", 0);
    h.procs[1].emit("close", 0); // sonde audio : aucune sortie
    const info = await result;
    expect(info.height).toBe(720);
    expect(info.hasAudio).toBe(false);
  });

  it("timeout borné : un probe audio muet à jamais ne bloque pas la sonde", async () => {
    const t0 = Date.now();
    const result = probeVideoInfo("/fake/hanging.mp4", 60);
    h.procs[0].stdout.emit("data", "height=480\n");
    h.procs[0].emit("close", 0);
    // le probe audio ne répond JAMAIS
    const info = await result;
    expect(Date.now() - t0).toBeGreaterThanOrEqual(50);
    expect(info.height).toBe(480);
    expect(info.hasAudio).toBe(false);
  }, 5000);
});
