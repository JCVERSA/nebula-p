package dot.jcversa.novay.downloads

import java.io.File
import java.io.IOException

/**
 * Remuxeur TS → MP4 maison (V3.5) — LA copie pure, comme le bot.
 *
 * Pourquoi il existe : media3 Transformer REFUSE la copie d'un flux à
 * pixels non carrés (garde-fou pixelWidthHeightRatio != 1 → réencodage,
 * toutes versions vérifiées jusqu'à 1.11.1). Or le 480p d'anime-sama
 * déclare SAR 640:639 (sonde CI 05/12 : h264 852x480, SAR 640:639) →
 * 10-15 min de réencodage par épisode chez l'owner, avec perte de
 * qualité. Ce remuxeur copie les flux bit à bit et écrit le SAR dans
 * la boîte pasp — ffmpeg fait exactement ça pour le bot, et son MP4
 * se lit parfaitement. Temps attendu : quelques secondes par épisode.
 *
 * Chaîne : TsDemuxer (paquets/PES/horloges réparées) → Mp4Muxer
 * (ftyp + mdat + moov, avcC/pasp/esds, tables d'index).
 *
 * Échec → [RemuxException] : l'appelant bascule sur le repli (media3
 * Transformer, puis .ts brut) — jamais de MP4 approximatif, jamais de
 * perte.
 */
object NovayTsRemuxer {

    /** Bilan du remux (diagnostic + badge). */
    class Result(
        val width: Int,
        val height: Int,
        val sarNum: Int,
        val sarDen: Int,
        val videoSamples: Int,
        val audioSamples: Int,
        val durationMs: Long
    ) {
        val codecLabel: String get() = "H.264"
    }

    class RemuxException(message: String) : IOException(message)

    /**
     * Remuxe [input] (.ts) vers [output] (.mp4). Progression 0..100.
     * @throws RemuxException flux non H.264, SPS illisible, zéro image…
     */
    fun remux(input: File, output: File, onProgress: (Int) -> Unit = {}): Result {
        val writer = Mp4Muxer.Writer(output)
        writer.start()

        class Meta(
            var offset: Long,
            var size: Int,
            var dts: Long,
            var pts: Long,
            var keyframe: Boolean
        )
        val videoMeta = mutableListOf<Meta>()
        val audioMeta = mutableListOf<Meta>()

        val streams = try {
            TsDemuxer.demux(
                input,
                onSample = { sample ->
                    val offset = writer.writeSample(sample.data)
                    val list = if (sample.track == TsDemuxer.TRACK_VIDEO) videoMeta else audioMeta
                    list.add(
                        Meta(
                            offset = offset,
                            size = sample.data.size,
                            dts = sample.dts,
                            pts = sample.pts,
                            keyframe = sample.keyframe
                        )
                    )
                },
                onProgress = onProgress
            )
        } catch (e: Throwable) {
            throw RemuxException("TS illisible : ${e.message ?: e.javaClass.simpleName}")
        }

        val videoConfig = streams.videoConfig
            ?: throw RemuxException(
                "Pas de SPS/PPS H.264 (HEVC ?) - remux maison non applicable"
            )
        if (videoMeta.isEmpty()) throw RemuxException("Aucune image video")
        if (videoMeta.none { it.keyframe }) throw RemuxException("Aucune keyframe")
        val sps = AvcSps.parse(videoConfig.sps)
            ?: throw RemuxException("SPS illisible - repli sur media3")

        // Décalage global : le film commence au premier échantillon (le TS
        // démarre souvent à ~1-3 s — sans décalage, un trou initial).
        val firstDts = minOf(
            videoMeta.first().dts,
            audioMeta.firstOrNull()?.dts ?: Long.MAX_VALUE
        )
        fun shift(v: Long) = (v - firstDts).coerceAtLeast(0L)

        val videoSamples = videoMeta.map {
            Mp4Muxer.IndexedSample(it.offset, it.size, shift(it.dts), shift(it.pts), it.keyframe)
        }
        val audioTrack = streams.audioConfig?.let { config ->
            Mp4Muxer.AudioTrack(
                objectType = config.objectType,
                frequencyIndex = config.frequencyIndex,
                channels = config.channels,
                sampleRate = config.sampleRate,
                samples = audioMeta.map {
                    Mp4Muxer.IndexedSample(it.offset, it.size, shift(it.dts), shift(it.pts), true)
                }
            )
        }

        val lastVideoDts = videoSamples.last().dts
        val videoDelta = if (videoSamples.size >= 2) {
            (videoSamples.last().dts - videoSamples[videoSamples.size - 2].dts)
                .coerceAtLeast(1L)
        } else 3600L
        val duration90k = lastVideoDts + videoDelta

        val videoTrack = Mp4Muxer.VideoTrack(
            sps = videoConfig.sps,
            pps = videoConfig.pps,
            width = sps.width,
            height = sps.height,
            sarNum = sps.sarNum,
            sarDen = sps.sarDen,
            samples = videoSamples
        )
        try {
            writer.finish(videoTrack, audioTrack, duration90k)
        } catch (e: Throwable) {
            throw RemuxException("Ecriture MP4 impossible : ${e.message}")
        }

        return Result(
            width = sps.width,
            height = sps.height,
            sarNum = sps.sarNum,
            sarDen = sps.sarDen,
            videoSamples = videoSamples.size,
            audioSamples = audioTrack?.samples?.size ?: 0,
            durationMs = duration90k / 90
        )
    }
}
