import { beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";

/**
 * 8.93 — orchestrateur agent : décision IA → exécution aux droits de
 * l'utilisateur, confirmations fail-closed, dégradation, rattrapage unique.
 * Toutes les dépendances (IA, quota, registre, mémoire) sont mockées.
 */
vi.mock("../src/bot/geminiClient.js", () => ({
  isAIConfigured: vi.fn(() => true),
  generateTextWithFallback: vi.fn(),
  getPrimaryAIEngine: vi.fn(() => "nim"), // 8.99 : métriques agent
}));
// 8.99 : les métriques ne doivent rien écrire pendant les tests de flow.
vi.mock("../src/bot/services/agentMetrics.js", () => ({
  recordAgentTurn: vi.fn(),
  getAgentHealth: vi.fn(() => ({ turns: 0, parseOkRate: 1, avgLatencyMs: null, executes: 0, asks: 0, replies: 0, degraded: 0, denied: 0, errors: 0, argsSanitized: 0, lastDegradedAt: null, windowHours: 24 }))
}));
vi.mock("../src/bot/commandRegistry.js", () => ({
  getCommand: vi.fn(),
  suggestClosestCommand: vi.fn(() => null), // 9.11 B1
}));
vi.mock("../src/bot/persona.js", () => ({
  getPersonaPrompt: vi.fn(() => "PERSONA"),
}));
vi.mock("../src/bot/aiQuota.js", () => ({
  checkAIQuota: vi.fn((): any => ({ allowed: true })),
  consumeAIQuota: vi.fn(),
  withAIConcurrency: vi.fn((fn: () => any) => fn()),
}));
vi.mock("../src/bot/auditTrail.js", () => ({
  recordAudit: vi.fn(),
}));
vi.mock("../src/bot/services/animeChoices.js", () => ({
  getAnimeChoiceContext: vi.fn(() => null),
  // 8.99 : injection sélective de l'historique (aucune IO en test).
  messageSuggestsAnimeHistory: vi.fn(() => false),
  // 9.18x (P1) : dernier choix du chat pour le chemin déterministe.
  getAnimeChoice: vi.fn(() => null)
}));
// 9.18ii (P6b) : mode vocal — synthèse TTS mockée (réseau), sanitize réel ;
// le store du mode vocal est mocké (IO disque).
vi.mock("../src/bot/services/ttsService.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/bot/services/ttsService.js")>();
  return {
    ...actual,
    synthesizeVoiceNote: vi.fn(async () => Buffer.from("OGG-AUDIO")),
  };
});
vi.mock("../src/bot/services/voiceModeStore.js", () => ({
  isVoiceModeEnabled: vi.fn(() => false),
  setVoiceMode: vi.fn(),
}));
// 9.18aa (P2) : fonctions pures réelles, IO disque mockées (aucune écriture).
vi.mock("../src/bot/services/userPreferences.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/bot/services/userPreferences.js")>();
  return {
    ...actual,
    getChatPreference: vi.fn(() => null),
    setChatPreference: vi.fn(() => true),
    clearChatPreference: vi.fn(() => true),
  };
});
vi.mock("../src/bot/services/aiMemory.js", () => ({
  getMemoryContext: vi.fn(() => null),
  recordExchange: vi.fn(),
  compactIfNeeded: vi.fn(async () => {}),
  defaultMemorySummarizer: vi.fn(),
}));
vi.mock("../src/bot/commandKnowledge.js", () => ({
  buildAgentKnowledge: vi.fn(() => "KNOWLEDGE"),
}));

import {
  handleAgentMessage,
  messageAddressesBot,
  computeReadReceiptDelay,
  __setReadReceiptDelayForTests,
  __setReplyPacingForTests
} from "../src/bot/services/agentRunner.js";
import { generateTextWithFallback, isAIConfigured } from "../src/bot/geminiClient.js";
import { getCommand } from "../src/bot/commandRegistry.js";
import { checkAIQuota } from "../src/bot/aiQuota.js";
import { recordAgentExecution, __resetAgentStateForTests } from "../src/bot/services/agentBrain.js";
import { recordLastDelivery, __resetLastDeliveryForTests } from "../src/bot/services/lastDelivery.js";
import { getAnimeChoiceContext, messageSuggestsAnimeHistory, getAnimeChoice } from "../src/bot/services/animeChoices.js";
import { __resetObservationsForTests, setLastObservation, getLastObservation } from "../src/bot/services/agentObservation.js";
import { getChatPreference, setChatPreference, clearChatPreference } from "../src/bot/services/userPreferences.js";
import { isVoiceModeEnabled } from "../src/bot/services/voiceModeStore.js";
import { synthesizeVoiceNote } from "../src/bot/services/ttsService.js";

const mAI = vi.mocked(generateTextWithFallback);
const mChoices = vi.mocked(getAnimeChoiceContext);
const mLastChoice = vi.mocked(getAnimeChoice);
const mPref = vi.mocked(getChatPreference);
const mVoiceMode = vi.mocked(isVoiceModeEnabled);
const mSynth = vi.mocked(synthesizeVoiceNote);
const mPrefSet = vi.mocked(setChatPreference);
const mPrefClear = vi.mocked(clearChatPreference);
const mConfigured = vi.mocked(isAIConfigured);
const mGetCommand = vi.mocked(getCommand);
const mQuota = vi.mocked(checkAIQuota);

const COMMANDS: Record<string, any> = {
  gce: { name: "gce", category: "Tools" },
  song: { name: "song" },
  anime: { name: "anime" },
  purge: { name: "purge" },
  watch: { name: "watch" },
  ai: { name: "ai" },
  menu: { name: "menu" },
  sweb: { name: "sweb" }, // 9.3 — test anti-placeholder example.com
  search: { name: "search" }, // 9.18vvvv — récupération tool-call fuité
  ytvideo: { name: "ytvideo", acceptsUrlArgs: true }, // 9.3b — URLs autorisées
};

const JID = "1555999111222@s.whatsapp.net";

function mk(text: string) {
  const sent: any[] = [];
  const sock = {
    sendMessage: vi.fn(async (_to: string, payload: any) => {
      sent.push(payload);
      return {};
    }),
    sendPresenceUpdate: vi.fn(async () => {}),
    readMessages: vi.fn(async () => ({})),
  };
  const msg = { key: { remoteJid: JID } };
  const info = {
    senderJid: JID,
    actorJid: JID,
    actorNumber: "1555999111222",
    senderName: "Tester",
    isOwner: false,
    text,
    botName: "Nebula",
    prefix: ".",
  };
  return { sock, msg, info, sent };
}

const mkExec = (over: Partial<{ ok: boolean; denied: boolean; hadError: boolean; lastText: string; vfFallbackHint: boolean; texts: string[] }> = {}) =>
  vi.fn(async () => ({ ok: true, denied: false, hadError: false, lastText: "", vfFallbackHint: false, texts: [] as string[], ...over }));

const texts = (sent: any[]) => sent.map((p) => p.text);
const run = (ctx: ReturnType<typeof mk>, exec: any, text?: string) =>
  handleAgentMessage(ctx.sock, ctx.msg, { ...ctx.info, text: text ?? ctx.info.text }, exec);

beforeEach(() => {
  vi.clearAllMocks();
  mLastChoice.mockReturnValue(null);
  mPref.mockReturnValue(null);
  mVoiceMode.mockReturnValue(false);
  mSynth.mockResolvedValue(Buffer.from("OGG-AUDIO"));
  __resetAgentStateForTests();
  __resetObservationsForTests();
  __setReadReceiptDelayForTests(5); // 9.19f : bleu quasi immédiat en tests
  __setReplyPacingForTests(0); // 9.19f : pas de pacing en tests
  mConfigured.mockReturnValue(true);
  mQuota.mockReturnValue({ allowed: true } as any);
  mGetCommand.mockImplementation(((n: string) => COMMANDS[n]) as any);
});

