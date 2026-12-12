import { useEffect, useState } from "react";
import { Lock, LockOpen } from "lucide-react";
import { useActiveBotId, useBotUrl } from "../lib/botContext";

/**
 * 9.26 (owner 08/12) — Mode privé (verrou d'interaction) : bascule en direct.
 *
 * Activé : commandes ET agent muets pour tout le monde — silence total, le
 * bot fait semblant d'être éteint. Seuls le compte du bot et l'owner
 * reçoivent des réponses, en privé. Groupes fermés ; veille/digest/backups
 * actifs (envois proactifs). Prise d'effet immédiate (le moteur relit
 * l'état à chaque message).
 *
 * 9.27b — le verrou est PAR BOT : l'état suit le bot sélectionné dans le
 * panneau (botUrl ajoute ?bot=<id>) ; la requête est proxifiée vers SON
 * moteur, qui écrit le private-lock.json de SON dossier de données.
 */

export default function PrivateLockCard() {
  const botUrl = useBotUrl();
  // 9.27c : le verrou est PAR BOT — on AFFICHE lequel la carte pilote, sinon
  // la sélection (bouton « Control » de Multi-Bots) reste invisible et la
  // bascule semble « ne pas marcher » (terrain 13/12).
  const activeBotId = useActiveBotId();
  const [enabled, setEnabled] = useState<boolean | null>(null); // null = chargement
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let alive = true;
    fetch(botUrl("/api/system/private-lock"), { credentials: "same-origin" })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: { enabled?: boolean }) => {
        if (alive) setEnabled(d?.enabled === true);
      })
      .catch(() => {
        if (alive) setError("État du mode privé indisponible.");
      });
    return () => {
      alive = false;
    };
  }, [botUrl]);

  const toggle = async () => {
    if (enabled === null || pending) return;
    setPending(true);
    setError("");
    try {
      const res = await fetch(botUrl("/api/system/private-lock"), {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: !enabled }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = (await res.json()) as { enabled?: boolean };
      setEnabled(d?.enabled === true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Erreur réseau.");
    } finally {
      setPending(false);
    }
  };

  const on = enabled === true;

  return (
    <div
      className={
        "rounded-2xl p-5 border flex flex-col md:flex-row md:items-center justify-between gap-4 transition " +
        (on ? "bg-red-500/5 border-red-500/30" : "bg-[#0b0b0c] border-white/10")
      }
    >
      <div className="space-y-1">
        <h3 className="text-sm font-bold text-white flex items-center gap-2 flex-wrap">
          {on ? (
            <Lock className="w-4 h-4 text-red-400" />
          ) : (
            <LockOpen className="w-4 h-4 text-zinc-400" />
          )}
          Mode privé {on ? "— ACTIF" : ""}
          <span
            className="text-[11px] font-mono font-semibold rounded-full border border-cyan-500/40 bg-cyan-500/10 text-cyan-300 px-2 py-0.5"
            title="Bot piloté par cette carte — changez-le via « Control » dans Multi-Bots"
          >
            {activeBotId ? `@${activeBotId}` : "@bot par défaut"}
          </span>
        </h3>
        <p className="text-xs text-zinc-400 max-w-xl leading-relaxed">
          {on ? (
            <>
              <span className="text-red-300 font-semibold">
                Le bot ignore tout le monde (groupes inclus) — silence total.
              </span>{" "}
              Seuls le compte du bot et l'owner reçoivent des réponses, en privé. La veille, le
              digest et les sauvegardes continuent.
            </>
          ) : (
            <>
              En activant ce mode, le bot ne réagit plus à personne — ni commandes, ni agent IA
              (silence total, même en groupe). Seuls le compte du bot et l'owner restent servis, en
              privé. Prise d'effet immédiate, sans redémarrage.
            </>
          )}
        </p>
        {error && <p className="text-xs text-red-300">{error}</p>}
      </div>

      <button
        type="button"
        onClick={() => void toggle()}
        disabled={pending || enabled === null}
        aria-pressed={on}
        className={
          "shrink-0 px-5 py-2.5 font-bold text-xs rounded-xl flex items-center gap-2 transition shadow-md cursor-pointer disabled:opacity-60 " +
          (on
            ? "bg-red-500 hover:bg-red-400 text-black"
            : "bg-white/10 hover:bg-white/20 text-white")
        }
      >
        {on ? <Lock className="w-4 h-4" /> : <LockOpen className="w-4 h-4" />}
        {pending ? "Application…" : on ? "Désactiver le mode privé" : "Activer le mode privé"}
      </button>
    </div>
  );
}
