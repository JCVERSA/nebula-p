#!/bin/sh
# ============================================================================
#  nv — bot Telegram privé de téléchargement d'anime
#  Script d'installation en une ligne (modèle scripts/install.sh de Nebula)
#
#  Usage (depuis n'importe quel VPS/conteneur Debian/Ubuntu) :
#    curl -fsSL "https://raw.githubusercontent.com/JCVERSA/nebula-p/main/scripts/install-nv.sh" | sh
#
#  Ou en interactif (recommandé — permet de configurer nv/.env à la fin) :
#    sh -c "$(curl -fsSL https://raw.githubusercontent.com/JCVERSA/nebula-p/main/scripts/install-nv.sh)"
#
#  Idempotent : le relancer met à jour l'installation.
#  nv vit dans le MÊME dépôt que Nebula (dossier nv/, projet séparé) :
#    - si Nebula est déjà installé → les dépendances sont PARTAGÉES,
#      zéro npm install, juste le build esbuild (~1 s) ;
#    - sinon → installation complète du dépôt (install plafonnée en RAM).
#
#  À la fin, la commande `nv` est disponible partout (voir: nv help).
# ============================================================================
set -eu

REPO_URL="https://github.com/JCVERSA/nebula-p"
BRANCH="main"

export LC_ALL=C.UTF-8 LANG=C.UTF-8

# Options : --dir /home/x, --skip-build (tests)
while [ $# -gt 0 ]; do
  case "$1" in
    --dir) [ $# -ge 2 ] || { printf 'ERREUR: --dir nécessite un chemin\n' >&2; exit 1; }
           NV_INSTALL_DIR="$2"; shift 2 ;;
    --skip-build) NV_SKIP_BUILD=1; shift ;;
    --help|-h)
      sed -n '2,16p' "$0" 2>/dev/null || echo "See https://github.com/JCVERSA/nebula-p"
      exit 0 ;;
    *) printf 'Unknown option: %s (try --help)\n' "$1" >&2; exit 1 ;;
  esac
done

step()   { printf '\n\033[1;36m==> %s\033[0m\n' "$1"; }
ok()     { printf '\033[1;32mOK\033[0m %s\n' "$1"; }
warn()   { printf '\033[1;33m!!\033[0m %s\n' "$1"; }
fail()   { printf '\033[1;31mERREUR:\033[0m %s\n' "$1" >&2; exit 1; }

have_tty() { [ -t 0 ] || [ -t 1 ]; }
ask_yes_no() { # $1 question, défaut non
  have_tty || return 1
  printf '%s [y/N] ' "$1"
  IFS= read -r answer < /dev/tty || return 1
  case "$answer" in [Yy]|[Yy][Ee][Ss]) return 0 ;; *) return 1 ;; esac
}

APT=""
APT_UPDATED=0
apt_install() { # $@ = paquets ; return 1 si échec
  [ -n "$APT" ] || return 1
  if [ "$APT_UPDATED" -eq 0 ]; then
    DEBIAN_FRONTEND=noninteractive $APT update -qq >/dev/null 2>&1 \
      || warn "apt update a échoué — on tente l'installation quand même."
    APT_UPDATED=1
  fi
  DEBIAN_FRONTEND=noninteractive $APT install -y -qq "$@" >/dev/null 2>&1 && return 0
  warn "Installation silencieuse de '$*' échouée — retry en mode détaillé…"
  DEBIAN_FRONTEND=noninteractive $APT install -y "$@" || return 1
}

# ---------------------------------------------------------------------------
step "1/7 · Vérifications de base"
# ---------------------------------------------------------------------------
[ "$(uname -s)" = "Linux" ] || fail "Ce script cible Linux (détecté: $(uname -s))."
case "$(uname -m)" in
  x86_64|aarch64|arm64) ok "Architecture: $(uname -m)" ;;
  *) warn "Architecture non testée: $(uname -m) — on continue, sans garantie." ;;
esac

if [ "$(id -u)" -eq 0 ]; then
  INSTALL_DIR="${NV_INSTALL_DIR:-/root/p}"
  BIN_DIR="/usr/local/bin"
else
  INSTALL_DIR="${NV_INSTALL_DIR:-$HOME/nebula}"
  BIN_DIR="$HOME/.local/bin"
  warn "Mode non-root: installation dans ${INSTALL_DIR} et ${BIN_DIR}."
fi
printf '    Dossier cible : %s\n    Commande      : %s/nv\n' "$INSTALL_DIR" "$BIN_DIR"

