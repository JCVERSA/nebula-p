/**
 * nv — store.ts : paramètres persistants (9.26, phase 2).
 *
 * Un objet JSON dans nv/data/ (git-ignoré, survit aux redémarrages) :
 *   - defaultLang : langue par défaut des NOUVELLES recherches (l'owner peut
 *     la changer à chaud depuis ⚙️ Paramètres — sans réécrire nv/.env) ;
 *   - notify : interrupteur global des notifications de suivi.
 *
 * Lecture défensive : fichier absent/corrompu → valeurs par défaut passées
 * par l'appelant (jamais de crash du bot pour un fichier de config).
 */

import fs from "fs";
import path from "path";
import { nvDataDir } from "./paths.js";

export interface NvSettings {
  defaultLang: "VF" | "VOSTFR";
  notify: boolean;
}

export function settingsFile(): string {
  return path.join(nvDataDir(), "settings.json");
}

export function loadSettings(fallback: NvSettings): NvSettings {
  try {
    const raw = fs.readFileSync(settingsFile(), "utf8");
    const parsed = JSON.parse(raw) as Partial<NvSettings>;
    return {
      defaultLang: parsed.defaultLang === "VOSTFR" ? "VOSTFR" : parsed.defaultLang === "VF" ? "VF" : fallback.defaultLang,
      notify: typeof parsed.notify === "boolean" ? parsed.notify : fallback.notify,
    };
  } catch {
    return { ...fallback };
  }
}

export function saveSettings(settings: NvSettings): void {
  try {
    fs.mkdirSync(nvDataDir(), { recursive: true });
    fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2));
  } catch (e: any) {
    console.warn(`[nv] paramètres non sauvegardés : ${e?.message || e}`);
  }
}