describe("9.11 — audit agent : texte cité, adressage groupes, typo", () => {
  it("B4 : texte cité (reply à un LIEN) → le prompt porte l'extrait", async () => {
    mAI.mockResolvedValueOnce(JSON.stringify({ action: "reply", text: "ok" }));
    const ctx = mk("télécharge ça");
    await handleAgentMessage(ctx.sock, ctx.msg, {
      ...ctx.info,
      quotedTextExcerpt: "https://youtu.be/dQw4w9WgXcQ regarde ça",
    }, mkExec());
    const sysPrompt = mAI.mock.calls[0][1] as string;
    expect(sysPrompt).toContain("Message cité");
    expect(sysPrompt).toContain("youtu.be/dQw4w9WgXcQ");
  });

  it("9.18vvvv : le prompt système porte la DATE DU JOUR (raisonnement de dates possible)", async () => {
    mAI.mockResolvedValueOnce(JSON.stringify({ action: "reply", text: "ok" }));
    const ctx = mk("salut");
    await handleAgentMessage(ctx.sock, ctx.msg, ctx.info, mkExec());
    const sysPrompt = mAI.mock.calls[0][1] as string;
    expect(sysPrompt).toContain("## Date");
    // \w+ ne couvre pas les lettres accentuees : fevrier, aout et
    // decembre cassaient ce test (CI rouge du 1er decembre au... 5).
    expect(sysPrompt).toMatch(/Nous sommes le \p{L}+ \d+ \p{L}+ \d{4}\./u);
  });

  it("sans texte cité → aucun bloc « Message cité » (éco tokens)", async () => {
    mAI.mockResolvedValueOnce(JSON.stringify({ action: "reply", text: "ok" }));
    const ctx = mk("salut");
    await handleAgentMessage(ctx.sock, ctx.msg, ctx.info, mkExec());
    expect(mAI.mock.calls[0][1] as string).not.toContain("Message cité");
  });

  it("M1 : messageAddressesBot — mention @ ou reply au bot, jamais le reste", () => {
    const BOT = "1555700000001:12@s.whatsapp.net";
    const mkMsg = (message: any) => ({ key: { remoteJid: "g@g.us" }, message });
    // mention
    expect(messageAddressesBot(mkMsg({ extendedTextMessage: { text: "@bot download ça", contextInfo: { mentionedJid: ["1555700000001:3@s.whatsapp.net"] } } }), BOT)).toBe(true);
    // reply à un message du bot (participant = bot)
    expect(messageAddressesBot(mkMsg({ extendedTextMessage: { text: "et en 720p ?", contextInfo: { participant: "1555700000001@s.whatsapp.net" } } }), BOT)).toBe(true);
    // 9.19f : mention par LID (groupes WhatsApp récents) — le bot restait
    // muet quand la mention partait en @lid au lieu du numéro.
    const LID = "987654321098765@lid";
    expect(messageAddressesBot(mkMsg({ extendedTextMessage: { text: "@bot salut", contextInfo: { mentionedJid: [LID] } } }), BOT, LID)).toBe(true);
    expect(messageAddressesBot(mkMsg({ extendedTextMessage: { text: "réponse au bot", contextInfo: { participant: "987654321098765:2@lid" } } }), BOT, LID)).toBe(true);
    expect(messageAddressesBot(mkMsg({ extendedTextMessage: { text: "@quelqu'un d'autre", contextInfo: { mentionedJid: ["111222333444555@lid"] } } }), BOT, LID)).toBe(false);
    // conversation générale : ni mention ni reply au bot
    expect(messageAddressesBot(mkMsg({ conversation: "salut les gars" }), BOT)).toBe(false);
    expect(messageAddressesBot(mkMsg({ extendedTextMessage: { text: "réponse à quelqu'un d'autre", contextInfo: { participant: "1555999999999@s.whatsapp.net" } } }), BOT)).toBe(false);
    expect(messageAddressesBot(mkMsg({ conversation: "peu importe" }), null)).toBe(false);
  });

  it("M1 : botEngine ne passe l'agent en groupe QUE sur adressage (wiring)", async () => {
    const fs = await import("fs");
    const src = fs.readFileSync("src/bot/botEngine.ts", "utf-8");
    expect(src).toContain("messageAddressesBot(msg, sock?.user?.id, (sock as any)?.user?.lid)");
    expect(src).toContain("isGroup && !isFromMe && !text.startsWith(prefix)");
  });

  it("B1 : le dispatch suggère la commande proche sur typo (wiring)", async () => {
    const fs = await import("fs");
    const src = fs.readFileSync("src/bot/commandDispatch.ts", "utf-8");
    expect(src).toContain("suggestClosestCommand(commandName)");
    expect(src).toContain("voulais-tu dire");
  });
});

describe("9.12 — B5 : routage du « 1 » nu sans tour IA (DM + groupes)", () => {
  it("botEngine : le token nu d'un utilisateur avec choix en attente part direct en .ytv (2 portes : DM ET groupe)", async () => {
    const fs = await import("fs");
    const src = fs.readFileSync("src/bot/botEngine.ts", "utf-8");
    expect(src).toContain("bareYtvChoiceAnswer(text)");
    expect(src).toContain("hasPendingYtvChoice(senderJid, actualSenderJid)");
    // Sans la porte groupe, la consigne « Réponds avec 1 ou 2 » serait
    // mensongère en groupe (le « 1 » nu y est sinon ignoré depuis 9.11).
    expect(src.split("bareYtvChoiceAnswer(text)").length - 1).toBe(2);
    expect(src).toContain('dispatchBotCommand(sock, msg, dispatchInfo, "ytvideo", [bareYtv], "agent")');
  });

  it("l'auteur réel voyage jusqu'au contexte : DispatchInfo.actorJid → context.senderUser", async () => {
    const fs = await import("fs");
    const dispatch = fs.readFileSync("src/bot/commandDispatch.ts", "utf-8");
    expect(dispatch).toContain("actorJid: string;");
    expect(dispatch).toContain("senderUser: info.actorJid || senderJid");
    const agentCmd = fs.readFileSync("src/bot/commands/agent.ts", "utf-8");
    expect(agentCmd).toContain("actorJid: msg.key.participant || context.sender");
  });
});

describe("9.6b — contexte média de l'agent", () => {
  it("média cité en reply → le prompt système porte l'indice (+ .up), sans le contenu", async () => {
    mAI.mockResolvedValueOnce(JSON.stringify({ action: "reply", text: "ok" }));
    const ctx = mk("un lien pour ça");
    await handleAgentMessage(ctx.sock, ctx.msg, {
      ...ctx.info,
      mediaHint: { what: "une vidéo", how: "reply" },
    }, mkExec());
    expect(mAI).toHaveBeenCalledTimes(1);
    const sysPrompt = mAI.mock.calls[0][1] as string;
    expect(sysPrompt).toContain("répond (reply) à une vidéo");
    expect(sysPrompt).toContain(".up");
    expect(sysPrompt).toContain("un lien pour ça");
  });

  it("sans média → aucun bloc média dans le prompt (éco tokens)", async () => {
    mAI.mockResolvedValueOnce(JSON.stringify({ action: "reply", text: "ok" }));
    const ctx = mk("salut ça va ?");
    await handleAgentMessage(ctx.sock, ctx.msg, ctx.info, mkExec());
    const sysPrompt = mAI.mock.calls[0][1] as string;
    expect(sysPrompt).not.toContain("Média en contexte");
  });
});

describe("8.93 — décisions de l'agent", () => {
  it("execute léger : traduit, annonce puis exécute aux droits de l'utilisateur", async () => {
    mAI.mockResolvedValueOnce('{"action":"execute","command":"gce","args":"a bio 2023 2","say":"📄 Je cherche ça…"}');
    const ctx = mk("passe-moi les annales de bio A/L 2023 papier 2");
    const exec = mkExec();
    const handled = await run(ctx, exec);
    expect(handled).toBe(true);
    expect(exec).toHaveBeenCalledWith("gce", ["a", "bio", "2023", "2"], "agent");
    expect(texts(ctx.sent)[0]).toContain("Je cherche ça");
  });

  it("ask : pose UNE question au lieu d'exécuter à l'aveugle", async () => {
    mAI.mockResolvedValueOnce('{"action":"ask","text":"Quelle année, et O/L ou A/L ?"}');
    const ctx = mk("passe-moi les annales de bio");
    const exec = mkExec();
    await run(ctx, exec);
    expect(exec).not.toHaveBeenCalled();
    expect(texts(ctx.sent)[0]).toContain("Quelle année");
  });

  it("reply : conversation normale, aucune commande", async () => {
    mAI.mockResolvedValueOnce('{"action":"reply","text":"Salut ! Je vais bien et toi ?"}');
    const ctx = mk("salut ça va ?");
    const exec = mkExec();
    await run(ctx, exec);
    expect(exec).not.toHaveBeenCalled();
    expect(texts(ctx.sent)[0]).toContain("Salut");
  });
});

