package dot.jcversa.novay.downloads

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.File

/**
 * TsDemuxer + Mp4Muxer + NovayTsRemuxer (V3.5) — PURES, testés JVM sur
 * des flux TS synthétiques calqués sur le VRAI 480p d'anime-sama
 * (sonde CI 05/12 : h264 852x480 affiché, 864 codé, SAR 640:639,
 * AAC LC 44100 stéréo, segments qui redémarrent leurs horloges).
 */
class TsRemuxerTest {

    // ── Générateurs de flux synthétiques ────────────────────────────────

    /** Petits-bouts écrivables (SPS à la main). */
    private class BitWriter {
        private val out = ByteArrayOutputStream()
        private var current = 0
        private var bits = 0

        fun bits(value: Int, n: Int) {
            for (i in n - 1 downTo 0) {
                current = (current shl 1) or ((value shr i) and 1)
                if (++bits == 8) { out.write(current); current = 0; bits = 0 }
            }
        }

        fun ue(value: Int) {
            var v = value + 1
            var len = 32 - v.countLeadingZeroBits()
            repeat(len - 1) { bits(0, 1) }
            bits(v, len)
        }

        fun trailing(): ByteArray {
            if (bits > 0) { bits(1, 1); bits(0, 8 - bits) }
            return out.toByteArray()
        }
    }

    /** SPS : 864 codé, rogné 6+6 → 852 affiché, SAR extensible 640:639. */
    private fun spsNal(sarNum: Int = 640, sarDen: Int = 639): ByteArray {
        val w = BitWriter()
        w.bits(0x42, 8) // profile_idc 66 (baseline)
        w.bits(0x00, 8) // contraintes
        w.bits(30, 8) // level_idc
        w.ue(0) // sps id
        w.ue(3) // log2_max_frame_num_minus1
        w.ue(2) // pic_order_cnt_type (pas de champ supplémentaire)
        w.ue(1) // max_num_ref_frames
        w.bits(0, 1) // gaps
        w.ue(53) // pic_width_in_mbs_minus1 → 54 mbs = 864
        w.ue(29) // pic_height_in_map_units_minus1 → 30 = 480
        w.bits(1, 1) // frame_mbs_only
        w.bits(0, 1) // direct_8x8_inference
        w.bits(1, 1) // frame_cropping
        w.ue(3); w.ue(3); w.ue(0); w.ue(0) // rognage 3+3 (unités 2) → 852
        w.bits(1, 1) // VUI présent
        w.bits(1, 1) // aspect_ratio_info présent
        w.bits(255, 8) // extended SAR
        w.bits(sarNum, 16)
        w.bits(sarDen, 16)
        w.bits(0, 1) // reste du VUI : aucun flag
        val payload = w.trailing()
        return byteArrayOf(0x67.toByte()) + payload
    }

    private fun ppsNal(): ByteArray {
        val w = BitWriter()
        w.ue(0) // pps id
        w.ue(0) // sps id
        w.bits(0, 1)
        return byteArrayOf(0x68.toByte()) + w.trailing()
    }

    private fun idrNal(): ByteArray = byteArrayOf(0x65.toByte(), 1, 2, 3, 4)
    private fun sliceNal(): ByteArray = byteArrayOf(0x41.toByte(), 9, 9, 9)

    /** PES vidéo : un access unit (SPS/PPS/IDR ou slice), PTS+DTS. */
    private fun videoPes(pts: Long, dts: Long, vararg nals: ByteArray): ByteArray {
        val payload = ByteArrayOutputStream()
        for (nal in nals) {
            payload.write(byteArrayOf(0, 0, 1))
            payload.write(nal)
        }
        return pes(0xE0, pts, dts, payload.toByteArray())
    }

