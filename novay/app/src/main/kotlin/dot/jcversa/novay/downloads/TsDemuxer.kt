package dot.jcversa.novay.downloads

import java.io.BufferedInputStream
import java.io.File
import java.io.IOException

/**
 * Démultiplexeur MPEG-TS (V3.5) — PUR Kotlin, testable JVM.
 *
 * Lit un flux TS (paquets 188 octets, synchro 0x47) et émet des SAMPLES :
 *  - vidéo : access units H.264, données en NAL préfixés par leur taille
 *    (4 octets) — prêts pour MP4 ;
 *  - audio : trames AAC ADTS, en-tête ADTS retiré (données brutes).
 *
 * Horloges : tout en TICKS 90 kHz (l'unité du TS), Long.
 *
 * RÉPARATION DES DISCONTINUITÉS (LA clé du remux d'un .ts d'HLS) :
 * chaque segment HLS redémarre ses timestamps. Un .ts = segments
 * concaténés → les PTS reculent à chaque frontière. On maintient par
 * piste un décalage : si le DTS repart en arrière, on le décale pour
 * continuer juste après le dernier échantillon — la durée devient
 * continue et la synchro A/V est préservée (chaque piste poursuit « là
 * où elle en était »).
 *
 * Robustesse : flux sans PMT (les PES seuls suffisent — stream_id 0xE0
 * vidéo, 0xC0 audio), désynchronisation résorbée, PES non terminé à
 * l'EOF ignoré.
 */
object TsDemuxer {

    const val TRACK_VIDEO = 0
    const val TRACK_AUDIO = 1

    /** Un échantillon prêt à muxer en MP4. */
    class Sample(
        val track: Int,
        /** Décode (90 kHz) — base continue après réparation. */
        val dts: Long,
        /** Présentation (90 kHz), même décalage appliqué. */
        val pts: Long,
        /** Vidéo : NAL préfixés 4 octets. Audio : trame ADTS sans en-tête. */
        val data: ByteArray,
        val keyframe: Boolean
    )

    /** SPS + PPS capturés à la volée (premiers rencontrés). */
    class VideoConfig(val sps: ByteArray, val pps: ByteArray)

    /** AudioSpecificConfig reconstruit de l'en-tête ADTS. */
    class AudioConfig(
        val objectType: Int,
        val frequencyIndex: Int,
        val channels: Int,
        val sampleRate: Int
    )

    /** Configs trouvées pendant la lecture. */
    class Streams {
        // SPS et PPS peuvent arriver dans des PES séparés : on accumule.
        var pendingSps: ByteArray? = null
        var pendingPps: ByteArray? = null
        var videoConfig: VideoConfig? = null
        var audioConfig: AudioConfig? = null
        var videoSamples = 0
        var audioSamples = 0
    }

    /** Flux vidéo illisible (probablement HEVC — pas du H.264). */
    class UnsupportedStreamException(message: String) : IOException(message)

    private const val TS_PACKET = 188
    private val AUDIO_RATES = intArrayOf(
        96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050,
        16000, 12000, 11025, 8000, 7350, 0, 0, 0
    )

