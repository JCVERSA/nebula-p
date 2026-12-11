import { useRef, useState } from "react";
import { AlertCircle, CheckCircle, FileDown, RotateCcw, Upload, X } from "lucide-react";

/**
 * 9.25 (owner 08/12) — import/export du .env depuis l'onglet Système.
 *
 * Décisions owner : export COMPLET en clair (migration de conteneur sans
 * ressaisir les clés — la route est derrière la session admin, jamais
 * cachée) ; import = REMPLACEMENT avec backup horodaté automatique ;
 * échange par FICHIER ; bouton « Redémarrer maintenant » après l'import
 * (la quasi-totalité des variables se lit au boot).
 */

type ImportPhase = "idle" | "confirm" | "importing" | "done" | "error";

export default function EnvImportExport() {
  const fileRef = useRef<HTMLInputElement>(null);
  const [phase, setPhase] = useState<ImportPhase>("idle");
  const [pending, setPending] = useState<{ name: string; content: string; keys: number } | null>(null);
  const [result, setResult] = useState<{ keys: number; backup: string } | null>(null);
  const [error, setError] = useState("");
  const [restarting, setRestarting] = useState(false);
  const [restarted, setRestarted] = useState(false);

  const countKeys = (text: string) => (text.match(/^\s*[A-Z0-9_]+\s*=/gm) || []).length;

  const onPick = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > 256 * 1024) {
      setPhase("error");
      setError("Fichier trop volumineux (max 256 Ko).");
      return;
    }
    const content = await file.text();
    const keys = countKeys(content);
    if (keys === 0) {
      setPhase("error");
      setError("Aucune ligne KEY=valeur valide dans ce fichier.");
      return;
    }
    setPending({ name: file.name, content, keys });
    setResult(null);
    setRestarted(false);
    setError("");
    setPhase("confirm");
  };

  const doImport = async () => {
    if (!pending) return;
    setPhase("importing");
    try {
      const res = await fetch("/api/system/env/import", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: pending.content }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string; keys?: number; backup?: string };
      if (!res.ok) {
        setPhase("error");
        setError(String(data?.error || `HTTP ${res.status}`));
        return;
      }
      setResult({ keys: data.keys ?? 0, backup: String(data.backup || "") });
      setPhase("done");
    } catch (e) {
      setPhase("error");
      setError(e instanceof Error ? e.message : "Erreur réseau.");
    }
  };

  const doRestart = async () => {
    setRestarting(true);
    try {
      await fetch("/api/system/restart", { method: "POST", credentials: "same-origin" });
      setRestarted(true);
    } finally {
      setRestarting(false);
    }
  };

  const reset = () => {
    setPhase("idle");
    setPending(null);
    setError("");
    setResult(null);
    setRestarted(false);
    if (fileRef.current) fileRef.current.value = "";
  };

  return (
    <div className="bg-[#0b0b0c] border border-white/10 rounded-2xl p-5 space-y-4">
      <div className="space-y-1">
        <h3 className="text-sm font-bold text-white flex items-center gap-2">
          <Upload className="w-4 h-4 text-emerald-400" />
          Configuration .env — Import / Export
        </h3>
        <p className="text-xs text-zinc-400 max-w-xl leading-relaxed">
          Sauvegarde complète de la configuration (clés incluses) ou restauration d'un fichier
          <code className="mx-1 px-1 py-0.5 bg-black/40 rounded text-[10px]">.env</code> —
          idéal pour migrer vers un nouveau conteneur sans ressaisir les clés. L'import
          <span className="text-amber-300"> remplace</span> la configuration actuelle (un backup
          horodaté est créé automatiquement juste avant).
        </p>
      </div>

      <div className="flex flex-wrap gap-3">
        <a
          href="/api/system/env/export"
          download
          className="px-5 py-2.5 bg-emerald-500 hover:bg-emerald-400 text-black font-bold text-xs rounded-xl flex items-center gap-2 transition shadow-md cursor-pointer"
        >
          <FileDown className="w-4 h-4" />
          Exporter le .env
        </a>
        {phase === "confirm" || phase === "importing" ? null : (
          <button
            type="button"
            onClick={() => fileRef.current?.click()}
            className="px-5 py-2.5 bg-white/10 hover:bg-white/20 text-white font-bold text-xs rounded-xl flex items-center gap-2 transition cursor-pointer"
          >
            <Upload className="w-4 h-4" />
            Importer un .env
          </button>
        )}
        <input
          ref={fileRef}
          type="file"
          accept=".env,.txt,text/plain"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            void onPick(f);
          }}
        />
      </div>

      {phase === "confirm" && pending && (
        <div className="border border-amber-500/30 bg-amber-500/10 rounded-xl p-4 space-y-3">
          <p className="text-xs text-amber-200 leading-relaxed">
            Remplacer la configuration actuelle par <span className="font-bold">{pending.name}</span>{" "}
            ({pending.keys} clé{pending.keys > 1 ? "s" : ""}) ?
            <br />
            <span className="text-amber-300/70">
              Un backup horodaté du .env actuel sera créé — puis un redémarrage sera nécessaire.
            </span>
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => void doImport()}
              className="px-4 py-2 bg-amber-500 hover:bg-amber-400 text-black font-bold text-xs rounded-lg flex items-center gap-2 transition cursor-pointer"
            >
              <Upload className="w-3.5 h-3.5" />
              Importer et remplacer
            </button>
            <button
              type="button"
              onClick={reset}
              className="px-4 py-2 bg-white/10 hover:bg-white/20 text-white font-bold text-xs rounded-lg flex items-center gap-2 transition cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
              Annuler
            </button>
          </div>
        </div>
      )}

      {phase === "importing" && (
        <p className="text-xs text-zinc-400 animate-pulse">Import en cours…</p>
      )}

      {phase === "done" && result && (
        <div className="border border-emerald-500/30 bg-emerald-500/10 rounded-xl p-4 space-y-3">
          <p className="text-xs text-emerald-200 leading-relaxed flex items-start gap-2">
            <CheckCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>
              Import réussi — {result.keys} clé{result.keys > 1 ? "s" : ""} écrite
              {result.keys > 1 ? "s" : ""} dans le .env
              {result.backup ? (
                <>
                  {" "}(<code className="px-1 bg-black/40 rounded text-[10px]">{result.backup}</code> conservé)
                </>
              ) : null}
              .
              <br />
              <span className="text-emerald-300/70">
                Redémarre le bot pour activer les nouvelles variables.
              </span>
            </span>
          </p>
          <div className="flex flex-wrap gap-2">
            {restarted ? (
              <span className="px-4 py-2 text-xs font-bold text-emerald-300 flex items-center gap-2">
                <CheckCircle className="w-3.5 h-3.5" />
                Redémarrage lancé — les variables sont actives.
              </span>
            ) : (
              <button
                type="button"
                onClick={() => void doRestart()}
                disabled={restarting}
                className="px-4 py-2 bg-emerald-500 hover:bg-emerald-400 disabled:opacity-60 text-black font-bold text-xs rounded-lg flex items-center gap-2 transition cursor-pointer"
              >
                <RotateCcw className={"w-3.5 h-3.5 " + (restarting ? "animate-spin" : "")} />
                {restarting ? "Redémarrage…" : "Redémarrer maintenant"}
              </button>
            )}
            <button
              type="button"
              onClick={reset}
              className="px-4 py-2 bg-white/10 hover:bg-white/20 text-white font-bold text-xs rounded-lg transition cursor-pointer"
            >
              Fermer
            </button>
          </div>
        </div>
      )}

      {phase === "error" && (
        <div className="border border-red-500/30 bg-red-500/10 rounded-xl p-4 space-y-2">
          <p className="text-xs text-red-200 leading-relaxed flex items-start gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>Import refusé : {error || "fichier invalide."} Aucune modification effectuée.</span>
          </p>
          <button
            type="button"
            onClick={reset}
            className="px-4 py-2 bg-white/10 hover:bg-white/20 text-white font-bold text-xs rounded-lg transition cursor-pointer"
          >
            Réessayer
          </button>
        </div>
      )}
    </div>
  );
}