describe("8.93 — commandes lourdes : confirmation fail-closed", () => {
  it("purge → demande OK avant d'exécuter, puis OK exécute", async () => {
    mAI.mockResolvedValueOnce('{"action":"execute","command":"purge","args":"","say":"Je vais purger."}');
    const ctx = mk("purge l'espace disque");
    const exec = mkExec();
    await run(ctx, exec);
    expect(exec).not.toHaveBeenCalled();
    const confirmMsg = texts(ctx.sent)[0];
    expect(confirmMsg).toContain("OK");
    expect(confirmMsg).toContain(".purge");

    const handled = await run(ctx, exec, "OK");
    expect(handled).toBe(true);
    expect(exec).toHaveBeenCalledWith("purge", [], "agent");
  });

  it("anime multi-épisodes = lourd ; un refus implicite annule (fail-closed)", async () => {
    mAI.mockResolvedValueOnce('{"action":"execute","command":"anime","args":"jjk s3 1-5","say":"Big download."}');
    const ctx = mk("télécharge jjk s3 épisodes 1 à 5");
    const exec = mkExec();
    await run(ctx, exec);
    expect(exec).not.toHaveBeenCalled();
    expect(texts(ctx.sent)[0]).toContain("OK");

    // « non » remplace la demande — rien ne s'exécute…
    await run(ctx, exec, "non");
    expect(exec).not.toHaveBeenCalled();
    // …et un OK tardif ne ressuscite pas la demande expirée
    await run(ctx, exec, "ok");
    expect(exec).not.toHaveBeenCalled();
  });
});

describe("8.93 — validation locale zéro confiance", () => {
  it("denylist : l'IA ne peut pas invoquer .ai (boucle)", async () => {
    mAI.mockResolvedValueOnce('{"action":"execute","command":"ai","args":"hello"}');
    const ctx = mk("demande à l'ia");
    const exec = mkExec();
    await run(ctx, exec);
    expect(exec).not.toHaveBeenCalled();
    expect(texts(ctx.sent)[0].toLowerCase()).toContain("je ne peux pas");
  });

  it("commande inconnue : réponse honnête, pas d'invention", async () => {
    mAI.mockResolvedValueOnce('{"action":"execute","command":"foobar","args":"x"}');
    const ctx = mk("traduis en wolof");
    const exec = mkExec();
    await run(ctx, exec);
    expect(exec).not.toHaveBeenCalled();
    expect(texts(ctx.sent)[0].toLowerCase()).toContain("je n'ai pas de commande");
  });
});

describe("8.93 — dégradation (leçon Laudacode : degrades, never aborts)", () => {
  it("JSON invalide → retry guidé puis mode guidage classique, jamais de silence (9.18eeee A1)", async () => {
    // 9.18eeee (A1) : un parse échoué déclenche d'abord UNE relance guidée
    // (rappel du contrat), PUIS le dégradé si elle échoue aussi — 3 appels.
    mAI
      .mockResolvedValueOnce("Désolé je ne comprends pas le format JSON demandé.")
      .mockResolvedValueOnce("toujours pas du JSON")
      .mockResolvedValueOnce("Tape `.gce a bio 2023 2` pour avoir tes annales 🙂");
    const ctx = mk("les annales de bio");
    const exec = mkExec();
    const handled = await run(ctx, exec);
    expect(handled).toBe(true);
    expect(mAI).toHaveBeenCalledTimes(3);
    expect(exec).not.toHaveBeenCalled();
    expect(texts(ctx.sent)[0]).toContain("Tape");
  });

  it("9.18vvvv : tool-call brut fuité → la recherche voulue est EXÉCUTÉE, aucun JSON affiché", async () => {
    // Terrain 25/10 : « peux tu researcher le bon titre stp » → l'utilisateur
    // a reçu {"query": "...", "recency_days": 365} tel quel. Le modèle reste
    // en mode tool-call même sur le prompt de guidage classique.
    const leak = '{"query": "The Witch of Mongolia anime titre correct", "recency_days": 365}';
    // 9.18eeee (A1) : initial + retry guidé ratés, PUIS le dégradé rend le leak.
    mAI.mockResolvedValueOnce("pas un JSON de décision").mockResolvedValueOnce("pas mieux").mockResolvedValueOnce(leak);
    const ctx = mk("peux tu researcher le bon titre stp");
    const exec = mkExec({ texts: ["🔍 Résultats…"] });
    await run(ctx, exec);
    const sent = texts(ctx.sent).join("\n");
    expect(sent).not.toContain("{");
    expect(sent).toContain("🔎 Je cherche : The Witch of Mongolia anime titre correct");
    expect(exec).toHaveBeenCalledWith("search", ["The Witch of Mongolia anime titre correct"], "agent");
  });

  it("9.18vvvv : JSON fuité SANS intention exploitable → message honnête, jamais de JSON brut", async () => {
    mAI.mockResolvedValueOnce("???").mockResolvedValueOnce("toujours rien").mockResolvedValueOnce('{"foo": "bar"}');
    const ctx = mk("n'importe quoi");
    const exec = mkExec();
    await run(ctx, exec);
    const sent = texts(ctx.sent).join("\n");
    expect(sent).not.toContain("{");
    expect(sent).toContain("reformule");
    expect(exec).not.toHaveBeenCalled();
  });

  it("IA down → même message honnête que le chat DM actuel", async () => {
    mAI.mockRejectedValueOnce(new Error("both providers down"));
    const ctx = mk("coucou");
    const exec = mkExec();
    const handled = await run(ctx, exec);
    expect(handled).toBe(true);
    expect(texts(ctx.sent)[0]).toContain("indisponible");
  });

  it("IA non configurée → renvoie false (le chemin normal gère)", async () => {
    mConfigured.mockReturnValue(false);
    const ctx = mk("coucou");
    const exec = mkExec();
    const handled = await run(ctx, exec);
    expect(handled).toBe(false);
    expect(mAI).not.toHaveBeenCalled();
  });
});

describe("8.93 — rattrapage unique après erreur de commande", () => {
  it("erreur visible + explication IA + commande corrigée en attente d'OK", async () => {
    mAI.mockResolvedValueOnce('{"action":"execute","command":"gce","args":"a bio 2023 9","say":"Je cherche."}');
    mAI.mockResolvedValueOnce('{"say":"Le papier 9 nexiste pas pour 2023.","offer":{"command":"gce","args":"a bio 2023 2"}}');
    const ctx = mk("les annales de bio 2023 papier 9");
    const exec = mkExec({ hadError: true, lastText: "❌ juin 2023 · Paper 9 : pas encore publié." });
    await run(ctx, exec);
    expect(exec).toHaveBeenCalledTimes(1);
    const recovery = texts(ctx.sent).at(-1)!;
    expect(recovery).toContain("Le papier 9 nexiste pas");
    expect(recovery).toContain("OK");

    // La commande corrigée attend elle aussi un OK explicite
    await run(ctx, exec, "ok");
    expect(exec).toHaveBeenCalledTimes(2);
    expect(exec).toHaveBeenLastCalledWith("gce", ["a", "bio", "2023", "2"], "agent");
  });

  it("refus RoleGuard : aucun rattrapage (l'erreur ⛔ est déjà claire)", async () => {
    mAI.mockResolvedValueOnce('{"action":"execute","command":"purge","args":""}');
    const ctx = mk("purge");
    const exec = mkExec();
    await run(ctx, exec); // confirmation lourde
    await run(ctx, exec, "ok"); // exécution → refusée
    // exec a renvoyé denied via le mock ? Non : le mock renvoie ok — on
    // simule directement le cas denied :
    const execDenied = mkExec({ denied: true, hadError: true, lastText: "⛔ Access Denied." });
    mAI.mockResolvedValueOnce('{"action":"execute","command":"watch","args":"jjk"}');
    await run(ctx, execDenied); // watch = lourd → confirmation
    await run(ctx, execDenied, "oui");
    expect(execDenied).toHaveBeenCalledTimes(1);
    expect(mAI).toHaveBeenCalledTimes(2); // décision initiale seulement, pas de rattrapage
  });
});

