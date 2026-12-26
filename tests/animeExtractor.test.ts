import { describe, it, expect } from "vitest";
import {
  pickOptimalStream,
  resolveCanonicalQualityTrack,
  StreamQualityTrack,
  unpackDeanEdwards,
  decodeJsStringLiteral,
  decodeJsArrayLiteral,
  isPlausibleMediaBytes,
  MIN_PLAUSIBLE_MEDIA_BYTES
} from "../src/bot/services/animeStreamExtractor.js";
import {
  robustFetchText,
  robustFetchBuffer,
  deriveAudioPlaylistUrl,
  isMuxedPlaylistUrl,
  extractMasterAudioRenditions
} from "../src/bot/services/hlsDownloader.js";

describe("Anime Stream Quality Prioritization", () => {
  it("prioritizes 480p first when multiple tracks are detected", () => {
    const tracks: StreamQualityTrack[] = [
      { resolution: "1080P", url: "https://vidmoly.to/1080.m3u8", type: "hls" },
      { resolution: "720P", url: "https://vidmoly.to/720.m3u8", type: "hls" },
      { resolution: "480P", url: "https://vidmoly.to/480.m3u8", type: "hls" },
      { resolution: "360P", url: "https://vidmoly.to/360.m3u8", type: "hls" },
    ];

    const optimal = pickOptimalStream(tracks);
    expect(optimal.resolution).toBe("480P");
    expect(optimal.url).toBe("https://vidmoly.to/480.m3u8");
  });

  it("prioritizes 360p if 480p is not available", () => {
    const tracks: StreamQualityTrack[] = [
      { resolution: "1080P", url: "https://vidmoly.to/1080.m3u8", type: "hls" },
      { resolution: "720P", url: "https://vidmoly.to/720.m3u8", type: "hls" },
      { resolution: "360P", url: "https://vidmoly.to/360.m3u8", type: "hls" },
    ];

    const optimal = pickOptimalStream(tracks);
    expect(optimal.resolution).toBe("360P");
  });

  it("honors explicit requested resolution if supplied", () => {
    const tracks: StreamQualityTrack[] = [
      { resolution: "1080P", url: "https://vidmoly.to/1080.m3u8", type: "hls" },
      { resolution: "720P", url: "https://vidmoly.to/720.m3u8", type: "hls" },
      { resolution: "480P", url: "https://vidmoly.to/480.m3u8", type: "hls" },
    ];

    const selected = pickOptimalStream(tracks, "720P");
    expect(selected.resolution).toBe("720P");
    expect(selected.url).toBe("https://vidmoly.to/720.m3u8");
  });
});

describe("Safe Dean Edwards Unpacker", () => {
  it("unpacks Dean Edwards script safely without eval/new Function", () => {
    // Packed script representing: file:"https://vidmoly.to/stream.m3u8"
    const packedHtml = `<html><script>eval(function(p,a,c,k,e,d){while(c--)if(k[c])p=p.replace(new RegExp('\\b'+c.toString(a)+'\\b','g'),k[c]);return p}('0:\\'1://2.3/4.5\\'',6,6,'file|https|vidmoly|to|stream|m3u8'.split('|')))</script></html>`;
    const unpacked = unpackDeanEdwards(packedHtml);
    expect(unpacked).toContain("https://vidmoly.to/stream.m3u8");
    expect(unpacked).toContain("file:'https://vidmoly.to/stream.m3u8'");
  });

  it("decodes hex and unicode escapes in string literals", () => {
    expect(decodeJsStringLiteral("'\\x68\\x74\\x74\\x70\\x73'")).toBe("https");
    expect(decodeJsArrayLiteral("['\\x61','\\x62']")).toEqual(["a", "b"]);
  });
});

