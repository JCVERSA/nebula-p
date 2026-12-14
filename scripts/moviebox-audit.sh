#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────
# moviebox-audit.sh · v0.4 — audit d'éligibilité MovieBox-api
# comme source potentielle pour le bot NV.
#
# JETABLE et AUTONOME : ne touche NI au dépôt, NI au bot NV, NI à
# sa config. Tout vit dans /tmp, tout est nettoyé à la sortie
# (sauf --keep). Le rapport est copié dans le dossier courant.
#
# Usage :
#   bash moviebox-audit.sh                    # audit complet (~5 min + build)
#   bash moviebox-audit.sh --watch            # + stabilité longue (60 × 60 s)
#   bash moviebox-audit.sh --titles "one piece, naruto"
#   bash moviebox-audit.sh --keep             # garde le build (service arrêté)
#   bash moviebox-audit.sh --base http://127.0.0.1:9119   # service déjà lancé
#   bash moviebox-audit.sh --no-build          # binaire déjà construit
#   bash moviebox-audit.sh --proxy socks5h://127.0.0.1:40000  # sortie via relais
#   (WARP en mode proxy : warp-cli mode proxy && warp-cli connect → 127.0.0.1:40000)
#
# ⚠ SÉCURITÉ : le service écoute 0.0.0.0 SANS authentification et
# avec CORS permissif. Le script prend un port aléatoire, le referme
# à la fin — mais pendant l'audit le port est exposé. Durée courte.
# ─────────────────────────────────────────────────────────────────
set -uo pipefail

TITLES_DEFAULT="one piece,naruto,attack on titan,jujutsu kaisen,frieren,dan da dan,spy x family,solo leveling"
TITLES="$TITLES_DEFAULT"
WATCH=0; KEEP=0; BASE=""; NO_BUILD=0; PROXY=
PORT=$((20000 + RANDOM % 20000))
REPORT="$(pwd)/moviebox-audit-report.txt"
WORK=""; SRV=""

# Bornes basses indicatives (nombre d'épisodes) — heuristique de
# complétude, marges volontairement généreuses.
declare -A MIN_EPS=(
  ["one piece"]=900 ["naruto"]=200 ["attack on titan"]=20
  ["jujutsu kaisen"]=20 ["frieren"]=20 ["dan da dan"]=10
  ["spy x family"]=10 ["solo leveling"]=10
)

PASS=0; FAIL=0; WARN=0
log()  { printf '%s\n' "$*" | tee -a "$REPORT"; }
hdr()  { printf '\n\033[1;35m══ %s ══\033[0m\n' "$*" | tee -a "$REPORT"; }
ok()   { PASS=$((PASS+1)); printf '  \033[32m✔ %s\033[0m\n' "$*" | tee -a "$REPORT"; }
bad()  { FAIL=$((FAIL+1)); printf '  \033[31m✘ %s\033[0m\n' "$*" | tee -a "$REPORT"; }
wrn()  { WARN=$((WARN+1)); printf '  \033[33m⚠ %s\033[0m\n' "$*" | tee -a "$REPORT"; }
inf()  { printf '  · %s\n' "$*" | tee -a "$REPORT"; }

cleanup() {
  if [ -n "${SRV:-}" ] && kill -0 "$SRV" 2>/dev/null; then
    kill "$SRV" 2>/dev/null; wait "$SRV" 2>/dev/null
    inf "service arrêté (port $PORT refermé)."
  fi
  if [ -n "${WORK:-}" ] && [ -d "$WORK" ] && [ "$KEEP" = 0 ]; then
    rm -rf "$WORK"; inf "dossier de travail $WORK supprimé."
  elif [ -n "${WORK:-}" ] && [ -d "$WORK" ]; then
    inf "--keep : build conservé dans $WORK (service ARRÊTÉ)."
  fi
}
trap cleanup EXIT INT TERM

while [ $# -gt 0 ]; do
  case "$1" in
    --watch)   WATCH=1 ;;
    --keep)    KEEP=1 ;;
    --no-build) NO_BUILD=1 ;;
    --titles)  TITLES="${2:-$TITLES_DEFAULT}"; shift ;;
    --base)    BASE="${2:-}"; shift ;;
    --port)    PORT="${2:-$PORT}"; shift ;;
    --proxy)   PROXY="${2:-}"; shift ;;
    *) echo "option inconnue : $1 (voir l'en-tête du script)"; exit 2 ;;
  esac
  shift