    /** Démultiplexe [input] ; échantillons émis via [onSample] en DTS. */
    fun demux(
        input: File,
        onSample: (Sample) -> Unit,
        onProgress: (Int) -> Unit
    ): Streams {
        val streams = Streams()
        val pesBuilders = HashMap<Int, PesBuilder>()
        val clock = arrayOf(ClockState(3600), ClockState(2090))
        var total = input.length().coerceAtLeast(1L)

        BufferedInputStream(input.inputStream(), 1 shl 16).use { ins ->
            val packet = ByteArray(TS_PACKET)
            var offsetInPacket = 0 // paquet partiellement lu (resync)
            var read: Int
            var lastProgress = -1
            var processed = 0L
            while (ins.read(packet, offsetInPacket, TS_PACKET - offsetInPacket)
                    .also { read = it } > 0
            ) {
                if (read < TS_PACKET - offsetInPacket) { offsetInPacket += read; continue }
                offsetInPacket = 0
                processed += TS_PACKET
                if (packet[0].toInt() != 0x47) {
                    // Perte de synchro (octet parasite) : on avance d'un octet.
                    System.arraycopy(packet, 1, packet, 0, TS_PACKET - 1)
                    offsetInPacket = TS_PACKET - 1
                    continue
                }
                val pusi = (packet[1].toInt() and 0x40) != 0
                val pid = ((packet[1].toInt() and 0x1F) shl 8) or
                    (packet[2].toInt() and 0xFF)
                if (pid == 0x1FFF) continue // padding
                val afc = (packet[3].toInt() shr 4) and 0x3
                var payloadStart = 4
                if (afc and 2 != 0) {
                    val afLen = packet[4].toInt() and 0xFF
                    payloadStart = 5 + afLen
                }
                if (afc and 1 == 0) continue // pas de payload utile
                if (payloadStart >= TS_PACKET) continue
                // PID de sections (PAT/PMT/…) : ignorés — les stream_id
                // des PES suffisent à distinguer vidéo/audio.
                if (pid == 0) continue
                if (pusi) {
                    // Un nouveau PES démarre : le précédent est complet.
                    pesBuilders[pid]?.let { flushPes(it, streams, clock, onSample) }
                    pesBuilders[pid] = PesBuilder(pid)
                }
                val builder = pesBuilders[pid] ?: continue
                builder.append(packet, payloadStart, TS_PACKET)
                if (processed and 0xFFFFL == 0L && processed > 0) {
                    val p = ((processed * 100) / total).toInt()
                    if (p != lastProgress) { lastProgress = p; onProgress(p) }
                }
            }
            // EOF : dernier PES en cours.
            pesBuilders.values.toList().forEach {
                flushPes(it, streams, clock, onSample)
            }
        }
        onProgress(100)
        return streams
    }

    // ── PES ──────────────────────────────────────────────────────────────

    private class PesBuilder(val pid: Int) {
        private var buffer = ByteArray(64 * 1024)
        private var size = 0

        fun append(packet: ByteArray, from: Int, to: Int) {
            val len = to - from
            if (size + len > buffer.size) {
                buffer = buffer.copyOf(maxOf(buffer.size * 2, size + len))
            }
            System.arraycopy(packet, from, buffer, size, len)
            size += len
        }

        fun bytes(): ByteArray = buffer.copyOf(size)
    }

    /** Parse un PES complet → échantillon(s). */
    private fun flushPes(
        pes: PesBuilder,
        streams: Streams,
        clock: Array<ClockState>,
        onSample: (Sample) -> Unit
    ) {
        val b = pes.bytes()
        if (b.size < 9) return
        if (b[0].toInt() != 0x00 || b[1].toInt() != 0x00 || b[2].toInt() != 0x01) return
        val streamId = b[3].toInt() and 0xFF
        val isVideo = streamId in 0xE0..0xEF
        val isAudio = streamId in 0xC0..0xDF
        if (!isVideo && !isAudio) return
        val flags2 = b[7].toInt()
        val headerLen = b[8].toInt() and 0xFF
        var p = 9
        var pts: Long? = null
        var dts: Long? = null
        if (flags2 and 0x80 != 0 && p + 5 <= b.size) {
            pts = readTimestamp(b, p); p += 5
        }
        if (flags2 and 0x40 != 0 && p + 5 <= b.size) {
            dts = readTimestamp(b, p); p += 5
        }
        p = 9 + headerLen
        if (p > b.size) return
        val payload = b.copyOfRange(p, b.size)
        if (isVideo) {
            flushVideoPes(payload, pts, dts, streams, clock, onSample)
        } else {
            flushAudioPes(payload, pts, streams, clock, onSample)
        }
    }

