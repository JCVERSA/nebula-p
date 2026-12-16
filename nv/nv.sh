#!/usr/bin/env bash
# ============================================================================
#  nv — manager du bot Telegram privé d'anime (projet séparé, dossier dédié)
#
#  Modèle manage.sh (Nebula) : mêmes sous-commandes, même ergonomie.
#    nv start | stop | restart | status | logs [filtre] | update | env | setup
#
#  Le superviseur (node dist/nv.cjs) gère lui-même le bot enfant ; cette CLI
#  ne pilote que le process superviseur — exactement comme nebula/nebula.
# ============================================================================
set -euo pipefail

# Résoudre l'emplacement RÉEL du script À TRAVERS les symlinks : l'installateur
# expose nv.sh comme commande `nv` (/usr/local/bin/nv), donc dirname de $0 seul
# pointerait vers le dossier du symlink, pas vers le dépôt (modèle manage.sh).
NV_SRC="${BASH_SOURCE[0]}"
while [ -L "${NV_SRC}" ]; do
  NV_DIR="$(cd "$(dirname "${NV_SRC}")" && pwd)"
  NV_SRC="$(readlink "${NV_SRC}")"
  case "${NV_SRC}" in /*) ;; *) NV_SRC="${NV_DIR}/${NV_SRC}" ;; esac
done
APP_DIR="$(cd "$(dirname "${NV_SRC}")/.." && pwd)"  # racine du déploiement
NV_ROOT="${NV_HOME:-${APP_DIR}/nv}"               # .env + data (testable via NV_HOME)
ENV_FILE="${NV_ROOT}/.env"
PID_FILE="${NV_ROOT}/data/nv.pid"
LOG_FILE="${NV_ROOT}/data/nv.log"
DIST_SUP="${APP_DIR}/dist/nv.cjs"
DIST_BOT="${APP_DIR}/dist/nv-bot.cjs"

C_BOLD=$'\033[1m'; C_CYAN=$'\033[36m'; C_GREEN=$'\033[32m'; C_YELLOW=$'\033[33m'
C_RED=$'\033[31m'; C_DIM=$'\033[2m'; C_RESET=$'\033[0m' 

ok()    { printf " ${C_GREEN}✔${C_RESET} %s\n" "$1"; }
ko()    { printf " ${C_RED}✖${C_RESET} %s\n" "$1" >&2; }
warn()  { printf " ${C_YELLOW}!!${C_RESET} %s\n" "$1"; }
info()  { printf " ${C_CYAN}ℹ${C_RESET} %s\n" "$1"; }
hdr()   { printf "\n${C_BOLD}%s${C_RESET}\n" "$1"; }
die()   { ko "$1"; exit 1; }

# ─── env : lecture / masquage / écriture (modèle manage.sh) ────────────────
# clé|description — l'ordre fait le menu de `nv env`.
ENV_KEYS=(
  "NV_TELEGRAM_TOKEN|Jeton du bot Telegram (@BotFather → /newbot) — secret"
  "NV_OWNER_ID|Ton id Telegram (@userinfobot) — propriétaire : accès complet + administration"
  "NV_AUTHORIZED_USERS|Ids Telegram des sous-administrateurs, séparés par des virgules (ex. 111,222) — vide = aucun"
  "NV_CUSTOM_EMOJIS|Emojis custom (identité visuelle) : associations clé=id Telegram (ex. search=5367…,trending=5368…) — vide = emojis Unicode"
  "NV_TOKEN|Jeton du dashboard nv — secret"
  "NV_PUBLIC_URL|URL publique des liens (ex. https://nv.tondomaine) — vide = envoi direct < 50 Mo"
  "NV_PORT|Port public du dashboard (défaut 3002)"
  "NV_MEDIA_PORT|Port interne du bot, 127.0.0.1 (défaut 3003)"
  "NV_DEFAULT_QUALITY|Qualité proposée en premier (défaut 480P)"
  "NV_DEFAULT_LANG|Langue par défaut : VF ou VOSTFR (défaut VF)"
  "NV_SAMA_DISABLED|Couper anime-sama (1 = oui)"
  "NV_VOIRANIME_DISABLED|Couper voiranime (1 = oui)"
  "NEBULA_DEFAULT_ANIME_SOURCE|Catalogue sans drapeau : as, va ou jt (défaut as)"
  "NEBULA_ANIME_PROXY|Proxy sortant anime (optionnel, mur 403 datacenter)"
  "NV_UPDATE_BRANCH|Branche git pour nv update (défaut : branche courante, sinon main)"
  "NV_WATCH_INTERVAL_MIN|Suivis : intervalle de vérification en minutes (défaut 30, borné 5-120)"
  "NV_WATCH_TZ|Suivis : fuseau horaire IANA des notifications (ex. Africa/Douala ; vide = heure serveur)",
  "NV_MEDIA_STORAGE_CHAT_ID|Inline : canal privé de stockage des affiches (id numérique ou @nom ; le bot doit y être admin) — vide = photos par URL publique"
)
SECRET_KEYS=" NV_TELEGRAM_TOKEN NV_TOKEN "

env_value() { # $1 = clé → valeur (vide si absente)
  [ -f "$ENV_FILE" ] || return 0
  v="$(grep -E "^$1=" "$ENV_FILE" 2>/dev/null | tail -n 1 | cut -d= -f2- || true)"
  printf '%s' "${v#\"}"
}
env_masked() { # $1 = clé → valeur masquée si secret
  local v; v="$(env_value "$1")"
  [ -z "$v" ] && { printf "${C_DIM}(non réglée)${C_RESET}"; return 0; }
  case "$SECRET_KEYS" in *" $1 "*) printf "••••••••${C_DIM}(%s caractères)${C_RESET}" "${#v}"; return 0;; esac
  printf '%s' "$v"
}
env_trim() { # $1 → valeur sans espaces de bout (copier-coller)
  local v="$1"
  v="${v#"${v%%[![:space:]]*}"}"   # gauche
  v="${v%"${v##*[![:space:]]}"}"   # droite
  printf '%s' "$v"
}
nv_subadmin_count() { # nb d'ids valides dans NV_AUTHORIZED_USERS (owner exclu, doublons ignorés)
  local raw count id
  raw="$(env_value NV_AUTHORIZED_USERS 2>/dev/null)"
  count=0
  [ -n "$raw" ] || { echo "0"; return; }
  local owner; owner="$(env_value NV_OWNER_ID 2>/dev/null)"
  # shellcheck disable=SC2086 # découpage volontaire (virgules + espaces)
  for id in $(printf '%s' "$raw" | tr ',' ' '); do
    case "$id" in ''|*[!0-9]*) continue;; esac
    [ -n "$owner" ] && [ "$id" = "$owner" ] && continue
    count=$((count+1))
  done
  echo "$count"
}
env_upsert() { # $1 clé, $2 valeur → écriture atomique + chmod 600
  local tmp="${ENV_FILE}.tmp"
  mkdir -p "$(dirname "$ENV_FILE")"
  touch "$ENV_FILE"
  grep -vE "^$1=" "$ENV_FILE" 2>/dev/null > "$tmp" || true
  printf '%s=%s\n' "$1" "$2" >> "$tmp"
  mv "$tmp" "$ENV_FILE"
  chmod 600 "$ENV_FILE" 2>/dev/null || true
  ok "$1 enregistrée."
}
env_validate() { # $1 clé, $2 valeur → message + return 1 si invalide
  case "$1" in
    NV_TELEGRAM_TOKEN)
      # NB : les motifs `case` ne font PAS d'expansion d'accolades — regex [[ ]].
      if ! [[ "$2" =~ ^[0-9]+:[A-Za-z0-9_-]{30,}$ ]]; then
        ko "Jeton Telegram invalide — format attendu : 123456789:ABCdef… (@BotFather)"
        return 1
      fi
      ;;
    NV_OWNER_ID)
      case "$2" in ''|*[!0-9]*) ko "NV_OWNER_ID doit être ton id numérique (@userinfobot), pas un @username."; return 1;; esac ;;
    NV_AUTHORIZED_USERS)
      # Liste d'ids numériques : virgules (et espaces) acceptés, vide = aucun.
      if [ -n "$2" ] && ! printf '%s' "$2" | grep -qE '^[0-9]+([,[:space:]]+[0-9]+)*$'; then
        ko "NV_AUTHORIZED_USERS : ids numériques séparés par des virgules (ex. 111,222) — vide pour aucun."
        return 1
      fi ;;
    NV_PORT|NV_MEDIA_PORT)
      case "$2" in ''|*[!0-9]*) ko "$1 doit être un numéro de port."; return 1;; esac ;;
    NV_DEFAULT_LANG)
      case "$2" in VF|VOSTFR) ;; *) ko "NV_DEFAULT_LANG doit valoir VF ou VOSTFR."; return 1;; esac ;;
    NEBULA_DEFAULT_ANIME_SOURCE)
      case "$2" in as|va|jt) ;; *) ko "NEBULA_DEFAULT_ANIME_SOURCE doit valoir as, va ou jt."; return 1;; esac ;;
    NV_MEDIA_STORAGE_CHAT_ID)
      # 9.61 : id numérique (chat/canal) ou @username de canal — ou vide.
      if [ -n "$2" ] && ! [[ "$2" =~ ^-?[0-9]{1,32}$ ]] && ! [[ "$2" =~ ^@[A-Za-z0-9_]{4,64}$ ]]; then
        ko "NV_MEDIA_STORAGE_CHAT_ID : id numérique de chat/canal ou @nom de canal (ex. @nv_posters) — vide pour aucun."
        return 1
      fi ;;
    NV_UPDATE_BRANCH)
      if ! [[ "$2" =~ ^[A-Za-z0-9._/-]+$ ]]; then
        ko "Nom de branche invalide (caractères attendus : lettres, chiffres, . _ / -)."
        return 1
      fi
      ;;
    NV_WATCH_INTERVAL_MIN)
      case "$2" in ''|*[!0-9]*) ko "NV_WATCH_INTERVAL_MIN doit être un nombre de minutes (5-120)."; return 1;; esac ;;
    NV_CUSTOM_EMOJIS)
      # paires clé=id, séparateurs , ; — les entrées invalides sont IGNORÉES
      # au parse (emoji.ts) : validation de FORMAT ici, jamais bloquante.
      local emre='^[A-Za-z0-9_=;,[:space:]-]*$'
      if ! [[ "$2" =~ ${emre} ]]; then
        ko "NV_CUSTOM_EMOJIS : paires clé=id séparées par des virgules (ex. search=5367…,trending=5368…)."
        return 1
      fi
      ;;
    NV_WATCH_TZ)
      # fuseau IANA libre — validé au FORMAT (watchStamp), invalide = repli
      # silencieux sur l'heure serveur (jamais de config bloquante).
      ;;
  esac
  return 0
}

# ─── cycle de vie ───────────────────────────────────────────────────────────
supervisor_pid() {
  [ -f "$PID_FILE" ] || return 1
  local pid; pid="$(cat "$PID_FILE" 2>/dev/null || true)"
  { [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; } || { rm -f "$PID_FILE"; return 1; }
  echo "$pid"
}

nv_port() { local p; p="$(env_value NV_PORT)"; printf '%s' "${p:-3002}"; }

build_nv() { # esbuild des 3 entrées nv (~1 s — Nebula intact)
  [ -x "${APP_DIR}/node_modules/.bin/esbuild" ] \
    || die "esbuild introuvable — lance : nv setup (ou npm install plafonné)"
  ( cd "$APP_DIR" \
    && ./node_modules/.bin/esbuild nv/src/supervisor.ts --bundle --platform=node \
         --format=cjs --packages=external --sourcemap --outfile=dist/nv.cjs \
    && ./node_modules/.bin/esbuild nv/src/bot.ts --bundle --platform=node \
         --format=cjs --packages=external --sourcemap --outfile=dist/nv-bot.cjs \
    && ./node_modules/.bin/esbuild nv/src/emoji-deploy-cli.ts --bundle --platform=node \
         --format=cjs --packages=external --sourcemap --outfile=dist/nv-emoji.cjs ) \
    || die "build nv échoué"
  ok "build nv produit (dist/nv.cjs + dist/nv-bot.cjs + dist/nv-emoji.cjs)"
}

cmd_setup() {
  hdr "Setup nv (dépendances + build)"
  command -v node >/dev/null 2>&1 || die "node introuvable — installe Node.js ≥ 22"
  command -v ffmpeg >/dev/null 2>&1 \
    || warn "ffmpeg introuvable — apt install ffmpeg (requis pour le remux des épisodes)"
  # Dépendances : PARTAGÉES avec Nebula (axios/cheerio) — si node_modules
  # existe, RIEN à installer (la promesse « lightweight » de nv). Sinon,
  # install plafonnée en RAM (jamais de npm brut — leçon OOM 9.22b).
  if [ -d "${APP_DIR}/node_modules/axios" ] && [ -d "${APP_DIR}/node_modules/esbuild" ]; then
    ok "dépendances déjà présentes (partagées avec le déploiement) — zéro installation"
  else
    local mem="${NV_NPM_MEMORY_MB:-384}"
    info "npm install (heap plafonnée à ${mem} Mo, téléchargements sérialisés)"
    ( cd "$APP_DIR" && NODE_OPTIONS="--max-old-space-size=${mem}" \
        npm install --no-audit --no-fund --prefer-offline --no-progress --maxsockets 3 2>&1 \
        | tail -n 5 | sed 's/^/    /' ) || die "npm install a échoué"
  fi
  mkdir -p "${APP_DIR}/dist"
  build_nv
  ok "setup terminé."
}

cmd_start() {
  if pid="$(supervisor_pid)"; then
    ok "nv tourne déjà (PID $pid) — ${0##*/} restart pour relancer"; return 0
  fi
  mkdir -p "${NV_ROOT}/data"
  [ -f "$DIST_SUP" ] || cmd_setup
  [ -f "$ENV_FILE" ] || die "nv/.env manquant — configure-le : ${0##*/} env"
  [ -n "$(env_value NV_TOKEN)" ] || die "NV_TOKEN manquant — ${0##*/} env (jeton du dashboard)"
  if [ -z "$(env_value NV_TELEGRAM_TOKEN)" ] || [ -z "$(env_value NV_OWNER_ID)" ]; then
    warn "NV_TELEGRAM_TOKEN / NV_OWNER_ID non réglés — le bot Telegram restera en"
    warn "redémarrage automatique tant que l'env n'est pas complète : ${0##*/} env"
  fi
  export MALLOC_ARENA_MAX=2 NV_HOME="$NV_ROOT"
  # Pas de cd : le superviseur résout TOUS ses chemins depuis l'emplacement du
  # bundle (P2 — dist/nv-bot.cjs, nv/data, dashboard), pas depuis cwd. Un
  # sous-shell (cd … &) garderait le stdout ouvert → bloquerait le script.
  nohup node "$DIST_SUP" >> "$LOG_FILE" 2>&1 &
  local pid=$!
  echo "$pid" > "$PID_FILE"
  sleep 1
  if kill -0 "$pid" 2>/dev/null; then
    ok "superviseur nv lancé (PID $pid)"
    info "dashboard : http://<host>:$(nv_port) (jeton NV_TOKEN) · logs : ${0##*/} logs"
  else
    ko "le superviseur est mort aussitôt — voir $LOG_FILE"; return 1
  fi
}