done

: > "$REPORT"
log "moviebox-audit v0.3 — $(date -u '+%Y-%m-%d %H:%M UTC')"
log "cible : MovieBox-api (IkuzaDev) — éligibilité comme source NV"

# ── 0. Pré-vol ──────────────────────────────────────────────────
hdr "0 · Pré-vol"
for c in curl python3; do
  command -v "$c" >/dev/null || { echo "il manque : $c (apt-get install -y $c)"; exit 2; }
done
ok "curl + python3 présents"

if [ -z "$BASE" ]; then
  if [ "$NO_BUILD" = 0 ]; then
    if ! command -v cargo >/dev/null; then
      echo "Rust absent. L'installer maintenant via rustup (profil minimal) ? [y/N]"
      read -r -t 20 ans || ans=""
      if [ "${ans:-n}" = "y" ] || [ "${ans:-n}" = "Y" ]; then
        curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal \
          || { echo "échec rustup — installe Rust à la main puis relance"; exit 2; }
        [ -f "$HOME/.cargo/env" ] && . "$HOME/.cargo/env"
        command -v cargo >/dev/null || { echo "cargo introuvable après install — rouvre un shell"; exit 2; }
      else
        echo "abandon : Rust est requis pour compiler MovieBox-api."
        echo "  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal"
        exit 2
      fi
    fi
    ok "toolchain Rust : $(rustc --version 2>/dev/null || echo '?')"
    # Linker C : cargo a besoin de `cc` — constaté VPS nu (build échoué
    # avec « ToolNotFound: failed to find tool "cc" »).
    if ! command -v cc >/dev/null 2>&1 && ! command -v gcc >/dev/null 2>&1; then
      wrn "aucun compilateur C (cc/gcc) — cargo ne peut pas linker."
      if command -v apt-get >/dev/null 2>&1; then
        echo "installer build-essential maintenant (~150 Mo) ? [y/N]"
        read -r -t 30 ans || ans=""
        if [ "${ans:-n}" = "y" ] || [ "${ans:-n}" = "Y" ]; then
          if apt-get update -qq && apt-get install -y -qq build-essential >/dev/null 2>&1; then
            ok "build-essential installé"
          else
            bad "échec apt — installe-le à la main : apt-get install -y build-essential"
            exit 2
          fi
        else
          bad "linker absent, build impossible. Commande : apt-get install -y build-essential"
          exit 2
        fi
      else
        bad "linker absent et pas d'apt — installe gcc à la main avant de relancer."
        exit 2
      fi
    else
      ok "linker C présent : $(command -v cc || command -v gcc)"
    fi
    # RAM + swap : le build (opt-level 3 + LTO) est gourmand ; sans swap
    # sur un 1 Go, OOM probable.
    AVAIL=$(awk '/MemAvailable/ {print int($2/1024)}' /proc/meminfo 2>/dev/null || echo 4096)
    SWAPS=$(swapon --show --noheadings 2>/dev/null | wc -l)
    if [ "${AVAIL:-4096}" -lt 1500 ] && [ "${SWAPS:-0}" -eq 0 ] && [ ! -f /swapfile ]; then
      wrn "RAM ~${AVAIL} Mo et aucun swap — risque d'OOM pendant le build."
      echo "créer un swap 2G maintenant (fallocate + mkswap + swapon) ? [y/N]"
      read -r -t 30 ans || ans=""
      if [ "${ans:-n}" = "y" ] || [ "${ans:-n}" = "Y" ]; then
        if fallocate -l 2G /swapfile 2>/dev/null || dd if=/dev/zero of=/swapfile bs=1M count=2048 status=none; then
          chmod 600 /swapfile && mkswap /swapfile >/dev/null 2>&1 && swapon /swapfile \
            && ok "swap 2G activé" || { wrn "échec swap — le build peut OOM (relance si ça meurt)."; rm -f /swapfile; }
        else
          wrn "échec création /swapfile — on tente le build sans swap."
        fi
      else
        wrn "sans swap : build risqué — relance le script si l'étape 1 meurt."
      fi
    fi
    FREEDF=$(df -Pk /tmp | awk 'NR==2 {print int($4/1024)}')
    [ "${FREEDF:-9999}" -lt 2000 ] && wrn "disque /tmp ~${FREEDF} Mo — le build veut ~2 Go."
  fi