    /** Trame AAC ADTS : 7 octets d'en-tête + données. */
    private fun adtsFrame(dataSize: Int = 32): ByteArray {
        val frameLen = dataSize + 7
        val b = ByteArray(7 + dataSize)
        b[0] = 0xFF.toByte()
        b[1] = 0xF1.toByte() // MPEG-4, pas de CRC
        b[2] = ((1 shl 6) or (4 shl 2) or (2 shr 1)).toByte() // LC, 44100, ch2
        b[3] = (((2 and 1) shl 6) or (frameLen shr 11)).toByte()
        b[4] = ((frameLen shr 3) and 0xFF).toByte()
        b[5] = (((frameLen and 7) shl 5)).toByte()
        for (i in 7 until b.size) b[i] = 0x5A
        return b
    }

    /** PES audio : PTS seul. */
    private fun audioPes(pts: Long, frame: ByteArray): ByteArray =
        pes(0xC0, pts, null, frame)

    /** En-tête PES + horodatage 90 kHz (préfixe 0010 = PTS, 0001 = DTS). */
    private fun pes(streamId: Int, pts: Long, dts: Long?, payload: ByteArray): ByteArray {
        val out = ByteArrayOutputStream()
        out.write(byteArrayOf(0, 0, 1, streamId.toByte(), 0, 0))
        out.write(0x80)
        out.write(if (dts != null) 0xC0 else 0x80)
        val headerLen = if (dts != null) 10 else 5
        out.write(headerLen)
        out.write(timestamp(pts, 0x2))
        if (dts != null) out.write(timestamp(dts, 0x3))
        out.write(payload)
        return out.toByteArray()
    }

    private fun timestamp(v: Long, prefix: Int): ByteArray {
        val b = ByteArray(5)
        b[0] = (((prefix and 0x0F) shl 4) or (((v shr 30).toInt() and 0x07) shl 1) or 1).toByte()
        b[1] = ((v shr 22) and 0xFF).toByte()
        b[2] = ((((v shr 15) and 0x7F) shl 1) or 1).toByte()
        b[3] = ((v shr 7) and 0xFF).toByte()
        b[4] = (((v and 0x7F) shl 1) or 1).toByte()
        return b
    }

    /** Découpe des PES en paquets TS 188 octets. */
    private fun tsWrap(pes: ByteArray, pid: Int): ByteArray {
        val out = ByteArrayOutputStream()
        var off = 0
        var first = true
        while (off < pes.size) {
            val len = minOf(184, pes.size - off)
            out.write(0x47)
            val b1 = ((if (first) 0x40 else 0) or ((pid shr 8) and 0x1F))
            out.write(b1)
            out.write(pid and 0xFF)
            out.write(0x10) // AFC = payload seul
            out.write(pes, off, len)
            repeat(184 - len) { out.write(0xFF) } // padding de fin
            off += len
            first = false
        }
        return out.toByteArray()
    }

    /** Un « segment » : 25 images (25 fps) + audio, horloge de départ. */
    private fun segment(startDts: Long, withSps: Boolean): ByteArray {
        val out = ByteArrayOutputStream()
        var dts = startDts
        for (i in 0 until 25) {
            val nals = if (i == 0 && withSps) {
                arrayOf(spsNal(), ppsNal(), idrNal())
            } else {
                arrayOf(sliceNal())
            }
            out.write(tsWrap(videoPes(pts = dts, dts = dts, *nals), 0x100))
            out.write(tsWrap(audioPes(dts, adtsFrame()), 0x101))
            dts += 3600
        }
        return out.toByteArray()
    }

    private fun tempFile(content: ByteArray): File {
        val f = File.createTempFile("novay_remux_test", ".ts")
        f.deleteOnExit()
        f.writeBytes(content)
        return f
    }

    private fun remux(content: ByteArray): NovayTsRemuxer.Result {
        val input = tempFile(content)
        val output = File.createTempFile("novay_remux_out", ".mp4")
        output.deleteOnExit()
        return NovayTsRemuxer.remux(input, output) { }
    }

    // ── Marcheur de boîtes MP4 (assertions structurelles) ───────────────

