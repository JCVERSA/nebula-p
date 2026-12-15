/* ═══════════════════════════════════════════════════════════════════
   NV Control — core.js (9.59, refonte multi-pages)
   Socle partagé par les 17 pages : couche /api/* (JSON + sessions),
   toast, identité + permissions effectives, utilitaires DOM sûrs,
   formatage, polling. ES5 volontaire (même convention que l'ex-SPA),
   rendu par textContent — jamais d'innerHTML avec des données.
   Le serveur reste la SEULE barrière : masquer un lien ici n'est
   qu'un confort d'affichage.
   ═══════════════════════════════════════════════════════════════════ */
"use strict";
window.NVC = (function () {
  var KEY_LOGIN_MODE = "nv-me-pref-loginmode";
  var me = null; /* identité /api/auth/me */

  /* ── Couche API ─────────────────────────────────────────────── */
  function api(path, opts) {
    opts = opts || {};
    return fetch(path, {
      method: opts.method || "GET",
      credentials: "same-origin",
      headers: opts.body != null ? { "Content-Type": "application/json" } : {},
      body: opts.body != null ? JSON.stringify(opts.body) : undefined,
    }).then(
      function (r) {
        /* session expirée / jamais ouverte → retour à la connexion */
        if (r.status === 401 && path !== "/api/auth/login") {
          goLogin();
        }
        var ct = r.headers.get("content-type") || "";
        var p =
          ct.indexOf("application/json") !== -1
            ? r.json()
            : r.text().then(function () {
                return {};
              });
        return p.then(function (d) {
          return { ok: r.ok, status: r.status, d: d };
        });
      },
      function () {
        return { ok: false, status: 0, d: {} };
      },
    );
  }
  function jget(path) {
    return api(path);
  }
  function jpost(path, body) {
    return api(path, { method: "POST", body: body == null ? {} : body });
  }
  function goLogin() {
    /* 9.59b : DÉJÀ sur la page de connexion → ne jamais re-rediriger,
       sinon chaque 401 rechargerait login.html en boucle infinie. */
    if (/(^|\/)login\.html$/.test(window.location.pathname)) return;
    window.location.href = loginUrl();
  }

  /* ── Toast ──────────────────────────────────────────────────── */
  function toast(msg, kind) {
    var host = document.getElementById("toastHost");
    if (!host) return;
    host.hidden = false;
    var t = document.createElement("div");
    t.className = "toast " + (kind || "");
    t.textContent = msg;
    host.appendChild(t);
    setTimeout(function () {
      t.classList.add("sink");
      setTimeout(function () {
        t.remove();
        if (!host.firstChild) host.hidden = true;
      }, 300);
    }, 4200);
  }

  /* ── DOM sûr ────────────────────────────────────────────────── */
  function $(sel) {
    return document.querySelector(sel);
  }
  function $all(sel) {
    return Array.prototype.slice.call(document.querySelectorAll(sel));
  }
  function el(tag, cls, txt) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (txt != null) e.textContent = txt;
    return e;
  }

  /* ── Identité / permissions effectives ──────────────────────── */
  function setMe(m) {
    me = m || null;
  }
  function getMe() {
    return me;
  }
  function isOwner() {
    return !!(me && me.kind === "owner");
  }
  function hasPerm(p) {
    if (isOwner()) return true; /* le propriétaire a tout — jamais restreint côté front */
    return !!(me && (me.permissions || []).indexOf(p) !== -1);
  }
  function name() {
    return isOwner() ? "Propriétaire" : (me && me.username) || "Admin";
  }

  /* ── Formatage ──────────────────────────────────────────────── */
  function pad2(n) {
    return n < 10 ? "0" + n : String(n);
  }
  function fmtDate(v) {
    if (!v) return "—";
    var d = new Date(v);
    if (isNaN(d.getTime())) return "—";
    return (
      pad2(d.getDate()) +
      "/" +
      pad2(d.getMonth() + 1) +
      "/" +
      d.getFullYear() +
      " " +
      pad2(d.getHours()) +
      ":" +
      pad2(d.getMinutes()) +
      ":" +
      pad2(d.getSeconds())
    );
  }
  function fmtDur(sec) {
    if (sec == null) return "—";
    sec = Math.max(0, Math.round(sec));
    var h = Math.floor(sec / 3600),
      m = Math.floor((sec % 3600) / 60),
      s = sec % 60;
    if (h) return h + "h" + (m < 10 ? "0" : "") + m + "m";
    if (m) return m + "m" + (s < 10 ? "0" : "") + s + "s";
    return s + "s";
  }
  function fmtBytes(b) {
    if (b == null) return "—";
    var u = ["o", "Ko", "Mo", "Go", "To"],
      i = 0;
    while (b >= 1024 && i < u.length - 1) {
      b /= 1024;
      i++;
    }
    return Math.round(b * 10) / 10 + " " + u[i];
  }
  function fmtNum(n) {
    if (n == null) return "—";
    return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  }
  function pct(a, b) {
    if (!b) return 0;
    return Math.round((a / b) * 100);
  }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  /* ── Modale utilitaire ──────────────────────────────────────── */
  function modalShell(title, sub) {
    closeModal();
    var back = el("div", "modal-back");
    back.id = "nvModalBack";
    var box = el("div", "modal");
    box.appendChild(el("h3", null, title));
    if (sub) box.appendChild(el("p", "modal-sub", sub));
    back.appendChild(box);
    back.addEventListener("mousedown", function (ev) {
      if (ev.target === back) closeModal();
    });
    document.body.appendChild(back);
    return box;
  }
  function closeModal() {
    var m = document.getElementById("nvModalBack");
    if (m) m.remove();
  }
  document.addEventListener("keydown", function (ev) {
    if (ev.key === "Escape") closeModal();
  });

  /* ── Pagination ─────────────────────────────────────────────── */
  function renderPager(container, page, pages, go) {
    if (!container) return;
    container.textContent = "";
    if (pages <= 1) return;
    var prev = el("button", "btn sm", "‹");
    prev.disabled = page <= 1;
    prev.addEventListener("click", function () {
      go(Math.max(1, page - 1));
    });
    var next = el("button", "btn sm", "›");
    next.disabled = page >= pages;
    next.addEventListener("click", function () {
      go(Math.min(pages, page + 1));
    });
    container.appendChild(prev);
    container.appendChild(el("span", null, "page " + page + " / " + pages));
    container.appendChild(next);
  }

  /* ── Connexion ──────────────────────────────────────────────── */
  function loginUrl() {
    return "login.html";
  }
  function dashUrl() {
    return "dashboard.html";
  }
  function rememberLoginMode(mode) {
    try {
      localStorage.setItem(KEY_LOGIN_MODE, mode);
    } catch (e) {}
  }
  function loginModePref() {
    try {
      var v = localStorage.getItem(KEY_LOGIN_MODE);
      return v === "admin" || v === "owner" ? v : "owner";
    } catch (e) {
      return "owner";
    }
  }
  function logout() {
    return jpost("/api/auth/logout", {}).then(function () {
      goLogin();
    });
  }

  /* ── Label partagés (identiques à l'ex-SPA) ─────────────────── */
  var PERM_LABELS = {
    "dashboard.overview": "Vue d'ensemble",
    "dashboard.statistics": "Statistiques",
    "users.view": "Utilisateurs",
    "downloads.view": "Téléchargements + liens",
    "queue.view": "File d'attente",
    "activity.view": "Activité",
    "logs.view": "Journal technique",
    "announcements.view": "Annonces",
    "announcements.create": "Créer des annonces",
    "announcements.history": "Historique des envois",
    "announcements.send": "Envoyer des annonces",
  };
  var ROLE_LABELS = {
    operational: "Opérationnel",
    observer: "Observateur",
    custom: "Personnalisé",
  };
  var STATUS_LABELS = { active: "Actif", disabled: "Désactivé", banned: "Banni" };
  var CAT_LABELS = {
    security: "Sécurité (tentatives de connexion, révocations)",
    bot: "Bot (démarrages, arrêts, plantages)",
    queue: "File d'attente (encombrements)",
    failures: "Échecs de téléchargement",
    announcements: "Annonces envoyées",
    activity: "Activité (nouveaux utilisateurs, abonnements)",
  };
  var ROLE_BASE = {
    operational: [
      "dashboard.overview",
      "dashboard.statistics",
      "users.view",
      "downloads.view",
      "queue.view",
      "activity.view",
      "logs.view",
      "announcements.view",
      "announcements.history",
    ],
    observer: [],
    custom: [],
  };

  /* ── État du bot (affichage partagé) ────────────────────────── */
  function renderBotState(container, state) {
    if (!container) return;
    container.textContent = "";
    var ok = state === "running";
    var warn = state === "starting" || state === "stopping" || state === "updating";
    var lab =
      {
        running: "En ligne",
        starting: "Démarrage…",
        stopping: "Arrêt…",
        stopped: "Hors ligne",
        crashed: "Planté",
        updating: "Mise à jour…",
      }[state] ||
      state ||
      "—";
    var dot = el("span", "tag " + (ok ? "ok" : warn ? "warn" : "bad"));
    dot.appendChild(el("span", ok ? "" : warn ? "pulse" : "", ok ? "●" : "●"));
    dot.appendChild(el("span", null, " " + lab));
    container.appendChild(dot);
  }
  function renderStatus(container, st) {
    if (!container || !st) return;
    container.textContent = "";
    var card = el("div", "card");
    var h = el("h2", null, "🛰️ Bot nv");
    var stateBox = el("span");
    renderBotState(stateBox, st.bot && st.bot.state);
    h.appendChild(stateBox);
    card.appendChild(h);
    var rows = [
      ["Uptime", st.bot ? fmtDur(st.bot.uptimeSeconds) : "—"],
      [
        "File",
        (st.queue != null ? fmtNum(st.queue) : "—") +
          (st.links != null ? " · " + fmtNum(st.links) + " liens" : ""),
      ],
    ];
    rows.forEach(function (r) {
      var d = el("div", "meter");
      var head = el("div", "meter-head");
      head.appendChild(el("span", null, r[0]));
      head.appendChild(el("span", "v", r[1]));
      d.appendChild(head);
      card.appendChild(d);
    });
    container.appendChild(card);
  }

  /* ── Polling (auto-stop si onglet caché) ────────────────────── */
  function startPolling(fn, ms) {
    var id = setInterval(function () {
      if (!document.hidden) fn();
    }, ms);
    return id;
  }
  function stopPolling(id) {
    if (id) clearInterval(id);
  }

  /* ── Chargement d'identité pour pages protégées ─────────────── */
  function init(callback) {
    return jget("/api/auth/me").then(function (res) {
      if (res.status === 503 && res.d && res.d.maintenance) {
        /* sous-admin en maintenance : session conservée, bandeau côté page */
        me = {
          kind: "subadmin",
          username: "?",
          maintenance: { enabled: true, message: res.d.error },
        };
        return callback(me);
      }
      if (!res.ok) {
        goLogin();
        return null;
      }
      me = res.d;
      return callback(me);
    });
  }

  return {
    api: api,
    jget: jget,
    jpost: jpost,
    toast: toast,
    $: $,
    $all: $all,
    el: el,
    esc: esc,
    setMe: setMe,
    getMe: getMe,
    me: getMe,
    isOwner: isOwner,
    hasPerm: hasPerm,
    name: name,
    fmtDate: fmtDate,
    fmtDur: fmtDur,
    fmtBytes: fmtBytes,
    fmtNum: fmtNum,
    pct: pct,
    modalShell: modalShell,
    closeModal: closeModal,
    renderPager: renderPager,
    loginUrl: loginUrl,
    dashUrl: dashUrl,
    rememberLoginMode: rememberLoginMode,
    loginModePref: loginModePref,
    logout: logout,
    PERM_LABELS: PERM_LABELS,
    ROLE_LABELS: ROLE_LABELS,
    STATUS_LABELS: STATUS_LABELS,
    CAT_LABELS: CAT_LABELS,
    ROLE_BASE: ROLE_BASE,
    renderBotState: renderBotState,
    renderStatus: renderStatus,
    startPolling: startPolling,
    stopPolling: stopPolling,
    init: init,
  };
})();
