import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 9.21 — qualités MULTI-MIROIRS (terrain 06/12 : Tokyo Revengers, écran de
 * résolution 480P/1080P seulement, le 720P du lecteur voe invisible).
 *
 * 1. collectMirrorQualityTracks : l'écran fusionne les pistes de TOUS les
 *    hébergeurs de l'épisode (une piste par étiquette, miroir prioritaire).
 * 2. resolveCanonicalQualityTrack : `.a ... r3` (720P) CONTINUE de sonder
 *    les miroirs suivants quand le premier ne porte pas la qualité exacte.
 * 3. Voe : l'étiquette RÉELLE du payload (file_tag « 720p ») devient une
 *    piste — jamais de « 720P » synthétique (audit 8.11).
 */

import {
  collectMirrorQualityTracks,
  decodeVoePayload,
  resolveCanonicalQualityTrack,
  type ExtractedStreamResult,
  type StreamQualityTrack
} from "../src/bot/services/animeStreamExtractor.js";

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
const rot13 = (s: string) =>
  s.replace(/[a-z]/gi, (c) => {
    const base = c <= "Z" ? 65 : 97;
    return String.fromCharCode(((c.charCodeAt(0) - base + 13) % 26) + base);
  });
/** Encode un payload voe (inverse de decodeVoePayload — cf. playerExtractors.test). */
const encodeVoe = (obj: unknown): string => {
  const s5 = b64(JSON.stringify(obj));
  const s4 = s5.split("").reverse().join("");
  const s3 = Array.from(s4, (c) => String.fromCharCode(c.charCodeAt(0) + 3)).join("");
  return rot13(b64(s3));
};

const hls = (resolution: string, url: string): StreamQualityTrack => ({
  resolution,
  url,
  bandwidth: 800000,
  type: "hls"
});

function mirrorResult(
  hostName: string,
  tracks: StreamQualityTrack[],
  type: "hls" | "direct_mp4" = "hls"
): ExtractedStreamResult {
  return { hostName, url: tracks[0]?.url || `https://${hostName}/stream`, type, headers: {}, availableTracks: tracks };
}

const ANSEMBED = "https://ansembed.net/embed-a.html"; // priorité 3
const VOE = "https://voe-some-front.example/e/abc123"; // priorité 9
const UQLOAD = "https://uqload.vc/embed-a.html"; // priorité 7

describe("9.21 — collectMirrorQualityTracks (fusion multi-miroirs)", () => {
  it("union des étiquettes : ansembed 480/1080 + voe 720 → 3 pistes, une seule par étiquette", async () => {
    const probes = new Map<string, Promise<ExtractedStreamResult | null>>([
      [ANSEMBED, Promise.resolve(mirrorResult("ansembed.net", [hls("480P", "https://x/480.m3u8"), hls("1080P", "https://x/1080.m3u8")]))],
      [VOE, Promise.resolve(mirrorResult("Voe", [{ resolution: "720P", url: "https://x/720.mp4", type: "direct_mp4" }], "direct_mp4"))]
    ]);
    const probe = vi.fn((url: string) => probes.get(url) ?? Promise.resolve(null));

    const scan = await collectMirrorQualityTracks([VOE, ANSEMBED], {}, probe as never);

    expect(scan.tracks.map((t) => t.resolution).sort()).toEqual(["1080P", "480P", "720P"]);
    // best = le miroir prioritaire (ansembed), pas le dernier sondé.
    expect(scan.best?.hostName).toBe("ansembed.net");
    expect(scan.hosts.sort()).toEqual(["Voe", "ansembed.net"]);
    // La piste 720P porte l'URL voe (celle qui l'a apportée).
    expect(scan.tracks.find((t) => t.resolution === "720P")?.url).toBe("https://x/720.mp4");
  });

  it("étiquette déjà vue : le miroir prioritaire gagne, le doublon est ignoré", async () => {
    const probes = new Map<string, Promise<ExtractedStreamResult | null>>([
      [ANSEMBED, Promise.resolve(mirrorResult("ansembed.net", [hls("480P", "https://good/480.m3u8")]))],
      [UQLOAD, Promise.resolve(mirrorResult("uqload", [{ resolution: "480P", url: "https://bad/480.mp4", type: "direct_mp4" }], "direct_mp4"))]
    ]);
    const probe = vi.fn((url: string) => probes.get(url) ?? Promise.resolve(null));

    const scan = await collectMirrorQualityTracks([UQLOAD, ANSEMBED], {}, probe as never);

    expect(scan.tracks).toHaveLength(1);
    expect(scan.tracks[0].url).toBe("https://good/480.m3u8");
  });

  it("mp4 direct SANS étiquette honnête → aucune piste (audit 8.11 : pas de 720P synthétique)", async () => {
    const probe = vi.fn(() =>
      Promise.resolve(mirrorResult("Voe", [], "direct_mp4") as ExtractedStreamResult)
    );
    const scan = await collectMirrorQualityTracks([VOE], {}, probe as never);
    expect(scan.tracks).toEqual([]);
    expect(scan.best).not.toBeNull(); // le miroir reste utilisable pour le téléchargement
    expect(scan.hosts).toEqual([]);
  });
});