describe("8.94 — bascule de catalogue anime (hint « autre catalogue »)", () => {
  it("VF absente sur le catalogue courant (as par défaut, 9.20) → offre déterministe .a va, puis OK exécute", async () => {
    mAI.mockResolvedValueOnce('{"action":"execute","command":"anime","args":"tokyo ghoul s2 e1"}');
    const ctx = mk("tokyo ghoul saison 2 en français");
    const exec = mkExec({ vfFallbackHint: true, lastText: "🎬 Choix de la Résolution" });
    await run(ctx, exec);
    expect(exec).toHaveBeenCalledTimes(1); // la commande a tourné (VOSTFR listé)

    const offer = texts(ctx.sent).at(-1)!;
    expect(offer).toContain(".a va tokyo ghoul s2 e1");
    expect(offer).toContain("OK");
    expect(offer).toContain("VOSTFR"); // le bot a déjà proposé la suite

    await run(ctx, exec, "ok");
    expect(exec).toHaveBeenLastCalledWith("anime", ["va", "tokyo", "ghoul", "s2", "e1"], "agent");
  });

  it("lancé sur va explicite → le retry passe sur le défaut (as) : commande nue", async () => {
    mAI.mockResolvedValueOnce('{"action":"execute","command":"anime","args":"va tokyo ghoul vostfr"}');
    const ctx = mk("tokyo ghoul en vostfr");
    const exec = mkExec({ vfFallbackHint: true, hadError: true, lastText: "❌ Aucun VOSTFR pour ce titre sur ce catalogue." });
    await run(ctx, exec);
    const offer = texts(ctx.sent).at(-1)!;
    // La bascule atterrit sur as, qui EST le défaut (9.20) → flag retiré.
    expect(offer).toContain(".a tokyo ghoul vostfr");
    expect(offer).not.toContain(".a as tokyo ghoul");
    expect(offer).not.toContain(".a va tokyo ghoul");
    expect(mAI).toHaveBeenCalledTimes(1); // offre déterministe : aucun appel IA de plus
  });

  it("lancé sur as explicite → le retry propose l'autre catalogue (va)", async () => {
    mAI.mockResolvedValueOnce('{"action":"execute","command":"anime","args":"as tokyo ghoul"}');
    const ctx = mk("tokyo ghoul");
    const exec = mkExec({ vfFallbackHint: true, hadError: true, lastText: "❌ Aucun VF pour ce titre sur ce catalogue." });
    await run(ctx, exec);
    const offer = texts(ctx.sent).at(-1)!;
    // La bascule atterrit sur va, qui n'est PAS le défaut (9.20) → flag va.
    expect(offer).toContain(".a va tokyo ghoul");
    expect(offer).not.toContain(".a as tokyo ghoul");
  });

  it("hint sur une commande non-anime → ignoré (pas d'offre)", async () => {
    mAI.mockResolvedValueOnce('{"action":"execute","command":"song","args":"test"}');
    const ctx = mk("la musique de test");
    const exec = mkExec({ vfFallbackHint: true });
    await run(ctx, exec);
    expect(texts(ctx.sent).length).toBe(0); // rien de plus que le say (absent ici)
  });
});

describe("8.97 — mémoire des choix interactifs (injection agent)", () => {
  it("l'historique anime du chat part dans le prompt système de l'IA (message anime)", async () => {
    // 8.99 : le bloc n'est injecté QUE si le message parle d'anime —
    // le filtre (mocké) doit donc dire true pour ce scénario.
    vi.mocked(messageSuggestsAnimeHistory).mockReturnValueOnce(true);
    mChoices.mockReturnValueOnce(
      "[Historique anime — dernier téléchargement de ce chat, il y a 3 h]\nTitre : Tokyo Ghoul · Langue : VOSTFR · dernier épisode : 7"
    );
    mAI.mockResolvedValueOnce('{"action":"reply","text":"ok"}');
    const ctx = mk("télécharge le même anime");
    await run(ctx, mkExec());
    expect(mAI).toHaveBeenCalledTimes(1);
    expect(mAI.mock.calls[0][1]).toContain("Historique anime");
    expect(mAI.mock.calls[0][1]).toContain("Tokyo Ghoul");
    expect(mAI.mock.calls[0][1]).toContain("dernier épisode : 7");
  });

  it("sans historique, le prompt reste sans bloc (pas de bruit)", async () => {
    mAI.mockResolvedValueOnce('{"action":"reply","text":"ok"}');
    const ctx = mk("bonjour");
    await run(ctx, mkExec());
    expect(mAI.mock.calls[0][1]).not.toContain("Historique anime");
  });
});

describe("9.1 — boucle d'observation (pilotage autonome)", () => {
  const LIST_OUTPUT = [
    "🔍 *Recherche rapide pour:* \"mushoku tensei\"...",
    "🎬 *Novabox - Sélectionnez l'Anime* 🎬\n\n1. Mushoku Tensei 3 (*VF*)\n2. Mushoku Tensei 2 (*VF*)\n\n👉 Répondez avec: `.a [numéro]` (ex: `.a 1`)"
  ];
  const ok = (texts: string[]) => ({ ok: true, denied: false, hadError: false, lastText: texts[texts.length - 1] || "", vfFallbackHint: false, texts });

  it("liste de sélection → l'agent lit la sortie et auto-choisit (.a 1) jusqu'au lien", async () => {
    mAI.mockResolvedValueOnce('{"action":"execute","command":"anime","args":"mushoku tensei s3 e12 480p"}');
    mAI.mockResolvedValueOnce('{"action":"execute","command":"anime","args":"1"}');
    const exec = vi.fn()
      .mockResolvedValueOnce(ok(LIST_OUTPUT))
      .mockResolvedValueOnce(ok(["🔗 https://exemple.com/mushoku-s3-e12.html"]));
    const ctx = mk("telecharge mushoku tensei saison 3 episode 12 en 480p");
    await run(ctx, exec);
    expect(exec).toHaveBeenCalledTimes(2);
    expect(exec.mock.calls[1][0]).toBe("anime");
    expect(exec.mock.calls[1][1]).toEqual(["1"]);
    // Aucune question à l'utilisateur : autonomie complète (owner 9.1).
    expect(texts(ctx.sent).some((t) => /\?/.test(t))).toBe(false);
  });

  it("vraiment ambigu → UNE question claire, pas de relance de la recherche", async () => {
    mAI.mockResolvedValueOnce('{"action":"execute","command":"anime","args":"mushoku tensei"}');
    mAI.mockResolvedValueOnce('{"action":"ask","text":"Tu veux lequel : 1) Mushoku Tensei 3 (VF) · 2) Mushoku Tensei 2 (VF) ?"}');
    const exec = vi.fn().mockResolvedValue(ok(LIST_OUTPUT));
    const ctx = mk("telecharge mushoku tensei");
    await run(ctx, exec);
    expect(exec).toHaveBeenCalledTimes(1); // pas de deuxième .a
    expect(texts(ctx.sent).some((t) => t.includes("Tu veux lequel"))).toBe(true);
  });

  it("plafond 3 décisions IA → relais propre (pas de boucle infinie)", async () => {
    mAI.mockResolvedValueOnce('{"action":"execute","command":"anime","args":"mushoku"}');
    mAI.mockResolvedValueOnce('{"action":"execute","command":"anime","args":"1"}');
    mAI.mockResolvedValueOnce('{"action":"execute","command":"anime","args":"2"}');
    const exec = vi.fn().mockResolvedValue(ok(LIST_OUTPUT)); // toujours interactif
    const ctx = mk("telecharge mushoku");
    await run(ctx, exec);
    expect(exec).toHaveBeenCalledTimes(3); // 3 exécutions max
    expect(mAI).toHaveBeenCalledTimes(3); // 3 décisions IA max (cap owner)
    expect(texts(ctx.sent).some((t) => t.includes("Je passe le relais"))).toBe(true);
  });

  it("anti-dérive : la même commande+args deux fois → arrêt immédiat", async () => {
    mAI.mockResolvedValueOnce('{"action":"execute","command":"anime","args":"mushoku"}');
    mAI.mockResolvedValue('{"action":"execute","command":"anime","args":"1"}'); // toujours pareil
    const exec = vi.fn().mockResolvedValue(ok(LIST_OUTPUT));
    const ctx = mk("telecharge mushoku");
    await run(ctx, exec);
    expect(exec).toHaveBeenCalledTimes(2); // mushoku + 1 (le second .a 1 est refusé)
    expect(texts(ctx.sent).some((t) => t.includes("Je m'arrête là"))).toBe(true);
  });

  it("mémoire d'écran : la réponse naturelle suivante (« le 2e ») est reliée à la liste", async () => {
    // Tour 1 : la demande mène à une liste, l'agent pose LA question.
    mAI.mockResolvedValueOnce('{"action":"execute","command":"anime","args":"mushoku tensei"}');
    mAI.mockResolvedValueOnce('{"action":"ask","text":"Tu veux lequel : 1) MT 3 (VF) · 2) MT 2 (VF) ?"}');
    // Tour 1 : la commande renvoie la liste ; tour 2 (choix « 2 ») : le lien.
    const exec = vi.fn()
      .mockResolvedValueOnce(ok(LIST_OUTPUT))
      .mockResolvedValue(ok(["🔗 https://exemple.com/mt2.html"]));
    const ctx1 = mk("telecharge mushoku tensei");
    await run(ctx1, exec);

    // Tour 2 : l'utilisateur répond en langage naturel — le prompt doit
    // contenir l'écran en attente (sinon boucle, retour terrain 9.0).
    mAI.mockResolvedValueOnce('{"action":"execute","command":"anime","args":"2"}');
    const ctx2 = mk("le 2e en vf");
    await run(ctx2, exec);
    const systemPrompt = mAI.mock.calls[mAI.mock.calls.length - 1][1];
    expect(systemPrompt).toContain("Écran en attente dans ce chat");
    expect(exec.mock.calls[exec.mock.calls.length - 1][1]).toEqual(["2"]);
  });
});

