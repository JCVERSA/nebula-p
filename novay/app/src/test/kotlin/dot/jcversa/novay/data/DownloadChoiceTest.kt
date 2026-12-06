package dot.jcversa.novay.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * DownloadChoice (V2) : la MEILLEURE qualité est choisie pour le
 * téléchargement — les qualités d'un ResolvedStream sont triées par
 * hauteur décroissante (cf. parseHlsMasterPlaylist).
 */
class DownloadChoiceTest {

    private fun stream(
        qualities: List<StreamQuality>,
        url: String = "https://cdn.example/master.m3u8",
        isHls: Boolean = true
    ) = ResolvedStream(
        url = url,
        isHls = isHls,
        headers = mapOf(
            "User-Agent" to "UA-test",
            "Referer" to "https://embed.example/",
            "Origin" to "https://embed.example"
        ),
        qualities = qualities
    )

    @Test
    fun `meilleure qualite = premiere de la liste triee`() {
        val s = stream(
            listOf(
                StreamQuality(label = "1080P", url = "https://cdn.example/v1080.m3u8", height = 1080),
                StreamQuality(label = "720P", url = "https://cdn.example/v720.m3u8", height = 720),
                StreamQuality(label = "480P", url = "https://cdn.example/v480.m3u8", height = 480)
            )
        )
        val choice = DownloadChoice.best(s)
        assertEquals("https://cdn.example/v1080.m3u8", choice.url)
        assertTrue(choice.isHls)
        assertEquals("1080P", choice.qualityLabel)
    }

    @Test
    fun `sans variantes lues, master HLS directe`() {
        val s = stream(qualities = emptyList())
        val choice = DownloadChoice.best(s)
        assertEquals("https://cdn.example/master.m3u8", choice.url)
        assertTrue(choice.isHls)
        assertEquals("Auto", choice.qualityLabel)
    }

    @Test
    fun `sans variantes et mp4, fichier direct`() {
        val s = stream(qualities = emptyList(), url = "https://cdn.example/ep1.mp4", isHls = false)
        val choice = DownloadChoice.best(s)
        assertEquals("https://cdn.example/ep1.mp4", choice.url)
        assertFalse(choice.isHls)
        assertEquals("Direct", choice.qualityLabel)
    }

    @Test
    fun `une seule qualite, elle est choisie`() {
        val s = stream(
            listOf(StreamQuality(label = "720P", url = "https://cdn.example/v720.m3u8", height = 720))
        )
        val choice = DownloadChoice.best(s)
        assertEquals("https://cdn.example/v720.m3u8", choice.url)
        assertEquals("720P", choice.qualityLabel)
    }

    @Test
    fun `choix par hauteur exacte`() {
        val s = stream(
            listOf(
                StreamQuality(label = "1080P", url = "https://cdn.example/v1080.m3u8", height = 1080),
                StreamQuality(label = "720P", url = "https://cdn.example/v720.m3u8", height = 720)
            )
        )
        val choice = DownloadChoice.pick(s, 720)
        assertEquals("https://cdn.example/v720.m3u8", choice.url)
        assertEquals("720P", choice.qualityLabel)
    }

    @Test
    fun `hauteur absente, repli sur la meilleure de ce lecteur`() {
        val s = stream(
            listOf(
                StreamQuality(label = "1080P", url = "https://cdn.example/v1080.m3u8", height = 1080)
            )
        )
        val choice = DownloadChoice.pick(s, 360)
        assertEquals("https://cdn.example/v1080.m3u8", choice.url)
        assertEquals("1080P", choice.qualityLabel)
    }

    @Test
    fun `hauteur nulle, meilleure qualite`() {
        val s = stream(
            listOf(
                StreamQuality(label = "1080P", url = "https://cdn.example/v1080.m3u8", height = 1080),
                StreamQuality(label = "480P", url = "https://cdn.example/v480.m3u8", height = 480)
            )
        )
        assertEquals("1080P", DownloadChoice.pick(s, null).qualityLabel)
    }

    // ── V3.4 : préférence H.264 (avc) sur HEVC à hauteur égale ──────────

    @Test
    fun `meme hauteur, h264 prefere au hevc`() {
        val s = stream(
            listOf(
                // Ordre du site : HEVC d'abord à 1080p.
                StreamQuality(
                    label = "1080P", url = "https://cdn.example/v1080.hevc.m3u8",
                    height = 1080, codecs = "hvc1.1.6.L93.B0,mp4a.40.2"
                ),
                StreamQuality(
                    label = "1080P", url = "https://cdn.example/v1080.avc.m3u8",
                    height = 1080, codecs = "avc1.640028,mp4a.40.2"
                ),
                StreamQuality(
                    label = "480P", url = "https://cdn.example/v480.m3u8", height = 480
                )
            )
        )
        // best() : 1080p, et l'AVC plutôt que le HEVC de même hauteur.
        assertEquals("https://cdn.example/v1080.avc.m3u8", DownloadChoice.best(s).url)
        assertEquals("1080P", DownloadChoice.best(s).qualityLabel)
    }

    @Test
    fun `choix utilisateur, h264 prefere a hauteur demandee`() {
        val s = stream(
            listOf(
                StreamQuality(
                    label = "720P", url = "https://cdn.example/v720.hevc.m3u8",
                    height = 720, codecs = "hev1.1.6.L93.B0"
                ),
                StreamQuality(
                    label = "720P", url = "https://cdn.example/v720.avc.m3u8",
                    height = 720, codecs = "avc1.42E01E"
                )
            )
        )
        assertEquals("https://cdn.example/v720.avc.m3u8", DownloadChoice.pick(s, 720).url)
    }

    @Test
    fun `hevc seul, il reste choisi`() {
        val s = stream(
            listOf(
                StreamQuality(
                    label = "720P", url = "https://cdn.example/v720.hevc.m3u8",
                    height = 720, codecs = "hvc1.1.6.L93.B0"
                )
            )
        )
        assertEquals("https://cdn.example/v720.hevc.m3u8", DownloadChoice.pick(s, 720).url)
    }

    @Test
    fun `codecs absents, comportement inchange - premiere variante`() {
        val s = stream(
            listOf(
                StreamQuality(label = "480P", url = "https://cdn.example/v480b.m3u8", height = 480),
                StreamQuality(label = "480P", url = "https://cdn.example/v480a.m3u8", height = 480)
            )
        )
        assertEquals("https://cdn.example/v480b.m3u8", DownloadChoice.best(s).url)
    }

    @Test
    fun `isAvc lit l attribut codecs`() {
        fun q(codecs: String?) = StreamQuality(
            label = "480P", url = "u", height = 480, codecs = codecs
        )
        assertEquals(true, DownloadChoice.isAvc(q("avc1.42E01E,mp4a.40.2")))
        assertEquals(true, DownloadChoice.isAvc(q("avc1.640028")))
        assertEquals(false, DownloadChoice.isAvc(q("hvc1.1.6.L93.B0,mp4a.40.2")))
        assertEquals(false, DownloadChoice.isAvc(q("hev1.2.4.L153.B0")))
        assertEquals(null, DownloadChoice.isAvc(q("mp4a.40.2")))
        assertEquals(null, DownloadChoice.isAvc(q(null)))
    }
}