    /** 5 octets PES → 33 bits (90 kHz). */
    private fun readTimestamp(b: ByteArray, off: Int): Long {
        val v = ((b[off].toLong() and 0x0E) shl 29) or
            ((b[off + 1].toLong() and 0xFF) shl 22) or
            ((b[off + 2].toLong() and 0xFE) shl 14) or
            ((b[off + 3].toLong() and 0xFF) shl 7) or
            ((b[off + 4].toLong() and 0xFE) shr 1)
        return v and 0x1FFFFFFFFL
    }

    // ── Vidéo H.264 : NAL → un access unit par PES ──────────────────────

    private fun flushVideoPes(
        payload: ByteArray,
        pts: Long?,
        dts: Long?,
        streams: Streams,
        clock: Array<ClockState>,
        onSample: (Sample) -> Unit
    ) {
        val nals = splitAnnexBNals(payload)
        if (nals.isEmpty()) return
        var keyframe = false
        var sps: ByteArray? = null
        var pps: ByteArray? = null
        var out = ByteArray(64)
        var outSize = 0
        for (nal in nals) {
            if (nal.size < 2) continue
            when (nal[0].toInt() and 0x1F) {
                7 -> sps = nal
                8 -> pps = nal
                5 -> keyframe = true
            }
            // Préfixe de taille 4 octets + NAL (sans code de départ).
            if (outSize + 4 + nal.size > out.size) {
                out = out.copyOf(maxOf(out.size * 2, outSize + 4 + nal.size))
            }
            out[outSize] = (nal.size ushr 24).toByte()
            out[outSize + 1] = (nal.size ushr 16).toByte()
            out[outSize + 2] = (nal.size ushr 8).toByte()
            out[outSize + 3] = nal.size.toByte()
            System.arraycopy(nal, 0, out, outSize + 4, nal.size)
            outSize += 4 + nal.size
        }
        if (outSize == 0) return
        if (streams.videoConfig == null) {
            if (sps != null) streams.pendingSps = sps
            if (pps != null) streams.pendingPps = pps
            val a = streams.pendingSps
            val b = streams.pendingPps
            if (a != null && b != null) streams.videoConfig = VideoConfig(a, b)
        }
        val sample = clock[TRACK_VIDEO].emit(
            dts ?: pts ?: return, pts ?: dts ?: return
        ) ?: return
        onSample(
            Sample(
                track = TRACK_VIDEO,
                dts = sample.first,
                pts = sample.second,
                data = out.copyOf(outSize),
                keyframe = keyframe
            )
        )
        streams.videoSamples++
    }

    /** Découpe le payload en NAL Annex-B (00 00 01 [, zéros]) ; zéros de
     *  queue retirés (ils appartiennent au code de départ suivant). */
    private fun splitAnnexBNals(payload: ByteArray): List<ByteArray> {
        val nals = mutableListOf<ByteArray>()
        var i = 0
        val n = payload.size
        var nalStart = -1
        while (i + 2 < n) {
            if (payload[i].toInt() == 0 && payload[i + 1].toInt() == 0 &&
                payload[i + 2].toInt() == 1
            ) {
                if (nalStart >= 0) {
                    nals.add(sliceNal(payload, nalStart, i))
                }
                nalStart = i + 3
                i += 3
            } else {
                i++
            }
        }
        if (nalStart >= 0 && nalStart < n) {
            nals.add(sliceNal(payload, nalStart, n))
        }
        return nals
    }

    private fun sliceNal(payload: ByteArray, from: Int, to: Int): ByteArray {
        var end = to
        // Zéros de queue : partie du code de départ étendu (00 00 00 01).
        while (end > from && payload[end - 1].toInt() == 0) end--
        return payload.copyOfRange(from, end)
    }

    // ── Audio AAC ADTS : trames → échantillons ──────────────────────────

