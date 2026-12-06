package dot.jcversa.novay.downloads

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Mp4ExportPolicy (V3.4) — les règles du remux TS → MP4, PURES.
 *
 * Anti-perte (exigence owner) : un export douteux ne doit JAMAIS
 * remplacer l'épisode .ts original.
 */
class Mp4ExportPolicyTest {

    // ── acceptableOutputSize ────────────────────────────────────────────

    @Test
    fun `sortie vide refusee`() {
        assertFalse(Mp4ExportPolicy.acceptableOutputSize(0L, 10_000_000L))
    }

    @Test
    fun `remux quasi identique accepte`() {
        // Un remux retire juste l'overhead TS (~5-10 %).
        assertTrue(Mp4ExportPolicy.acceptableOutputSize(9_100_000L, 10_000_000L))
    }

    @Test
    fun `reencodage hevc bien plus petit accepte`() {
        // HEVC -> H.264 : la sortie peut faire ~30-50 % de l'entree.
        assertTrue(Mp4ExportPolicy.acceptableOutputSize(3_000_000L, 10_000_000L))
    }

    @Test
    fun `fichier tronque refuse - jamais de remplacement douteux`() {
        // Une sortie de 10 % de l'entree = export casse/tronque.
        assertFalse(Mp4ExportPolicy.acceptableOutputSize(1_000_000L, 10_000_000L))
    }

    @Test
    fun `taille d entree inconnue - seule la sortie compte`() {
        assertTrue(Mp4ExportPolicy.acceptableOutputSize(2_000_000L, -1L))
        assertFalse(Mp4ExportPolicy.acceptableOutputSize(0L, -1L))
    }

    // ── targetMp4Name ───────────────────────────────────────────────────

    @Test
    fun `nom ts vers nom mp4`() {
        assertEquals(
            "Overgeared - S01E03 VOSTFR 480p.mp4",
            Mp4ExportPolicy.targetMp4Name("Overgeared - S01E03 VOSTFR 480p.ts")
        )
    }

    @Test
    fun `extension ts majuscule acceptee`() {
        assertEquals("Episode.mp4", Mp4ExportPolicy.targetMp4Name("Episode.TS"))
    }

    @Test
    fun `deja mp4 ou cbz - rien a optimiser`() {
        assertNull(Mp4ExportPolicy.targetMp4Name("Episode.mp4"))
        assertNull(Mp4ExportPolicy.targetMp4Name("Chapitre 0001.cbz"))
        assertNull(Mp4ExportPolicy.targetMp4Name("Episode"))
    }

    // ── shouldTranscodeToH264 (V3.4.1) ──────────────────────────────────

    @Test
    fun `h264 ou inconnu - copie pure, jamais de reencodage inutile`() {
        assertFalse(Mp4ExportPolicy.shouldTranscodeToH264("H.264"))
        assertFalse(Mp4ExportPolicy.shouldTranscodeToH264(null))
        assertFalse(Mp4ExportPolicy.shouldTranscodeToH264(""))
    }

    @Test
    fun `hevc seul - reencodage h264 demande`() {
        assertTrue(Mp4ExportPolicy.shouldTranscodeToH264("HEVC"))
    }
}
