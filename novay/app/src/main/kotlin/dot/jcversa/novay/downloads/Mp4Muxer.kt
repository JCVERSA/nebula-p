package dot.jcversa.novay.downloads

import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.OutputStream
import java.io.RandomAccessFile

/**
 * Multiplexeur MP4 (V3.5) — PUR Kotlin, testable JVM.
 *
 * Écrit un MP4 standard (ftyp + mdat + moov) à partir d'échantillons
 * déjà prêts (copie bit à bit — AUCUN réencodage) :
 *  - piste vidéo H.264 (avc1 + avcC + pasp) ;
 *  - piste audio AAC (mp4a + esds).
 *
 * Le SAR (pixels non carrés, ex. 640:639 du 480p d'anime-sama) est
 * transmis via la boîte pasp — exactement ce que media3 Transformer
 * refuse d'écrire en copie (garde-fou pixelWidthHeightRatio, toutes
 * versions vérifiées jusqu'à 1.11.1), et ce que ffmpeg écrit pour le
 * bot : le MP4 du bot se lisait parfaitement, le nôtre s'aligne dessus.
 *
 * moov en fin de fichier : valide pour tous les lecteurs (VLC, Android,
 * galerie) — patch de la taille mdat (64 bits) à la fin d'écriture.
 */
object Mp4Muxer {

    /** Un échantillon indexé (offset ABSOLU dans le fichier de sortie). */
    class IndexedSample(
        val offset: Long,
        val size: Int,
        val dts: Long,
        val pts: Long,
        val keyframe: Boolean
    )

    class VideoTrack(
        val sps: ByteArray,
        val pps: ByteArray,
        /** Dimensions d'affichage (rognage SPS appliqué, ex. 852x480). */
        val width: Int,
        val height: Int,
        val sarNum: Int,
        val sarDen: Int,
        val samples: List<IndexedSample>
    ) {
        val hasNonSquarePixels: Boolean get() = sarNum != sarDen
    }

    class AudioTrack(
        val objectType: Int,
        val frequencyIndex: Int,
        val channels: Int,
        val sampleRate: Int,
        val samples: List<IndexedSample>
    )

    /**
     * Écrit le MP4 : ftyp + mdat (échantillons copiés au fil de l'eau)
     * puis moov. Les offsets d'échantillons sont des positions ABSOLUES.
     */
    class Writer(private val file: File) : OutputStream() {
        private var out: FileOutputStream? = null
        private var position = 0L
        private var mdatSizeOffset = -1L
        private var mdatStart = -1L

        fun start() {
            val o = FileOutputStream(file)
            out = o
            write(ftyp())
            // mdat à taille 64 bits (patchée à la fin) : taille inconnue
            // au démarrage — les échantillons sont copiés à la volée.
            write(intBytes(1))
            write("mdat".toByteArray(Charsets.US_ASCII))
            write(longBytes(0))
            mdatSizeOffset = position - 8
            mdatStart = position
        }

        /** Copie un échantillon ; renvoie son offset ABSOLU. */
        fun writeSample(data: ByteArray): Long {
            val offset = position
            write(data)
            return offset
        }

        fun finish(video: VideoTrack, audio: AudioTrack?, movieDuration90k: Long) {
            val o = out ?: throw IOException("start() manquant")
            val mdatPayload = position - mdatStart
            // Spec MP4 : la taille étendue 64 bits est la taille TOTALE
            // de la boîte (les 16 octets d'en-tête compris) — pas la
            // seule charge utile.
            val mdatTotal = mdatPayload + 16
            val moov = moov(video, audio, movieDuration90k)
            o.flush()
            o.close()
            out = null
            RandomAccessFile(file, "rw").use { raf ->
                raf.seek(mdatSizeOffset)
                raf.write(longBytes(mdatTotal))
                raf.seek(position)
                raf.write(moov)
            }
            position += moov.size
        }

        override fun write(b: Int) {
            out?.write(b); position += 1
        }

        override fun write(b: ByteArray) {
            out?.write(b); position += b.size.toLong()
        }

        override fun write(b: ByteArray, off: Int, len: Int) {
            out?.write(b, off, len); position += len.toLong()
        }

        override fun flush() { out?.flush() }
        override fun close() { out?.close() }
    }

    // ── Outils boîtes ────────────────────────────────────────────────────

    private fun box(type: String, payload: ByteArray): ByteArray {
        val out = ByteArrayOutputStream()
        out.write(intBytes(8 + payload.size))
        out.write(type.toByteArray(Charsets.US_ASCII))
        out.write(payload)
        return out.toByteArray()
    }

    private fun fullBox(type: String, payload: ByteArray): ByteArray =
        box(type, byteArrayOf(0, 0, 0, 0) + payload)