    private fun flushAudioPes(
        payload: ByteArray,
        pts: Long?,
        streams: Streams,
        clock: Array<ClockState>,
        onSample: (Sample) -> Unit
    ) {
        if (pts == null) return
        var i = 0
        var framePts = pts
        val n = payload.size
        while (i + 7 <= n) {
            // NB : un Byte Kotlin 0xFF vaut -1 en Int — TOUJOURS masquer
            // and 0xFF avant de comparer des octets (bug V3.5 : la
            // synchronisation ADTS ne matchait jamais).
            if ((payload[i].toInt() and 0xFF) != 0xFF ||
                (payload[i + 1].toInt() and 0xF0) != 0xF0
            ) {
                i++
                continue
            }
            val b2 = payload[i + 2].toInt() and 0xFF
            val b3 = payload[i + 3].toInt() and 0xFF
            val profile = (b2 shr 6 and 0x3) + 1
            val freqIndex = (b2 shr 2) and 0xF
            // channel_configuration : 2 bits hauts en fin d'octet 2,
            // 1 bit bas au bit 7 de l'octet 3.
            val channels = ((b2 and 0x3) shl 1) or ((b3 shr 7) and 0x1)
            val frameLen = ((b3 and 0x3) shl 11) or
                ((payload[i + 4].toInt() and 0xFF) shl 3) or
                ((payload[i + 5].toInt() and 0xE0) shr 5)
            val headerLen = if ((payload[i + 1].toInt() and 0x1) == 0) 9 else 7
            if (frameLen <= headerLen || i + frameLen > n) break
            val rate = AUDIO_RATES[freqIndex]
            if (rate > 0 && streams.audioConfig == null) {
                streams.audioConfig = AudioConfig(
                    objectType = profile,
                    frequencyIndex = freqIndex,
                    channels = if (channels == 0) 2 else channels,
                    sampleRate = rate
                )
            }
            val sample = clock[TRACK_AUDIO].emit(framePts, framePts) ?: break
            onSample(
                Sample(
                    track = TRACK_AUDIO,
                    dts = sample.first,
                    pts = sample.second,
                    data = payload.copyOfRange(i + headerLen, i + frameLen),
                    keyframe = true
                )
            )
            streams.audioSamples++
            // Durée d'une trame : 1024 échantillons, en ticks 90 kHz.
            framePts += (1024L * 90000L) / maxOf(rate, 1)
            i += frameLen
        }
    }

    // ── Horloges : wrap 33 bits + réparation des discontinuités ─────────

    private class ClockState(private val defaultDelta: Long) {
        private var offset = 0L
        private var lastRaw = -1L
        private var lastDts = Long.MIN_VALUE
        private var lastDelta = defaultDelta

        /** Renvoie (dts, pts) continus, ou null si échantillon absurde. */
        fun emit(rawDts: Long, rawPts: Long): Pair<Long, Long>? {
            var raw = rawDts
            // Wrap 33 bits : saut en arrière massif (> 2^31) = bouclage.
            if (lastRaw >= 0 && lastRaw - raw > 1L shl 31) raw += 1L shl 33
            if (lastRaw >= 0 && raw - lastRaw > 1L shl 31) raw -= 1L shl 33
            var dts = raw + offset
            if (lastDts != Long.MIN_VALUE && dts < lastDts) {
                // Discontinuité (nouveau segment HLS) : on continue juste
                // après le dernier échantillon de la piste.
                offset = lastDts + lastDelta - raw
                dts = raw + offset
            }
            if (lastDts != Long.MIN_VALUE) {
                lastDelta = (dts - lastDts).coerceAtLeast(1L)
            }
            lastRaw = raw
            lastDts = dts
            // PTS : même base 33 bits que le DTS brut (écart d'une image
            // ou deux) — même décalage, wrap aligné sur le DTS.
            var pts = rawPts
            if (pts - rawDts > 1L shl 31) pts -= 1L shl 33
            if (rawDts - pts > 1L shl 31) pts += 1L shl 33
            val ptsFixed = pts + offset
            if (dts < 0 || ptsFixed < 0) return null
            return dts to ptsFixed
        }
    }
}
