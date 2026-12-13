import { describe, expect, it } from "vitest";
import {
  isTransientNetworkError,
  withNetworkRetry
} from "../src/bot/services/animeSources.js";

/**
 * 9.24 — retry réseau unique sur la recherche. Terrain 08/12 19:18 :
 * `.a tokyo revengers s4 e10 r3` → « Le site met trop de temps à répondre »
 * (ECONNABORTED sur fetch.php) ~90 s après une rafale de requêtes, alors que
 * l'essai suivant passait. Un timeout passager = un unique nouvel essai.
 * STRICTEMENT réseau : un 403/503 (site qui bloque) ne doit JAMAIS être
 * martelé.
 */

const netErr = (code: string) => {
  const e = new Error("timeout of 8000ms exceeded");
  (e as { code?: string }).code = code;
  return e;
};

describe("9.24 — isTransientNetworkError (pur)", () => {
  it("réseau passager : ECONNABORTED, ETIMEDOUT, ECONNRESET, ECONNREFUSED, message timeout", () => {
    for (const code of ["ECONNABORTED", "ETIMEDOUT", "ECONNRESET", "ECONNREFUSED"]) {
      expect(isTransientNetworkError(netErr(code))).toBe(true);
    }
    expect(isTransientNetworkError(new Error("timeout of 8000ms exceeded"))).toBe(true);
  });

  it("blocage HTTP (403/503 avec réponse) : PAS passager — jamais de retry", () => {
    const blocked: unknown = {
      code: "ERR_BAD_RESPONSE",
      message: "Request failed with status code 503",
      response: { status: 503 }
    };
    expect(isTransientNetworkError(blocked)).toBe(false);
    // code non réseau + message non timeout → pas passager (netErr porte
    // « timeout of… » par construction, d'où l'erreur dédiée ici).
    const badReq = Object.assign(new Error("bad request"), { code: "ERR_BAD_REQUEST" });
    expect(isTransientNetworkError(badReq)).toBe(false);
    expect(isTransientNetworkError(new Error("nope"))).toBe(false);
  });
});

describe("9.24 — withNetworkRetry (sleep injectable, DI)", () => {
  const fastSleep = () => Promise.resolve();

  it("LE CAS TERRAIN : ECONNABORTED au 1er essai → réussit au 2e (un seul retry)", async () => {
    let calls = 0;
    const out = await withNetworkRetry(
      async () => {
        calls++;
        if (calls === 1) throw netErr("ECONNABORTED");
        return ["Tokyo Revengers"];
      },
      { sleep: fastSleep, label: "test" }
    );
    expect(out).toEqual(["Tokyo Revengers"]);
    expect(calls).toBe(2);
  });

  it("réussite au 1er essai → AUCUN retry, aucun délai", async () => {
    let calls = 0;
    let sleeps = 0;
    const out = await withNetworkRetry(async () => {
      calls++;
      return 42;
    }, { sleep: async () => { sleeps++; } });
    expect(out).toBe(42);
    expect(calls).toBe(1);
    expect(sleeps).toBe(0);
  });

  it("erreur NON passagère (blocage) → propagée immédiatement, pas de retry", async () => {
    let calls = 0;
    const blocked = Object.assign(new Error("Request failed with status code 503"), {
      code: "ERR_BAD_RESPONSE"
    });
    await expect(
      withNetworkRetry(
        async () => {
          calls++;
          throw { ...blocked, response: { status: 503 } };
        },
        { sleep: fastSleep }
      )
    ).rejects.toThrow();
    expect(calls).toBe(1);
  });

  it("2 échecs passagers de suite → la DERNIÈRE erreur est propagée (jamais de boucle)", async () => {
    let calls = 0;
    await expect(
      withNetworkRetry(
        async () => {
          calls++;
          throw netErr("ECONNABORTED");
        },
        { sleep: fastSleep }
      )
    ).rejects.toMatchObject({ code: "ECONNABORTED" });
    expect(calls).toBe(2); // 1 essai + 1 retry — et rien de plus
  });

  it("délai par défaut 1,5 s entre les essais (remis au sleep)", async () => {
    const delays: number[] = [];
    let calls = 0;
    await withNetworkRetry(
      async () => {
        calls++;
        if (calls === 1) throw netErr("ETIMEDOUT");
        return "ok";
      },
      { sleep: async (ms) => { delays.push(ms); } }
    );
    expect(delays).toEqual([1500]);
  });

  it("attempts:1 → aucun retry (mode opt-out)", async () => {
    let calls = 0;
    await expect(
      withNetworkRetry(
        async () => {
          calls++;
          throw netErr("ECONNRESET");
        },
        { attempts: 1, sleep: fastSleep }
      )
    ).rejects.toMatchObject({ code: "ECONNRESET" });
    expect(calls).toBe(1);
  });
});

describe("9.24 — câblage (leçon 8.49b : vert localement ≠ câblé en prod)", () => {
  it("searchAnimeSama passe la lecture du catalogue par withNetworkRetry (9.36)", async () => {
    const fs = await import("fs");
    const src = fs.readFileSync("src/bot/services/animeSources.ts", "utf8");
    expect(src).toContain('const res = await withNetworkRetry(');
    // le label identifie la recherche dans les logs (terrain) — terme
    // interne, pas de nom de source (8.42 : littéral hors console.* interdit)
    expect(src).toContain('label: "lecture catalogue"');
  });
});