cmd_stop() {
  local pid
  if ! pid="$(supervisor_pid)"; then
    ok "nv est déjà arrêté"; rm -f "$PID_FILE"; return 0
  fi
  hdr "Arrêt de nv (superviseur + bot enfant)…"
  kill "$pid" 2>/dev/null || true
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    kill -0 "$pid" 2>/dev/null || break
    sleep 1
  done
  kill -9 "$pid" 2>/dev/null || true
  rm -f "$PID_FILE"
  ok "nv arrêté"
}

cmd_restart() { cmd_stop; cmd_start; }

cmd_status() {
  hdr "nv — bot Telegram privé d'anime"
  local pid
  if pid="$(supervisor_pid)"; then
    printf " superviseur : ${C_GREEN}PID %s${C_RESET}\n" "$pid"
    local health
    health="$(curl -s -m 3 "http://127.0.0.1:$(nv_port)/api/health" 2>/dev/null || true)"
    if [ -n "$health" ]; then
      local state uptime
      state="$(printf '%s' "$health" | sed -n 's/.*"botState":"\([^"]*\)".*/\1/p')"
      uptime="$(printf '%s' "$health" | sed -n 's/.*"uptimeSeconds":\([0-9]*\).*/\1/p')"
      printf " dashboard  : ${C_GREEN}http://<host>:%s${C_RESET} — bot ${C_BOLD}%s${C_RESET} (uptime %s min)\n" \
        "$(nv_port)" "${state:-?}" "$(( ${uptime:-0} / 60 ))"
    else
      printf " dashboard  : ${C_RED}injoignable sur le port %s${C_RESET}\n" "$(nv_port)"
    fi
  else
    printf " superviseur : ${C_RED}arrêté${C_RESET}\n"
  fi
  printf " Telegram   : %s · owner : %s · sous-admins : %s\n" \
    "$([ -n "$(env_value NV_TELEGRAM_TOKEN)" ] && echo "${C_GREEN}configuré${C_RESET}" || echo "${C_RED}non configuré${C_RESET}")" \
    "$(env_masked NV_OWNER_ID)" \
    "$(nv_subadmin_count)"
  printf " liens      : %s\n" "$( [ -n "$(env_value NV_PUBLIC_URL)" ] && env_value NV_PUBLIC_URL || echo "${C_DIM}envoi direct < 50 Mo${C_RESET}")"
  [ -f "$LOG_FILE" ] && info "log : $LOG_FILE"
  return 0
}

cmd_logs() {
  [ -f "$LOG_FILE" ] || die "Pas de log (${LOG_FILE}) — nv a-t-il déjà tourné ?"
  if [ $# -ge 1 ]; then
    info "Filtre : $* (Ctrl+C pour quitter)"
    tail -n 200 -f "$LOG_FILE" | grep --line-buffered -iE "$*"
  else
    info "Suivi de ${LOG_FILE} (Ctrl+C pour quitter)"
    tail -n 100 -f "$LOG_FILE"
  fi
}

cmd_update() {
  hdr "Update nv (git + build + relance)"
  cmd_stop
  # Branche à suivre : NV_UPDATE_BRANCH si réglée, sinon la branche courante
  # du dépôt (HEAD détaché / dépôt propre → main). L'installateur comme le
  # sync PC poussent le contenu nv sur origin/main de nebula-p.
  local ref
  ref="$(env_value NV_UPDATE_BRANCH)"
  if [ -z "$ref" ]; then
    ref="$(git -C "$APP_DIR" rev-parse --abbrev-ref HEAD 2>/dev/null || true)"
    case "$ref" in HEAD|"") ref="main";; esac
  fi
  # 9.51 (audit P1.C) : les modifs locales sont STASHÉES avant le reset,
  # restaurées après le build — un update ne détruit plus le travail non
  # commité (conflit au pop : le stash est CONSERVÉ, jamais perdu).
  local stashed=0
  if [ -n "$(git -C "$APP_DIR" status --porcelain 2>/dev/null | head -n 20)" ]; then
    warn "modifs locales détectées — mise de côté (git stash)"
    git -C "$APP_DIR" stash push -u -m "nv-update $(date -u +%FT%TZ)" >/dev/null 2>&1 \
      && stashed=1 \
      || die "git stash impossible — update annulé (modifs locales protégées)"
  fi
  if ! ( cd "$APP_DIR" && git fetch origin "$ref" && git reset --hard "FETCH_HEAD" ); then
    [ "$stashed" = "1" ] && git -C "$APP_DIR" stash pop >/dev/null 2>&1
    die "git fetch/reset impossible (branche : $ref)"
  fi
  ok "code à jour ($(git -C "$APP_DIR" log -1 --format='%h'), branche $ref)"
  if ! build_nv; then
    [ "$stashed" = "1" ] && git -C "$APP_DIR" stash pop >/dev/null 2>&1
    die "build échoué"
  fi
  if [ "$stashed" = "1" ]; then
    git -C "$APP_DIR" stash pop >/dev/null 2>&1 \
      || warn "CONFLIT au restaurage : modifs CONSERVÉES dans git stash (git stash list)"
  fi
  cmd_start
}

# ─── env : assistant interactif (modèle `nebula env`) ──────────────────────
cmd_env() {
  local sub="${1:-menu}"
  case "$sub" in
    list)
      hdr "Contenu de nv/.env"
      [ -f "$ENV_FILE" ] || { warn "Aucun nv/.env — ${0##*/} env"; return 0; }
      for line in "${ENV_KEYS[@]}"; do
        local k desc; k="${line%%|*}"; desc="${line#*|}"
        printf " ${C_BOLD}%-24s${C_RESET} = %s\n    ${C_DIM}%s${C_RESET}\n" "$k" "$(env_masked "$k")" "$desc"
      done
      ;;
    set)
      [ $# -ge 3 ] || die "Usage: ${0##*/} env set CLE valeur"
      local val; val="$(env_trim "$3")"
      [ -n "$val" ] || die "Valeur vide — pour supprimer : ${0##*/} env unset $2"
      env_validate "$2" "$val" || exit 1
      env_upsert "$2" "$val"
      ;;
    get)
      [ $# -ge 2 ] || die "Usage: ${0##*/} env get CLE"
      env_value "$2"
      ;;
    unset)
      [ $# -ge 2 ] || die "Usage: ${0##*/} env unset CLE"
      local tmp="${ENV_FILE}.tmp"
      grep -vE "^$2=" "$ENV_FILE" 2>/dev/null > "$tmp" && mv "$tmp" "$ENV_FILE"
      chmod 600 "$ENV_FILE" 2>/dev/null || true
      ok "$2 supprimée de nv/.env"
      ;;
    edit)
      [ -f "$ENV_FILE" ] || touch "$ENV_FILE"; chmod 600 "$ENV_FILE"
      "${EDITOR:-nano}" "$ENV_FILE"
      ;;
    menu|*)
      hdr "Configuration nv/.env (assistant)"
      [ -f "$ENV_FILE" ] || { touch "$ENV_FILE"; chmod 600 "$ENV_FILE"; }
      while true; do
        echo
        local i=1
        for line in "${ENV_KEYS[@]}"; do
          local k desc; k="${line%%|*}"; desc="${line#*|}"
          printf " ${C_BOLD}%2d)${C_RESET} %-22s %s\n" "$i" "$k" "$(env_masked "$k")"
          i=$((i+1))
        done
        echo "  0) Terminer"
        echo
        read -r -p "Numéro de la clé à modifier (0=quitter, e=éditeur complet) : " choice
        [ "${choice:-0}" = "0" ] && break
        [ "${choice}" = "e" ] && { "${EDITOR:-nano}" "$ENV_FILE"; continue; }
        local chosen="" ck; i=1
        for line in "${ENV_KEYS[@]}"; do
          [ "${i}" = "${choice}" ] && chosen="${line%%|*}"
          i=$((i+1))
        done
        if [ -z "${chosen}" ]; then warn "Choix invalide."; continue; fi
        case "$chosen" in
          NV_TELEGRAM_TOKEN) info "Crée le bot si besoin : Telegram → @BotFather → /newbot";;
          NV_OWNER_ID)        info "Écris à @userinfobot : il répond ton id numérique";;
          NV_AUTHORIZED_USERS) info "Ids numériques des sous-admins ( @userinfobot ), séparés par des virgules";;
        esac
        read -r -p "Valeur pour ${chosen} (vide = supprimer) : " val
        val="$(env_trim "$val")"
        if [ -z "${val}" ]; then
          grep -vE "^${chosen}=" "$ENV_FILE" 2>/dev/null > "${ENV_FILE}.tmp" && mv "${ENV_FILE}.tmp" "$ENV_FILE"
          ok "${chosen} supprimée."
        else
          # Invalide → message + on reste dans l'assistant (pas d'écriture).
          if env_validate "$chosen" "$val"; then
            env_upsert "$chosen" "$val"
          fi
        fi
      done
      ok "Configuration terminée. Pense à : ${0##*/} restart"
      ;;
  esac
}

