package dot.jcversa.novay.downloads

/**
 * Politique d'export MP4 (V3.4) — PURE (testable JVM, zéro dépendance
 * Android/media3).
 *
 * Contexte owner (05/12) : les épisodes publiés en MPEG-TS brut laguent
 * dans VLC — le flux H.264 est BON, c'est le CONTENEUR qui est en cause
 * (pas d'index, horloge PCR redémarrée à chaque segment collé). Le bot
 * publiait du MP4 (avc1/mp4a) et se lisait parfaitement : même codec,
 * bon conteneur. V3.4 refait donc exactement ça — un remux TS → MP4.
 */
object Mp4ExportPolicy {

    /**
     * Le MP4 exporté est-il PUBIABLE ? Règle anti-perte : l'épisode .ts
     * n'est jamais supprimé si l'export est douteux.
     *  - sortie vide → refusé ;
     *  - taille ≥ 25 % de l'entrée → accepté (un remux sort ~à l'identique
     *    moins l'overhead TS ; un réencodage HEVC→H.264 peut être bien
     *    plus petit — 25 % couvre les deux sans jamais accepter un
     *    fichier tronqué).
     * Entrée inconnue (≤ 0) : seule la sortie non vide compte.
     */
    fun acceptableOutputSize(outputBytes: Long, inputBytes: Long): Boolean =
        outputBytes > 0 && (inputBytes <= 0 || outputBytes * 4 >= inputBytes)

    /**
     * Nom MP4 du fichier optimisé (« Épisode 01 VOSTFR 480p.ts » →
     * « …480p.mp4 »). Null si le nom n'est pas un .ts (rien à optimiser).
     */
    fun targetMp4Name(tsFileName: String): String? =
        if (tsFileName.endsWith(".ts", ignoreCase = true)) {
            tsFileName.dropLast(3) + ".mp4"
        } else {
            null
        }

    /**
     * V3.4.1 : faut-il RÉENCODER vers H.264 ? Uniquement si la source
     * est HEVC (« léger sur les appareils anciens »). Toute autre valeur
     * (H.264, inconnue) → NON : copie pure des samples, rapide et sans
     * perte — fixer un mime de sortie inutilement demanderait une
     * conversion à Transformer.
     */
    fun shouldTranscodeToH264(codecLabel: String?): Boolean = codecLabel == "HEVC"
}