describe("9.3b — URLs préservées pour les commandes qui les déclarent", () => {
  it("« download cette vidéo <url> 360p » → .ytv avec le LIEN intact + qualité", async () => {
    mAI.mockResolvedValueOnce('{"action":"execute","command":"ytvideo","args":"https://youtu.be/X28-dapCbSs?si=EkgHx3ZCBeu4T04g 360p"}');
    const exec = mkExec();
    const ctx = mk("download this video https://youtu.be/X28-dapCbSs?si=EkgHx3ZCBeu4T04g 360p");
    await run(ctx, exec);
    expect(exec).toHaveBeenCalledTimes(1);
    const call = exec.mock.calls[0] as unknown as [string, string[]];
    expect(call[0]).toBe("ytvideo");
    // L'URL doit être INTACTE dans les args (le guardrail 8.99 la retirait).
    expect(call[1]).toEqual(["https://youtu.be/X28-dapCbSs?si=EkgHx3ZCBeu4T04g", "360p"]);
  });

  it("une commande SANS acceptsUrlArgs perd toujours ses URLs (gce, a, …)", async () => {
    mAI.mockResolvedValueOnce('{"action":"execute","command":"gce","args":"https://evil.example a bio 2023 2"}');
    const exec = mkExec();
    const ctx = mk("les annales https://evil.example");
    await run(ctx, exec);
    expect((exec.mock.calls[0] as unknown as [string, string[]])[1]).toEqual(["a", "bio", "2023", "2"]);
  });
});

describe("9.3 — zéro résultat → rattrapage de TITRE (pas de bascule catalogue)", () => {
  const EMPTY_SEARCH = [
    '❌ *Aucun résultat* pour "attack des titans" sur ce catalogue.\n\n✍️ *Vérifie l\'orthographe* — sépare bien les mots du titre.\n\n💡 *Le catalogue complet est plus large :* `.a va <titre>`'
  ];

  it("l'échec de recherche déclenche le rattrapage IA (titre international), pas l'offre « autre catalogue »", async () => {
    mAI.mockResolvedValueOnce('{"action":"execute","command":"anime","args":"attack des titans s2 e5 480p"}');
    // Rattrapage : l'IA propose le titre international.
    mAI.mockResolvedValueOnce('{"say":"Le titre français n\'est pas dans le catalogue — je réessaie avec le titre international.","offer":{"command":"anime","args":"attack on titan s2 e5 480p"}}');
    const exec = mkExec({
      hadError: true,
      vfFallbackHint: true, // l'ancien message déclenchait ce hint à tort
      lastText: EMPTY_SEARCH[0],
      texts: EMPTY_SEARCH,
    });
    const ctx = mk("telecharge attack des titans saison 2 episode 5 en 480p");
    await run(ctx, exec);

    expect(exec).toHaveBeenCalledTimes(1);
    expect(mAI).toHaveBeenCalledTimes(2); // décision + rattrapage
    // Le prompt de rattrapage connaît la règle du titre international.
    expect(mAI.mock.calls[1][1]).toContain("INTERNATIONAL");
    // PAS d'offre de bascule de catalogue…
    expect(texts(ctx.sent).some((t) => /autre catalogue/i.test(t))).toBe(false);
    // …mais une offre confirmée avec le titre corrigé.
    expect(texts(ctx.sent).some((t) => t.includes("attack on titan s2 e5 480p"))).toBe(true);
    expect(texts(ctx.sent).some((t) => /OK/.test(t))).toBe(true);
  });

  it("garde anti-placeholder : l'offre example.com (doc) est rejetée, seul le message reste", async () => {
    mAI.mockResolvedValueOnce('{"action":"execute","command":"sweb","args":""}');
    // L'IA de rattrapage recopie l'exemple de la documentation — interdit.
    mAI.mockResolvedValueOnce('{"say":"Il manque l\'adresse — je peux capturer un site.","offer":{"command":"sweb","args":"https://example.com"}}');
    const exec = mkExec({
      hadError: true,
      lastText: "❌ *Il manque l'adresse du site.* Exemple : `.sweb https://github.com`",
      texts: ["❌ *Il manque l'adresse du site.*"],
    });
    const ctx = mk("fait une capture d'ecran de wikipedia");
    await run(ctx, exec);

    expect(mAI).toHaveBeenCalledTimes(2);
    // L'explication passe…
    expect(texts(ctx.sent).some((t) => t.includes("adresse"))).toBe(true);
    // …mais AUCUNE confirmation avec le placeholder de la doc.
    expect(texts(ctx.sent).some((t) => /OK pour lancer/.test(t))).toBe(false);
    expect(texts(ctx.sent).some((t) => t.includes("example.com"))).toBe(false);
  });
});

describe("8.93 — quotas et plafonds", () => {
  it("quota IA dépassé → message, aucun appel IA", async () => {
    mQuota.mockReturnValue({ allowed: false, error: "Limite IA quotidienne atteinte (40)." } as any);
    const ctx = mk("les annales de bio");
    const exec = mkExec();
    const handled = await run(ctx, exec);
    expect(handled).toBe(true);
    expect(mAI).not.toHaveBeenCalled();
    expect(texts(ctx.sent)[0]).toContain("Limite IA");
  });

  it("plafond agent (10/h) dépassé → message, pas d'exécution", async () => {
    for (let i = 0; i < 10; i++) recordAgentExecution(JID);
    mAI.mockResolvedValueOnce('{"action":"execute","command":"gce","args":"a bio 2023 2"}');
    const ctx = mk("les annales de bio 2023");
    const exec = mkExec();
    await run(ctx, exec);
    expect(exec).not.toHaveBeenCalled();
    expect(texts(ctx.sent)[0]).toContain("beaucoup d'actions");
  });
});