describe("9.63d — resolveCanonicalQualityTrack : mode strict (requireRealLabel)", () => {
  // Master MUET : un m3u8 sans étiquette réelle — la piste « 720P » y serait
  // SYNTHÉTIQUE (fabriquée par le résolveur), pas lue dans le payload/master.
  const muteMaster = {
    hostName: "Voe",
    url: "https://cdn.example/engine/hls2/x_,n,.urlset/index-v1.m3u8",
    type: "hls" as const,
    headers: {},
    availableTracks: [] as StreamQualityTrack[]
  };
  // Master ÉTIQUETÉ : la variante 720P est réelle (RESOLUTION= du master).
  const labeledMaster = {
    hostName: "Voe",
    url: "https://cdn.example/engine/hls2/x_,n,.urlset/index-v1.m3u8",
    type: "hls" as const,
    headers: {},
    availableTracks: [
      { resolution: "720P", url: "https://cdn.example/engine/hls2/x/index-f2-v1-a1.m3u8", type: "hls" as const }
    ]
  };

  it("master muet : IGNORE en mode strict — null, aucune « 720P » fabriquée", async () => {
    const r = await resolveCanonicalQualityTrack(["https://front.example/e/abc"], "720P", async () => muteMaster, {
      requireRealLabel: true
    });
    expect(r).toBeNull();
  });

  it("master muet : SANS mode strict, la piste synthétique historique reste (compat)", async () => {
    const r = await resolveCanonicalQualityTrack(["https://front.example/e/abc"], "720P", async () => muteMaster);
    expect(r?.exact).toBe(true);
    expect(r?.label).toBe("720P");
  });

  it("variante 720P RÉELLE : acceptée comme exacte même en mode strict", async () => {
    const r = await resolveCanonicalQualityTrack(["https://front.example/e/abc"], "720P", async () => labeledMaster, {
      requireRealLabel: true
    });
    expect(r?.exact).toBe(true);
    expect(r?.url).toContain("index-f2-v1-a1.m3u8");
  });

  it("mode strict : un miroir muet ne masque pas un miroir étiqueté (boucle intacte)", async () => {
    const probes = [async () => muteMaster, async () => labeledMaster];
    let call = 0;
    const r = await resolveCanonicalQualityTrack(
      ["https://front.example/e/abc", "https://front2.example/e/def"],
      "720P",
      async () => probes[Math.min(call++, 1)](),
      { requireRealLabel: true }
    );
    expect(r?.exact).toBe(true);
    expect(r?.mirror).toContain("front2");
  });
});

describe("9.63i — garde anti-poubelle (terrain : sendvid « réussit » à 36 789 octets)", () => {
  it("un épisode de 24 min ne fait jamais 36 Ko — la poubelle est un échec", () => {
    expect(isPlausibleMediaBytes(36789)).toBe(false); // le cas terrain E04/E06
    expect(isPlausibleMediaBytes(0)).toBe(false);
    expect(isPlausibleMediaBytes(1024)).toBe(false);
    expect(isPlausibleMediaBytes(Number.NaN)).toBe(false);
  });

  it("un vrai média (≥ 2 Mo) est plausible, la borne est inclusive", () => {
    expect(isPlausibleMediaBytes(MIN_PLAUSIBLE_MEDIA_BYTES)).toBe(true);
    expect(isPlausibleMediaBytes(MIN_PLAUSIBLE_MEDIA_BYTES - 1)).toBe(false);
    expect(isPlausibleMediaBytes(68_097_558)).toBe(true); // un 360P uqload réel
    expect(isPlausibleMediaBytes(754_536_414)).toBe(true); // le 1080P E05
  });
});