cmd_help() {
  cat <<EOF
${C_BOLD}nv${C_RESET} — bot Telegram d'anime multi-utilisateurs (projet séparé)

  ${C_CYAN}nv start${C_RESET}              Lance le superviseur (dashboard + bot enfant)
  ${C_CYAN}nv stop${C_RESET}               Arrête superviseur + bot
  ${C_CYAN}nv restart${C_RESET}            Relance
  ${C_CYAN}nv status${C_RESET}             État (superviseur, bot, Telegram, liens)
  ${C_CYAN}nv logs [filtre]${C_RESET}      Logs en direct (grep optionnel)
  ${C_CYAN}nv update${C_RESET}             git fetch/reset + build + relance
  ${C_CYAN}nv setup${C_RESET}              Dépendances (zéro install si déjà là) + build
  ${C_CYAN}nv env${C_RESET}                Assistant interactif du nv/.env
  ${C_CYAN}nv env set CLE valeur${C_RESET} Écriture directe (ex: nv env set NV_OWNER_ID 123)
  ${C_CYAN}nv env list${C_RESET}           Valeurs (secrets masqués)
  ${C_CYAN}nv emoji check${C_RESET}        Emojis custom : vérif collection + éligibilité
  ${C_CYAN}nv emoji deploy${C_RESET}       Crée le set Telegram + relève les ids
  ${C_CYAN}nv emoji ids${C_RESET}          Relit le set → ligne NV_CUSTOM_EMOJIS

Dashboard : http://<host>:$(nv_port) — jeton NV_TOKEN de nv/.env
Rôles     : NV_OWNER_ID (propriétaire) · NV_AUTHORIZED_USERS (sous-admins) ·
            les autres utilisateurs : accès normal, bannissables (nv/data/users.json)
EOF
}

cmd_emoji() {
  # 9.56 : workflow emojis custom (check | deploy | ids) — dist/nv-emoji.cjs,
  # même adaptateur Telegram que le bot (aucun second client).
  [ -f "${APP_DIR}/dist/nv-emoji.cjs" ] \
    || die "dist/nv-emoji.cjs absent — lance : nv setup (ou nv update)"
  ( cd "$APP_DIR" && exec node dist/nv-emoji.cjs "$@" )
}

case "${1:-help}" in
  emoji)   shift || true; cmd_emoji "$@" ;;
  start)   shift || true; cmd_start "$@" ;;
  stop)    shift || true; cmd_stop "$@" ;;
  restart) shift || true; cmd_restart "$@" ;;
  status)  shift || true; cmd_status "$@" ;;
  logs)    shift || true; cmd_logs "$@" ;;
  update)  shift || true; cmd_update "$@" ;;
  setup)   shift || true; cmd_setup "$@" ;;
  env)     shift || true; cmd_env "$@" ;;
  help|*)  cmd_help ;;
esac