    /** Toutes les boîtes (récursives, conteneurs connus) type → payload. */
    private fun walkBoxes(data: ByteArray): Map<String, ByteArray> {
        val found = HashMap<String, ByteArray>()
        fun walk(from: Int, to: Int) {
            var p = from
            while (p + 8 <= to) {
                var size = readInt(data, p).toLong()
                var header = 8L
                if (size == 1L && p + 16 <= to) {
                    // Taille étendue 64 bits (mdat).
                    var v = 0L
                    for (i in 8 until 16) v = (v shl 8) or (data[p + i].toLong() and 0xFF)
                    size = v; header = 16L
                }
                if (size < 8 || p + size > to) return
                val type = String(data, p + 4, 4, Charsets.US_ASCII)
                found.putIfAbsent(type, data.copyOfRange(p + header.toInt(), p + size.toInt()))
                when (type) {
                    "moov", "trak", "mdia", "minf", "stbl", "dinf" ->
                        walk(p + header.toInt(), p + size.toInt())
                    // stsd : fullbox (4) + entry_count (4).
                    "stsd", "dref" -> walk(p + 16, p + size.toInt())
                    // Entrées d'échantillon : champs fixes avant les
                    // sous-boîtes (avcC/pasp dans avc1, esds dans mp4a).
                    "avc1" -> walk(p + 8 + 78, p + size.toInt())
                    "mp4a" -> walk(p + 8 + 28, p + size.toInt())
                }
                p += size.toInt()
            }
        }
        walk(0, data.size)
        return found
    }

    private fun readInt(data: ByteArray, at: Int): Int =
        ((data[at].toInt() and 0xFF) shl 24) or ((data[at + 1].toInt() and 0xFF) shl 16) or
            ((data[at + 2].toInt() and 0xFF) shl 8) or (data[at + 3].toInt() and 0xFF)

    // ── Tests ────────────────────────────────────────────────────────────

    @Test
    fun `dimensions et sar du 480p reconnus (852x480, 640 sur 639)`() {
        val r = remux(segment(90_000, withSps = true))
        assertEquals(852, r.width)
        assertEquals(480, r.height)
        assertEquals(640, r.sarNum)
        assertEquals(639, r.sarDen)
        assertEquals(25, r.videoSamples)
        assertEquals(25, r.audioSamples)
    }

    @Test
    fun `structure mp4 - ftyp mdat moov, avcC, pasp, esds`() {
        val input = tempFile(segment(90_000, withSps = true))
        val output = File.createTempFile("novay_struct", ".mp4")
        output.deleteOnExit()
        NovayTsRemuxer.remux(input, output) { }
        val mp4 = output.readBytes()
        val boxes = walkBoxes(mp4)
        for (required in listOf("ftyp", "mdat", "moov", "trak", "avc1", "avcC", "mp4a", "esds")) {
            assertNotNull("boîte absente : $required", boxes[required])
        }
        assertNotNull("pasp absent (SAR non carré)", boxes["pasp"])
        // pasp : 640 puis 639.
        val pasp = boxes["pasp"]!!
        assertEquals(640, readInt(pasp, 0))
        assertEquals(639, readInt(pasp, 4))
        // Deux pistes.
        assertEquals(2, countBox(mp4, "trak"))
        // Somme des tailles de boîtes top-level = taille du fichier
        // (la taille mdat est bien patchée).
        var p = 0
        while (p < mp4.size) {
            val size = if (readInt(mp4, p) == 1) {
                // taille 64 bits
                var v = 0L
                for (i in 8 until 16) v = (v shl 8) or (mp4[p + i].toLong() and 0xFF)
                v
            } else readInt(mp4, p).toLong()
            assertTrue("boîte invalide en $p", size >= 8)
            p += size.toInt()
        }
        assertEquals(mp4.size, p)
    }

    private fun countBox(data: ByteArray, type: String): Int {
        // Compte les boîtes d'un type, en descendant dans les
        // conteneurs (les trak vivent dans le moov, pas au sommet).
        var count = 0
        var p = 0
        while (p + 8 <= data.size) {
            var header = 8
            var size = readInt(data, p).toLong()
            if (size == 1L) {
                if (p + 16 > data.size) break
                var v = 0L
                for (i in 8 until 16) v = (v shl 8) or (data[p + i].toLong() and 0xFF)
                size = v
                header = 16
            }
            if (size < 8 || p + size > data.size) return count
            val t = String(data, p + 4, 4, Charsets.US_ASCII)
            if (t == type) count++
            if (t == "moov" || t == "trak" || t == "mdia" || t == "minf" || t == "stbl") {
                count += countBox(
                    data.sliceArray(IntRange(p + header, (p + size).toInt() - 1)),
                    type
                )
            }
            p += size.toInt()
        }
        return count
    }