describe("9.21 — resolveCanonicalQualityTrack (continuation qualité exacte)", () => {
  it("720P absent du premier miroir → CONTINUE et trouve le 720P exact sur voe", async () => {
    const calls: string[] = [];
    const probe = vi.fn(async (url: string) => {
      calls.push(url);
      if (url === ANSEMBED) return mirrorResult("ansembed.net", [hls("480P", "https://x/480.m3u8"), hls("1080P", "https://x/1080.m3u8")]);
      if (url === VOE) return mirrorResult("Voe", [{ resolution: "720P", url: "https://x/720.mp4", type: "direct_mp4" }], "direct_mp4");
      return null;
    });

    const match = await resolveCanonicalQualityTrack([VOE, ANSEMBED], "720P", probe as never);

    expect(match).toMatchObject({ label: "720P", exact: true, mirror: VOE, url: "https://x/720.mp4" });
    expect(calls).toEqual([ANSEMBED, VOE]); // les deux miroirs ont été sondés
  });

  it("qualité présente sur le premier miroir → early-exit inchangé (UNE sonde, audit 8.5)", async () => {
    const probe = vi.fn(async () => mirrorResult("ansembed.net", [hls("480P", "https://x/480.m3u8"), hls("1080P", "https://x/1080.m3u8")]));
    const match = await resolveCanonicalQualityTrack([ANSEMBED, VOE], "480P", probe as never);
    expect(match).toMatchObject({ label: "480P", exact: true });
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("nulle part la qualité exacte → repli sur la plus proche du PREMIER miroir (comportement 8.5)", async () => {
    const probe = vi.fn(async (url: string) => {
      if (url === ANSEMBED) return mirrorResult("ansembed.net", [hls("480P", "https://x/480.m3u8"), hls("1080P", "https://x/1080.m3u8")]);
      return mirrorResult("Voe", [{ resolution: "360P", url: "https://x/360.mp4", type: "direct_mp4" }], "direct_mp4");
    });
    const match = await resolveCanonicalQualityTrack([ANSEMBED, VOE], "720P", probe as never);
    // pickOptimalStream (480 > 360 > 720 > 1080) sur le PREMIER miroir → 480P.
    expect(match).toMatchObject({ label: "480P", exact: false, mirror: ANSEMBED });
  });
});

describe("9.21 — voe : étiquette réelle du payload (file_tag)", () => {
  let axiosGetMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    axiosGetMock = vi.fn();
    vi.resetModules();
    vi.doMock("axios", () => ({ default: { get: axiosGetMock, post: vi.fn() } }));
    vi.doMock("../src/bot/urlSafety.js", async (importOriginal) => {
      const orig = await importOriginal<Record<string, unknown>>();
      return { ...orig, safeAxiosGet: axiosGetMock };
    });
  });

  function voePage(payload: unknown): string {
    return `<html><body><script type="application/json">[${JSON.stringify(encodeVoe(payload))}]</script></body></html>`;
  }

  it("file_tag « 720p » → piste 720P honnête sur le mp4 direct", async () => {
    axiosGetMock.mockResolvedValue({
      status: 200,
      data: voePage({ source: "https://cdn.voe/video.mp4", file_tag: "720p", total: 188743680 })
    });
    const mod = await import("../src/bot/services/animeStreamExtractor.js");
    const ex = await mod.extractMultiHostStream("https://voe-some-front.example/e/abc123");
    expect(ex).not.toBeNull();
    expect(ex?.hostName).toBe("Voe");
    expect(ex?.type).toBe("direct_mp4");
    expect(ex?.availableTracks).toHaveLength(1);
    expect(ex?.availableTracks?.[0]).toMatchObject({ resolution: "720P", url: "https://cdn.voe/video.mp4" });
    expect(ex?.availableTracks?.[0].fileSizeBytes).toBe(188743680);
  });

  it("sans file_tag → AUCUNE piste (pas de label deviné — audit 8.11)", async () => {
    axiosGetMock.mockResolvedValue({ status: 200, data: voePage({ source: "https://cdn.voe/video.mp4" }) });
    const mod = await import("../src/bot/services/animeStreamExtractor.js");
    const ex = await mod.extractMultiHostStream("https://voe-some-front.example/e/abc123");
    expect(ex?.availableTracks).toEqual([]);
    expect(ex?.url).toBe("https://cdn.voe/video.mp4"); // le flux reste utilisable
  });

  it("payload sources[] multiples → une piste par qualité listée", async () => {
    axiosGetMock.mockResolvedValue({
      status: 200,
      data: voePage({
        source: "https://cdn.voe/720.mp4",
        sources: [
          { file: "https://cdn.voe/1080.mp4", label: "1080p" },
          { file: "https://cdn.voe/720.mp4", label: "720p" },
          { file: "https://cdn.voe/480.mp4", label: "480p" }
        ]
      })
    });
    const mod = await import("../src/bot/services/animeStreamExtractor.js");
    const ex = await mod.extractMultiHostStream("https://voe-some-front.example/e/abc123");
    expect(ex?.availableTracks?.map((t) => t.resolution)).toEqual(["1080P", "720P", "480P"]);
  });

  it("9.21b : attributs dans un autre ordre / quotes simples / bloc leurre en tête → résout quand même", async () => {
    // Terrain 06/12 : front voe loritrainingstate — l'ancien regex exigeait
    // type en PREMIER attribut entre doubles quotes et n'essayait que le
    // PREMIER bloc (leurre possible).
    const decoy = encodeVoe({ source: "https://bigbuckbunny.example/sample.mp4" });
    const real = encodeVoe({ source: "https://cdn.voe/720.mp4", file_tag: "720p" });
    axiosGetMock.mockResolvedValue({
      status: 200,
      data: `<html><body>
        <script data-c="1" type='application/json'>[${JSON.stringify(decoy)}]</script>
        <script id="v2" type="application/json" defer>[${JSON.stringify(real)}]</script>
      </body></html>`
    });
    const mod = await import("../src/bot/services/animeStreamExtractor.js");
    const ex = await mod.extractMultiHostStream("https://voe-front.example/e/xyz");
    expect(ex?.url).toBe("https://cdn.voe/720.mp4");
    expect(ex?.availableTracks?.[0]?.resolution).toBe("720P");
  });

  it("9.21b : le refererHint du catalogue est envoyé au front voe (fini le nakanime mort)", async () => {
    axiosGetMock.mockResolvedValue({ status: 200, data: voePage({ source: "https://cdn.voe/v.mp4" }) });
    const mod = await import("../src/bot/services/animeStreamExtractor.js");
    await mod.extractMultiHostStream("https://voe-front.example/e/xyz", {
      refererHint: "https://anime-sama.to/catalogue/tokyo-revengers/saison4/vostfr/"
    });
    const headers = (axiosGetMock.mock.calls[0]?.[1] as { headers: Record<string, string> })?.headers;
    expect(headers?.Referer).toBe("https://anime-sama.to/catalogue/tokyo-revengers/saison4/vostfr/");
  });

  it("le décodeur reste stable (round-trip, garde anti-regression)", () => {
    const decoded = decodeVoePayload(encodeVoe({ source: "https://x/v.mp4", file_tag: "720p" }));
    expect(decoded).toMatchObject({ source: "https://x/v.mp4", file_tag: "720p" });
  });
});