fi

# ── Build + démarrage ───────────────────────────────────────────
if [ -z "$BASE" ]; then
  hdr "Démarrage du service"
  WORK=$(mktemp -d /tmp/moviebox-audit.XXXXXX)
  if [ "$NO_BUILD" = 0 ]; then
    git clone --depth 1 https://github.com/IkuzaDev/MovieBox-api.git "$WORK/src" 2>&1 | tail -1
    ( cd "$WORK/src" && timeout 900 cargo build --release ) > "$WORK/build.log" 2>&1
    if [ ! -x "$WORK/src/target/release/moviebox-api" ]; then
      bad "build échoué — fin de l'audit (log : $WORK/build.log, conservé)"
      KEEP=1; exit 1
    fi
    ok "compilé ($(du -h "$WORK/src/target/release/moviebox-api" | cut -f1))"
  else
    BIN=$(ls -1 "$WORK"/src/target/release/moviebox-api 2>/dev/null || ls -1 ./target/release/moviebox-api 2>/dev/null || true)
    [ -x "$BIN" ] || { bad "binaire introuvable (--no-build)"; exit 1; }
    ok "binaire existant : $BIN"
  fi
  BIN="$WORK/src/target/release/moviebox-api"
  PENV=()
  [ -n "$PROXY" ] && PENV+=(MOVIEBOX_PROXY="$PROXY") && \
    inf "sortie via proxy : $PROXY (l'API verra l'IP du relais, pas celle du VPS)"
  env "${PENV[@]}" PORT=$PORT RUST_LOG=info "$BIN" > "$WORK/svc.log" 2>&1 &
  SRV=$!
  inf "PID $SRV — écoute 0.0.0.0:$PORT (SANS auth) — refermé à la fin."
  UP=0
  for _ in $(seq 1 45); do
    curl -sS -o /dev/null --max-time 2 "http://127.0.0.1:$PORT/api/health" 2>/dev/null && { UP=1; break; }
    sleep 1
  done
  [ "$UP" = 1 ] && ok "service en ligne sur :$PORT" || { bad "service injoignable après 45 s"; tail -5 "$WORK/svc.log" | tee -a "$REPORT"; exit 1; }
  BASE="http://127.0.0.1:$PORT"
else
  hdr "Service externe fourni : $BASE"
fi

pyurl() { python3 -c 'import sys,urllib.parse;print(urllib.parse.quote(sys.argv[1]))' "$1"; }