    @Test
    fun `discontinuite de segment reparee - duree continue`() {
        // Deux segments : le second REPART de 90000 (comportement HLS réel).
        val twoSegments = segment(90_000, withSps = true) + segment(90_000, withSps = false)
        val r = remux(twoSegments)
        // 2 segments de 25 images (25 fps) = ~2 000 ms + une image.
        // SANS réparation, les horloges du segment 2 reviendraient en
        // arrière : durée ~1 040 ms et des tables incohérentes.
        assertTrue(
            "durée = ${r.durationMs} ms (attendu ~2040)",
            r.durationMs in 1_950..2_150
        )
        assertEquals(50, r.videoSamples)
    }

    @Test
    fun `un seul segment - duree exacte`() {
        val r = remux(segment(90_000, withSps = true))
        // 25 images × 3600 ticks = 90000 ticks = 1000 ms (+1 image).
        assertTrue("durée = ${r.durationMs}", r.durationMs in 1_000..1_100)
    }

    @Test
    fun `flux sans sps (hevc ?) - exception, repli garanti`() {
        // NAL type 1/5 seulement, jamais de SPS/PPS.
        val out = ByteArrayOutputStream()
        var dts = 90_000L
        repeat(10) {
            out.write(tsWrap(videoPes(dts, dts, idrNal()), 0x100))
            dts += 3600
        }
        try {
            remux(out.toByteArray())
            fail("une exception était attendue")
        } catch (e: NovayTsRemuxer.RemuxException) {
            assertTrue(e.message!!.contains("SPS"))
        }
    }

    @Test
    fun `fichier non-ts - exception propre`() {
        try {
            remux(ByteArray(2000) { 0x11 })
            fail("une exception était attendue")
        } catch (_: NovayTsRemuxer.RemuxException) {
        }
    }

    @Test
    fun `audio absent - mp4 video seule`() {
        val out = ByteArrayOutputStream()
        var dts = 90_000L
        for (i in 0 until 10) {
            val nals = if (i == 0) arrayOf(spsNal(), ppsNal(), idrNal()) else arrayOf(sliceNal())
            out.write(tsWrap(videoPes(dts, dts, *nals), 0x100))
            dts += 3600
        }
        val input = tempFile(out.toByteArray())
        val output = File.createTempFile("novay_noaudio", ".mp4")
        output.deleteOnExit()
        val r = NovayTsRemuxer.remux(input, output) { }
        assertEquals(0, r.audioSamples)
        val boxes = walkBoxes(output.readBytes())
        assertNull(boxes["mp4a"])
        assertNotNull(boxes["avc1"])
    }

    @Test
    fun `remux rapide - 5 Mo traites en moins de 5 secondes`() {
        // ~5,5 Mo de vraies données NAL : la copie doit être immédiate.
        val out = ByteArrayOutputStream()
        var dts = 90_000L
        val bigNal = ByteArray(55_000) { (it % 251).toByte() }
        for (i in 0 until 100) {
            val nals = if (i == 0) {
                arrayOf(spsNal(), ppsNal(), idrNal(), bigNal)
            } else arrayOf(bigNal)
            out.write(tsWrap(videoPes(dts, dts, *nals), 0x100))
            dts += 3600
        }
        val input = tempFile(out.toByteArray())
        val output = File.createTempFile("novay_speed", ".mp4")
        output.deleteOnExit()
        val t0 = System.currentTimeMillis()
        NovayTsRemuxer.remux(input, output) { }
        val elapsed = System.currentTimeMillis() - t0
        assertTrue("remux de ${input.length()} octets en $elapsed ms", elapsed < 5_000)
    }
}