describe("9.18x (P1) — « épisode suivant » déterministe (zéro token IA)", () => {
  const LAST = {
    title: "mushoku tensei",
    source: "va",
    language: "VF",
    seasonName: "Saison 1",
    quality: "480P",
    episodesSpec: "e5",
    lastEpisode: 5,
    ts: Date.now()
  };

  it("« l'épisode suivant » → commande construite localement, AUCUN appel IA", async () => {
    mLastChoice.mockReturnValue(LAST as any);
    const ctx = mk("l'épisode suivant");
    const exec = mkExec();
    await run(ctx, exec);
    expect(mAI).not.toHaveBeenCalled(); // zéro token
    expect(exec).toHaveBeenCalledWith("anime", ["va", "mushoku", "tensei", "s1", "e6", "480p"], "agent");
    expect(texts(ctx.sent).some((t: string) => t.includes("6"))).toBe(true);
  });

  it("historique batch (dernier e7) → épisode 8", async () => {
    mLastChoice.mockReturnValue({ ...LAST, lastEpisode: 7 } as any);
    const ctx = mk("donne moi le prochain épisode stp");
    const exec = mkExec();
    await run(ctx, exec);
    expect(mAI).not.toHaveBeenCalled();
    expect(exec).toHaveBeenCalledWith("anime", ["va", "mushoku", "tensei", "s1", "e8", "480p"], "agent");
  });

  it("titre mentionné dans le message → chemin IA normal (fail-open)", async () => {
    mLastChoice.mockReturnValue(LAST as any);
    mAI.mockResolvedValueOnce(JSON.stringify({ action: "reply", text: "ok ia" }));
    const ctx = mk("l'épisode suivant de one piece");
    await run(ctx, mkExec());
    expect(mAI).toHaveBeenCalled();
  });

  it("pas d'historique → chemin IA normal", async () => {
    mAI.mockResolvedValueOnce(JSON.stringify({ action: "reply", text: "ok ia" }));
    const ctx = mk("l'épisode suivant");
    await run(ctx, mkExec());
    expect(mAI).toHaveBeenCalled();
  });
});

describe("9.18aa (P2) — préférences déclarées (déterministe, zéro token)", () => {
  it("« à partir de maintenant toujours en 720p » → enregistré et confirmé SANS appel IA", async () => {
    const ctx = mk("à partir de maintenant toujours en 720p");
    await run(ctx, mkExec());
    expect(mAI).not.toHaveBeenCalled();
    expect(mPrefSet).toHaveBeenCalledWith(ctx.info.senderJid, "720p");
    expect(texts(ctx.sent).some((t: string) => t.includes("C'est noté") && t.includes("720p"))).toBe(true);
  });

  it("« annule ma préférence » → retirée (message honnête)", async () => {
    mPref.mockReturnValue({ quality: "720p", ts: Date.now() } as any);
    const ctx = mk("annule ma préférence");
    await run(ctx, mkExec());
    expect(mAI).not.toHaveBeenCalled();
    expect(mPrefClear).toHaveBeenCalledWith(ctx.info.senderJid);
    expect(texts(ctx.sent).some((t: string) => t.includes("retirée"))).toBe(true);
  });

  it("préférence 720p → ajoutée aux args anime sans qualité + mention honnête", async () => {
    mPref.mockReturnValue({ quality: "720p", ts: Date.now() } as any);
    mAI.mockResolvedValueOnce(
      JSON.stringify({ action: "execute", command: "anime", args: "va mushoku tensei s1 e5", say: "C'est parti !" })
    );
    const ctx = mk("télécharge mushoku tensei s1 e5");
    const exec = mkExec({ texts: ["Lien envoyé"] });
    await run(ctx, exec);
    expect(exec).toHaveBeenCalledWith("anime", ["va", "mushoku", "tensei", "s1", "e5", "720p"], "agent");
    expect(texts(ctx.sent).some((t: string) => t.includes("720p") && t.includes("ta préférence"))).toBe(true);
  });

  it("demande avec qualité explicite → préférence ignorée (1080p conservé)", async () => {
    mPref.mockReturnValue({ quality: "720p", ts: Date.now() } as any);
    mAI.mockResolvedValueOnce(
      JSON.stringify({ action: "execute", command: "anime", args: "va mushoku tensei s1 e5 1080p", say: "C'est parti !" })
    );
    const ctx = mk("mushoku tensei s1 e5 en 1080p");
    const exec = mkExec();
    await run(ctx, exec);
    expect(exec).toHaveBeenCalledWith("anime", ["va", "mushoku", "tensei", "s1", "e5", "1080p"], "agent");
  });

  it("demande normale sans rapport → aucune déclaration déclenchée", async () => {
    mAI.mockResolvedValueOnce(JSON.stringify({ action: "reply", text: "ok" }));
    const ctx = mk("salut ça va ?");
    await run(ctx, mkExec());
    expect(mPrefSet).not.toHaveBeenCalled();
    expect(mPrefClear).not.toHaveBeenCalled();
  });
});

describe("9.18aa (P4) — rattrapage élargi aux recherches (musique, ytv…)", () => {
  it("échec .song « Aucun résultat » → rattrapage avec guidance musique + offre derrière OK", async () => {
    mAI
      .mockResolvedValueOnce(
        JSON.stringify({ action: "execute", command: "song", args: "la vie en rose dalida", say: "Je cherche !" })
      )
      .mockResolvedValueOnce(
        JSON.stringify({
          say: "Je n'ai pas trouvé cette chanson — je réessaie avec le titre original.",
          offer: { command: "song", args: "La Vie en rose Dalida" }
        })
      );
    const ctx = mk("télécharge la chanson la vie en rose de dalida");
    const exec = mkExec({ hadError: true, lastText: '❌ Aucun résultat pour *"la vie en rose dalida"*', texts: ['❌ Aucun résultat pour *"la vie en rose dalida"*'] });
    await run(ctx, exec);
    // 2 appels IA : décision initiale + rattrapage
    expect(mAI).toHaveBeenCalledTimes(2);
    const recoverySystem = mAI.mock.calls[1][1] as string;
    expect(recoverySystem).toContain("musique");
    expect(recoverySystem).toContain("titre corrigé");
    expect(recoverySystem).toContain("artiste");
    // l'offre est proposée derrière un OK explicite (fail-closed)
    expect(texts(ctx.sent).some((t: string) => t.includes("OK") && t.includes("song"))).toBe(true);
  });
});

describe("9.18cc (P8) — demandes doubles liées (enchaînement borné)", () => {
  it("« l'épisode 1 ET la chanson » → deux exécutions enchaînées, un seul message", async () => {
    mAI
      .mockResolvedValueOnce(
        JSON.stringify({ action: "execute", command: "anime", args: "va mushoku tensei s1 e1", say: "C'est parti !" })
      )
      .mockResolvedValueOnce(
        JSON.stringify({ action: "execute", command: "song", args: "générique mushoku tensei", say: "Et la chanson !" })
      );
    const ctx = mk("télécharge l'épisode 1 de mushoku tensei et la chanson du générique");
    const exec = mkExec({ texts: ["✅ Lien envoyé"] });
    await run(ctx, exec);
    expect(mAI).toHaveBeenCalledTimes(2); // décision initiale + relance P8
    const chainSystem = mAI.mock.calls[1][1] as string;
    expect(chainSystem).toContain("demande double");
    expect(exec).toHaveBeenCalledWith("anime", ["va", "mushoku", "tensei", "s1", "e1"], "agent");
    expect(exec).toHaveBeenCalledWith("song", ["générique", "mushoku", "tensei"], "agent");
  });

  it("relance P8 → reply « tout est fait » : une seule exécution, réponse courte", async () => {
    mAI
      .mockResolvedValueOnce(
        JSON.stringify({ action: "execute", command: "anime", args: "va x s1 e1", say: "C'est parti !" })
      )
      .mockResolvedValueOnce(JSON.stringify({ action: "reply", text: "Tout est livré !" }));
    const ctx = mk("télécharge l'épisode 1 de x et la chanson du générique");
    const exec = mkExec({ texts: ["✅ Lien envoyé"] });
    await run(ctx, exec);
    expect(exec).toHaveBeenCalledTimes(1);
    expect(texts(ctx.sent).some((t: string) => t.includes("Tout est livré"))).toBe(true);
  });

  it("demande simple → AUCUN tour de relance (éco tokens)", async () => {
    mAI.mockResolvedValueOnce(
      JSON.stringify({ action: "execute", command: "anime", args: "va mushoku s1 e5", say: "C'est parti !" })
    );
    const ctx = mk("télécharge mushoku tensei s1 e5");
    const exec = mkExec({ texts: ["✅ Lien envoyé"] });
    await run(ctx, exec);
    expect(mAI).toHaveBeenCalledTimes(1);
    expect(exec).toHaveBeenCalledTimes(1);
  });
});

