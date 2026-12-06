#!/usr/bin/env python3
"""
Sonde fournisseurs d'anime pour Nebula (decembre 2026).

Contexte : voir-anime.to (le catalogue VF par defaut du bot) est mort -
domaine dereference des DNS publics le 13/11, et plus AUCUNE adresse
fiable au 03/12 (plusieurs domaines pirates utilisent son nom). Le bot
doit changer de fournisseur.

Cette sonde evalue les candidats depuis une IP datacenter (meme classe
que le VPS du bot, contrairement au sandbox) :

  A. FRAnime (franime.fr + api.franime.fr) - VF-first, catalogue JSON
     public, endpoint saisons leger, resolution lecteurs via watch2
     (base64 -> hex -> XOR cle rotative, brute-forcee sur 256 cles).
     Risque connu : embeds leurres face aux clients non-navigateurs
     (detectes par canari : deux episodes differents -> embeds
     differents, sinon leurre).
  B. anime-sama (anime-sama.to) - chaine epsJeton + api/lien.php,
     validee e2e en novembre depuis un runner (sondes NoVaY) mais le
     parseur du bot (episodes.js) est CASSE depuis le passage des
     tableaux epsN inline.
  C. nakanime.tv (miroir anime-sama) - API XOR (nkapiv1), client deja
     present dans le bot : verifie que le miroir repond toujours.

  D. voiranime.homes - le domaine successeur fourni par l owner (le .to
     est mort). Meme marque, meme catalogue, VF+VOSTFR, lecteurs vidzy/
     luluvdo (deja geres par notre extracteur) - mais le moteur a change
     (WordPress > DLE) : nouveau parseur obligatoire. Le module de
     recherche DLE est CASSE cote serveur (MySQL FULLTEXT manquant,
     constate via la plateforme) : on evalue les voies de repli
     (sitemap, pages categorie) et on capture le HTML brut de la fiche
     pour reverse-engineerer la resolution des embeds par episode.

Sortie : lignes "VERDICT ..." (le job CI les publie en annotations).
Outil de diagnostic : les donnees valent succes, exit 0 TOUJOURS.
"""

import base64
import json
import re
import subprocess
import time
import urllib.error
import urllib.parse
import urllib.request

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36"
)

FR_API = "https://api.franime.fr/api"
FR_SITE = "https://franime.fr"

SAMA = "https://anime-sama.to"
SAMA_SEASON = SAMA + "/catalogue/reincarnated-as-a-sword/saison2/vostfr/"

NAKA = "https://nakanime.tv"


