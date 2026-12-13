<div align="center">

<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/logo-horizontal-on-dark.svg">
    <img src="docs/brand/logo-horizontal-on-light.svg" alt="Nebula" width="460">
  </picture>
</h1>

**WhatsApp Media &amp; AI Command Center** — anime VF downloader, an autonomous AI agent that runs the bot for you, YouTube/TikTok/Instagram, temporary share links, multi-bot and a full web control panel. One container, one command.

[![CI](https://github.com/JCVERSA/p/actions/workflows/ci.yml/badge.svg?style=for-the-badge)](https://github.com/JCVERSA/p/actions/workflows/ci.yml)
[![Tests](https://img.shields.io/badge/tests-1123%20%E2%9C%85-brightgreen?style=for-the-badge&logo=vitest)](#-tests)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?style=for-the-badge&logo=typescript&logoColor=white)](./tsconfig.json)
[![Node](https://img.shields.io/badge/Node.js-%E2%89%A522-339933?style=for-the-badge&logo=node.js&logoColor=white)](https://nodejs.org)
[![WhatsApp](https://img.shields.io/badge/WhatsApp-Baileys%20multi--device-25D366?style=for-the-badge&logo=whatsapp&logoColor=white)](https://github.com/WhiskeySockets/Baileys)
[![ffmpeg](https://img.shields.io/badge/ffmpeg-HLS%20%2B%20remux-007EC7?style=for-the-badge&logo=ffmpeg&logoColor=white)](https://ffmpeg.org)
[![Panel](https://img.shields.io/badge/panel-React%20%2B%20Express-61DAFB?style=for-the-badge&logo=react&logoColor=black)](./app.ts)
[![Version](https://img.shields.io/badge/version-1.1.0-8b5cf6?style=for-the-badge)](./package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-green?style=for-the-badge)](./LICENSE)

[What you get](#-what-you-get) · [Quick start](#-quick-start) · [Commands](#-commands) · [AI agent](#-the-ai-agent) · [Anime engine](#-anime-engine) · [Architecture](#%EF%B8%8F-architecture) · [Env](#-environment-variables) · [Docs](#-documentation)

</div>

---

## ✨ What you get

- **Ask twice, download once.** A 24-hour reuse cache (9.15) keyed by the exact media identity — anime/season/episode/language/resolution, or YouTube video/quality/audio-track/subtitles — serves any repeat request (even from another user) with an instant link on the already-downloaded file: zero re-download, zero bandwidth, zero extra disk (hard links). LRU-evicted under its own 1 GiB cap, never deletes a file a live link is serving, and `.up` private uploads are excluded by design.
- **Anime in French, zero babysitting.** VF by default (quick *and* interactive flows) from `voir-anime.to` with a VOSTFR fallback catalog, honest « VF non disponible » when a title has no dub, seasons batch-downloaded as one offline HTML page of direct links, new-episode watchers that DM you the ready-made command, and screenshot identification via trace.moe.
- **An agent that actually runs the bot.** Write naturally — in DMs, or in groups with an @mention or a reply to the bot — and the AI agent translates it into the exact registered command and executes it at *your* rights, with fail-closed confirmations for heavy actions, a 3-decision bounded loop that drives interactive screens to completion, and a 10-minute observation memory so « le 2e » just works. General group chatter never triggers an AI turn.
- **Talk to it.** Send a voice note in DM (or @mention the bot in a group) — it's transcribed (NVIDIA NIM Whisper, same key as the AI fallback) and handled exactly like text: « télécharge l'épisode 5 de jjk » spoken becomes the ready link. 10 transcriptions/hour/user, honest failure messages, nothing stored.
- **Every downloader a WhatsApp group needs.** YouTube videos (French audio track by default on dubbed videos, auto subtitles, playlists up to 25 delivered as one page), TikTok without watermark, Instagram posts (up to 20 media), Cameroon GCE past papers as PDFs — and `.up` turns any file into a temporary share link.
- **Honest delivery, honest labels.** Real resolutions and sizes (a fat 403 MB « 480P » is auto-downgraded), files slimmed at the *same* resolution when heavy, per-episode failures reported, links with sliding TTL — never a lie in a caption.
- **Fleet-ready.** Up to 8 WhatsApp bots in one deployment (per-bot process, session and persona), each linked by QR **or** 8-digit pairing code with auto-reconnect and bad-session recovery, a web control panel with live simulator, secrets manager, env editor, log tail and one-click updates, plus a daily owner digest.
- **Runs on one small VPS.** Container-first (1 GB): sequential batches, disk-streamed segments, streaming ZIP writer, capped heap, cross-bot disk guards. `./manage.sh doctor` should end with *RIEN DE BLOQUANT*.

## 📸 What it looks like

Real bot output (VF by default, one high-speed link per episode, honest size labels):

```text
.a sparks of tomorrow s1 1-12 r1

📦 Nebula Novabox - Batch Media Preparation 🚀
🎬 Anime: Sparks of Tomorrow
🗣️ Language: VF          ← French dub by default (VOSTFR on request)
⚙️ Resolution: 480P
📦 Episodes to Process: 9

🚀 NEBULA NOVABOX - BATCH DOWNLOAD COMPLETED 🚀
📦 Ready Episodes: 9/9          ⏳ Links Validity: 2 Hours
📥 Direct Episode Links:
• 🎬 Episode 1: [88.93 MB]   🔗 https://your-domain/api/media/download/<token>
• 🎬 Episode 2: [89.84 MB]   🔗 …
```

The interactive flow defaults to VF too — and never lies about the language actually delivered:

```text
🎬 Novabox - Select Season 🎬
• Anime: Tomb Raider King
• Language: 🇫🇷 VF (Default)
💡 (Pour passer en VOSTFR, tape `.a vostfr`)
```

And the agent drives the whole thing from one natural-language message:

```text
You: télécharge mushoku tensei saison 3 épisode 12 en 480p
Bot: 🎬 Lien prêt — Épisode 12 [92.4 MB] 🔗 https://…
```

## 🚀 Quick Start

### On a VPS (recommended — one line)

```bash
curl -fsSL "https://raw.githubusercontent.com/JCVERSA/nebula-p/main/scripts/install.sh" | sh
```

This installs dependencies (git, Node ≥ 22, ffmpeg), clones the repo, builds it,
creates the `nebula` command available everywhere and offers the `.env` wizard.
Then:

```bash
nebula env        # APP_URL, PANEL_TOKEN, GEMINI_API_KEY… (if not done yet)
nebula start      # start + wait for the panel
```

The installer is idempotent — running it again just updates the installation.
Manual equivalent: `git clone -b main https://github.com/JCVERSA/nebula-p /root/p && cd /root/p && ./manage.sh setup`.

Then put it behind HTTPS with a Cloudflare Tunnel and set `APP_URL` —
see **[docs/MIGRATION_NOUVEAU_VPS.md](docs/MIGRATION_NOUVEAU_VPS.md)** (French, step-by-step).

Tip: `alias nebula='bash /root/p/manage.sh'` — then everything is `nebula <command>`.

### Local development

```bash
npm install
npm run dev        # panel at http://localhost:3000
```

Requirements: **Node.js ≥ 22** and `ffmpeg` on PATH for media.

### Day-to-day operations

| Command | What it does |
|---|---|
| `./manage.sh start / stop / restart` | Lifecycle; start waits for the panel and tails the log on failure |
| `./manage.sh update` | `git pull --ff-only` → `npm install` (only if deps changed) → build → restart |
| `./manage.sh status` | Process RAM vs cgroup cap, panel + public URL probes, temp usage, disk |
| `./manage.sh logs [filter]` | Live log tail, optionally filtered (e.g. `logs NOVABOX`) |
| `./manage.sh env` | Interactive `.env` wizard — 37 documented keys, secrets masked |
| `./manage.sh doctor` | Full diagnostic: node/ffmpeg/.env/RAM/disk/network, exit 1 on blockers |
| `./manage.sh clean` | Purges orphan staging (>1h) and expired temp files (>3h) |
| `./manage.sh pair [bot] <phone>` | Links a WhatsApp number with an 8-digit pairing code (no QR needed) |
| `./manage.sh bots` | Multi-bots overview: per-bot process + WhatsApp state (8.75) |
| `./manage.sh bot <id> <start/stop/restart/status>` | Controls one bot's engine process |

## 🎬 nv — private Telegram anime bot (same repo, separate project)

[`nv/`](nv/) is a standalone project living in this repo: a **private** Telegram
bot that downloads anime for one owner only (`NV_OWNER_ID`), buttons-only, same
download pipeline as the WhatsApp bot (same sources, same ffmpeg remux).

Same install story as the WhatsApp bot — one line on the VPS:

```bash
curl -fsSL "https://raw.githubusercontent.com/JCVERSA/nebula-p/main/scripts/install-nv.sh" | sh
```

Installs the `nv` command (deps shared with an existing Nebula install — zero
reinstall), then:

```bash
nv env            # NV_TELEGRAM_TOKEN, NV_OWNER_ID… (interactive wizard)
nv start          # supervisor + bot ; dashboard on :3002
```

Full reference: **[nv/README.md](nv/README.md)** (French).

## 🧩 Commands

Curated by owner decision (8.59) — the inventory is **locked by a registry test**; the legacy corpus, its CJS bridge, the media toolkit, moderation suite and coin system were removed.

| Command | What it does |
|---|---|
| `.a <titre> [épisodes] [r1-r4] [vf\|vostfr]` | Anime downloader — VF by default, batch ranges, batch pages, `.a watch` new-episode watcher, `.a as` full catalog |
| `.ytv <nom ou lien> [360-1080] [vo] [playlist]` | YouTube video — French audio track by default, auto subtitles, playlists up to 25 |
| `.ytm` / `.yts` | YouTube audio (AAC) / search links |
| `.tiktok` / `.instagram` | No-watermark TikTok / up to 20 media per Instagram post |
| `.up` (alias `.upload .tr .lu .opload .opl .upl`) | Any file (attached or quoted) → temporary share link |
| `.w` | Episode watch management |
| `.search [-d/-w/-m/-y]` / `.fetch <url>` / `.wiki` | Web results (keyless DDG, optional Tavily) / read a page as clean text / French Wikipedia — zero AI tokens |
| `.ai` / `.image` | AI chat — defined persona (overridable via `NEBULA_AI_PERSONALITY`), per-conversation memory (`.ai forget`), audio transcription, TTS voice conversations; NVIDIA NIM fallback keeps it alive through Gemini outages — / image generation |
| `.agent` / `.ag` | The AI agent on demand (in DMs it's automatic — see below) |
| `.define` / `.gce` (`.g`) / `.qr` / `.base64` / `.sweb` / `.getpp` / `.whois` / `.trace` | Dictionary · Cameroon GCE past papers as PDFs (O/L, A/L, mocks) · QR codes · base64 · website screenshot · profile pics · WhatsApp user info · identify an anime from a screenshot |
| `.ping` / `.menu` / `.help` | Liveness · command menu |
| `.purge` / `.p` *(owner)* | Immediate disk purge sparing in-flight batches |
| *(panel-created)* | Sandboxed commands created from the web panel — `vm` with no fs/process/network, no restart |

## 🤖 The AI agent

The agent (9.1–9.12) is the bot's nervous system: it knows **every registered command** (auto-synced with the registry, panel commands included, under a CI-enforced context budget) and turns natural language into the exact command, executed **at the requesting user's own rights** — RoleGuard unchanged.

- **Where it listens:** any non-prefix message in DMs; in groups, only messages that address the bot (an @mention or a reply to a bot message) — general chatter never costs a token.
- **The bounded loop:** max 3 AI decisions per message; the agent *observes* what commands reply (selection lists, season/quality pickers) for 10 minutes and drives them to completion; a bare « 1 »/« 2 » answer to a pending `.ytv` screen is routed straight to the command **without an AI turn**; per-user pending choices (no cross-consumption in groups).
- **Safety model** (documented in [SAFETY.md](SAFETY.md)): zero-trust validation, denylist, argument guardrail, **fail-closed confirmations** for heavy actions (batch downloads, playlists), separate agent budget (10/h), anti-loop signature guard, full audit trail, per-turn metrics on the panel's « AI Agent » card + a daily owner digest. Replay harness: `npm run agent-replay`.
- **Context awareness:** media hints (joint or quoted media), quoted message text (links, titles), voice notes (transcribed then handled like text — 9.13), anime history when the message is about anime, honest failures with command suggestions (« voulais-tu dire `.menu` ? »). Repetitive command output (progress lines) is compacted before entering the agent's context — token-lean by design.

<details>
<summary><strong>Engineering log — release notes 8.x–9.x (every fix, root cause first)</strong></summary>

- **The preemptive question (9.18l)** — third field report of the night (01:42) validated the film fix end-to-end AND the 24h download cache (instant delivery of a 680 MB file, zero re-download — first real-world confirmation of 9.15), and exposed one last agent quirk: asked « Peux-tu télécharger garden of words ? », the agent replied « Quel numéro d'anime choisir ? » BEFORE ever searching — asking the user for a choice no screen had shown yet. The initial decision rules now state that a download request with a title is executable as-is (the command itself displays the selection list) and forbid asking up front for an entry number, episode or season.
- **The invisible ffmpeg error + chatty agent (9.18k)** — second field report of the night validated the 9.18j fixes (film detected and delivered, zero ghost replies after the update) and exposed two new issues. (1) SLIM's ffmpeg failures printed the SAME « frame=3, time=0.64s » signature on two different files — not a coincidence: runFfmpegKit STOPPED accumulating stderr at 8000 chars, freezing the buffer on the banner + first progress lines while discarding the end, exactly where ffmpeg prints its fatal error. The stderr capture is now a SLIDING WINDOW (keeps the last 4 KB) and the real error will finally be visible; the SLIM invocation also gains the classic hardening for consolidated-TS inputs (genpts, aresample async, avoid_negative_ts) — the likely culprit being the non-monotonic DTS abort. (2) The agent's follow-up turn asked redundant questions (« Quel numéro d'anime choisir ? » twice while the selection screen was already displayed): the decision prompt now forbids re-asking anything the observed screen already shows. Also noted: one transient WhatsApp 408 reconnect right after a 680 MB delivery — auto-healed in 6 s, no action needed.
- **Field report 13/10 — the bot that talked to itself (9.18j)** — transcript analysis of a live session: two real bugs. (1) Every caption-less media (sticker, image) in DM triggered a FULL AI turn with an EMPTY prompt — Gemini answered the void with unsolicited greetings (« Je suis NOVA… », « Je suis à ton écoute ! »), burned AI quota and filled the logs with NIM « Textless prompt » errors; the DM AI gate now requires non-empty text (voice notes keep their ASR path, stickers get silence). (2) Films were a dead end: a voiranime film has NO numbered episode (entries carry n=0 « Film »/« OAV »), so the `e.n > 0` filter emptied the list and killed the session — the user circled between selection and season forever (The Garden of Words); a season with no numbers now falls back to its film entries as the selectable list, with a dedicated « 🎞️ Film détecté » message, mixed seasons unchanged (no index shift). The privacy scanner (8.42) caught the first draft embedding a private source name in a user-facing string — labels are now computed outside the literal.
- **NOVA — the Android control app is born (9.18h)** — owner built the entire visual identity in [JCVERSA/thisui](https://github.com/JCVERSA/thisui) (AI Studio export: Kotlin + Jetpack Compose + Material 3, SwiftSlate animation suite — squircle, magnetic dock, multi-phase spinners); it was transplanted into `android/` of this mono-repo (write access is p-only) and rewired from the VPN mock to the REAL panel API: `Authorization: Bearer <PANEL_TOKEN>` on every `/api/*` route, 5-second polling (`bot/status`, `system/info`, measured latency), engine start/stop per bot, WhatsApp pairing QR when offline, honest telemetry (panel uptime, measured latency + jitter, commands, users, commit). v1 tabs: Home / Bots / Settings (connection + system actions with real warnings). Every push touching `android/` builds the APK in CI (workflow **Android (Nova)**, artifact `nova-debug-apk`, cached debug keystore so APKs upgrade-install). Roadmap in `android/README.md`: users manager, announcements, live logs, FCM push, encrypted token storage.
- **The agent gets a name: NOVA (9.18g)** — owner decision, deliberately narrow scope: the project, bot, command and repo stay Nebula — only the AI assistant becomes a named character, **NOVA**. The persona prompt now gives it a distinct identity (« You are NOVA, the AI assistant inside the {{BOT}} WhatsApp bot »), an explicit name rule (asked for its name → NOVA, never the bot's name), and origin credits naming the project and the active AI partner (neutral since 9.18hhh — no personal names). User-facing surfaces follow: `.ai` replies are headed « 🌌 *NOVA* », conversation-memory transcripts label the assistant « NOVA: », and the dashboard's AI tab reads « NOVA Engine ». No identifier collision with Novabox (the video tool keeps its name); env vars, CLI and files untouched — zero deployment risk, the name lives entirely in the prompt layer and display strings.
- **The process that outlived its build (9.18f)** — field finale: the installer built the new bundle just fine… while the bot kept running the OLD code — a process survives the rebuild of its own binary (Linux keeps the deleted inode open), so « build without restart » leaves code, build marker AND checkout all agreeing, yet the running bot is stale. The update button would then honestly say « Déjà à jour » and skip the restart it never knew it needed. Fix, both sides: the panel now compares its own start time (process.uptime) against the bundle's mtime and exposes `processStale` — an amber « Processus antérieur au build » line in Système telling the owner to hit Redémarrer; and `cmd_update`'s early return runs the same check (panel start vs dist/server.cjs mtime, read from /proc, best-effort — any unreadable value means « not stale », never a false positive) and RESTARTS via exec instead of claiming nothing needs doing. The bash helper was functionally verified against five scenarios (older bundle, newer bundle, same-second tolerance, no process, no bundle). The update button now closes the loop on all three layers: code ≠ build, build ≠ marker, process ≠ bundle.
- **Third key-leak vector, closed (9.18e)** — the VPS bot log exposed a third libsignal dump the 9.0c filter didn't cover: « Removing old closed session: SessionEntry {…} » — full session objects with privKey/rootKey/chainKey buffers printed in clear text on every reconnect-driven session cleanup. The suppression now prefix-matches that message on console.log AND info AND warn (the exact method varies across libsignal versions), with or without the trailing colon — behavioral test extended to prove the keys never reach the log while legitimate messages pass on all three channels.
- **The error you couldn't see — build-failure self-repair (9.18d)** — the action log finally cracked the whole saga: the git pull had NEVER failed (two clean fast-forwards in the log) — the real failure was `npm run build` dying on the VPS with an ESM module-resolution stack. And the script's `tail -n 6` kept only the stack frames: the actual « Cannot find module » line was invisible, costing three rounds of blind diagnosis. Why it builds in CI but not on the VPS: node_modules there is broken while package-lock.json is unchanged, so the update skips `npm install` (« Aucune dépendance modifiée ») and the build fails on every click — the sandbox reproduced the exact same `ERR_MODULE_NOT_FOUND` + `ModuleJob._link` signature when its own node_modules vanished, and a plain `npm install` fully repaired it. Fix: build output widened to 30 lines (the error line is always visible now, install logs to 10), and on build failure the update runs a full NON-destructive `npm install` — deliberately without `--prefer-offline`, to force the registry past a suspect local cache — then retries the build once before relaunching the old build. Also killed a CI flake: the three UI test files now call `cleanup()` before tearing down jsdom, so React's scheduler can no longer fire after teardown (« window is not defined » unhandled error failing an otherwise green run).
- **The button that cried « up to date » — stale-build self-repair (9.18c)** — the field report that cracked the 9.18b mystery: VPS git tree CLEAN, HEAD already at the synced commit — yet the dashboard still ran the old UI. Root cause, in the code this time: `cmd_update` treats « pull brought nothing new » as « nothing to do » and returns WITHOUT rebuilding. So once any update dies between the pull and the build (failed build → old dist deliberately relaunched, which looks exactly like a successful restart), every later click no-ops forever — the repo is ahead of the build and the button can never catch up. Aggravating factor: the Système panel displayed the CHECKOUT's commit (runtime `git rev-parse`), not the running build's — a stale build showed as « à jour ». Fix, three parts: every successful build (update AND setup) now stamps its rev into `dist/.nebula-build-rev`; « Déjà à jour » only short-circuits when that marker matches HEAD — otherwise the update rebuilds from scratch, with a prudent `npm install` (node_modules' state is unknown after an interrupted run), making the button self-repairing for good; and the Système panel now shows a Build cell next to Commit with an amber warning when code ≠ build — the dashboard can no longer lie about what's running.
- **Update that updates nothing — deployment hardening (9.18b)** — field report: after pushing the sync, « Mettre à jour » restarted the bot… on the OLD build. `cmd_update` pulls with `--ff-only`, and any locally modified tracked file — in practice `package-lock.json`, which the VPS's own npm rewrites during an install — makes git refuse the pull outright, so the update dies before touching anything (and on a later install/build failure the script deliberately relaunches the previous build to never leave the bot down — correct, but it makes a failed update look like a successful restart). Fix: the update now AUTO-STASHES modified tracked files before pulling (restores them if the pull still fails, discards them when it succeeds — the new commit is the truth); untracked files (.env, bots.json, database/) are never touched. Same logs exposed the libsignal « Session error: Bad MAC » flood — out-of-order messages after a reconnect, printed ~15× with full stacks into bot.log and the dashboard tail; the console filter now swallows exactly that prefix+Bad MAC combination (key-leak suppression untouched), everything else still passes through.
- **User manager, full build-out (9.18)** — owner picked "everything" from the improvement menu. Honesty fixes first: @lid users no longer display a fake `+1203…` phone — they show a LID badge with the real number when the engine's Baileys table has resolved it (stored once, never clobbered); per-user quota chips (AI/web/voice, color-coded near the limit) make the reset button meaningful instead of blind. Moderation grew teeth: bans carry a reason and a duration (1 h/24 h/7 j/permanent) with lazy auto-expiry at the engine gate, an AI mute (commands keep working, AI turns are honestly refused, zero tokens spent — gated at the agent entry, the .ai command and the direct-DM path), and owner-written notes. Targeting: per-user announcement opt-out enforced SERVER-side (a compromised UI can't bypass it), group member counts for informed broadcast choices, bulk actions (≤200 jids, owner always skipped), and an "announce to selection" bridge from the user list into the composer. Convenience: server-side column sorting, CSV export of the filtered list (authenticated), and a per-user detail drawer with full quotas, the AI-limit override editor (1-500/day, injected into aiQuota via a resolver so the quota module stays dependency-free), and the user's audit trail. LRU cap now spares muted and opted-out users alongside banned ones — a sanction must survive inactivity.
- **Audit-driven hardening (9.17, full audit 2026-10-11)** — owner green-lit every fix. Dependencies: `npm audit fix` plus a pinned override (`brace-expansion@5.0.12`, nested under redstar) took the production audit to **zero vulnerabilities** — the critical proxy-addr CVE had no exploitable path here by design (rate limits key on the socket address), but depth of defense is free; remaining advisories are dev-only vitest-chain, deferred (fixing them means a vitest 5 major migration). User directory now has an LRU cap (5000 entries; the least recently active evicted, **banned users spared** — their record is the ban's memory), and the users API does search/segment/pagination server-side so the dashboard polls a page instead of the whole directory. Announcement history no longer loses the trace of an engine-offline send. The audit itself got audited: its one "public ZIP" finding was a false positive — the code comment lied (« publique ») while `protectApiRoutes` already covered the archive; the comment is fixed and a regression test now locks the 401. Small truths along the way: manage.sh's ASR help now names the Gemini key (post-9.15d pivot), a dead comment left by the 9.16 tab merge is gone.
- **Owner unbannable — now visibly so (9.16b)** — field report: the owner banned himself from the new user manager and could still message the bot. That is the designed double guard holding (the engine's ban gate runs AFTER `resolveOwnerIdentity`, which recognizes the owner even behind a @lid), but the dashboard lied along the way: since his messages arrive from a LID jid (number masking) whose digits differ from OWNER_NUMBER, the route let the ban through and his card showed « BANNI » while the engine ignored it — a dishonest state. Fix at three levels: `resolveOwnerIdentity` now remembers every LID it recognizes as owner (process-shared with the panel routes), the ban route refuses owner jids by digits, by NEBULA_OWNER_LID, or by that LID memory, and the users list carries an `isOwner` flag the UI renders as a 👑 OWNER badge with the ban button disabled (« Le propriétaire ne peut pas être banni »). A banned owner entry self-heals on the next dashboard load (auto-unban + audit trail) — the engine never honoured it anyway. To test the ban for real: use a second number, not yours.
- **User manager + announcements, sidebar slimmed to 11 tabs (9.16)** — owner decision, discussed before coding. The dashboard's 16 tabs hid two features behind filler: a "Plugins" page of informational cards, a "Gemini AI" page whose playground now lives at the top of Analytics, a "Documentation" page (the README exists), a full "Export" tab (now a button in Système), a "System Diagnostics" tab (merged into Système) and "Group Tools" whose only feature — group broadcast — pointed at a `.broadcast` command that no longer existed. In their place, two real management surfaces. **Utilisateurs**: a persistent directory built from actual interactions (honest limit: Baileys cannot enumerate the owner's contacts — a person appears when they first message the bot) with per-user activity (first/last contact, messages, commands, last command), a ban switch that makes the engine ignore them everywhere (the owner can never be banned — double guard: route-level digits check + engine-level owner bypass), a same-day AI/web/voice-quota reset and a quick DM. **Annonces**: compose or have the AI draft from an idea (strict prompt, always re-read before sending), pick recipients per user or whole groups (absorbing Group Tools), then send — PACED at one message every 3-8 s, because a WhatsApp burst-broadcast is how bot numbers get banned; progress is live and honest, failures are named per recipient, and the history (50 entries, persisted) records sent/failed counts. One announcement at a time (honest refusal while one runs), 500 recipients max, and the owner-ban guard covers the routes too.
- **ASR retries on transient Gemini overload (9.15e)** — hours after the pivot's production validation (four voice notes transcribed, two agent downloads driven entirely from speech), the model hit a real-world spike: HTTP 504 `DEADLINE_EXCEEDED`, then 503 « This model is currently experiencing high demand… usually temporary » — exactly the errors Google says to retry later. Transcription now retries transient failures automatically (429/500/502/503 plus network blips — fetch failed, ECONNRESET) with a short backoff (1.5 s, then 4 s — a 503 answers in ~1 s, so 3 attempts still land in ~8 s), while a 504 is NEVER retried: that attempt already burned ~30 s, and making the user wait double for another probable deadline is worse than an honest failure. Both 503 and 504 now end in an actionable message (« modèle Gemini momentanément surchargé — réessaie dans quelques instants ») instead of the raw JSON error blob. The 10/hour budget still charges successes only, so retries cost the user nothing.
- **Voice notes: transcription pivoted to Gemini native audio (9.15c/9.15d)** — two production 404s on the NVIDIA NIM speech endpoint (first with the `openai/` model prefix, then with the correct bare slug) exposed the root cause: NIM's speech models (whisper-large-v3, canary, parakeet) are **self-hosted Riva microservices only** — `integrate.api.nvidia.com` serves no hosted `/v1/audio/transcriptions`, so the 9.13 pipeline could never work against it. Fix: voice-note transcription now goes through **Gemini's native audio understanding** with the same `GEMINI_API_KEY` the agent already uses (no new dependency): ffmpeg still converts to 16 kHz mono wav, the audio travels as `inlineData` with a strict prompt (« Transcris… UNIQUEMENT le texte… »), model defaults to `gemini-3.7-flash` (`NEBULA_ASR_MODEL` — editable hot from the dashboard's new « Agent & cache » env group, 9.15c), called directly with a 30 s timeout. No NIM fallback, on purpose: a text-only fallback model would answer the transcription prompt itself and hallucinate a transcript. All 9.13 guards intact — 10/hour/user budget (charged on success only), 16 MB input / ~6 min wav cap, every failure mode answers honestly (the disabled message now says « transcription désactivée ou clé Gemini absente »).
- **Download links are always absolute (9.15b)** — owner report: links opened as `file:///C:/.../transfers/dash2.../api/media/download/<token>` instead of downloading. Root cause: an `APP_URL` edited without its `https://` scheme made every generated link scheme-less, and a scheme-less link inside the delivered HTML page (which WhatsApp Desktop saves into its `transfers` folder) resolves as a RELATIVE local path — nothing can download; the same flaw silently disabled the Host-header guard (`new URL()` threw on the scheme-less value). Fix at three levels, all self-healing without touching `.env`: `getServerBaseUrl()`/`updateServerBaseUrl()` now normalize the base (https:// prepended when missing, trailing slashes trimmed — pure `normalizePublicBaseUrl`, reused by the Host guard so it comes back to life), and the download page absolutizes every entry URL before rendering (href + the download-all engine's list), so even a page produced with a broken base still works.
- **Media reuse cache (9.15)** — owner idea: user A downloads episodes 1-9, user B asks for episode 4 → B gets an instant link on A's file instead of a re-download. A new service (`mediaReuseStore`) keys already-delivered public media by its logical identity (anime: normalized title+season+episode+language+resolution; YouTube: video id+quality+audio track+subtitles), stores them as HARD LINKS in a dedicated dir (same filesystem as staging — zero extra bytes, and the file survives the temp vault's move), and serves hits by minting a no-copy vault token directly on the cached file. Window: 24 h sliding (every hit refreshes), cap 1 GiB with LRU eviction that NEVER deletes a file a live vault link is serving (checked via the vault's records). Honesty/safety: a hit requires the file to exist and be non-empty (missing → self-heal + normal re-download path, never a user-visible error); `NEBULA_REUSE_ENABLED=0` cuts everything; `.purge` also clears the cache; private `.up` uploads never enter it (only the anime and YouTube pipelines insert); the ytv cleanup finally-block is guarded so a cache hit can never delete the shared file. Cross-catalog fallback means the same key may be filled from either catalog — same episode, honest labels.
- **Download pages restyled with the file-share design language (9.14)** — owner decision after reviewing [JCVERSA/file-share](https://github.com/JCVERSA/file-share): the offline batch/playlist HTML page (animes, `.ytv` playlists) now wears file-share's visual identity — dark mint/teal palette, shell + topbar with a live status pill (« liens actifs · expire dans X min »), per-file tiles (MP4/ZIP/PDF), restrained hovers, tabular-nums — and its animations: skeleton shimmer, spinner in the « Tout télécharger » button, animated check on completed rows, `prefers-reduced-motion` respected. The skeleton is not decoration: on load the page sweeps every link with the existing HEAD probe, so an expired link (410/404) now shows BEFORE any click — and the sweep never overwrites a row the user already handled. All 8.41 hardening intact (no navigation on dead links, honest states, anti-`</script>` escaping), still a single self-contained file under 13 KB.
- **Voice notes → agent + leaner observation memory (9.13)** — two additions inspired by free-claude-code's audit: (1) a voice note addressed to the bot (DM always; groups only on @mention/reply-to-bot — the same 9.11 addressing gate) is downloaded, converted by ffmpeg to 16 kHz mono wav and transcribed through NVIDIA NIM's OpenAI-compatible `/audio/transcriptions` endpoint (the same key as the AI fallback — no new dependency); the transcript becomes the agent's message, the agent is told it's transcribed speech, and a « recording » presence shows while it works. Guards: enabled only when the NIM key exists (`NEBULA_ASR_ENABLED=0` cuts it), a dedicated 10/hour/user budget (failures are never charged), 16 MB input cap, 30 s timeout, and every failure mode answers honestly (disabled, budget, model unavailable — the error names `NEBULA_ASR_MODEL` and build.nvidia.com —, ffmpeg missing, empty transcript) instead of silently starting an AI turn on empty text; when the agent itself is disabled the raw transcript is still replied. (2) `setLastObservation` now compacts repetitive command output before storing it — a 12-line « ⏳ Épisode N/12 » progress becomes 2 lines + an honest marker + the last 2, keeping interactive selection screens (short, or with genuinely distinct lines) intact.
- **Pending .ytv choices scoped per user (9.12)** — reopened audit item B5, made relevant by 9.11's group activation: pending `.ytv` choices (video/playlist 1-2, audio track number) were keyed by CHAT, so in a group two members starting `.ytv` simultaneously would overwrite each other's choice and any member's « 1 » could consume another's download. The key is now `(chat, author)` — `DispatchInfo.actorJid` (the real participant in groups, = chat in DM) travels down to the command context (`senderUser`), so each user owns their pending screen; DM behavior is unchanged. Flow decision: a bare « 1 »/« 2 »/« video »/« playlist » from a user with a fresh pending choice is routed straight to `.ytv` WITHOUT an AI turn (both in DM — like the novabox language confirm before it — and in groups, where a bare number would otherwise be ignored since 9.11, making the « Réponds avec 1 ou 2 » instruction a lie); the agent's pending heavy confirmation still takes priority when both exist. And an orphan choice answer — `.ytv 1` with no pending choice for THAT user (another group member, expired 10-min TTL…) — now gets an honest « ❓ Aucun choix en attente pour toi » instead of literally searching YouTube for « 1 » (the residual B3 symptom). The agent's observation memory stays per-chat on purpose (it reflects what the chat SAW); anime history (8.97) also stays per-chat — in a group, « l'épisode suivant » referring to the conversation's last download is a feature.
- **Agent audit fixes + groups (9.11)** — the full agent audit (runner, brain, observation, dispatch, engine) confirmed the solid core (zero-trust validation, budgets, anti-loop, fail-closed confirmations) and fixed four UX bugs: **B1** a typo'd prefix command (`.menue`) was answered with total silence — the dispatcher now suggests the closest command (« ❓ Commande inconnue — voulais-tu dire `.menu` ? », Levenshtein ≤ 2 on names + aliases, exact alias → canonical, and the agent's honest failure message carries the same suggestion); **B2** `.ytv <lien> playlist` wasn't classified heavy — it is now (up to 25 videos, 2 GB), so the agent asks for confirmation first, same as `.a 1-5`; **B3** the pending `.ytv` choice TTL was 3 min while the agent's observation memory lasts 10 — between the two, « 1 » was read as a YouTube search for the word « 1 »; both are now 10 min; **B4** replying to a text message (e.g. one containing a link) was invisible to the agent — the quoted message's text (up to 200 chars, unwrapped through all wrapper layers, registry fallback by `stanzaId`) is now part of the agent's context (« ## Message cité »), so « télécharge ça » in reply to a link just works. And the big one — **the agent now answers in GROUPS too (M1)**: a group message wakes the agent ONLY when it addresses the bot (an @mention of the bot or a reply to one of the bot's messages — `messageAddressesBot`, number-normalized comparison against `sock.user.id`); general group chatter never triggers an AI turn (token cost), and all existing guards apply unchanged (budgets, denylist, heavy confirmations). Not retained from the audit: B5 (per-chat pending-choice scoping), M2 (per-chat turn lock), M3 (turn memory records the executed command's summary).
- **YouTube audio tracks, subtitles & playlists (9.10)** — `.ytv` now probes the video before downloading: multi-dubbed videos get the FRENCH audio track by default (`.ytv <lien> vo` lists the available tracks and you pick a number; an explicit code like `ja` works too), and subtitles are embedded automatically when they exist (manual FR first, then auto-FR, then EN — mov_text, toggleable in VLC; WhatsApp's built-in player ignores them, VLC doesn't). A link containing a playlist now asks « 1. cette vidéo seule / 2. la playlist entière » (or force it with `playlist`/`video` keywords); playlists download up to 25 videos (honest truncation note beyond), each slimmed per 9.7 when heavy, delivered as the proven offline HTML page with per-video buttons + « Tout télécharger », optional ZIP behind `NEBULA_BATCH_ZIP=1`, a 2 GB cumulative guard, and per-video failures reported honestly. Playlist progress shows in the dashboard batch jobs. Failed probes degrade to the pre-9.10 behavior — never an exception.
- **Organized VF selection + VOSTFR routing (9.9)** — owner decision: a default `.a <title>` search now shows ONLY the VF entries, organized per anime: seasons grouped and labeled (« Kimetsu no Yaiba — Saison 2/3/4 » — the site publishes one page per season, which used to read as different animes), films named (« — Film : Mugen Ressha-hen »), and subtitled entries without a structural season marker keep their full title (never an invented « Saison 1 »). An explicit VOSTFR request (`.a <titre> vostfr`) now goes straight to the fallback catalog instead of detouring through the VF one. The agent's `.a` knowledge was updated to match (private source names stay out of the user-facing fiche, per 8.42).
- **Stripped-quote replies + prefix observations (9.8)** — the `.up` reply diagnostic finally named the last resistant shape: `extendedTextMessage + messageContextInfo` — a reply whose quoted content WhatsApp deliberately omits (disappearing-message chats quoting an already-vanished message). The stanzaId still identifies the original, so a bounded in-memory registry of recent messages (last 400, 2 h TTL, received AND bot-sent) now resolves the media by ID when the quote is empty — for the command AND for the agent's media hint. Second production fix in the same train: interactive screens produced by PREFIX commands (`.a demon slayer` typed directly) were not memorized as observations, so a bare « 3 » after the selection list made the agent ask a question instead of running `.a 3` — every command output is now recorded (the agent path was already covered).
- **Video slimming — same resolution (9.7)** — owner-reported pain: a 1080p episode weighs ~400 MB. Videos and episodes above `NEBULA_SLIM_MAX_MB` (default 200 MB, dashboard-editable 50-2000) are now re-encoded in place with x264 at the SAME resolution: quality-first CRF bounded by a deterministic bitrate ceiling (the proven WhatsApp-fit pattern, minus the 480p downscale). Guardrails: a failed/timed-out/counterproductive encode always delivers the ORIGINAL file, only ONE encode runs at a time (1 GB VPS), unknown duration or no possible gain skips entirely, and the file is replaced on disk so every downstream link/label shows the real size. GitHub research behind the choices: compression bots get big ratios only by sacrificing resolution (forced 480p) or using H.265 — both refused here (H.264 plays everywhere, cf. the VP9 incident); pro per-title CRF search (VMAF) costs more CPU than the encode itself. For `.ytv` this also means videos up to 400 MB are now downloaded then slimmed under the 100 MB send cap instead of being refused.
- **Agent media awareness + .up reply fix (9.6b/9.6c)** — production transcript: « je veux un lien » + a reply to a video took FOUR clarification questions and then `.up` answered « Aucun fichier détecté ». Fixes: (1) media extraction now uses Baileys' own `normalizeMessageContent` — the official unwrapper knows NINE wrapper layers (ephemeral, viewOnce v1/v2/v2Extension, documentWithCaption, editedMessage, associatedChildMessage, groupStatus…) where the hand-rolled one knew four and only checked the first object key, which is exactly why the agent could SEE the quoted video (9.6b hint) while the command could not; (2) the agent receives a one-line media hint when the user's message attaches or quotes media (« répond (reply) à une vidéo » — nature only, never the content), so « un lien pour ça » resolves straight to `.up`; (3) when `.up` finds no media it now logs the message's top-level KEYS (never the content) — any resistant shape names itself in the dashboard journal immediately.
- **YouTube hardening (9.6)** — three production-driven changes: (1) downloads now prefer **H.264+AAC** (real mp4 — "best video" is VP9/AV1 remuxed into an .mp4 container, which WhatsApp and Windows players refuse with « souci avec le fichier vidéo »; YouTube serves avc1 up to 1080p, old behavior kept as fallback); (2) the session cookies are only attached as a **fallback** when a video demands sign-in — anonymous first, so the authenticated volume (what Google actually watches from a datacenter IP) drops to the strict minimum, with a global cap of 50 session downloads/hour (honest refusal beyond; anonymous stays unlimited); (3) `nebula update` now **self-updates the yt-dlp binary** (stale versions trigger more bot checks). Best practices remain: use a throwaway Google account, never the personal one, and only from the VPS.
- **YouTube cookies pasted in the dashboard (9.4)** — the Système section now takes the cookies.txt *content* directly: paste the file exported by "Get cookies.txt LOCALLY" from a signed-in youtube.com, and the panel validates it (strict Netscape format, at least one youtube.com cookie, not already expired), writes it atomically with 0600 perms, auto-configures `NEBULA_YTDLP_COOKIES` and shows a full diagnostic (cookie count, domains, furthest expiry date). Replacing the file applies hot (no restart); only the first setup needs one. A delete button reverts to anonymous mode. The cookie content is never displayed nor returned by the API — write-only, like the API keys.
- **.env editor in the dashboard + agent honesty fixes (9.3)** — the Système section now edits a whitelisted set of `.env` variables directly from the panel (AI/web quotas, primary engine, digest on/off & hour, timezone) and takes API keys **write-only** (Tavily/Gemini/NIM masked at display — paste, never shown; YouTube cookies path). Strict per-type validation (no newlines/quotes — nothing injectable), atomic write in manage.sh format, and each variable reports whether it applies live or needs a restart (the restart button is right there). Agent fixes from production transcripts: recency questions now MUST go through `.search` (no more invented 2026 dates presented as "recent web research"), a failed anime search triggers the international-title recovery instead of a catalog switch ("attack des titans" → "attack on titan"), and the error recovery can no longer offer doc placeholders like `example.com`.
- **System admin console (9.2)** — a new "Système" section in the panel dashboard: current version/commit/branch, a one-click **Mettre à jour** button (launches the exact `nebula update` script — git pull, install, build, restart — detached so it survives the panel restart), plus restart, stop (with an explicit "SSH only" warning) and a live `bot.log` tail with **Copy** (copies the displayed lines) and **Export** (downloads a `.txt` of the last 300 lines with a dated version header — share it as-is for debugging). Confirmation modal on every action; while updating, the UI tracks the panel going down and back up and auto-reloads on the new version ("Déjà à jour" when nothing changed). All routes sit behind the panel session with a dedicated rate limit, and no user input ever reaches a shell — only the fixed manage.sh actions.
- **Autonomous agent loop (9.1)** — the agent now *observes* what the commands it runs reply (selection lists, season/quality pickers) and drives them to completion: you ask in natural language once ("télécharge mushoku tensei saison 3 épisode 12 en 480p"), it builds the full one-liner, auto-picks the right entry from the list, and hands you the link — zero typing. Bounded loop: max 3 AI decisions per message, identical-command rerun guard, quota re-checked at every step, and every iteration goes through the same zero-trust validation (denylist, argument guardrail, heavy-command confirmation). The last command screen stays in the agent's context for 10 minutes so a natural reply ("le 2e", "en VF") is grounded instead of looping. The `.a` parser now accepts natural French (`saison 3`, `épisode 12`, `en 480p`) — useful for humans too. Preference questions (VF/VOSTFR, unrequested quality) are always relayed to the user, never auto-answered.
- **Web research tools (9.0)** — `.search` (real web results, keyless DuckDuckGo by default, optional `TAVILY_API_KEY` upgrades to the Tavily API), `.fetch <url>` (read a web page as clean text) and `.wiki` (French Wikipedia summaries). Freshness flags on `.search`: `-d` last 24h, `-w` week, `-m` month, `-y` year (no filter = all years, relevance first). Zero AI tokens (deterministic commands the agent can execute directly when asked to look something up). All requests go through the SSRF-hardened `safeFetch` (no localhost/private IPs — the panel and engine stay unreachable), sizes and timeouts capped, and a shared per-user daily budget (`NEBULA_WEB_DAILY_LIMIT`, default 20) protects the server IP.
- **Agent hardening + daily digest (8.99)** — research-driven upgrades from hermes-agent, OpenAI Agents SDK, Mastra & Pydantic AI: native JSON mode for agent decisions (Gemini `responseMimeType` / NIM `response_format`, tolerant parsing kept as the fail-closed guard), an argument guardrail (URLs/backticks/shell flags stripped before execution), selective anime-history injection (context only when the message is about anime), per-turn agent metrics (`/api/bot/agent-health` + an "AI Agent — last 24 h" card in the panel, no message contents stored) and a daily owner DM digest (watches, disk, AI quota, agent health — 8 AM, `NEBULA_DIGEST_HOUR`, `NEBULA_DIGEST=0` to disable). `agent-replay` gained scenario severities and a `--json` scored output.
- **Agent safety model & replay harness (8.98)** — the agent's security model is documented in [SAFETY.md](SAFETY.md) (scope, denylist, fail-closed confirmations, budgets, privacy — lessons from hermes-agent & deepseek-harness), the knowledge sheet is kept under a CI-enforced context budget, and `npm run agent-replay` replays reference conversations against the REAL AI to catch decision regressions (manual, needs an AI key — in the container: `docker exec -it <container> node dist/agent-replay.cjs`)
- **Cross-catalog language fallback (8.95)** — when the requested language is missing on the current catalog, the bot looks for the SAME anime (exact title match only, language verified structurally) on the other catalog and continues there with a `🔄` notice; if the language exists nowhere, it stops and asks (`.a oui` / `.a non`) instead of silently continuing in the other language

</details>

## 📺 Anime engine

Built and battle-tested against real mirrors (every fix traced in
[ANIME_DOWNLOAD_AUDIT.md](ANIME_DOWNLOAD_AUDIT.md), §8.1–8.18):

- **VF by default** from `voir-anime.to` (VF guaranteed by URL structure), nakanime VOSTFR fallback, VidMoly-first mirror ranking with Voe/voembed support; since 8.96 `voir-anime` is also the DEFAULT catalog for a bare `.a <titre>` (`.a as <titre>` reaches the full catalog; if the operator disables voir-anime the implicit default falls back to it)
- **Interactive choices memory (8.97/8.98)** — the bot remembers each chat's anime downloads (last one detailed + the 4 previous on a compact line, 7-day TTL, `NEBULA_ANIME_CHOICES_TTL_HOURS`) so the agent resolves "le même anime", "l'épisode suivant", "le même en 720p", "qu'est-ce qu'on avait pris avant ?" into an exact command or answer; wiped by `.ai forget`
- **.up — temporary file share links (9.5)** — streams the media straight to disk (never fully buffered in RAM — the engine heap is 192 MB) into the temp-download vault behind the same `/d/<token>` route as the anime episodes (2 h sliding window — each download resets the timer, 2 h total life cap). Oversized files are refused before processing (`NEBULA_UPLOAD_MAX_MB`, default 500, clamped 10-4096), each user is capped at 50 uploads/hour, and a bare `.up` with no media answers with a clear usage hint. Light command — the agent may run it directly.
- **Honest labels** — real HLS variant resolutions and sizes; a fat 403 MB "480P" is auto-downgraded to the lightest ≤480p variant (fast-lane size guard)
- **Resilience** — when every mirror of an episode fails (CDN-level 403), the bot retries it on the secondary anime catalog (VF lists first, then VOSTFR; honest language in the filename) — disable with `NEBULA_VOSTFR_FALLBACK=0`
- **YouTube / TikTok / Instagram** — `.ytv` (audio tracks + subtitles + playlists, see 9.10 above), `.ytm`, `.yts`, `.tiktok` (no watermark, tikwm), `.instagram` (up to 20 media per post); downloads go through the local `yt-dlp` binary first (API chains kept as fallback), with optional session cookies as an anonymous-first fallback (50/hour global cap) and yt-dlp self-updated on every update
- **Delivery** — batches >1 episode arrive as ONE offline HTML page: per-episode direct buttons + automatic "Tout télécharger" (sliding 30 min link TTL reset on each download, 2 h total cap — `NEBULA_LINK_TTL_MIN`; HTTP range streaming); single episodes still get a plain link; optional season ZIP behind `NEBULA_BATCH_ZIP=1`
- **Resource ceilings** — `NEBULA_NOVABOX_MAX_EPISODES` (12), `NEBULA_NOVABOX_MAX_BATCH_MB` (2048/bot), `NEBULA_TEMP_MAX_BYTES` (2 GiB), plus a cross-bot disk guard (8.78): every batch claims its real estimated need (per-episode size × episodes × 1.5, capped by the batch ceiling) in a shared claims dir and new batches are refused while free space would drop under `NEBULA_MIN_FREE_DISK_MB` (500) — the refusal tells the user how many episodes still fit

## 🔄 Command Flow

<img src="docs/images/command-flow.svg" alt="Nebula Bot — command flow: WhatsApp message through the engine (access control, command registry, anime pipeline, AI fallback) and back with document links" width="960"/>

## 🏗️ Architecture

<details>
<summary><strong>Full diagram + repo layout</strong></summary>

```mermaid
flowchart TD

subgraph group_runtime["Bot Runtime"]
  node_server["Server bootstrap<br/>[server.ts]"]
  node_supervisor["Bot supervisor<br/>[botSupervisor.ts]"]
  node_engine["WhatsApp bot engine<br/>[botEngine.ts]"]
  node_registry["Command registry<br/>[commandRegistry.ts]"]
end

subgraph group_anime["Anime Media"]
  node_anime_command["Anime commands<br/>[anime.ts]"]
  node_anime_parser["Quick anime parser"]
  node_anime_sources["Anime source resolver<br/>[animeSources.ts]"]
  node_anime_clients["Anime source clients"]
  node_stream["Stream extraction"]
  node_hls["HLS downloader<br/>[hlsDownloader.ts]"]
  node_watch["Episode watcher"]
end

subgraph group_ai["AI Services"]
  node_ai_command["AI commands<br/>[ai.ts]"]
  node_ai_engine["AI fallback client<br/>[geminiClient.ts]"]
  node_ai_memory[("Conversation memory<br/>[aiMemory.ts]")]
end

subgraph group_panel["Web Control Panel"]
  node_web_app["Panel API<br/>[app.ts]"]
  node_panel_ui["Panel interface<br/>[App.tsx]"]
  node_panel_factory["Panel app factory<br/>[panelApp.ts]"]
end

subgraph group_delivery["Download Delivery"]
  node_batch["Batch job manager"]
  node_zip["Batch ZIP manager<br/>[batchZipManager.ts]"]
  node_temp_store[("Temporary download store")]
end

node_whatsapp(("WhatsApp users"))
node_browser(("Panel users"))
node_baileys["WhatsApp platform"]
node_catalogs["Anime catalogs"]
node_gemini["Gemini AI"]
node_nim["NVIDIA NIM"]

node_whatsapp -->|"sends commands"| node_engine
node_engine -->|"connects through"| node_baileys
node_server -->|"starts bots"| node_supervisor
node_server -->|"creates panel"| node_panel_factory
node_panel_factory -->|"controls bots"| node_supervisor
node_engine -->|"dispatches commands"| node_registry
node_registry -->|"registers"| node_anime_command
node_engine -->|"dispatches"| node_anime_command
node_anime_command -->|"parses request"| node_anime_parser
node_anime_parser -->|"resolves source"| node_anime_sources
node_anime_sources -->|"queries catalog"| node_anime_clients
node_anime_clients -->|"fetches metadata"| node_catalogs
node_anime_command -->|"resolves episode stream"| node_stream
node_stream -->|"downloads segments"| node_hls
node_engine -->|"starts watcher"| node_watch
node_watch -->|"sends notifications"| node_engine
node_engine -->|"dispatches"| node_ai_command
node_ai_command -->|"generates response"| node_ai_engine
node_engine -->|"generates direct reply"| node_ai_engine
node_engine -->|"reads context"| node_ai_memory
node_ai_engine -->|"requests generation"| node_gemini
node_ai_engine -.->|"falls back"| node_nim
node_browser -->|"uses panel"| node_panel_ui
node_panel_ui -->|"calls API"| node_web_app
node_web_app -->|"controls session"| node_engine
node_anime_command -->|"tracks batch"| node_batch
node_batch -->|"requests packaging"| node_zip
node_zip -->|"registers archive"| node_temp_store
node_web_app -->|"serves downloads"| node_temp_store

click node_server "https://github.com/jcversa/nebula-p/blob/main/server.ts"
click node_supervisor "https://github.com/jcversa/nebula-p/blob/main/src/bot/botSupervisor.ts"
click node_engine "https://github.com/jcversa/nebula-p/blob/main/src/bot/botEngine.ts"
click node_registry "https://github.com/jcversa/nebula-p/blob/main/src/bot/commandRegistry.ts"
click node_anime_command "https://github.com/jcversa/nebula-p/blob/main/src/bot/commands/anime.ts"
click node_anime_parser "https://github.com/jcversa/nebula-p/blob/main/src/bot/utils/quickAnimeParser.ts"
click node_anime_sources "https://github.com/jcversa/nebula-p/blob/main/src/bot/services/animeSources.ts"
click node_anime_clients "https://github.com/jcversa/nebula-p/tree/main/src/bot/services"
click node_stream "https://github.com/jcversa/nebula-p/blob/main/src/bot/services/animeStreamExtractor.ts"
click node_hls "https://github.com/jcversa/nebula-p/blob/main/src/bot/services/hlsDownloader.ts"
click node_watch "https://github.com/jcversa/nebula-p/blob/main/src/bot/services/episodeWatchService.ts"
click node_ai_command "https://github.com/jcversa/nebula-p/blob/main/src/bot/commands/ai.ts"
click node_ai_engine "https://github.com/jcversa/nebula-p/blob/main/src/bot/geminiClient.ts"
click node_ai_memory "https://github.com/jcversa/nebula-p/blob/main/src/bot/services/aiMemory.ts"
click node_web_app "https://github.com/jcversa/nebula-p/blob/main/app.ts"
click node_panel_ui "https://github.com/jcversa/nebula-p/blob/main/src/App.tsx"
click node_panel_factory "https://github.com/jcversa/nebula-p/blob/main/src/panel/panelApp.ts"
click node_batch "https://github.com/jcversa/nebula-p/blob/main/src/bot/batchDownloadManager.ts"
click node_zip "https://github.com/jcversa/nebula-p/blob/main/src/bot/services/batchZipManager.ts"
click node_temp_store "https://github.com/jcversa/nebula-p/blob/main/src/bot/tempDownloadManager.ts"

classDef toneNeutral fill:#f8fafc,stroke:#334155,stroke-width:1.5px,color:#0f172a
classDef toneBlue fill:#dbeafe,stroke:#2563eb,stroke-width:1.5px,color:#172554
classDef toneAmber fill:#fef3c7,stroke:#d97706,stroke-width:1.5px,color:#78350f
classDef toneMint fill:#dcfce7,stroke:#16a34a,stroke-width:1.5px,color:#14532d
classDef toneRose fill:#ffe4e6,stroke:#e11d48,stroke-width:1.5px,color:#881337
classDef toneIndigo fill:#e0e7ff,stroke:#4f46e5,stroke-width:1.5px,color:#312e81
classDef toneTeal fill:#ccfbf1,stroke:#0f766e,stroke-width:1.5px,color:#134e4a
class node_server,node_supervisor,node_engine,node_registry,node_whatsapp,node_browser toneBlue
class node_anime_command,node_anime_parser,node_anime_sources,node_anime_clients,node_stream,node_hls,node_watch toneAmber
class node_ai_command,node_ai_engine,node_ai_memory toneMint
class node_web_app,node_panel_ui,node_panel_factory toneRose
class node_batch,node_zip,node_temp_store,node_baileys,node_catalogs,node_gemini,node_nim toneIndigo
```

**Repo layout**

```text
server.ts (entry) ── createApp() (app.ts: auth, rate limiting, /api routes)
 ├── src/bot/botEngine.ts        Baileys socket, QR, reconnect, moderation
 ├── src/bot/commands/*.ts       individual commands (BotCommand interface)
 ├── src/bot/services/           anime clients, HLS downloader, streaming zip,
 │                               temp downloads, batch manager, proxies
 ├── src/bot/panelAuth.ts        HttpOnly session cookies (12H sliding)
 ├── app.ts                      panel SPA + media API + health
 ├── manage.sh                   VPS lifecycle: start/stop/update/doctor/env…
 └── docs/                       deployment, tunnel & migration guides
```

</details>

## 🔑 Environment Variables

Copy `.env.example` to `.env` (or run `./manage.sh env`). Highlights:

| Variable | Required | Description |
|---|---|---|
| `APP_URL` | for public links | Public panel URL (e.g. `https://bot.example.com`). Also enables the host-header guard — must match the tunnel hostname exactly |
| `PANEL_TOKEN` | recommended | Panel access key; exchanged for an HttpOnly session cookie, never stored in the browser. Auto-generated and printed once if unset |
| `GEMINI_API_KEY` | for AI | Google Gemini key (settable from the panel, masked display) |
| `NVIDIA_NIM_API_KEY` | optional | NVIDIA NIM key — AI fallback when Gemini is unavailable (free on build.nvidia.com) |
| `PORT` | no | Panel HTTP port — explicit `.env` value wins, otherwise the dedicated default `3000`. The container's ambient `PORT` (e.g. Railway's web-terminal 8080) is never authoritative; set `NEBULA_ALLOW_AMBIENT_PORT=1` for a classic injected-`PORT` deployment. If the panel can't come up on a port-related cause, `nebula start` runs Auto Port Recovery: probes 3000, backs up `.env`, pins `PORT=3000`, retries once (your explicit `PORT` is never overwritten) |
| `NEBULA_NPM_MEMORY_MB` | no | npm heap cap (default 384 MB) during `npm install` — `setup`/`update` stop the bot first and cap npm's memory so ~1 GB containers don't get OOM-killed during dependency installs (9.22b) |
| `NEBULA_VF_DEFAULT` | no | `0` disables VF-by-default |
| `NEBULA_VOIRANIME_DISABLED` | no | `1` disables the voir-anime.to source |
| `NEBULA_BATCH_ZIP` | no | `1` re-enables the all-in-one season ZIP |
| `NEBULA_BATCH_CONCURRENCY` | no | Parallel episode downloads (default 1 — sequential; keep 1 under ~1 GB RAM) |
| `NEBULA_NOVABOX_MAX_EPISODES` / `_MAX_BATCH_MB` | no | Batch ceilings (12 / 2048) |
| `NEBULA_DOWNLOAD_TIMEOUT_MS` | no | Hard global deadline per episode download (default 600000 = 10 min) |
| `NEBULA_WATCH_CRON` / `_QUIET` / `_TZ` | no | Episode watcher schedule (`0 */6 * * *`), quiet window (`23-7`) and timezone (falls back to `NEBULA_TZ`) |
| `NEBULA_TZ` | no | Global IANA timezone — menu clock, reminders, watcher/digest fallback (default `UTC`; no country baked in) |
| `NEBULA_TEMP_MAX_BYTES` | no | Temp storage ceiling (2 GiB since 8.83 — sized for small containers) |
| `NEBULA_LINK_TTL_MIN` | no | Sliding TTL of download links in minutes (30, clamped 5-120) — each download resets the timer, total link life capped at 2 h (8.83) |
| `NEBULA_UPLOAD_MAX_MB` | no | Max file size in MB accepted by `.up` share links (500, clamped 10-4096) — bigger files are refused before processing (9.5) |
| `NEBULA_SLIM_MAX_MB` | no | Above this size, videos and episodes are re-encoded at the SAME resolution before delivery (200, clamped 50-2000) (9.7) |
| `NEBULA_MIN_FREE_DISK_MB` | no | Cross-bot disk guard (8.78): free-space floor kept when admitting a new batch (500 MB) |
| `NEBULA_DISK_GUARD` | no | `off` disables the cross-bot disk guard |
| `NEBULA_HEALTH_SWEEP_MS` / `NEBULA_HEALTH_FAILS` | no | Supervisor health sweep (8.78): probe interval (60 s) and consecutive failures before a frozen engine is force-restarted (3) |
| `NEBULA_LOG_FILE` / `NEBULA_LOG_MAX_MB` | no | In-app log size guard (8.82): log path (set by `manage.sh`) and cap before truncation (150 MB) — the WhatsApp crypto layer dumps large session traces per message, and in Docker containers cron/logrotate often never runs |
| `NEBULA_AI_DAILY_LIMIT` / `_MAX_CONCURRENT` | no | AI budget (40/day/user) and concurrency (3) |
| `NEBULA_ASR_ENABLED` / `NEBULA_ASR_MODEL` | no | Voice-note transcription for the agent (9.13, pivoted 9.15d): `0` disables; transcription uses GEMINI native audio (model defaults to `gemini-3.7-flash`) — needs the Gemini key; 10 transcriptions/hour/user |
| `NEBULA_REUSE_ENABLED` / `_TTL_HOURS` / `_MAX_MB` | no | Media reuse cache (9.15): `0` disables; sliding window (24 h, 1-168) and disk cap (1024 MB, 64-4096) with LRU eviction |
| `NEBULA_PANEL_COMMANDS` | no | `off` disables sandboxed panel-created commands |
| `NEBULA_ENABLE_LEGACY` | no | `1` re-enables the vendored legacy command corpus (quarantined by default) |
| `NEBULA_DATA_DIR` / `NEBULA_ENV_FILE` / `NEBULA_AUTH_DIR` | no | Runtime state, env file and WhatsApp session locations |

Secrets can also be managed from the panel (**Settings &amp; Access → API Secrets**): values are written atomically to `.env`, applied live without restart, and only ever shown masked. Only allowlisted variables can be set from the web UI.

## 🧪 Tests

```bash
npm test           # vitest — 1123 tests across 98 files
npm run lint       # strict TypeScript typecheck
npm run build      # production build (client + server)
npm start          # serve the production build (capped V8 heap, gc exposed)
```

Tests run against an isolated temp data directory and never touch real WhatsApp sessions or the Gemini API. The suite covers the anime engine (labels, language routing, fast-lane guard), the streaming ZIP writer (byte-exact round-trips), temp-download purges, start-flag regressions, the agent (flow, hardening, metrics, budgets) and the YouTube pipeline (probe, formats, playlists, pending choices).

## 🔒 Security Notes

- **Panel auth:** every `/api/*` route requires login; cookies are server-side HttpOnly + CSRF-checked (Origin/Referer); bearer tokens work for tooling
- **SSRF guard:** user-supplied URLs validated per redirect hop with DNS pinning + host allowlists
- **Sandboxed commands:** panel-created commands run in a `vm` with no fs/process/network
- **Host-header guard:** foreign `Host` headers rejected when `APP_URL` is set; temp links inherit the validated base URL
- **Resource caps:** streamed downloads with byte caps, temp quotas, batch limits, AI budgets
- ZIP export never embeds your live API key; simulator output is HTML-escaped

Details: [SECURITY.md](SECURITY.md), [AUDIT_REPORT.md](AUDIT_REPORT.md).

## 📚 Documentation

| Doc | Contents |
|---|---|
| [ANIME_DOWNLOAD_AUDIT.md](ANIME_DOWNLOAD_AUDIT.md) | Full anime-download engineering log: every bug, root cause and fix (§1–8.18) |
| [SAFETY.md](SAFETY.md) | The AI agent's security model: scope, denylist, fail-closed confirmations, budgets, privacy |
| [docs/brand/LOGO.md](docs/brand/LOGO.md) | Brand identity: the Constellation N mark, wordmark, favicon variants, usage rules |
| [docs/MIGRATION_NOUVEAU_VPS.md](docs/MIGRATION_NOUVEAU_VPS.md) | Move to a new VPS/container; Cloudflare Tunnel on a bare domain (subdomain left empty) |
| [docs/GUIDE_DEPLOIEMENT_VPS.md](docs/GUIDE_DEPLOIEMENT_VPS.md) | Zero-to-production French guide (tunnel, pairing, doctor, troubleshooting) |
| [docs/CLOUDFLARE_TUNNEL_DEPLOYMENT.md](docs/CLOUDFLARE_TUNNEL_DEPLOYMENT.md) | Cloudflare Tunnel reference (tokens, headers, checklist) |
| [docs/RAPPORT_SYSTEME_TELECHARGEMENT.md](docs/RAPPORT_SYSTEME_TELECHARGEMENT.md) | Download-system design report |
| [docs/MULTI_BOTS.md](docs/MULTI_BOTS.md) | Multi-bots: per-bot process, session and persona |
| [PHASE2_STATUS.md](PHASE2_STATUS.md) · [PHASE3_SCOPE.md](PHASE3_SCOPE.md) · [RELEASE_NOTES_v1.1.0.md](RELEASE_NOTES_v1.1.0.md) | Hardening status, roadmap, release notes |

## 🧩 Extending

- **Add a command:** drop a `BotCommand` file in `src/bot/commands/` (see `ping.ts`) — auto-loaded at startup; or generate one from the panel (sandboxed, stored as data)
- **Data flow:** WhatsApp message → engine → moderation filters → command registry → command context (`reply`, `react`, `downloadMedia`, `isOwner`, `isAdmin`)
- **Local runner:** the panel's ZIP export ships a self-contained bot (transpiled commands, Baileys runtime, config, placeholder `.env`)

---

<div align="center">

**Nebula** — built container-first, validated on real mirrors. ⭐ if it saves you time.

`./manage.sh doctor` should always end with *RIEN DE BLOQUANT* 🎉

</div>