    private fun intBytes(v: Int): ByteArray = byteArrayOf(
        (v ushr 24).toByte(), (v ushr 16).toByte(), (v ushr 8).toByte(), v.toByte()
    )

    private fun longBytes(v: Long): ByteArray = byteArrayOf(
        (v ushr 56).toByte(), (v ushr 48).toByte(), (v ushr 40).toByte(),
        (v ushr 32).toByte(), (v ushr 24).toByte(), (v ushr 16).toByte(),
        (v ushr 8).toByte(), v.toByte()
    )

    private fun shortBytes(v: Int): ByteArray =
        byteArrayOf((v ushr 8).toByte(), v.toByte())

    private fun ftyp(): ByteArray {
        val p = ByteArrayOutputStream()
        p.write("isom".toByteArray(Charsets.US_ASCII))
        p.write(intBytes(0))
        for (b in listOf("isom", "iso2", "avc1", "mp41")) {
            p.write(b.toByteArray(Charsets.US_ASCII))
        }
        return box("ftyp", p.toByteArray())
    }

    private fun identityMatrix(): ByteArray {
        val row = intArrayOf(0x00010000, 0, 0)
        val row2 = intArrayOf(0, 0x00010000, 0)
        val row3 = intArrayOf(0, 0, 0x40000000)
        val out = ByteArrayOutputStream()
        for (r in listOf(row, row2, row3)) for (v in r) out.write(intBytes(v))
        return out.toByteArray()
    }

    // ── moov ─────────────────────────────────────────────────────────────

    private fun moov(
        video: VideoTrack,
        audio: AudioTrack?,
        movieDuration90k: Long
    ): ByteArray {
        val durationMs = (movieDuration90k / 90).toInt()
        val p = ByteArrayOutputStream()
        p.write(
            fullBox(
                "mvhd",
                intBytes(0) + intBytes(0) + intBytes(1000) + intBytes(durationMs) +
                    intBytes(0x00010000) + shortBytes(0x0100) + shortBytes(0) +
                    intBytes(0) + intBytes(0) +
                    identityMatrix() + ByteArray(24) +
                    intBytes(if (audio != null) 3 else 2)
            )
        )
        p.write(videoTrak(video, 1))
        audio?.let { p.write(audioTrak(it, 2)) }
        return box("moov", p.toByteArray())
    }

    private fun tkhd(
        trackId: Int,
        durationMs: Int,
        volume: Int,
        width: Int,
        height: Int
    ): ByteArray = box(
        "tkhd",
        byteArrayOf(0, 0, 0, 3) + // drapeaux : piste active dans le film
        intBytes(0) + intBytes(0) + intBytes(trackId) + intBytes(0) +
            intBytes(0) + intBytes(durationMs) + ByteArray(8) +
            shortBytes(0) + shortBytes(0) + shortBytes(volume) + shortBytes(0) +
            identityMatrix() +
            intBytes(width shl 16) + intBytes(height shl 16)
    )

    private fun mdhd(timescale: Int, duration: Long): ByteArray = fullBox(
        "mdhd",
        intBytes(0) + intBytes(0) + intBytes(timescale) +
            intBytes((duration and 0xFFFFFFFFL).toInt()) +
            shortBytes(0x55C4) + shortBytes(0)
    )

    private fun hdlr(type: String): ByteArray {
        val p = ByteArrayOutputStream()
        p.write(intBytes(0))
        p.write(type.toByteArray(Charsets.US_ASCII))
        p.write(ByteArray(12))
        return fullBox("hdlr", p.toByteArray())
    }

    private fun videoTrak(video: VideoTrack, trackId: Int): ByteArray {
        val durationMs = ((video.samples.lastOrNull()?.dts ?: 0L) / 90).toInt()
        val p = ByteArrayOutputStream()
        p.write(
            tkhd(
                trackId = trackId,
                durationMs = durationMs,
                volume = 0,
                width = video.width,
                height = video.height
            )
        )
        val mdia = ByteArrayOutputStream()
        mdia.write(mdhd(90000, video.samples.lastOrNull()?.dts ?: 0L))
        mdia.write(hdlr("vide"))
        val minf = ByteArrayOutputStream()
        minf.write(fullBox("vmhd", shortBytes(0) + shortBytes(0) + shortBytes(0) + shortBytes(0)))
        minf.write(dinf())
        minf.write(stblVideo(video))
        mdia.write(box("minf", minf.toByteArray()))
        p.write(box("mdia", mdia.toByteArray()))
        return box("trak", p.toByteArray())
    }