def say(msg):
    print("VERDICT " + str(msg), flush=True)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """Capture les redirections au lieu de les suivre (302 -> Location)."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


OPENER = urllib.request.build_opener(NoRedirect)


def get(url, headers=None, timeout=25):
    """(status, body_bytes, location) — ne suit AUCUNE redirection."""
    req = urllib.request.Request(url, headers={"User-Agent": UA, **(headers or {})})
    try:
        with OPENER.open(req, timeout=timeout) as r:
            return r.status, r.read(), r.headers.get("Location")
    except urllib.error.HTTPError as e:
        body = b""
        try:
            body = e.read()
        except Exception:
            pass
        loc = None
        try:
            loc = e.headers.get("Location")
        except Exception:
            pass
        return e.code, body, loc
    except Exception as e:
        return 0, str(e).encode("utf-8", "replace"), None


# ---------------------------------------------------------------------------
# A. FRAnime
# ---------------------------------------------------------------------------


def franime_headers(referer):
    return {"Origin": FR_SITE, "Referer": referer, "Accept": "*/*"}


def decode_watch2(url):
    """Decode l'embed cache dans une URL watch2.

    15 parametres leurres sauf un : base64 -> hex -> bytes XOR une cle
    d'UN octet qui change a chaque requete (jamais transmise). Brute-force
    des 256 cles : le seul decodage donnant une URL http valide est le bon.
    """
    try:
        q = urllib.parse.urlparse(url).query
        if not q:
            return None
        for values in urllib.parse.parse_qs(q, keep_blank_values=True).values():
            v = (values[0] or "").strip()
            if not v:
                continue
            try:
                pad = v + "=" * (-len(v) % 4)
                hexs = base64.b64decode(pad).decode("ascii", "ignore")
                if not re.fullmatch(r"[0-9a-fA-F]+", hexs) or len(hexs) % 2:
                    continue
                raw = bytes.fromhex(hexs)
            except Exception:
                continue
            for key in range(256):
                try:
                    text = bytes(b ^ key for b in raw).decode("ascii")
                except Exception:
                    continue
                if re.match(r"^https?://[a-z0-9.-]+\.[a-z]{2,}[:/]", text, re.I) and " " not in text:
                    return text
    except Exception:
        return None
    return None


def franime_resolve(anime_id, s, e, lang, idx, referer):
    """(embed_ou_None, detail) pour un episode et un index de lecteur."""
    url = f"{FR_API}/anime/{anime_id}/{s}/{e}/{lang}/{idx}"
    st, body, loc = get(url, headers=franime_headers(referer))
    time.sleep(0.8)  # limite 429 : ~25 appels rapides -> Retry-After 10 s
    if st != 200:
        return None, f"HTTP {st}"
    text = (body[:400].decode("utf-8", "replace").strip()) or (loc or "")
    if not text.startswith("https://franime.fr/watch2"):
        return None, f"corps inattendu: {text[:80]!r}"
    embed = decode_watch2(text)
    if not embed and loc:
        embed = decode_watch2(loc)
    return embed, "watch2" + (" + 302" if loc else "")


def probe_franime():
    say("A. FRanime (franime.fr) - VF-first, API publique")
    # A1 : endpoint saisons leger (~10 Ko, evite le catalogue de 10.8 Mo)
    st, body, _ = get(f"{FR_API}/anime-seasons/13209/1", headers=franime_headers(FR_SITE + "/anime/watch"))
    if st == 200 and body:
        try:
            j = json.loads(body)
            if isinstance(j, dict):
                shape = []
                for k, v in j.items():
                    if isinstance(v, list):
                        shape.append(f"{k}[{len(v)}]")
                    else:
                        shape.append(k)
                say(f"A1 saisons Black Clover (id 13209, s2): HTTP 200, {len(body) // 1024} Ko, cles: {', '.join(shape)}")
            else:
                say(f"A1 saisons: HTTP 200, type {type(j).__name__}")
        except Exception:
            say(f"A1 saisons: HTTP 200 mais non-JSON: {body[:80]!r}")
    else:
        say(f"A1 saisons (referer interne): HTTP {st}")

    # A2 : resolution lecteurs — les DEUX variantes de Referer connues
    # (terrain gowaru 2026-09 : referer racine rejete 403, chemin interne
    # accepte ; terrain SertraFurr 2026-10 : racine accepte. On teste.)
    embeds = {}
    for name, referer in [("racine", FR_SITE + "/"), ("interne", FR_SITE + "/anime/watch")]:
        embed, detail = franime_resolve(13209, 1, 6, "vf", 0, referer)
        if embed:
            say(f"A2 lecteur Black Clover s2e7 vf (referer {name}): {detail} -> {embed}")
            embeds[name] = embed
        else:
            say(f"A2 lecteur Black Clover s2e7 vf (referer {name}): ECHEC ({detail})")

    if not embeds:
        say("A2 : aucune resolution reussie - arret de la sonde FRanime")
        return

    # A3 : canari anti-leurre — deux episodes DIFFERENTS doivent donner
    # des embeds DIFFERENTS (le leurre connu est un embed vidmoly generique
    # identique pour tout, ~20 min de noir).
    referer = FR_SITE + "/anime/watch" if "interne" in embeds else FR_SITE + "/"
    embed1, d1 = franime_resolve(48981, 2, 9, "vf", 0, referer)  # Ranma 1/2 (2024) s3e10 vf
    if embed1 is None:
        say(f"A3 canari (Ranma s3e10 vf): resolution KO ({d1}) - canari indetermine")
        return
    ref = embeds.get("interne") or embeds.get("racine")
    if embed1 == ref:
        say(f"A3 canari: LEURRE CONFIRME - deux episodes differents donnent le MEME embed ({embed1})")
        return
    if "try-again" in embed1.lower() or "try-again" in ref.lower():
        say("A3 canari: marqueur try-again dans l'embed - LEURRE")
        return
    say(f"A3 canari: OK - embeds distincts (Black Clover: {ref.split('/')[2]} / Ranma: {embed1.split('/')[2]})")

    # A4 : l'embed charge-t-il ? (page lecteur chez l'hebergeur)
    st, body, _ = get(embed1, headers={"Referer": FR_SITE + "/"})
    say(f"A4 page embed {embed1.split('/')[2]}: HTTP {st}, {len(body) // 1024} Ko")


# ---------------------------------------------------------------------------
# B. anime-sama (chaine epsJeton, structure du 13/11)
# ---------------------------------------------------------------------------


def probe_sama():
    say("B. anime-sama (anime-sama.to) - chaine epsJeton + api/lien.php")
    st, body, _ = get(SAMA_SEASON, headers={"Referer": SAMA + "/"})
    if st != 200:
        say(f"B1 page saison: HTTP {st}")
        return
    html = body.decode("utf-8", "replace")
    jeton = re.search(r"epsJeton\s*=\s*[\"']([^\"']+)[\"']", html)
    liens = re.findall(r"lien:(\d+)", html)
    # dedoublonne en gardant l'ordre
    seen = set()
    uniq = [x for x in liens if not (x in seen or seen.add(x))]
    say(
        "B1 page saison: HTTP 200, jeton "
        + ("OK (" + jeton.group(1)[:10] + "...)" if jeton else "ABSENT")
        + f", ids lecteur: {uniq[:6]}"
    )
    if not jeton or not uniq:
        st2, b2, _ = get(SAMA_SEASON + "episodes.js", headers={"Referer": SAMA + "/"})
        say(f"B1 ancien episodes.js: HTTP {st2} ({'MORT' if st2 != 200 else 'VIVANT'})")
        return

    lid = uniq[0]
    st, body, _ = get(
        f"{SAMA}/api/lien.php?j={jeton.group(1)}&l={lid}",
        headers={"Referer": SAMA_SEASON},
    )
    player = None
    try:
        player = json.loads(body.decode("utf-8", "replace")).get("u")
    except Exception:
        pass
    if st != 200 or not player:
        say(f"B2 api/lien.php (l={lid}): HTTP {st}, u={player or 'ABSENT'}")
        return
    say(f"B2 api/lien.php (l={lid}): HTTP 200, u={player}")

    st, body, _ = get(player, headers={"Referer": SAMA_SEASON})
    if st != 200:
        say(f"B3 page lecteur {player.split('/')[2]}: HTTP {st}")
        return
    phtml = body.decode("utf-8", "replace")
    m3u8s = [u for u in re.findall(r"https?://[^\"'\\\s]+\.m3u8[^\"'\\\s]*", phtml) if "bigbuck" not in u.lower()]
    master = next((u for u in m3u8s if "master" in u.lower()), m3u8s[0] if m3u8s else None)
    say(f"B3 page lecteur {player.split('/')[2]}: HTTP 200, m3u8 {master or 'ABSENT'} ({len(m3u8s)} brutes)")
    if not master:
        return

    st, body, _ = get(master, headers={"Referer": player})
    text = body.decode("utf-8", "replace")
    lines = [l.strip() for l in text.splitlines() if l.strip() and not l.startswith("#")]
    if not lines:
        say(f"B4 master m3u8: HTTP {st}, aucune variante")
        return
    var = lines[0]
    vurl = var if var.startswith("http") else master.rsplit("/", 1)[0] + "/" + var
    st, body, _ = get(vurl, headers={"Referer": player})
    text = body.decode("utf-8", "replace")
    segs = [l.strip() for l in text.splitlines() if l.strip() and not l.startswith("#")]
    if not segs:
        say(f"B4 variante: HTTP {st}, aucun segment")
        return
    seg = segs[0]
    surl = seg if seg.startswith("http") else vurl.rsplit("/", 1)[0] + "/" + seg
    st, body, _ = get(surl, headers={"Referer": player})
    path = "/tmp/nebula_probe_seg.ts"
    with open(path, "wb") as f:
        f.write(body)
    try:
        out = subprocess.run(
            [
                "ffprobe", "-v", "error", "-probesize", "100M",
                "-show_entries",
                "stream=codec_name,width,height,sample_aspect_ratio,display_aspect_ratio,r_frame_rate,sample_rate,channels",
                "-of", "csv=p=0", path,
            ],
            capture_output=True, text=True, timeout=60,
        ).stdout.strip()
        say(f"B4 segment {len(body) // 1024} Ko (HTTP {st}): {out.replace(chr(10), ' | ')}")
    except Exception as e:
        say(f"B4 ffprobe KO: {e}")


# ---------------------------------------------------------------------------
# C. nakanime.tv (miroir, API XOR)
# ---------------------------------------------------------------------------


def derive_nakanime_key(path_with_query):
    n = "nkapiv1" + path_with_query
    key = bytearray(32)
    for v in range(32):
        g = 0
        for q in range(len(n)):
            g = (g * 31 + ord(n[q]) + v) & 255
        key[v] = g
    return bytes(key)


def probe_nakanime():
    say("C. nakanime.tv (miroir) - API XOR nkapiv1")
    eq = urllib.parse.quote("black clover")
    path = f"/api/catalog/search?q={eq}&sort=relevance&page=1&per_page=32"
    st, body, _ = get(NAKA + path)
    if st != 200:
        say(f"C1 recherche: HTTP {st}")
        return
    key = derive_nakanime_key(path)
    clear = bytes(b ^ key[i % 32] for i, b in enumerate(body))
    try:
        j = json.loads(clear)
        items = j.get("data") or []
        titles = [str(it.get("title") or it.get("slug")) for it in items[:3]]
        say(f"C1 recherche XOR: HTTP 200, {len(items)} resultats: {', '.join(titles) or 'VIDE'}")
    except Exception as e:
        say(f"C1 recherche XOR: dechiffrement/JSON KO ({e}); prefix: {clear[:60]!r}")


# ---------------------------------------------------------------------------
# D. voiranime.homes (successeur du .to, moteur DLE)
# ---------------------------------------------------------------------------

VAH = "https://voiranime.homes"


def probe_voiranime_homes():
    say("D. voiranime.homes (successeur DLE du .to mort)")
    # D1 : le site repond-il ?
    st, body, _ = get(VAH + "/")
    say(f"D1 accueil: HTTP {st}, {len(body) // 1024} Ko")
    if st != 200:
        return

    # D2 : le module de recherche DLE (casse FULLTEXT constate depuis la
    # plateforme) - on documente le verdict depuis une IP datacenter.
    st, body, _ = get(VAH + "/index.php?do=search&subaction=search&story=black+clover")
    text = body.decode("utf-8", "replace")
    if "Can't find FULLTEXT index" in text or "MySQL error" in text:
        say("D2 recherche DLE: CASSEE cote serveur (MySQL FULLTEXT) - repli necessaire")
    else:
        n = text.count("newsid=")
        say(f"D2 recherche DLE: HTTP {st}, {n} resultats (recherche peut-etre fonctionnelle)")

    # D3 : sitemap (voie de repli pour la recherche locale) + robots
    st, body, _ = get(VAH + "/sitemap.xml")
    text = body.decode("utf-8", "replace") if st == 200 else ""
    urls = text.count("<loc>")
    st2, body2, _ = get(VAH + "/robots.txt")
    say(f"D3 sitemap: HTTP {st}, {urls} entrees | robots: HTTP {st2}")

    # D4 : page categorie (l autre repli : cataloge pagine, cache local)
    st, body, _ = get(VAH + "/manga-streaming-1/")
    text = body.decode("utf-8", "replace") if st == 200 else ""
    cards = len(re.findall(r"newsid=(\d+)", text))
    pages = sorted(set(re.findall(r"manga-streaming-1/page/(\d+)/", text)))
    say(f"D4 categorie series: HTTP {st}, {cards} cartes sur la page 1, pagination: {pages[-3:] or 'aucune'}")

    # D5 : HTML brut de la fiche - reverse-engineering de la resolution
    # d embeds par episode (attributs data, iframes, scripts ajax).
    st, body, _ = get(VAH + "/index.php?newsid=1499021")
    text = body.decode("utf-8", "replace") if st == 200 else ""
    frames = re.findall(r"<iframe[^>]+src=[\"']([^\"']+)[\"']", text)
    say(f"D5 fiche Black Clover s2: HTTP {st}, {len(text) // 1024} Ko, iframes: {[f[:60] for f in frames[:3]] or 'AUCUNE'}")
    if st != 200:
        return
    allurls = re.findall(r"https?://[^\s\"'<>]+", text)
    host_hits = {}
    for u in allurls:
        for host in ("vidzy", "luluv", "filemoon", "sibnet", "uqload", "m3u8"):
            if host in u.lower():
                host_hits.setdefault(host, set()).add(u[:90])
    if host_hits:
        parts = [f"{h}: {sorted(v)[:2]}" for h, v in host_hits.items()]
        say(f"D5 urls hebergeurs: {' | '.join(parts)}")
    # scripts inline autour des episodes (noms de fonctions, appels)

    # D6 : mecanique JS de resolution du lecteur (la fiche n a NI iframe
    # NI url d hebergeur : le player est resolu au clic). On liste les
    # scripts externes, les tetes des scripts inline porteurs, le contexte
    # HTML brut autour du premier bouton d episode, et les appels
    # engine/ajax du DLE. (Sorties compactes : le plafond d annotations
    # est ~10 et D tourne en tete de sonde.)
    scripts = re.findall(r"<script[^>]*>(.*?)</script>", text, re.S)
    srcs = re.findall(r'<script[^>]+src=["\']([^"\']+)["\']', text)
    # ordre d importance (plafond ~10) : contexte du bouton d episode et
    # endpoints ajax d abord, puis scripts externes CUSTOM (hors
    # bibliotheques) et inline porteurs.
    i = text.lower().find("pisode 1")  # couvre Episode et Épisode
    if i < 0:
        i = text.lower().find("episode")
    if i >= 0:
        ctx = " ".join(text[max(0, i - 300):i + 140].split())
        say(f"D6 contexte bouton episode: {ctx[:400]}")
    ajax = sorted(set(u for u in allurls if "/engine/ajax/" in u))
    if ajax:
        say(f"D6 engine/ajax: {ajax[:6]}")
    custom = [u for u in srcs if not re.search(r"jquery|cdnjs|googleapis|/engine/classes/|fontawesome", u, re.I)]
    if custom:
        say(f"D6 scripts custom: {custom[:6]}")
    n_inline = 0
    for sc in scripts:
        low = sc.lower()
        if len(sc) > 120 and any(k in low for k in ("episode", "player", "lecteur", "vostfr", "vidzy", "luluv", "m3u8")):
            head = " ".join(sc.strip().split())[:180]
            say(f"D6 script inline: {head}")
            n_inline += 1
            if n_inline >= 2:
                break

    # D7 : la mecanique est dans les scripts externes (la fiche n a ni
    # iframe ni url d hebergeur, et les inline ne portent rien). On
    # telecharge le bundle min/index.php du DLE (sa liste f= inclut le JS
    # du template) et les scripts custom, puis on cherche les marqueurs
    # de resolution : episode, vidzy, luluv, engine/ajax, embed, newsid.
    cand = []
    for u in srcs:
        u = u.replace("&amp;", "&")
        if re.search(r"jquery|cdnjs|googleapis|fontawesome|motelmute", u, re.I):
            continue
        full = u if u.startswith("http") else (VAH + u if u.startswith("/") else None)
        if full:
            cand.append(full)
    # priorite : le moteur de lecteur (mangaplayers.js) AVANT les autres -
    # libs3 est une bibliotheque generique (youtube/vimeo) et invoke.js
    # une pub (403). Terrain 05/12 : cand[:3] ratait mangaplayers (5e).
    pri = [u for u in cand if re.search(r"mangaplayers|/js/script\.js|guest\.js|serch\.js", u)]
    cand = pri + [u for u in cand if u not in pri]
    say(f"D7 scripts a examiner: {[c[:100] for c in cand[:5]]}")
    for full in cand[:4]:
        st2, body2, _ = get(full, timeout=30)
        if st2 != 200:
            say(f"D7 {full.split('/')[-1][:50]}: HTTP {st2}")
            continue
        jtext = body2.decode("utf-8", "replace")
        name = (full.split("?")[0].split("/")[-1] or "bundle")[:40]
        ctxs = []
        for m in re.finditer(r"episode|vidzy|luluv|/engine/ajax/|newsid|embed", jtext, re.I):
            frag = " ".join(jtext[max(0, m.start() - 100):m.start() + 140].split())
            if frag not in ctxs:
                ctxs.append(frag)
            if len(ctxs) >= 6:
                break
        if ctxs:
            for c in ctxs:
                say(f"D7 {name}: {c[:240]}")
        else:
            say(f"D7 {name}: {len(jtext) // 1024} Ko sans marqueur")

    # D8 : serch.js a revele /engine/ajax/search.php (POST) - la recherche
    # AJAX du site, potentiellement VIVANTE alors que la page de recherche
    # est cassee (MySQL FULLTEXT). On extrait le fetch exact puis on
    # appelle l endpoint avec les noms de parametres plausibles.
    st2, body2, _ = get(VAH + "/templates/MGV1/js/serch.js")
    if st2 == 200:
        stext = body2.decode("utf-8", "replace")
        m = re.search(r"search\.php.{0,600}", stext, re.S)
        if m:
            say(f"D8 fetch serch.js: {' '.join(m.group(0).split())[:350]}")
    for key in ("query", "story", "q"):
        data = urllib.parse.urlencode({key: "black clover"}).encode("ascii")
        req = urllib.request.Request(
            VAH + "/engine/ajax/search.php",
            data=data,
            headers={
                "User-Agent": UA,
                "Content-Type": "application/x-www-form-urlencoded",
                "X-Requested-With": "XMLHttpRequest",
                "Referer": VAH + "/",
                "Origin": VAH,
            },
        )
        try:
            with OPENER.open(req, timeout=20) as r:
                resp = r.read()
                say(f"D8 search.php ({key}): HTTP {r.status}, {len(resp)} o, {resp[:180].decode('utf-8', 'replace')!r}")
                break
        except urllib.error.HTTPError as e:
            say(f"D8 search.php ({key}): HTTP {e.code}")
        except Exception as e:
            say(f"D8 search.php ({key}): {type(e).__name__}")

    # D9 : le moteur mangaplayers.js en detail - OU episodesData se
    # remplit (endpoint AJAX ? JSON embarque ? DOM ?), sous quelle forme,
    # et avec quels parametres. Terrain 05/12 : la page rend les listes
    # d episodes par langue (VF 1-7 / VOSTFR 1-10) mais les onglets
    # lecteurs (#players-list) sont vides - peuples par ce script.
    st2, body2, _ = get(VAH + "/templates/MGV03/js/mangaplayers.js")
    if st2 == 200:
        mtext = body2.decode("utf-8", "replace")
        say(f"D9 mangaplayers.js: {len(mtext) // 1024} Ko")
        eps = sorted(set(re.findall(r"['\"](/engine/ajax/[^'\"]+)['\"]", mtext)))
        if eps:
            say(f"D9 endpoints: {eps[:6]}")
        urls = sorted(set(u for u in re.findall(r"https?://[^\s'\"]+", mtext) if re.search(r"vidzy|luluv|embed|m3u8", u, re.I)))[:6]
        if urls:
            say(f"D9 urls hebergeurs: {urls}")
        seen_frag = set()
        for m in re.finditer(r"episodesData\s*(?:\[[^\]{]*\]\s*)*=", mtext):
            frag = " ".join(mtext[m.start():m.start() + 220].split())
            if frag not in seen_frag:
                seen_frag.add(frag)
                say(f"D9 remplissage episodesData: {frag[:240]}")
        for label, pat in (
            ("fetch", r"fetch\("),
            ("post", r"\.post\("),
            ("xhr", r"XMLHttpRequest"),
            ("get/ajax", r"\$\.(?:get|ajax)"),
        ):
            for m in list(re.finditer(pat, mtext))[:2]:
                frag = " ".join(mtext[max(0, m.start() - 80):m.start() + 260].split())
                say(f"D9 appel {label}: {frag[:300]}")

    # D10 : L endpoint des episodes. Terrain : GET /engine/ajax/
    # manga_episodes_api.php?id=<newsId> remplit episodesData. On
    # l appelle pour deux fiches et on dump la forme de la reponse -
    # c est la derniere piece du contrat client.
    for nid, label in ((1499021, "Black Clover s2 VF+VOSTFR"), (1499044, "Zombie s1 VOSTFR")):
        st2, body2, _ = get(f"{VAH}/engine/ajax/manga_episodes_api.php?id={nid}")
        if st2 != 200:
            say(f"D10 episodes api ({label}): HTTP {st2}")
            continue
        raw = body2.decode("utf-8", "replace")
        say(f"D10 episodes api ({label}): HTTP 200, {len(raw)} o")

        def shape(o, d=0):
            if isinstance(o, dict):
                if d >= 3:
                    return "..."
                return {k: shape(v, d + 1) for k, v in list(o.items())[:8]}
            if isinstance(o, list):
                return [shape(o[0], d + 1), f"x{len(o)}"] if o else []
            if isinstance(o, str):
                return o[:60]
            return o

        try:
            say(f"D10 forme ({label}): {json.dumps(shape(json.loads(raw)), ensure_ascii=False)[:500]}")
        except Exception as e:
            say(f"D10 non-JSON ({label}, {e}): {raw[:220]!r}")
        urls = sorted(set(u for u in re.findall(r"https?://[^\s'\"]+", raw)))[:8]
        if urls:
            say(f"D10 urls ({label}): {urls}")

    # D11 : capture COMPLETE d items de recherche (contrat client : la
    # langue est-elle portee par les resultats - badge version - ou
    # faut-il la chercher sur la fiche ?). Aussi : structure des liens
    # saisons soeurs d une fiche.
    data = urllib.parse.urlencode({"query": "black clover", "page": "1"}).encode("ascii")
    req = urllib.request.Request(
        VAH + "/engine/ajax/search.php",
        data=data,
        headers={
            "User-Agent": UA,
            "Content-Type": "application/x-www-form-urlencoded",
            "X-Requested-With": "XMLHttpRequest",
            "Referer": VAH + "/",
            "Origin": VAH,
        },
    )
    try:
        with OPENER.open(req, timeout=20) as r:
            raw = r.read().decode("utf-8", "replace")
        say(f"D11 search.php complet: {len(raw)} o")
        items = re.findall(r"<div class=['\"]search-item['\"].*?(?=<div class=['\"]search-item['\"]|$)", raw, re.S)
        say(f"D11 {len(items)} items; item 1 complet: {' '.join(items[0].split())[:700]}" if items else "D11 aucun item")
        if len(items) > 1:
            say(f"D11 item 2: {' '.join(items[1].split())[:400]}")
        st2, body2, _ = get(VAH + "/manga-streaming-1/165487-black-clover-saison-1-2017.html")
        if st2 == 200:
            ftext = body2.decode("utf-8", "replace")
            sis = sorted(set(re.findall(r"href=['\"](https?://voiranime\.homes[^\"]*|/manga-streaming-1/[^\"]+\.html)['\"]", ftext)))
            say(f"D11 fiche s1 : {len(sis)} liens fiches soeurs: {[s[:70] for s in sis[:8]]}")
            ver = re.search(r"[Vv]ersion:?\s*<[^>]*>([^<]{2,20})<", ftext)
            if ver:
                say(f"D11 badge version fiche s1: {ver.group(1).strip()}")
    except Exception as e:
        say(f"D11 exception: {type(e).__name__}: {e}")


if __name__ == "__main__":
    # D d abord : le plafond d annotations (~10) mange la fin, et A/B/C
    # sont deja documentes par les runs precedents.
    for probe in (probe_voiranime_homes, probe_franime, probe_sama, probe_nakanime):
        try:
            probe()
        except Exception as e:
            say(f"{probe.__name__}: exception {type(e).__name__}: {e}")
    say("sonde terminee (outil de diagnostic, exit 0)")