avail_mb="$(df -Pm "${INSTALL_DIR%/*}" 2>/dev/null | awk 'NR==2{print $4}')"
case "$avail_mb" in
  ''|*[!0-9]*) ;;
  *) [ "$avail_mb" -ge 800 ] || fail "Espace disque insuffisant (${avail_mb} Mo libres — il faut ~800 Mo)." ;;
esac

command -v curl >/dev/null 2>&1 || fail "curl est introuvable — installe-le d'abord (apt install curl)."
command -v apt-get >/dev/null 2>&1 && APT="apt-get"
if ! command -v git >/dev/null 2>&1; then
  [ -n "$APT" ] || fail "git est introuvable et apt-get absent — installe git manuellement."
  [ "$(id -u)" -eq 0 ] || fail "git est introuvable — passe en root (apt install git) puis relance ce script."
  step "· Installation de git"
  apt_install git || fail "Installation de git impossible."
fi
ok "git $(git --version 2>/dev/null | awk '{print $3}')"

# ---------------------------------------------------------------------------
step "2/7 · Node.js (>= 22)"
# ---------------------------------------------------------------------------
NODE_MAJOR=0
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR="$(node -v | tr -d 'v' | cut -d. -f1)"
fi
if [ "$NODE_MAJOR" -lt 22 ]; then
  if [ -n "$APT" ] && [ "$(id -u)" -eq 0 ]; then
    warn "Node.js absent ou trop ancien (${NODE_MAJOR:-aucun}) — installation via NodeSource 22.x…"
    curl -fsSL https://deb.nodesource.com/setup_22.x | sh - >/dev/null || fail "Échec du setup NodeSource."
    apt_install nodejs || fail "Installation de nodejs impossible."
    NODE_MAJOR="$(node -v | tr -d 'v' | cut -d. -f1)"
  else
    fail "Node.js >= 22 requis (root+apt indisponibles pour l'auto-install). Installe-le: https://nodejs.org puis relance."
  fi
fi
[ "$NODE_MAJOR" -ge 22 ] || fail "Node.js ${NODE_MAJOR} détecté — il faut >= 22."
ok "node $(node -v) / npm $(npm -v)"

# ---------------------------------------------------------------------------
step "3/7 · ffmpeg (requis — remux des épisodes)"
# ---------------------------------------------------------------------------
if command -v ffmpeg >/dev/null 2>&1; then
  ok "ffmpeg $(ffmpeg -version 2>/dev/null | head -1 | awk '{print $3}')"
elif [ -n "$APT" ] && [ "$(id -u)" -eq 0 ]; then
  apt_install ffmpeg && ok "ffmpeg installé" \
    || fail "Installation ffmpeg impossible — apt install ffmpeg puis relance."
else
  fail "ffmpeg absent (pas de root/apt) — requis pour assembler les épisodes."
fi

# ---------------------------------------------------------------------------
step "4/7 · cloudflared (tunnel — optionnel, best-effort)"
# ---------------------------------------------------------------------------
# Sert UNIQUEMENT à publier les liens d'épisodes (NV_PUBLIC_URL) sans port
# ouvert. Jamais fatal : nv fonctionne en envoi direct (< 50 Mo) sans tunnel.
if command -v cloudflared >/dev/null 2>&1; then
  ok "cloudflared $(cloudflared --version 2>/dev/null | awk '{print $3}') déjà présent"
elif [ -n "$APT" ] && [ "$(id -u)" -eq 0 ]; then
  CFD_LIST="/etc/apt/sources.list.d/cloudflared.list"
  if [ ! -f "$CFD_LIST" ]; then
    mkdir -p --mode=0755 /usr/share/keyrings 2>/dev/null || true
    if curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg -o /usr/share/keyrings/cloudflare-main.gpg 2>/dev/null; then
      printf 'deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main\n' > "$CFD_LIST"
      APT_UPDATED=0
    else
      warn "clé GPG Cloudflare injoignable — cloudflared non installé (optionnel)."
    fi
  fi
  if [ -f "$CFD_LIST" ]; then
    apt_install cloudflared && ok "cloudflared installé (mise en service: cloudflared service install <TOKEN>)" \
      || warn "Installation cloudflared impossible — optionnel, on continue."
  fi
else
  warn "cloudflared absent (pas de root/apt) — liens publics impossibles sans installation manuelle"
fi

# ---------------------------------------------------------------------------
step "5/7 · Récupération du code"
# ---------------------------------------------------------------------------
if [ -d "$INSTALL_DIR/.git" ]; then
  CUR_REMOTE="$(git -C "$INSTALL_DIR" remote get-url origin 2>/dev/null || true)"
  case "$CUR_REMOTE" in
    "$REPO_URL"|"$REPO_URL.git"|'')
      ok "Dépôt déjà présent — mise à jour (git pull --ff-only)…"
      git -C "$INSTALL_DIR" config pull.ff only
      git -C "$INSTALL_DIR" pull --ff-only origin "$BRANCH" \
        || warn "Pull refusé (modifications locales ?) — on continue avec le code actuel."
      ;;
    *)
      warn "Dépôt existant lié à $CUR_REMOTE — re-liaison vers $REPO_URL…"
      git -C "$INSTALL_DIR" remote set-url origin "$REPO_URL.git" || fail "Impossible de changer l'origin."
      git -C "$INSTALL_DIR" fetch origin "$BRANCH" || fail "Fetch impossible."
      if [ -z "$(git -C "$INSTALL_DIR" status --porcelain 2>/dev/null)" ]; then
        git -C "$INSTALL_DIR" checkout -B "$BRANCH" "origin/$BRANCH" >/dev/null 2>&1 \
          || git -C "$INSTALL_DIR" reset --hard "origin/$BRANCH" >/dev/null 2>&1 \
          || warn "Alignement impossible — code actuel conservé."
      else
        warn "Arbre local modifié — PAS de reset automatique (git stash, puis relance)."
      fi
      ;;
  esac
else
  mkdir -p "$INSTALL_DIR"
  [ -z "$(ls -A "$INSTALL_DIR" 2>/dev/null)" ] || fail "$INSTALL_DIR n'est pas vide et n'est pas un dépôt git."
  git clone --depth 1 --single-branch -b "$BRANCH" "$REPO_URL" "$INSTALL_DIR" || fail "Clonage impossible (réseau ?)."
  git -C "$INSTALL_DIR" config pull.ff only
  ok "Dépôt cloné ($(git -C "$INSTALL_DIR" log -1 --format='%h'))."
fi
[ -f "$INSTALL_DIR/nv/nv.sh" ] || fail "Le dépôt ne contient pas nv/ (branche $BRANCH à jour ?)."

# ---------------------------------------------------------------------------
step "6/7 · Commande 'nv' + dépendances + build"
# ---------------------------------------------------------------------------
mkdir -p "$BIN_DIR"
ln -sf "$INSTALL_DIR/nv/nv.sh" "$BIN_DIR/nv"
chmod +x "$INSTALL_DIR/nv/nv.sh"
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *)
    for prof in "$HOME/.profile" "$HOME/.bashrc"; do
      [ -f "$prof" ] && ! grep -q "PATH=\"$BIN_DIR" "$prof" 2>/dev/null && \
        printf '\n# Added by nv installer\nPATH="%s:$PATH"\n' "$BIN_DIR" >> "$prof" && break || true
    done
    PATH="$BIN_DIR:$PATH"
    warn "$BIN_DIR ajouté au PATH (recharge ta session ou: source ~/.profile)."
    ;;
esac
ok "Commande \`nv\` installée → $BIN_DIR/nv"

if [ "${NV_SKIP_BUILD:-0}" = "1" ]; then
  warn "NV_SKIP_BUILD=1 — dépendances + build sautés (mode test)."
else
  # Dépendances PARTAGÉES avec Nebula : si node_modules est déjà là
  # (déploiement existant), RIEN à installer — la promesse « lightweight ».
  if [ -d "$INSTALL_DIR/node_modules/axios" ] && [ -d "$INSTALL_DIR/node_modules/esbuild" ]; then
    ok "Dépendances déjà présentes — zéro installation (partagées avec le déploiement)."
  else
    # Install plafonnée en RAM (jamais de npm ci brut — leçon OOM 9.22b :
    # conteneurs ~1 Go). Heap plafonnée + téléchargements sérialisés.
    NV_NPM_MEMORY_MB="${NV_NPM_MEMORY_MB:-384}"
    printf '    npm install (heap plafonnée à %s Mo — conteneur basse RAM)…\n' "$NV_NPM_MEMORY_MB"
    ( cd "$INSTALL_DIR" && NODE_OPTIONS="--max-old-space-size=$NV_NPM_MEMORY_MB" \
        npm install --no-audit --no-fund --prefer-offline --no-progress --maxsockets 3 2>&1 \
        | tail -n 5 | sed 's/^/    /' ) || fail "npm install a échoué."
  fi
  "$INSTALL_DIR/nv/nv.sh" setup || fail "Échec du build nv (voir ci-dessus)."
fi

# ---------------------------------------------------------------------------
step "7/7 · Configuration nv/.env (assistant interactif)"
# ---------------------------------------------------------------------------
if [ ! -f "$INSTALL_DIR/nv/.env" ]; then
  touch "$INSTALL_DIR/nv/.env"
  chmod 600 "$INSTALL_DIR/nv/.env" 2>/dev/null || true
  ok "nv/.env créé (permissions 600)."
  if ask_yes_no "Configurer nv maintenant (jeton Telegram + ton id) ?"; then
    "$INSTALL_DIR/nv/nv.sh" env || warn "Assistant interrompu — relance: nv env"
  else
    printf '    Plus tard : \033[1mnv env\033[0m (ou: nv env set NV_TELEGRAM_TOKEN <jeton>)\n'
  fi
else
  ok "nv/.env déjà présent (conservé — aucune modification)."
fi

printf '\n'
printf '\033[1;36m=====================================================\033[0m\n'
printf '\033[1m  nv installé avec succès 🎉\033[0m\n'
printf '\033[1;36m=====================================================\033[0m\n'
printf '  Dossier      : %s\n' "$INSTALL_DIR/nv"
printf '  Version      : %s (%s)\n' "$(git -C "$INSTALL_DIR" log -1 --format='%h')" "$BRANCH"
printf '  Commande     : nv  (essaye: nv help)\n'
printf '\n'
if ask_yes_no "Démarrer nv maintenant ?"; then
  "$INSTALL_DIR/nv/nv.sh" start || warn "Démarrage échoué — voir: nv logs"
else
  printf '    Démarrage : \033[1mnv start\033[0m\n'
fi