    private fun audioTrak(audio: AudioTrack, trackId: Int): ByteArray {
        val duration = audio.samples.size * 1024L
        val durationMs = (duration * 1000L / audio.sampleRate).toInt()
        val p = ByteArrayOutputStream()
        p.write(
            tkhd(
                trackId = trackId,
                durationMs = durationMs,
                volume = 0x0100,
                width = 0,
                height = 0
            )
        )
        val mdia = ByteArrayOutputStream()
        mdia.write(mdhd(audio.sampleRate, duration))
        mdia.write(hdlr("soun"))
        val minf = ByteArrayOutputStream()
        minf.write(fullBox("smhd", shortBytes(0) + shortBytes(0)))
        minf.write(dinf())
        minf.write(stblAudio(audio))
        mdia.write(box("minf", minf.toByteArray()))
        p.write(box("mdia", mdia.toByteArray()))
        return box("trak", p.toByteArray())
    }

    private fun dinf(): ByteArray {
        val url = box("url ", byteArrayOf(0, 0, 0, 1)) // self-contained
        val dref = fullBox("dref", intBytes(1) + url)
        return box("dinf", dref)
    }

    // ── stbl vidéo ───────────────────────────────────────────────────────

    private fun stblVideo(video: VideoTrack): ByteArray {
        val p = ByteArrayOutputStream()
        p.write(stsdVideo(video))
        p.write(stts(video.samples.map { it.dts }))
        if (video.samples.any { it.pts != it.dts }) {
            p.write(ctts(video.samples.map { (it.pts - it.dts).toInt() }))
        }
        stss(video.samples)?.let { p.write(it) }
        p.write(stsc(video.samples.size))
        p.write(stsz(video.samples.map { it.size }))
        p.write(stco(video.samples.map { it.offset }))
        return box("stbl", p.toByteArray())
    }

    private fun stsdVideo(video: VideoTrack): ByteArray {
        val p = ByteArrayOutputStream()
        p.write(intBytes(1))
        val entry = ByteArrayOutputStream()
        entry.write(ByteArray(6) + shortBytes(1))
        entry.write(shortBytes(0) + shortBytes(0))
        entry.write(ByteArray(12))
        entry.write(shortBytes(video.width))
        entry.write(shortBytes(video.height))
        entry.write(intBytes(0x00480000))
        entry.write(intBytes(0x00480000))
        entry.write(intBytes(0))
        entry.write(shortBytes(1))
        entry.write(ByteArray(32))
        entry.write(shortBytes(24))
        entry.write(shortBytes(0xFFFF))
        entry.write(avccBox(video.sps, video.pps))
        if (video.hasNonSquarePixels) {
            entry.write(box("pasp", intBytes(video.sarNum) + intBytes(video.sarDen)))
        }
        p.write(box("avc1", entry.toByteArray()))
        return fullBox("stsd", p.toByteArray())
    }

    private fun avccBox(sps: ByteArray, pps: ByteArray): ByteArray {
        val p = ByteArrayOutputStream()
        p.write(byteArrayOf(1, sps[1], sps[2], sps[3], 0xFF.toByte(), 0xE1.toByte()))
        p.write(shortBytes(sps.size))
        p.write(sps)
        p.write(byteArrayOf(1))
        p.write(shortBytes(pps.size))
        p.write(pps)
        return box("avcC", p.toByteArray())
    }

    // ── stbl audio ───────────────────────────────────────────────────────

    private fun stblAudio(audio: AudioTrack): ByteArray {
        val p = ByteArrayOutputStream()
        p.write(stsdAudio(audio))
        val count = audio.samples.size
        p.write(
            fullBox(
                "stts",
                intBytes(if (count > 0) 1 else 0) +
                    (if (count > 0) intBytes(1024) + intBytes(count) else ByteArray(0))
            )
        )
        p.write(stsc(count))
        p.write(stsz(audio.samples.map { it.size }))
        p.write(stco(audio.samples.map { it.offset }))
        return box("stbl", p.toByteArray())
    }

    private fun stsdAudio(audio: AudioTrack): ByteArray {
        val p = ByteArrayOutputStream()
        p.write(intBytes(1))
        val entry = ByteArrayOutputStream()
        entry.write(ByteArray(6) + shortBytes(1))
        entry.write(ByteArray(8))
        entry.write(shortBytes(audio.channels))
        entry.write(shortBytes(16))
        entry.write(shortBytes(0))
        entry.write(shortBytes(0))
        entry.write(intBytes(audio.sampleRate shl 16))
        entry.write(esdsBox(audio))
        p.write(box("mp4a", entry.toByteArray()))
        return fullBox("stsd", p.toByteArray())
    }