describe("audit 9.18 (P8) — refus RoleGuard = fin du pilotage", () => {
  it("première commande refusée → AUCUN tour de chaîne pour la deuxième intention", async () => {
    mAI.mockResolvedValueOnce(
      JSON.stringify({ action: "execute", command: "song", args: "générique mushoku", say: "Je cherche !" })
    );
    const ctx = mk("télécharge la chanson du générique et l'épisode 1 de mushoku tensei");
    const exec = mkExec({ denied: true, texts: ["⛔ Commande réservée au owner."] });
    await run(ctx, exec);
    expect(exec).toHaveBeenCalledTimes(1); // la commande a bien été lancée (refus RoleGuard simulé)
    expect(mAI).toHaveBeenCalledTimes(1); // décision initiale seulement, pas de chaîne
  });
});

describe("9.18gg — owner illimité : budget d'exécutions de l'agent contourné", () => {
  it("owner à bloc (10/10 exécutions dans l'heure) → exécute quand même", async () => {
    for (let i = 0; i < 10; i++) recordAgentExecution(JID);
    mAI.mockResolvedValueOnce(
      JSON.stringify({ action: "execute", command: "song", args: "x", say: "C'est parti !" })
    );
    const ctx = mk("télécharge la chanson x");
    ctx.info.isOwner = true;
    const exec = mkExec({ texts: ["✅ Lien envoyé"] });
    await run(ctx, exec);
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it("non-owner à bloc → bloqué, message honnête, aucune exécution", async () => {
    for (let i = 0; i < 10; i++) recordAgentExecution(JID);
    mAI.mockResolvedValueOnce(
      JSON.stringify({ action: "execute", command: "song", args: "x", say: "C'est parti !" })
    );
    const ctx = mk("télécharge la chanson x");
    const exec = mkExec();
    await run(ctx, exec);
    expect(exec).not.toHaveBeenCalled();
    expect(texts(ctx.sent).some((t: string) => t.includes("beaucoup d'actions"))).toBe(true);
  });
});

describe("9.18ii (P6b) — mode vocal : réponses conversationnelles en voix", () => {
  it("mode ON → une réponse reply arrive en NOTE VOCALE (ptt), pas en texte", async () => {
    mVoiceMode.mockReturnValue(true);
    mAI.mockResolvedValueOnce(JSON.stringify({ action: "reply", text: "Salut ! Je vais très bien, et toi ?" }));
    const ctx = mk("salut ça va ?");
    await run(ctx, mkExec());
    expect(mSynth).toHaveBeenCalledWith("Salut ! Je vais très bien, et toi ?", { sender: JID });
    const payloads = ctx.sent;
    const audio = payloads.find((p: any) => p.audio);
    expect(audio).toBeTruthy();
    expect(audio.ptt).toBe(true);
    expect(audio.mimetype).toContain("audio/ogg");
    expect(payloads.some((p: any) => p.text)).toBe(false); // pas de doublon texte
  });

  it("mode OFF (défaut) → réponse en texte, aucune synthèse", async () => {
    mAI.mockResolvedValueOnce(JSON.stringify({ action: "reply", text: "Salut !" }));
    const ctx = mk("salut");
    await run(ctx, mkExec());
    expect(mSynth).not.toHaveBeenCalled();
    expect(ctx.sent.some((p: any) => p.text === "Salut !")).toBe(true);
  });

  it("mode ON mais TTS en échec → REPLI TEXTE intégral (jamais de silence)", async () => {
    mVoiceMode.mockReturnValue(true);
    mSynth.mockRejectedValueOnce(new Error("service vocal indisponible"));
    mAI.mockResolvedValueOnce(JSON.stringify({ action: "reply", text: "Réponse importante." }));
    const ctx = mk("salut");
    await run(ctx, mkExec());
    expect(ctx.sent.some((p: any) => p.text === "Réponse importante.")).toBe(true);
  });

  it("mode ON + réponse longue (> 500 chars) → texte", async () => {
    mVoiceMode.mockReturnValue(true);
    const long = "C'est une très longue réponse. ".repeat(25); // ~825 chars
    mAI.mockResolvedValueOnce(JSON.stringify({ action: "reply", text: long }));
    const ctx = mk("raconte-moi une histoire");
    await run(ctx, mkExec());
    expect(mSynth).not.toHaveBeenCalled();
    // parseAgentDecision trim() le texte : comparer à la version trimée.
    expect(ctx.sent.some((p: any) => p.text === long.trim())).toBe(true);
  });

  it("mode ON + réponse avec URL → texte (un lien ne s'écoute pas)", async () => {
    mVoiceMode.mockReturnValue(true);
    mAI.mockResolvedValueOnce(JSON.stringify({ action: "reply", text: "Voici : https://exemple.com/page" }));
    const ctx = mk("donne-moi le lien");
    await run(ctx, mkExec());
    expect(mSynth).not.toHaveBeenCalled();
  });

  it("mode ON : les gardes système restent en TEXTE (quota IA atteint)", async () => {
    mVoiceMode.mockReturnValue(true);
    mQuota.mockReturnValue({ allowed: false, error: "Limite atteinte" } as any);
    const ctx = mk("salut");
    await run(ctx, mkExec());
    expect(mSynth).not.toHaveBeenCalled();
    expect(ctx.sent.some((p: any) => typeof p.text === "string" && p.text.includes("Limite"))).toBe(true);
  });
});

describe("9.18jj (B) — la voix appelle la voix (note vocale entrante)", () => {
  it("note vocale + mode vocal OFF → réponse QUAND MÊME en voix", async () => {
    mVoiceMode.mockReturnValue(false); // .off ou jamais activé
    mAI.mockResolvedValueOnce(JSON.stringify({ action: "reply", text: "Salut ! Bien reçu, je te réponds en voix." }));
    const ctx = mk("salut ça va ?");
    (ctx.info as any).voiceNote = true; // message transcrit d'une note vocale
    await run(ctx, mkExec());
    expect(mSynth).toHaveBeenCalledTimes(1);
    const audio = ctx.sent.find((p: any) => p.audio);
    expect(audio).toBeTruthy();
    expect(audio.ptt).toBe(true);
  });

  it("note vocale mais réponse avec URL → texte (un lien ne s'écoute pas)", async () => {
    mVoiceMode.mockReturnValue(true);
    mAI.mockResolvedValueOnce(JSON.stringify({ action: "reply", text: "Voici : https://exemple.com/a" }));
    const ctx = mk("donne-moi le lien");
    (ctx.info as any).voiceNote = true;
    await run(ctx, mkExec());
    expect(mSynth).not.toHaveBeenCalled();
    expect(ctx.sent.some((p: any) => p.text === "Voici : https://exemple.com/a")).toBe(true);
  });

  it("message TAPÉ (pas vocal) + mode OFF → texte, aucune synthèse (comportement inchangé)", async () => {
    mVoiceMode.mockReturnValue(false);
    mAI.mockResolvedValueOnce(JSON.stringify({ action: "reply", text: "Salut !" }));
    const ctx = mk("salut");
    await run(ctx, mkExec());
    expect(mSynth).not.toHaveBeenCalled();
  });
});

describe("9.18bbbb — filet « commande écrite au lieu d'exécutée » (terrain 25/10 : .search / 31/10 : .img)", () => {
  it("une décision reply/ask dont le texte est une ligne de commande devient execute (validation aval inchangée)", () => {
    const src = fs.readFileSync("src/bot/services/agentRunner.ts", "utf-8");
    expect(src).toContain("extractCommandLineLeak(decision.text, info.prefix)");
    expect(src).toContain('decision = { action: "execute", command: cmdLeak.command, args: cmdLeak.args }');
  });

  it("le chemin dégradé exécute les commandes LÉGÈRES fuées en prose, invita honnête sinon", () => {
    const src = fs.readFileSync("src/bot/services/agentRunner.ts", "utf-8");
    expect(src).toContain("extractCommandLineLeak(raw, info.prefix)");
    expect(src).toContain("isHeavyAgentCommand(lightCmd,");
    expect(src).toContain("je l'exécuterai proprement");
  });
});

describe("9.18eeee — améliorations agent (A1 retry, A3 resend, A4 préfixe stable)", () => {
  it("A1 : réponse hors contrat → UNE relance guidée qui répare (2 appels IA, pas de dégradé)", async () => {
    mAI
      .mockResolvedValueOnce("désolé je ne comprends pas ce que tu veux") // hors contrat
      .mockResolvedValueOnce(JSON.stringify({ action: "reply", text: "Voilà !" })); // relance guidée
    const ctx = mk("mets-moi une musique");
    await run(ctx, mkExec());
    expect(mAI).toHaveBeenCalledTimes(2);
    expect(ctx.sent.some((p: any) => p.text === "Voilà !")).toBe(true);
  });

  it("A1 : deux échecs → chemin dégradé (comportement conservé, 3 appels bornés)", async () => {
    mAI
      .mockResolvedValueOnce("n'importe quoi")
      .mockResolvedValueOnce("toujours pas du json")
      .mockResolvedValueOnce("voici une réponse en prose"); // dégradé
    const ctx = mk("mets-moi une musique");
    await run(ctx, mkExec());
    expect(mAI).toHaveBeenCalledTimes(3); // 1 initial + 1 retry guidé + 1 dégradé, JAMAIS plus
  });

  it("A3 : « renvoie le lien » → dernière livraison rejouée, ZÉRO appel IA", async () => {
    __resetLastDeliveryForTests();
    recordLastDelivery(JID, "📥 Film livré\nhttps://dash.example/api/media/download/xyz");
    const ctx = mk("renvoie le lien stp");
    await run(ctx, mkExec());
    expect(mAI).not.toHaveBeenCalled();
    expect(ctx.sent.some((p: any) => String(p.text || "").includes("/api/media/download/xyz"))).toBe(true);
  });

  it("A3 : rien de récent → chemin IA normal (fail-open)", async () => {
    __resetLastDeliveryForTests();
    mAI.mockResolvedValueOnce(JSON.stringify({ action: "reply", text: "quel lien ?" }));
    const ctx = mk("renvoie le lien");
    await run(ctx, mkExec());
    expect(mAI).toHaveBeenCalledTimes(1);
  });

  it("A4 : préfixe stable — la fiche de commandes AVANT les blocs dynamiques (caching)", async () => {
    mAI.mockResolvedValueOnce(JSON.stringify({ action: "reply", text: "ok" }));
    const ctx = mk("salut");
    await run(ctx, mkExec());
    const sysPrompt = mAI.mock.calls[0][1] as string;
    // (persona et fiche sont mockées ici : PERSONA / KNOWLEDGE)
    expect(sysPrompt.indexOf("KNOWLEDGE")).toBeGreaterThanOrEqual(0);
    expect(sysPrompt.indexOf("KNOWLEDGE")).toBeLessThan(sysPrompt.indexOf("## Date"));
    // le chemin reste complet : les blocs dynamiques sont bien présents
    expect(sysPrompt).toContain("## Date");
  });

  it("A6 : câblage agtrace (registre + dry-run sans exécution)", async () => {
    const src = fs.readFileSync("src/bot/commands/agtrace.ts", "utf-8");
    expect(src).toContain("RIEN n'a été exécuté");
    expect(src).toContain("parseAgentDecision");
    expect(src).not.toContain("dispatchBotCommand"); // jamais d'exécution réelle
  });
});

describe("9.19a — écran PÉRIMÉ purgé (terrain 31/10 04:07 : « Shiboyugi » exécuté contre l'écran Ranma)", () => {
  it("la demande parle d'un autre anime que l'écran en attente → écran retiré du prompt ET purgé", async () => {
    // Reste de la recherche parasite « 1 » : un écran Ranma dort dans le chat.
    setLastObservation(JID, "anime", [
      "👉 Réponds avec : .a <numéro>",
      "1. Ranma 1/2 S3",
      "2. Kimetsu no Yaiba VOSTFR",
    ]);
    mAI.mockResolvedValueOnce('{"action":"execute","command":"anime","args":"shiboyugi"}');
    const exec = mkExec();
    const ctx = mk("shiboyugi s1 de ep 7-12 en 480");
    await run(ctx, exec);
    const systemPrompt = mAI.mock.calls[mAI.mock.calls.length - 1][1];
    expect(systemPrompt).not.toContain("Écran en attente dans ce chat");
    expect(getLastObservation(JID)).toBeNull(); // purgé : plus d'empoisonnement au tour suivant
    expect(exec).toHaveBeenCalledTimes(1);
    const call = exec.mock.calls[0] as unknown as [string, string[]];
    expect(call[1]).toEqual(["shiboyugi"]); // recherche propre, pas `.a 2` contre l'écran mort
  });
});

describe("9.19e — accusé de lecture : un message IA est marqué LU, pas les commandes", () => {
  it("tout message entrant dans l'agent est marqué lu — APRÈS une pause de lecture (jamais instantané)", async () => {
    mAI.mockResolvedValueOnce('{"action":"reply","text":"salut !"}');
    const exec = mkExec();
    const ctx = mk("salut, ça va ?");
    await run(ctx, exec);
    // pas encore : le bleu attend la pause de lecture (différée)
    expect(ctx.sock.readMessages).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(ctx.sock.readMessages).toHaveBeenCalledTimes(1));
    expect(ctx.sock.readMessages).toHaveBeenCalledWith([ctx.msg.key]); // CE message seulement
  });

  it("computeReadReceiptDelay : 500 ms + ~25 ms/caractère, plafonné 3,5 s, jitter ±20 %", () => {
    for (let i = 0; i < 60; i++) {
      const short = computeReadReceiptDelay(10); // 500 + 250 = 750 brut
      expect(short).toBeGreaterThanOrEqual(600);
      expect(short).toBeLessThanOrEqual(900);
      const long = computeReadReceiptDelay(5000); // plafonné 3500 brut
      expect(long).toBeGreaterThanOrEqual(2800);
      expect(long).toBeLessThanOrEqual(4200);
    }
  });

  it("marquage best-effort : un socket sans readMessages ne casse rien", async () => {
    mAI.mockResolvedValueOnce('{"action":"reply","text":"ok"}');
    const exec = mkExec();
    const ctx = mk("hey");
    delete (ctx.sock as any).readMessages;
    await run(ctx, exec); // ne doit pas jeter
    expect(texts(ctx.sent).some((t) => String(t).includes("ok"))).toBe(true);
  });
});

describe("9.19g — chaînage déterministe : la recherche TROUVE la vidéo, l'agent la télécharge", () => {
  const SEARCH_OUT = [
    "🔍 *Recherche — natori latest music video*",
    "1. *Nostalgia*",
    "   https://www.youtube.com/watch?v=uLfiVjjNVEI",
    "_Via Tavily — la requête leur est transmise._"
  ];

  it("« télécharge la vidéo de X » → .search puis .ytv <url> automatiquement (terrain 01/11)", async () => {
    mAI.mockResolvedValueOnce('{"action":"execute","command":"search","args":"natori latest music video"}');
    const exec = vi.fn()
      .mockResolvedValueOnce({ ok: true, denied: false, hadError: false, lastText: "", vfFallbackHint: false, texts: SEARCH_OUT })
      .mockResolvedValue({ ok: true, denied: false, hadError: false, lastText: "", vfFallbackHint: false, texts: ["🎬 Vidéo envoyée"] });
    const ctx = mk("télécharge la dernière vidéo de natori stp");
    await run(ctx, exec);
    expect(exec).toHaveBeenCalledTimes(2); // avant 9.19g : 1, puis le tour s'arrêtait net
    expect(exec.mock.calls[0][0]).toBe("search");
    const second = exec.mock.calls[1] as unknown as [string, string[]];
    expect(second[0]).toBe("ytvideo");
    expect(second[1]).toEqual(["https://www.youtube.com/watch?v=uLfiVjjNVEI"]);
  });

  it("question d'info (« c'est quoi le clip X ? ») → recherche livrée, PAS de téléchargement auto", async () => {
    mAI.mockResolvedValueOnce('{"action":"execute","command":"search","args":"clip natori"}');
    const exec = vi.fn().mockResolvedValue({ ok: true, denied: false, hadError: false, lastText: "", vfFallbackHint: false, texts: SEARCH_OUT });
    const ctx = mk("c'est quoi le clip de natori ?");
    await run(ctx, exec);
    expect(exec).toHaveBeenCalledTimes(1);
  });
});