# ── 1. Boot réel depuis CETTE machine ───────────────────────────
hdr "1 · Guest login depuis l'IP de cette machine"
EGR=$(curl -sS --max-time 15 "$BASE/api/egress" 2>/dev/null || echo "{}")
inf "egress vu par le service : $(printf '%s' "$EGR" | head -c 200)"
login_ok() {
  python3 -c 'import sys, json
try: d = json.loads(sys.argv[1])
except Exception: sys.exit(1)
sys.exit(0 if (d.get("ok") is True or str(d.get("code")) == "0") else 1)' "$1" 2>/dev/null
}
SEARCH="$BASE/api/search?q=$(pyurl 'one piece')&type=0"
RAW=$(curl -sS --max-time 30 -w '\n%{http_code}' "$SEARCH" 2>/dev/null || true)
CODE=${RAW##*$'\n'}; BODY=${RAW%$'\n'*}
if login_ok "$BODY"; then
  ok "guest login + recherche OK (le BFF accepte cette IP)"
else
  bad "recherche refusée : HTTP ${CODE:-?}"
  inf "réponse brute : $(printf '%s' "$BODY" | head -c 240)"
  [ -n "${WORK:-}" ] && [ -f "$WORK/svc.log" ] && \
    inf "boot log : $(grep -iE 'token|login|error|warn' "$WORK/svc.log" | tail -3 | tr '\n' ' ' | head -c 240)"
  # Bases upstream alternatives documentées par le README de MovieBox-api.
  # Le service lit MOVIEBOX_BASE au démarrage → redémarrage requis (pas de rebuild).
  FOUND_BASE=""
  if [ -n "${WORK:-}" ] && [ -x "${BIN:-}" ]; then
    for b in https://api.aoneroom.com https://api5.aoneroom.com https://api6.aoneroom.com https://api3.aoneroom.com; do
      inf "nouvel essai upstream : MOVIEBOX_BASE=$b"
      kill "$SRV" 2>/dev/null; wait "$SRV" 2>/dev/null
      PENV2=(MOVIEBOX_BASE="$b")
      [ -n "$PROXY" ] && PENV2+=(MOVIEBOX_PROXY="$PROXY")
      env "${PENV2[@]}" PORT=$PORT RUST_LOG=info "$BIN" >> "$WORK/svc.log" 2>&1 &
      SRV=$!
      UP=0
      for _ in $(seq 1 30); do
        curl -sS -o /dev/null --max-time 2 "$BASE/api/health" 2>/dev/null && { UP=1; break; }
        sleep 1
      done
      [ "$UP" = 1 ] || { inf "  pas démarré avec cette base"; continue; }
      RAW2=$(curl -sS --max-time 30 "$SEARCH" 2>/dev/null || true)
      if login_ok "$RAW2"; then
        ok "guest login OK via MOVIEBOX_BASE=$b — l'audit continue sur cette base"
        FOUND_BASE="$b"
        break
      fi
      inf "  toujours KO : $(printf '%s' "$RAW2" | head -c 160)"
    done
  fi
  if [ -z "$FOUND_BASE" ]; then
    bad "guest login KO sur toutes les bases — l'upstream MovieBox refuse cette IP ou le protocole a changé."
    log "→ VERDICT d'office : ROUGE pour cette machine ( même conclusion attendue pour tout client du même upstream )."
    exit 1
  fi
fi

# ── 2. Couverture animé ─────────────────────────────────────────
hdr "2 · Couverture animé ($(printf '%s' "$TITLES" | tr ',' ' '))"
mapfile -t TL < <(printf '%s' "$TITLES" | tr ',' '\n' | sed 's/^ *//;s/ *$//' | grep -v '^$')
TOTAL_T=${#TL[@]}
declare -A FOUND=()
for t in "${TL[@]}"; do
  RAW=$(curl -sS --max-time 25 "$BASE/api/search?q=$(pyurl "$t")&type=0" 2>/dev/null || true)
  L=$(python3 - "$t" "$RAW" <<'PY'
import sys, json
q, raw = sys.argv[1], sys.argv[2]
try: d = json.loads(raw)
except Exception: print("ERR|json invalide|-"); raise SystemExit
subs = []
for r in ((d.get("data") or {}).get("results") or []):
    subs += r.get("subjects") or []
an = [s for s in subs if str(s.get("subjectType")) == "8"]
pick = an[0] if an else (subs[0] if subs else None)
if not pick: print("NONE|%s|-" % q); raise SystemExit
print("%s|%s|%s" % (pick.get("subjectId"), str(pick.get("title"))[:48].replace("|"," "), pick.get("subjectType")))
PY
)
  ID=$(printf '%s' "$L" | cut -d'|' -f1); TI=$(printf '%s' "$L" | cut -d'|' -f2); TY=$(printf '%s' "$L" | cut -d'|' -f3)
  if [ "$ID" = "NONE" ] || [ "$ID" = "ERR" ]; then
    bad "$t : introuvable ($TI)"
    continue
  fi
  FOUND["$t"]="$ID"
  RAW=$(curl -sS --max-time 25 "$BASE/api/movie/$ID/seasons" 2>/dev/null || true)
  S=$(python3 - "$RAW" <<'PY'
import sys, json
try: d = json.loads(sys.argv[1])
except Exception: print("ERR|0|0|json invalide"); raise SystemExit
node = d.get("data") if isinstance(d.get("data"), (dict, list)) else d
rows = None
if isinstance(node, dict):
    for k in ("seasons","items","list","seasonList","result"):
        if isinstance(node.get(k), list): rows = node[k]; break
elif isinstance(node, list): rows = node
if rows is None:
    print("SHAPE|0|0|" + json.dumps(d, ensure_ascii=False)[:180].replace("|"," ")); raise SystemExit
tot = 0; det = []
for i, s in enumerate(rows):
    if isinstance(s, dict):
        n = s.get("episodeCount") or s.get("episode_count") or s.get("episodes") or s.get("count") or 0
        try: n = int(n)
        except Exception: n = 0
        tot += n
        if len(det) < 10: det.append("S%s:%s" % (s.get("season", s.get("seasonNum", s.get("seasonNumber", i+1))), n))
    elif isinstance(s, int): tot += s
print("OK|%d|%d|%s" % (len(rows), tot, ",".join(det) if det else "-"))
PY
)
  ST=$(printf '%s' "$S" | cut -d'|' -f1); NS=$(printf '%s' "$S" | cut -d'|' -f2); NE=$(printf '%s' "$S" | cut -d'|' -f3); DE=$(printf '%s' "$S" | cut -d'|' -f4-)
  [ "$TY" = "8" ] || wrn "$t : trouvé mais subjectType=$TY (pas marqué anime)"
  if [ "$ST" = "OK" ] && [ "${NS:-0}" -gt 0 ] && [ "${NE:-0}" -gt 0 ]; then
    ok "$t → « $TI » · $NS saisons · ~$NE ép. ($DE)"
    LOW=""
    for k in "${!MIN_EPS[@]}"; do
      printf '%s' "$t" | grep -qi "$k" && LOW="${MIN_EPS[$k]}"
    done
    if [ -n "$LOW" ] && [ "${NE:-0}" -lt "$LOW" ]; then
      wrn "$t : $NE ép. < borne indicative $LOW — catalogue possiblement incomplet"
    fi
  else
    bad "$t → « $TI » · saisons illisibles/vides ($S)"
  fi
done
[ "${#FOUND[@]}" -ge 6 ] && ok "couverture : ${#FOUND[@]}/$TOTAL_T titres anime trouvés" \
                       || wrn "couverture : seulement ${#FOUND[@]}/$TOTAL_T titres anime trouvés"
[ "${#FOUND[@]}" -eq 0 ] && { bad "aucun titre trouvé — inutile d'aller plus loin"; exit 1; }

# ── 3. Langues FR (dubs + sous-titres) ──────────────────────────
hdr "3 · VF / VOSTFR — dubs et sous-titres"
ANY_DUB=0; ANY_SUB=0; N=0
for t in "${!FOUND[@]}"; do
  N=$((N+1)); [ "$N" -gt 3 ] && break
  ID=${FOUND[$t]}
  RAW=$(curl -sS --max-time 25 "$BASE/api/movie/$ID/dubs" 2>/dev/null || true)
  D=$(python3 - "$RAW" <<'PY'
import sys, json, re
try: d = json.loads(sys.argv[1])
except Exception: print("ERR|(json invalide)"); raise SystemExit
s = json.dumps(d, ensure_ascii=False)
hits = re.findall(r'[^",{}\[\]]*(?i:fran[cç]ais|french|vostfr|vf|fr)[^",{}\[\]]*', s)
hits = [h.strip() for h in hits if h.strip() and len(h.strip())>1][:6]
if hits: print("OUI|" + " ; ".join(hits))
else:
    names = re.findall(r'"(?:name|language|lang|title|dubName)"\s*:\s*"([^"]{1,24})"', s)
    print("NON|" + (", ".join(sorted(set(names))[:12]) if names else s[:160]))
PY
)
  RAW=$(curl -sS --max-time 25 "$BASE/api/movie/$ID/subtitles" 2>/dev/null || true)
  U=$(python3 - "$RAW" <<'PY'
import sys, json, re
try: d = json.loads(sys.argv[1])
except Exception: print("ERR|(json invalide)"); raise SystemExit
s = json.dumps(d, ensure_ascii=False)
m = re.search(r'(?i)fran[cç]ais|french|vostfr|\bfr\b', s)
names = re.findall(r'"(?:language|lang|name|label)"\s*:\s*"([^"]{1,24})"', s)
print(("OUI|" if m else "NON|") + (", ".join(sorted(set(names))[:12]) if names else s[:160]))
PY
)
  inf "$t — dubs   : $(printf '%s' "$D" | head -c 160)"
  inf "$t — soustit : $(printf '%s' "$U" | head -c 160)"
  case "$D" in OUI*) ANY_DUB=1 ;; esac
  case "$U" in OUI*) ANY_SUB=1 ;; esac
