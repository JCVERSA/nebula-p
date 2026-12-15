/* ═══════════════════════════════════════════════════════════════════
   NV Control — chrome.js (9.59, refonte multi-pages)
   Coque applicative partagée : sidebar groupée + page active, repliage
   desktop persisté, tiroir mobile + backdrop, topbar, bandeau
   maintenance, garde de permissions PAR PAGE (confort — le serveur
   revalide chaque requête /api/*).
   Nécessite core.js (window.NVC).
   ═══════════════════════════════════════════════════════════════════ */
"use strict";
(function () {
  if (!window.NVC) return;
  var NVC = window.NVC;
  var KEY_COLLAPSED = "nv-side-collapsed";

  /* Registry des pages (une entrée par page réelle, clé = nom de fichier
     sans extension). Requis = permission OU owner. */
  var PAGES = {
    dashboard: {
      icon: "🛰️",
      group: 0,
      title: "Tableau de bord",
      desc: "État, santé, jobs",
      perm: "dashboard.overview",
    },
    downloads: {
      icon: "⬇️",
      group: 0,
      title: "Téléchargements",
      desc: "Suivis et file",
      perm: "downloads.view",
    },
    links: { icon: "🔗", group: 0, title: "Liens", desc: "Liens générés", perm: "downloads.view" },
    users: {
      icon: "👥",
      group: 0,
      title: "Utilisateurs",
      desc: "Comptes suivis",
      perm: "users.view",
    },
    metrics: {
      icon: "📊",
      group: 0,
      title: "Métriques",
      desc: "Statistiques",
      perm: "dashboard.statistics",
    },
    logs: {
      icon: "🧾",
      group: 1,
      title: "Journal technique",
      desc: "Flux live du bot",
      perm: "logs.view",
    },
    audit: { icon: "🛡️", group: 1, title: "Audit", desc: "Journal des actions", perm: "logs.view" },
    sessions: { icon: "🔑", group: 2, title: "Sessions", desc: "Sessions actives", owner: true },
    logins: {
      icon: "🕵️",
      group: 2,
      title: "Historique connexions",
      desc: "Filtres + exports",
      owner: true,
    },
    admins: { icon: "🛡️", group: 2, title: "Comptes admin", desc: "Admin Manager", owner: true },
    env: { icon: "⚙️", group: 2, title: "Environnement", desc: "Fichier nv/.env", owner: true },
    announcements: {
      icon: "📣",
      group: 2,
      title: "Annonces",
      desc: "Brouillons + envoi",
      owner: true,
    },
    notifications: {
      icon: "🔔",
      group: 2,
      title: "Notifications",
      desc: "Boîte personnelle",
      always: true,
    },
    backup: {
      icon: "💾",
      group: 2,
      title: "Sauvegarde",
      desc: "Export / restauration",
      owner: true,
    },
    "admin-settings": {
      icon: "🧰",
      group: 2,
      title: "Réglages",
      desc: "Maintenance + notifs",
      owner: true,
    },
    profile: { icon: "👤", group: 2, title: "Mon profil", desc: "Mot de passe", always: true },
  };
  var GROUPS = [
    { title: "Navigation", side: "Pilotage", tiles: "Pilotage" },
    { title: "Journaux", side: "Observation", tiles: "Observation" },
    { title: "Sécurité & administration", side: "Administration", tiles: "Administration" },
  ];

  function pageAllowed(key) {
    var p = PAGES[key];
    if (!p) return false;
    if (p.always) return true;
    if (NVC.isOwner()) return true;
    if (p.owner) return false;
    return NVC.hasPerm(p.perm);
  }

  function navItem(key) {
    var p = PAGES[key];
    var a = document.createElement("a");
    a.className = "nav-item" + (window.PAGE === key ? " on" : "");
    a.href = key + ".html";
    if (window.PAGE === key) a.setAttribute("aria-current", "page");
    a.appendChild(NVC.el("span", "ic", p.icon));
    a.appendChild(NVC.el("span", "nv-label", p.title));
    return a;
  }

  function buildSidebar() {
    var side = document.createElement("aside");
    side.className = "sidebar";
    var brand = document.createElement("a");
    brand.className = "brand";
    brand.href = "dashboard.html";
    var logo = NVC.el("span", "logo", "nv");
    brand.appendChild(logo);
    var bt = NVC.el("span", "bt");
    bt.appendChild(NVC.el("b", null, "NV Control"));
    bt.appendChild(NVC.el("span", null, "Supervision"));
    brand.appendChild(bt);
    side.appendChild(brand);

    var nav = document.createElement("nav");
    nav.className = "nav";
    GROUPS.forEach(function (g, gi) {
      var keys = Object.keys(PAGES).filter(function (k) {
        return PAGES[k].group === gi && pageAllowed(k);
      });
      if (!keys.length) return;
      var wrap = document.createElement("div");
      wrap.className = "nav-group";
      var gt = NVC.el("div", "nav-group-title");
      gt.appendChild(NVC.el("span", null, g.side));
      wrap.appendChild(gt);
      keys.forEach(function (k) {
        wrap.appendChild(navItem(k));
      });
      nav.appendChild(wrap);
    });
    side.appendChild(nav);

    var foot = document.createElement("div");
    foot.className = "side-foot";
    var who = NVC.el("div", "who");
    who.appendChild(NVC.el("b", null, NVC.name()));
    who.appendChild(NVC.el("span", null, NVC.isOwner() ? "owner" : "sous-admin"));
    foot.appendChild(who);
    var out = NVC.el("button", "btn sm ghost", "⎋ Déconnexion");
    out.addEventListener("click", function () {
      NVC.logout();
    });
    foot.appendChild(out);
    side.appendChild(foot);
    return side;
  }

  function buildTopbar() {
    var top = document.createElement("header");
    top.className = "topbar";
    var burger = NVC.el("button", "burger", "☰");
    burger.setAttribute("aria-label", "Ouvrir la navigation");
    burger.addEventListener("click", function () {
      toggleDrawer(true);
    });
    top.appendChild(burger);
    var crumb = NVC.el("div", "crumb");
    crumb.appendChild(NVC.el("b", null, "NV Control"));
    crumb.appendChild(
      document.createTextNode("  ›  " + (PAGES[window.PAGE] ? PAGES[window.PAGE].title : "")),
    );
    top.appendChild(crumb);
    var tr = NVC.el("div", "top-right");
    tr.appendChild(NVC.el("span", "who", NVC.name()));
    top.appendChild(tr);
    return top;
  }

  function toggleDrawer(open) {
    var app = document.getElementById("app");
    var bd = document.getElementById("backdrop");
    if (!app) return;
    app.classList.toggle("drawer-open", open);
    if (bd) bd.classList.toggle("show", !!open);
  }

  /* Banner maintenance : inséré en haut de .content (pages classiques)
     ou dans .view-banners (pages à rafraîchissement). */
  function maintenanceBanner() {
    var me = NVC.getMe();
    if (!me || !me.maintenance || !me.maintenance.enabled) return null;
    if (NVC.isOwner()) return null; /* le propriétaire n'est pas bloqué */
    var b = NVC.el("div", "mnt-banner");
    var body = NVC.el("div", "mb-body");
    body.appendChild(NVC.el("b", null, "🧰 Maintenance active"));
    body.appendChild(
      NVC.el("div", null, me.maintenance.message || "Le tableau de bord est en maintenance."),
    );
    b.appendChild(body);
    return b;
  }

  function mount(opts) {
    opts = opts || {};
    var body = document.body;
    var placeholder = document.getElementById("app");
    var app;
    if (placeholder) {
      app = placeholder;
      while (app.firstChild) app.removeChild(app.firstChild);
    } else {
      app = document.createElement("div");
      app.id = "app";
    }
    app.className = "app";

    /* repliage persisté (desktop) */
    try {
      if (localStorage.getItem(KEY_COLLAPSED) === "1") app.classList.add("side-min");
    } catch (e) {}

    app.appendChild(buildSidebar());

    var bd = document.createElement("div");
    bd.className = "backdrop";
    bd.id = "backdrop";
    bd.addEventListener("click", function () {
      toggleDrawer(false);
    });
    body.appendChild(bd);

    var main = document.createElement("main");
    main.className = "main";
    var top = buildTopbar();
    main.appendChild(top);

    /* bouton de repliage (desktop) dans la topbar */
    var tr = top.querySelector(".top-right");
    if (tr) {
      var col = NVC.el("button", "side-collapse", "⇤");
      col.title = "Replier / déplier la navigation";
      col.addEventListener("click", function () {
        var min = app.classList.toggle("side-min");
        try {
          localStorage.setItem(KEY_COLLAPSED, min ? "1" : "0");
        } catch (e) {}
      });
      tr.appendChild(col);
    }

    var content = document.createElement("div");
    content.className = "content";
    content.id = "content";

    var banner = maintenanceBanner();
    if (banner) content.appendChild(banner);

    if (opts.host) {
      /* l'hôte existant (balisage statique de la page) est déplacé
         DANS la coque — une seule écriture, pas de recopie de DOM */
      content.appendChild(opts.host);
      app.appendChild(main);
      main.appendChild(content);
    } else {
      /* page déclarée en JS : la coque fournit un conteneur vide */
      app.appendChild(main);
      main.appendChild(content);
    }

    if (!placeholder) body.appendChild(app);
    return content;
  }

  /* garde par permission : appelée par les pages après NVC.init() */
  function guard(key, root) {
    if (!pageAllowed(key)) {
      var host = root || document.getElementById("content") || document.body;
      host.textContent = "";
      var c = NVC.el("div", "card");
      c.appendChild(NVC.el("h2", null, "🔒 Accès refusé"));
      c.appendChild(
        NVC.el(
          "p",
          "dim",
          "Ce module n'est pas autorisé pour ce compte. Le serveur bloque de toute façon chaque requête API correspondante.",
        ),
      );
      host.appendChild(c);
      return false;
    }
    return true;
  }

  window.NVCHROME = {
    PAGES: PAGES,
    GROUPS: GROUPS,
    pageAllowed: pageAllowed,
    mount: mount,
    guard: guard,
    toggleDrawer: toggleDrawer,
  };
})();
