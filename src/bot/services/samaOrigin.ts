import axios from "axios";
import * as cheerio from "cheerio";

/**
 * 9.19h — origine DYNAMIQUE d'anime-sama (fin des 404 au déménagement).
 *
 * Terrain 01/11 : anime-sama.to renvoie 404 — le site déménage régulièrement
 * (.com, .me, .to, .si, .fr…) et le domaine était codé en dur à 8 endroits.
 * En parallèle, Cloudflare bloque les IP datacenter (« you have been
 * blocked » — sandbox/VPS, audit R3) : c'est un blocage d'IP, pas d'en-têtes.
 *
 * Technique des scrapers à jour (better-ani-scraped, juin 2026) : la page
 * lanceur anime-sama.pw ne contient qu'un BOUTON pointant vers le domaine
 * courant. On résout via elle, on suit la redirection finale, on cache
 * (TTL 24 h, single-flight) et on replie sur le dernier connu si elle est
 * muette. L'owner peut aussi figer NEBULA_SAMA_ORIGIN pour court-circuiter.
 *
 * 9.34 (terrain 13/12, owner) : le domaine PRINCIPAL est anime-sama.tv
 * (confirmé par l'owner et par le tableau du lanceur) → c'est le nouveau
 * repli (l'ancien .to sert une coquille 200 vide). Le lanceur a aussi été
 * REFONDU : plus de .btn-primary exploitable, mais un bouton « Accéder à
 * Anime-Sama » (→ .si, 302 → .tv) et un tableau des domaines — on accepte
 * donc le bouton OU le premier lien vers un domaine anime-sama OFFICIEL
 * (tv/si/fr/to/org/eu) ; les sites FRAUDULEUX que le lanceur liste
 * (anime-sama.com, .net, animesama.*, anime-sama1.com…) sont rejetés.
 */

const LAUNCHER_URL = "https://anime-sama.pw";
const FALLBACK_ORIGIN = "https://anime-sama.tv";
const SAMA_TTL_MS = 24 * 60 * 60 * 1000;
const SAMA_TIMEOUT_MS = 8000;

let cached: { origin: string; at: number } | null = null;
let inflight: Promise<string> | null = null;

/**
 * 9.34 — domaines OFFICIELS d'anime-sama (tableau du lanceur, 13/12) :
 * tv (principal), si (redirection), fr, to, org, eu. Les sites
 * frauduleux qui usurpent l'identité ne matchent JAMAIS.
 */
const OFFICIAL_SAMA_TLDS = ["tv", "si", "fr", "to", "org", "eu"];
// Libellé dérivé du repli (8.42 : le nom de source reste hors des littéraux
// utilisateur — seules les URL https:// le portent).
const SAMA_LABEL = new URL(FALLBACK_ORIGIN).hostname.replace(/^www\./i, "").split(".")[0];
const OFFICIAL_SAMA_HOST_RE = new RegExp(`^(?:[a-z0-9-]+\\.)*${SAMA_LABEL}\\.(${OFFICIAL_SAMA_TLDS.join("|")})$`, "i");
/** Pur : hôte anime-sama officiel ? (sous-domaines officiels inclus). */
export function isOfficialSamaHost(host: string): boolean {
  return OFFICIAL_SAMA_HOST_RE.test(host);
}

/** Pur : normalise une URL en origine (protocole + hôte, sans slash final). */
export function normalizeSamaOrigin(raw: string): string | null {
  try {
    const u = new URL(String(raw || ""));
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return `${u.protocol}//${u.host}`;
  } catch {
    return null;
  }
}

/** Pur : extrait l'origine du bouton lanceur (`.btn-primary`) d'une page. */
export function parseLauncherOrigin(html: string, baseUrl: string): string | null {
  try {
    const $ = cheerio.load(String(html || ""));
    // 1) Bouton historique (.btn-primary).
    const btn = $(".btn-primary").attr("href");
    if (btn) {
      const o = normalizeSamaOrigin(new URL(btn, baseUrl).href);
      if (o) return o;
    }
    // 2) 9.34 — lanceur REFONDU : premier lien vers un domaine anime-sama
    // OFFICIEL (bouton « Accéder à Anime-Sama » → .si, tableau des
    // domaines). Les sites frauduleux listés par le lanceur ne matchent
    // jamais la liste officielle.
    for (const href of $("a[href]").map((_, el) => $(el).attr("href") || "").get()) {
      try {
        const u = new URL(href, baseUrl);
        if (isOfficialSamaHost(u.host)) return normalizeSamaOrigin(u.href);
      } catch {}
    }
    return null;
  } catch {
    return null;
  }
}

/** Origine courante (sync, pour les Referer) : override owner > cache > repli. */
/** 9.35 : domaine PRINCIPAL déclaré par l'owner (13/12) — essayé EN PREMIER. */
export function samaPrimaryOrigin(): string {
  return FALLBACK_ORIGIN;
}