done
if [ "$ANY_DUB" = 1 ] || [ "$ANY_SUB" = 1 ]; then
  ok "langue FR présente (dub=$ANY_DUB, soustitres=$ANY_SUB)"
else
  bad "AUCUNE trace de FR (dubs ni sous-titres) — rédhibitoire pour NV (NV_DEFAULT_LANG=VF)"
fi

# ── 4. Qualité + débit ──────────────────────────────────────────
hdr "4 · Résolutions et débit réel"
FIRST=""
for t in "${!FOUND[@]}"; do FIRST=${FOUND[$t]}; break; done
RAW=$(curl -sS --max-time 25 "$BASE/api/movie/$FIRST/stream?resolution=1080" 2>/dev/null || true)
S=$(python3 - "$RAW" <<'PY'
import sys, json
try: d = json.loads(sys.argv[1])
except Exception: print("ERR||json invalide"); raise SystemExit
out = []
def walk(o):
    if isinstance(o, dict):
        p = o.get("proxy")
        if isinstance(p, str) and p.startswith("/"):
            out.append((str(o.get("resolution","?")), p))
        for v in o.values(): walk(v)
    elif isinstance(o, list):
        for v in o: walk(v)
walk(d)
if not out: print("NONE||" + json.dumps(d, ensure_ascii=False)[:160].replace("|"," ")); raise SystemExit
print("OK|%s|%s" % (",".join(sorted({r for r,_ in out})), out[0][1]))
PY
)
ST=$(printf '%s' "$S" | cut -d'|' -f1); RES=$(printf '%s' "$S" | cut -d'|' -f2); PROXY=$(printf '%s' "$S" | cut -d'|' -f3)
if [ "$ST" != "OK" ]; then
  bad "aucun flux jouable ($S)"
