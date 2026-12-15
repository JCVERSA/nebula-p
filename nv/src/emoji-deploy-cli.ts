/**
 * nv — emoji-deploy-cli.ts : entrée CLI du workflow emojis custom (9.56),
 * bundlée en dist/nv-emoji.cjs et exposée par `nv emoji …` (nv/nv.sh).
 * Toute la logique vit dans emoji-deploy.ts (module importable/testé) —
 * ici : uniquement l'aiguillage process.argv → runEmojiDeployCli.
 */
import { runEmojiDeployCli } from "./emoji-deploy.js";

runEmojiDeployCli(process.argv.slice(2)).catch((e: unknown) => {
  console.error(`✖ ${String((e as { stack?: string; message?: string })?.stack || e)}`);
  process.exit(1);
});
