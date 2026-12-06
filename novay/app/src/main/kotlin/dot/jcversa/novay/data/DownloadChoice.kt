package dot.jcversa.novay.data

/**
 * Choix du flux à télécharger pour un épisode — PUR (testable JVM).
 *
 * Politique V2 : la MEILLEURE qualité disponible (les qualités d'un
 * ResolvedStream sont déjà triées par hauteur décroissante — cf.
 * parseHlsMasterPlaylist). Télécharger le master entier embarquerait
 * TOUTES les variantes (4× le poids) : on télécharge la playlist de la
 * variante choisie.
 */
object DownloadChoice {

    data class Choice(
        val url: String,
        val isHls: Boolean,
        val qualityLabel: String
    )

    /**
     * V3.4 : une variante est-elle en H.264 (codec vidéo AVC) ? Null si
     * l'attribut CODECS est absent ou illisible — dans ce cas on ne
     * préfère rien (comportement inchangé). « avc1.… » = H.264 ;
     * « hev1… / hvc1… » = HEVC (léger sur les appareils anciens sans
     * décodage matériel).
     */
    fun isAvc(quality: StreamQuality): Boolean? {
        val codecs = quality.codecs ?: return null
        val video = codecs.substringBefore(",").trim().lowercase()
        return when {
            video.startsWith("avc") -> true
            video.startsWith("hev") || video.startsWith("hvc") -> false
            else -> null
        }
    }

    /**
     * Parmi des variantes de MÊME hauteur, prend la H.264 si elle existe
     * (lecture fluide partout, remux direct), sinon la première.
     */
    private fun preferredOf(sameHeight: List<StreamQuality>): StreamQuality =
        sameHeight.firstOrNull { isAvc(it) == true } ?: sameHeight.first()

    /** Meilleure qualité jouable en téléchargement. */
    fun best(stream: ResolvedStream): Choice {
        val top = stream.qualities.firstOrNull() ?: return Choice(
            // Pas de variantes lues : master direct (HLS) ou fichier MP4.
            url = stream.url,
            isHls = stream.isHls,
            qualityLabel = if (stream.isHls) "Auto" else "Direct"
        )
        // V3.4 : à hauteur maximale égale, préférer le H.264 au HEVC.
        val chosen = preferredOf(stream.qualities.filter { it.height == top.height })
        return Choice(url = chosen.url, isHls = true, qualityLabel = chosen.label)
    }

    /**
     * Qualité CHOISIE par l'utilisateur (V2.3) : la hauteur exacte si ce
     * lecteur la propose, sinon sa meilleure (repli honnête — le
     * téléchargement part quand même). À hauteur égale, le H.264 est
     * préféré (V3.4).
     */
    fun pick(stream: ResolvedStream, height: Int?): Choice =
        if (height == null) best(stream)
        else {
            val sameHeight = stream.qualities.filter { it.height == height }
            if (sameHeight.isNotEmpty()) {
                val chosen = preferredOf(sameHeight)
                Choice(url = chosen.url, isHls = true, qualityLabel = chosen.label)
            } else {
                best(stream)
            }
        }
}