else
  ok "renditions jouables : $RES"
  inf "proxy : $PROXY"
  SPD=$(curl -sS --max-time 90 -r 0-20971519 -o /dev/null \
        -w '%{speed_download}' "$BASE$PROXY" 2>/dev/null || echo 0)
  MO=$(python3 -c "print(round($SPD/1048576, 2))" 2>/dev/null || echo "?")
  if python3 -c "import sys; sys.exit(0 if float('$MO' or 0) >= 1.0 else 1)" 2>/dev/null; then
    ok "débit mesuré : $MO Mo/s sur 20 Mo (≥ 1 Mo/s)"
  else
    wrn "débit mesuré : $MO Mo/s — lent pour des downloads NV"
  fi
fi

# ── 5. Stabilité ────────────────────────────────────────────────
hdr "5 · Stabilité (sollicitation répétée)"
N_ITER=5; SLEEP=10
[ "$WATCH" = 1 ] && { N_ITER=60; SLEEP=60; }
inf "$N_ITER itérations espacées de ${SLEEP}s (search + stream)…"
ERRS=0
for i in $(seq 1 "$N_ITER"); do
  curl -sS --max-time 25 "$BASE/api/search?q=$(pyurl 'one piece')&type=0" >/dev/null 2>&1 || ERRS=$((ERRS+1))
  curl -sS --max-time 25 "$BASE/api/movie/$FIRST/stream?resolution=720" >/dev/null 2>&1 || ERRS=$((ERRS+1))
  [ "$i" = "$N_ITER" ] || sleep "$SLEEP"
done
if [ "$ERRS" = 0 ]; then
  ok "$N_ITER itérations, zéro échec transport"
else
  bad "$ERRS échecs sur $N_ITER itérations"
fi
if [ -f "$WORK/svc.log" ]; then
  W=$(grep -ciE 'warn|error|failed' "$WORK/svc.log" 2>/dev/null || echo 0)
  inf "log service : $W lignes warn/error — extrait :"
  grep -iE 'warn|error|failed' "$WORK/svc.log" 2>/dev/null | tail -4 | sed 's/^/    /' | tee -a "$REPORT" || true
fi

# ── Verdict ─────────────────────────────────────────────────────
hdr "VERDICT"
log "checks : $PASS ok · $WARN avertissements · $FAIL échecs"
if [ "$FAIL" -eq 0 ] && [ "$WARN" -le 1 ]; then
  log "→ VERT : éligible comme source optionnelle (drapeau OFF par défaut, sama inchangé). À rediscuter avec le rapport complet."
elif [ "$FAIL" -gt 0 ]; then
  log "→ ROUGE : au moins un échec bloquant (voir ci-dessus) — pas pour NV en l'état."
else
  log "→ ORANGE : aucune panne franche mais des avertissements — arbitrable selon leur nature."
fi
log "rapport complet : $REPORT"
log "⚠ rappel : si le service devait rester en prod, firewall obligatoire (il n'a AUCUNE auth)."
