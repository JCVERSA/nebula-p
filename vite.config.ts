import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import path from "path";
import { defineConfig } from "vite";

// 9.25 : la config de TEST vit vitest.config.ts (séparation). Ce fichier ne
// doit importer AUCUN paquet de test : sur un conteneur « runtime-only »
// (deps dev absentes — profil 10.1 de la doc), `vite build` doit pouvoir
// tourner avec juste vite d'installé (terrain 08/12 : l'ancien import de la
// config de test ici cassait le rebuild du panneau avec ERR_MODULE_NOT_FOUND).
export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "."),
    },
  },
  server: {
    // HMR is disabled in AI Studio via DISABLE_HMR env var.
    // Do not modifyâfile watching is disabled to prevent flickering during agent edits.
    hmr: process.env.DISABLE_HMR !== "true",
    // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
    watch: process.env.DISABLE_HMR === "true" ? null : {},
    // Allow the app to be served from arbitrary hosts (AI Studio / sandbox preview
    // domains, custom Cloud Run domains). Dev middleware only; production serves
    // static files via Express and is unaffected.
    allowedHosts: true as const,
  },
});