describe("9.63e — audio séparé (famille urlset : index-vN.m3u8 = vidéo SEULE)", () => {
  // Terrain 31/08 (owner) : « 720p vien sans audio » — la 720P du master voe
  // est une variante vidéo-seule (index-f2-v1.m3u8) dont l'audio vit dans le
  // playlist frère index-a1.m3u8. Le téléchargeur doit le fusionner.

  it("deriveAudioPlaylistUrl : frère index-a1 pour une variante vidéo-seule (query conservée)", () => {
    expect(deriveAudioPlaylistUrl("https://cdn.example/engine/hls2/01/18541/x_,n,.urlset/index-v1.m3u8?t=abc")).toBe(
      "https://cdn.example/engine/hls2/01/18541/x_,n,.urlset/index-a1.m3u8?t=abc"
    );
    expect(deriveAudioPlaylistUrl("https://cdn.example/hls2/03/gs6/index-f2-v1.m3u8")).toBe(
      "https://cdn.example/hls2/03/gs6/index-a1.m3u8"
    );
    expect(deriveAudioPlaylistUrl("https://cdn.example/hls2/03/gs6/index-f1-v1.txt")).toBe(
      "https://cdn.example/hls2/03/gs6/index-a1.txt"
    );
  });

  it("deriveAudioPlaylistUrl : variante MUXÉE (…-a1) ou nom inconnu → null (rien à fusionner)", () => {
    expect(deriveAudioPlaylistUrl("https://cdn.example/hls2/03/gs6/index-v1-a1.m3u8")).toBeNull();
    expect(deriveAudioPlaylistUrl("https://cdn.example/hls2/03/gs6/playlist.m3u8")).toBeNull();
    expect(deriveAudioPlaylistUrl("https://cdn.example/gs6.mp4")).toBeNull();
    expect(deriveAudioPlaylistUrl("")).toBeNull();
  });

  it("isMuxedPlaylistUrl : détecte les variantes audio-inclus (préférence de choix)", () => {
    expect(isMuxedPlaylistUrl("https://cdn.example/gs6/index-v1-a1.m3u8")).toBe(true);
    expect(isMuxedPlaylistUrl("https://cdn.example/gs6/index-f2-v1.m3u8")).toBe(false);
    expect(isMuxedPlaylistUrl("https://cdn.example/gs6/index-v1.m3u8")).toBe(false);
  });

  it("extractMasterAudioRenditions : rendu audio déclaré (URI résolue, sous-titres ignorés)", () => {
    const manifest = [
      "#EXTM3U",
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",URI="subs.fr.vtt"',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",LANGUAGE="fra",NAME="Français",URI="index-a1.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,AUDIO="aac"',
      "index-f2-v1.m3u8"
    ].join("\n");
    const r = extractMasterAudioRenditions(manifest, "https://cdn.example/hls2/01/xxx_,n,.urlset/index-v1.m3u8");
    expect(r).toHaveLength(1);
    expect(r[0].groupId).toBe("aac");
    expect(r[0].uri).toBe("https://cdn.example/hls2/01/xxx_,n,.urlset/index-a1.m3u8");
  });

  it("extractMasterAudioRenditions : master sans rendu audio → vide", () => {
    const manifest = ['#EXTM3U', '#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=640x360', "index-v1-a1.m3u8"].join("\n");
    expect(extractMasterAudioRenditions(manifest, "https://cdn.example/master.m3u8")).toEqual([]);
  });

  it("resolveCanonicalQualityTrack : la piste exacte PROPAGE son audioUrl (fusion en aval)", async () => {
    const voeMaster = {
      hostName: "Voe",
      url: "https://front.example/e/abc",
      type: "hls" as const,
      headers: {},
      availableTracks: [
        {
          resolution: "720P",
          url: "https://cdn.example/hls2/01/x_,n,.urlset/index-f2-v1.m3u8",
          type: "hls" as const,
          audioUrl: "https://cdn.example/hls2/01/x_,n,.urlset/index-a1.m3u8"
        }
      ]
    };
    const r = await resolveCanonicalQualityTrack(["https://front.example/e/abc"], "720P", async () => voeMaster);
    expect(r?.exact).toBe(true);
    expect(r?.audioUrl).toBe("https://cdn.example/hls2/01/x_,n,.urlset/index-a1.m3u8");
  });

  it("resolveCanonicalQualityTrack : l'approximation de repli PROPAGE aussi son audioUrl", async () => {
    const approxMirror = {
      hostName: "Voe",
      url: "https://front.example/e/def",
      type: "hls" as const,
      headers: {},
      availableTracks: [
        {
          resolution: "1080P",
          url: "https://cdn.example/hls2/01/y_,n,.urlset/index-f3-v1.m3u8",
          type: "hls" as const,
          audioUrl: "https://cdn.example/hls2/01/y_,n,.urlset/index-a1.m3u8"
        }
      ]
    };
    const r = await resolveCanonicalQualityTrack(["https://front.example/e/def"], "720P", async () => approxMirror);
    expect(r?.exact).toBe(false);
    expect(r?.label).toBe("1080P");
    expect(r?.audioUrl).toBe("https://cdn.example/hls2/01/y_,n,.urlset/index-a1.m3u8");
  });
});

describe("HLS Downloader SSRF Guard", () => {
  it("blocks non-public or loopback destinations", async () => {
    const localText = await robustFetchText("http://127.0.0.1:8080/secret", {});
    expect(localText).toBeNull();

    const localBuffer = await robustFetchBuffer("http://169.254.169.254/latest/meta-data", {});
    expect(localBuffer).toBeNull();
  });
});