    private fun esdsBox(audio: AudioTrack): ByteArray {
        // AudioSpecificConfig : 5 bits objet, 4 bits index fréquence,
        // 4 bits canaux — reconstruit de l'en-tête ADTS.
        val obj = audio.objectType.coerceIn(1, 31)
        val asc = byteArrayOf(
            ((obj shl 3) or (audio.frequencyIndex shr 1)).toByte(),
            (((audio.frequencyIndex and 1) shl 7) or (audio.channels shl 3)).toByte()
        )
        val dsi = descriptor(0x05, asc)
        val slConfig = descriptor(0x06, byteArrayOf(0x02))
        val decoderConfig = descriptor(
            0x04,
            byteArrayOf(0x40, 0x15) + intBytes(0) + intBytes(0) + intBytes(0) + dsi
        )
        val es = descriptor(0x03, shortBytes(1) + byteArrayOf(0) + decoderConfig + slConfig)
        return fullBox("esds", es)
    }

    /** Descripteur ISO (tag + longueur base 128 + contenu). */
    private fun descriptor(tag: Int, content: ByteArray): ByteArray {
        val out = ByteArrayOutputStream()
        out.write(byteArrayOf(tag.toByte()))
        var len = content.size
        if (len < 128) {
            out.write(byteArrayOf(len.toByte()))
        } else {
            var tmp = len
            var nBytes = 0
            while (tmp > 0) { nBytes++; tmp = tmp shr 7 }
            var shift = (nBytes - 1) * 7
            while (shift > 0) {
                out.write(byteArrayOf(((len shr shift) or 0x80).toByte()))
                shift -= 7
            }
            out.write(byteArrayOf((len and 0x7F).toByte()))
        }
        out.write(content)
        return out.toByteArray()
    }

    // ── Tables d'index ───────────────────────────────────────────────────

    /** stts : plages (durée, nombre) — la dernière plage porte la durée
     *  de la dernière image (durée suivante inconnue, convention ffmpeg). */
    private fun stts(dts: List<Long>): ByteArray {
        if (dts.isEmpty()) return fullBox("stts", intBytes(0))
        val sizes = mutableListOf<Int>()
        for (i in 0 until dts.size - 1) {
            sizes.add((dts[i + 1] - dts[i]).toInt().coerceAtLeast(1))
        }
        val last = sizes.lastOrNull() ?: 3600
        sizes.add(last)
        val runs = mutableListOf<Pair<Int, Int>>()
        var i = 0
        while (i < sizes.size) {
            var j = i + 1
            while (j < sizes.size && sizes[j] == sizes[i]) j++
            runs.add(sizes[i] to (j - i))
            i = j
        }
        val p = ByteArrayOutputStream()
        p.write(intBytes(runs.size))
        for ((d, c) in runs) { p.write(intBytes(d)); p.write(intBytes(c)) }
        return fullBox("stts", p.toByteArray())
    }

    private fun ctts(offsets: List<Int>): ByteArray {
        val body = ByteArrayOutputStream()
        var runCount = 0
        var i = 0
        while (i < offsets.size) {
            var j = i + 1
            while (j < offsets.size && offsets[j] == offsets[i]) j++
            body.write(intBytes(j - i))
            body.write(intBytes(offsets[i]))
            runCount++
            i = j
        }
        return fullBox("ctts", intBytes(runCount) + body.toByteArray())
    }

    /** stss : numéros (1-based) des keyframes ; null si TOUT est keyframe. */
    private fun stss(samples: List<IndexedSample>): ByteArray? {
        val syncs = samples.withIndex().filter { it.value.keyframe }
        if (syncs.isEmpty()) return fullBox("stss", intBytes(0))
        if (syncs.size == samples.size) return null
        val p = ByteArrayOutputStream()
        p.write(intBytes(syncs.size))
        for ((index, _) in syncs) p.write(intBytes(index + 1))
        return fullBox("stss", p.toByteArray())
    }

    /** stsc : un échantillon par bloc (simple et valide). */
    private fun stsc(sampleCount: Int): ByteArray = fullBox(
        "stsc",
        intBytes(if (sampleCount > 0) 1 else 0) +
            (if (sampleCount > 0) intBytes(1) + intBytes(1) + intBytes(1) else ByteArray(0))
    )

    private fun stsz(sizes: List<Int>): ByteArray {
        val p = ByteArrayOutputStream()
        p.write(intBytes(0))
        p.write(intBytes(sizes.size))
        for (s in sizes) p.write(intBytes(s))
        return fullBox("stsz", p.toByteArray())
    }

    private fun stco(offsets: List<Long>): ByteArray {
        val p = ByteArrayOutputStream()
        p.write(intBytes(offsets.size))
        for (o in offsets) p.write(intBytes((o and 0xFFFFFFFFL).toInt()))
        return fullBox("stco", p.toByteArray())
    }
}
