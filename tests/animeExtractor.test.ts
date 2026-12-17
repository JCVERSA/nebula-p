import { describe, it, expect } from "vitest";
import {
  pickOptimalStream,
  resolveCanonicalQualityTrack,
  StreamQualityTrack,
  unpackDeanEdwards,
  decodeJsStringLiteral,
  decodeJsArrayLiteral
} from "../src/bot/services/animeStreamExtractor.js";
import { robustFetchText, robustFetchBuffer } from "../src/bot/services/hlsDownloader.js";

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

describe("HLS Downloader SSRF Guard", () => {
  it("blocks non-public or loopback destinations", async () => {
    const localText = await robustFetchText("http://127.0.0.1:8080/secret", {});
    expect(localText).toBeNull();

    const localBuffer = await robustFetchBuffer("http://169.254.169.254/latest/meta-data", {});
    expect(localBuffer).toBeNull();
  });
});