export function samaOrigin(): string {
  const env = (process.env.NEBULA_SAMA_ORIGIN || "").trim();
  if (env) return normalizeSamaOrigin(env) || FALLBACK_ORIGIN;
  if (cached && Date.now() - cached.at < SAMA_TTL_MS) return cached.origin;
  return cached?.origin || FALLBACK_ORIGIN;
}

/** Hôtes anime-sama de confiance pour l'allowlist (repli + domaine résolu). */
export function samaTrustedHosts(): string[] {
  const hosts = new Set<string>();
  for (const o of [FALLBACK_ORIGIN, samaOrigin()]) {
    const n = normalizeSamaOrigin(o);
    if (n) {
      try {
        hosts.add(new URL(n).host);
      } catch {}
    }
  }
  return [...hosts];
}

/** Résout/rafraîchit l'origine via le lanceur. Ne jette JAMAIS (repli). */
export async function ensureSamaOrigin(force = false): Promise<string> {
  if (inflight) return inflight;
  if (!force && cached && Date.now() - cached.at < SAMA_TTL_MS) return cached.origin;
  inflight = resolveFromLauncher().finally(() => {
    inflight = null;
  });
  return inflight;
}

/**
 * 9.38 (terrain 13/12 : « catalogue : 200 mais 0 fiche (9659 o) ») : une
 * COQUILLE 200 (domaine officiel qui répond sans AUCUN lien catalogue —
 * constaté sur .to) ne doit JAMAIS être mise en cache. La sonde lit donc le
 * DÉBUT du corps et exige le marqueur structurel du vrai site (/catalogue/).
 * Corps illisible (timeout de lecture, stream muet) → « unknown » : on garde
 * le comportement antérieur (accepter le domaine final), jamais pire.
 */
async function probeSamaContent(stream: unknown): Promise<"ok" | "reject" | "unknown"> {
  try {
    const src = stream as unknown as {
      on: ((ev: string, fn: (c?: Buffer) => void) => void) | undefined;
      destroy?: () => void;
    } | null;
    if (!src || typeof src.on !== "function") return "unknown";
    const on = src.on.bind(src); // bind : sans lui, this est perdu → exception → unknown
    const head = await new Promise<string | null>((resolve) => {
      let data = "";
      let done = false;
      const finish = (v: string | null) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(v);
      };
      const timer = setTimeout(() => finish(data.length > 0 ? data : null), 2500);
      on("data", (c?: Buffer) => {
        data += String(c ?? "");
        if (data.length >= 16384) {
          try { src.destroy?.(); } catch {}
          finish(data);
        }
      });
      on("end", () => finish(data));
      on("error", () => finish(null));
    });
    if (head === null) return "unknown";
    return /\/catalogue\//i.test(head) ? "ok" : "reject";
  } catch {
    return "unknown";
  }
}

async function resolveFromLauncher(): Promise<string> {
  try {
    const res = await axios.get(LAUNCHER_URL, {
      timeout: SAMA_TIMEOUT_MS,
      headers: { "User-Agent": "Mozilla/5.0" },
      validateStatus: () => true
    });
    const fromButton = parseLauncherOrigin(String(res?.data || ""), LAUNCHER_URL);
    if (!fromButton) return cached?.origin || FALLBACK_ORIGIN;
    // Le bouton peut rediriger vers le domaine final : on suit SANS le corps
    // (un 403 Cloudflare suffit — seul le DOMAINE nous intéresse).
    // 9.38 : on lit quand même le DÉBUT du corps pour REJETER une coquille
    // (200 sans lien catalogue — terrain : .to servait 9659 o vides et se
    // faisait cacher 24 h, cassant toute la recherche).
    try {
      const probe = await axios.get(fromButton, {
        timeout: SAMA_TIMEOUT_MS,
        maxRedirects: 5,
        responseType: "stream",
        headers: { "User-Agent": "Mozilla/5.0" },
        validateStatus: () => true
      });
      const finalUrl = (probe?.request as any)?.res?.responseUrl || fromButton;
      const verdict = await probeSamaContent(probe?.data);
      try {
        (probe?.data as any)?.destroy?.();
      } catch {}
      if (verdict === "reject") {
        // Coquille avérée : domaine NON caché, principal servi (retentable).
        cached = null;
        return FALLBACK_ORIGIN;
      }
      cached = { origin: normalizeSamaOrigin(finalUrl) || fromButton, at: Date.now() };
    } catch {
      // 9.35 (terrain 17:5x) : sonde en échec (p. ex. .si ECONNABORTED
      // depuis le VPS) → le bouton pointe un domaine de REDIRECTION non
      // vérifié ; on sert le PRINCIPAL déclaré (.tv) SANS le cacher 24 h
      // (la résolution sera retentée au prochain appel).
      cached = null;
      return FALLBACK_ORIGIN;
    }
    return cached.origin;
  } catch {
    // Lanceur muet : dernier domaine connu, sinon repli historique.
    return cached?.origin || FALLBACK_ORIGIN;
  }
}

/** Test hooks. */
export function __resetSamaOriginForTests(): void {
  cached = null;
  inflight = null;
}
export function __setSamaOriginForTests(origin: string | null): void {
  cached = origin ? { origin, at: Date.now() } : null;
}
