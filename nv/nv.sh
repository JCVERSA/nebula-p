#!/usr/bin/env bash
# nv — CLI du bot Telegram (projet séparé, dossier dédié).
#   nv/nv.sh start|stop|restart|status|logs|update
# Le superviseur (node dist/nv.cjs) gère lui-même le bot enfant ; cette CLI
# ne gère que le process superviseur — même modèle que manage.sh Nebula.
set -euo pipefail
cd "$(dirname "$0")/.."

PID_FILE="nv/data/nv.pid"
LOG_FILE="nv/data/nv.log"
PORT="${NV_PORT:-3002}"

C_BOLD="\033[1m"; C_CYAN="\033[36m"; C_GREEN="\033[32m"; C_RED="\033[31m"; C_RESET="\033[0m"
ok()   { printf " ✔ %s\n" "$1"; }
ko()   { printf " ✖ %s\n" "$1" >&2; }
hdr()  { printf "\n%s\n" "$1"; }

supervisor_pid() {
  [ -f "$PID_FILE" ] || return 1
  local pid
  pid="$(cat "$PID_FILE" 2>/dev/null || true)"
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null || return 1
  echo "$pid"
}

cmd_start() {
  if pid="$(supervisor_pid)"; then
    ok "nv tourne déjà (PID $pid) — ${0##*/} restart pour relancer"
    return 0
  fi
  mkdir -p nv/data
  if [ ! -f dist/nv.cjs ]; then
    ko "dist/nv.cjs manquant — lance d'abord : ${0##*/} update (ou npm run build)"
    return 1
  fi
  if [ ! -f nv/.env ]; then
    ko "nv/.env manquant — crée-le (NV_TOKEN, NV_TELEGRAM_TOKEN, NV_OWNER_ID)"
    return 1
  fi
  nohup node dist/nv.cjs >> "$LOG_FILE" 2>&1 &
  local pid=$!
  echo "$pid" > "$PID_FILE"
  sleep 1
  if kill -0 "$pid" 2>/dev/null; then
    ok "superviseur nv lancé (PID $pid, dashboard :$PORT)"
  else
    ko "le superviseur est mort aussitôt — voir $LOG_FILE"
    return 1
  fi
}

cmd_stop() {
  local pid
  if ! pid="$(supervisor_pid)"; then
    ok "nv est déjà arrêté"
    rm -f "$PID_FILE"
    return 0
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

cmd_status() {
  local pid
  if pid="$(supervisor_pid)"; then
    printf " %snv%s superviseur : %sPID %s%s\n" "$C_BOLD" "$C_RESET" "$C_GREEN" "$pid" "$C_RESET"
    curl -s -m 3 "http://127.0.0.1:${PORT}/api/health" \
      | node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>{try{const j=JSON.parse(d);console.log(` ✔ dashboard :$${j.botState} (uptime ${Math.floor(j.uptimeSeconds/60)} min)`)}catch{console.log(" ✖ dashboard injoignable")}})' 2>/dev/null \
      || echo " ✖ dashboard injoignable"
  else
    printf " %snv%s : %sarrêté%s\n" "$C_BOLD" "$C_RESET" "$C_RED" "$C_RESET"
  fi
}

cmd_logs() {
  [ -f "$LOG_FILE" ] || { echo "(aucun log : $LOG_FILE)"; exit 0; }
  hdr "Suivi de $LOG_FILE (Ctrl+C pour quitter)"
  tail -f "$LOG_FILE"
}

cmd_update() {
  hdr "Update nv (git fetch/reset + build)…"
  cmd_stop
  git fetch origin main
  git reset --hard FETCH_HEAD
  npm run build
  cmd_start
}

case "${1:-help}" in
  start)   cmd_start ;;
  stop)    cmd_stop ;;
  restart) cmd_stop; cmd_start ;;
  status)  cmd_status ;;
  logs)    cmd_logs ;;
  update)  cmd_update ;;
  *)
    cat <<EOF
${C_BOLD}nv${C_RESET} — bot Telegram privé d'anime (projet séparé)

  ${C_CYAN}nv/nv.sh start${C_RESET}    Lance le superviseur (dashboard + bot)
  ${C_CYAN}nv/nv.sh stop${C_RESET}     Arrête superviseur + bot
  ${C_CYAN}nv/nv.sh restart${C_RESET}  Relance
  ${C_CYAN}nv/nv.sh status${C_RESET}   État
  ${C_CYAN}nv/nv.sh logs${C_RESET}     Logs en direct
  ${C_CYAN}nv/nv.sh update${C_RESET}   git fetch/reset + build + relance

Dashboard : http://<host>:${PORT} (jeton NV_TOKEN de nv/.env)
EOF
    ;;
esac
