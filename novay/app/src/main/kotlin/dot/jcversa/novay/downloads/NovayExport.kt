package dot.jcversa.novay.downloads

import android.content.Context
import android.net.Uri
import android.os.Handler
import android.os.Looper
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.util.UnstableApi
import androidx.media3.transformer.Composition
import androidx.media3.transformer.ExportException
import androidx.media3.transformer.ExportResult
import androidx.media3.transformer.ProgressHolder
import androidx.media3.transformer.Transformer
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import java.io.File
import kotlin.coroutines.resume

/**
 * Export MP4 via media3 Transformer (V3.4) — LE remux officiel Android.
 *
 * Pourquoi Transformer et pas ffmpeg/MediaMuxer (historique V2.9.3) :
 *  - ffmpeg : binaire arm32 qui ne chargeait pas sur l'appareil du owner
 *    et +26 Mo d'APK → Transformer est 100 % Java, AUCUN binaire natif ;
 *  - MediaMuxer maison : MP4 défectueux (lag + coupures de son) →
 *    Transformer est la bibliothèque officielle androidx, la même que
 *    celle qui lit déjà les épisodes (media3).
 *
 * V3.4.1 — la règle d'or : NE PAS fixer de mime de sortie sauf
 * réencodage nécessaire. Fixer setVideoMimeType/setAudioMimeType demande
 * une CONVERSION ; ne rien fixer = Transformer garde le codec d'entrée
 * (documentation 1.8.0 : « the output video MIME type is the same as the
 * first MediaItem »). Source H.264 + AAC (le cas anime-sama) → copie pure
 * des samples, rapide et sans perte. HEVC seulement (sonde/label) →
 * H.264 + AAC demandés : réencodage matériel, décodable partout y
 * compris 32 bits.
 *
 * L'appelant valide la sortie (Mp4ExportPolicy) AVANT de supprimer le
 * .ts : en cas d'échec, l'épisode est publié comme avant — aucune perte.
 */
@OptIn(UnstableApi::class)
object NovayExport {

    /**
     * Résultat d'un export. [transmuxed] = les samples ont été COPIÉS sans
     * réencodage (aucun encodeur n'a servi, vidéo comme audio) — la
     * qualité est strictement identique à la source.
     */
    data class ExportOutcome(
        val success: Boolean,
        val transmuxed: Boolean
    )

    /** Période du sondage de progression (thread principal). */
    private const val PROGRESS_POLL_MS = 500L

    /**
     * Exporte [input] (TS assemblé) vers [output] en MP4.
     * [transcodeToH264] : true UNIQUEMENT pour une source HEVC (réencodage
     * nécessaire) ; false = copie pure, le codec d'entrée est conservé.
     * Retourne l'issue ; la validité du fichier reste à vérifier par
     * l'appelant (Mp4ExportPolicy).
     * [onProgress] : 0..100, appelé depuis le thread principal ; omis si
     * Transformer n'expose pas de progression.
     */
    suspend fun exportToMp4(
        context: Context,
        input: File,
        output: File,
        transcodeToH264: Boolean = false,
        onProgress: (Int) -> Unit = {}
    ): ExportOutcome = withContext(Dispatchers.Main) {
        output.parentFile?.mkdirs()
        output.delete()
        // Un résidu d'un export précédent ne doit jamais être pris pour
        // un succès : l'absence de fichier = pas encore commencé.
        val outcome = suspendCancellableCoroutine { cont ->
            val main = Handler(Looper.getMainLooper())
            val holder = ProgressHolder()
            var finished = false

            fun finish(result: ExportOutcome) {
                if (finished) return
                finished = true
                main.removeCallbacksAndMessages(null)
                if (cont.isActive) cont.resume(result)
            }

            val builder = Transformer.Builder(context)
            if (transcodeToH264) {
                builder
                    .setVideoMimeType(MimeTypes.VIDEO_H264)
                    .setAudioMimeType(MimeTypes.AUDIO_AAC)
            }
            val transformer = builder.addListener(object : Transformer.Listener {
                override fun onCompleted(
                    composition: Composition,
                    exportResult: ExportResult
                ) = finish(
                    // V3.4.1 (diagnostic) : un encodeur a-t-il servi ?
                    // Non = samples copiés tels quels (transmux).
                    ExportOutcome(
                        success = true,
                        transmuxed = exportResult.videoEncoderName == null &&
                            exportResult.audioEncoderName == null
                    )
                )

                override fun onError(
                    composition: Composition,
                    exportResult: ExportResult,
                    exception: ExportException
                ) = finish(ExportOutcome(success = false, transmuxed = false))
            })
                .build()

            cont.invokeOnCancellation {
                // transformer.cancel() doit être appelé depuis le thread
                // d'application (principal) — le callback d'annulation
                // arrive, lui, d'un thread quelconque.
                main.post { runCatching { transformer.cancel() } }
                finish(ExportOutcome(success = false, transmuxed = false))
            }

            val poller = object : Runnable {
                override fun run() {
                    if (finished) return
                    val state = runCatching { transformer.getProgress(holder) }
                        .getOrDefault(Transformer.PROGRESS_STATE_UNAVAILABLE)
                    if (state == Transformer.PROGRESS_STATE_AVAILABLE) {
                        runCatching { onProgress(holder.progress) }
                    }
                    main.postDelayed(this, PROGRESS_POLL_MS)
                }
            }

            try {
                main.postDelayed(poller, PROGRESS_POLL_MS)
                transformer.start(
                    MediaItem.fromUri(Uri.fromFile(input)),
                    output.absolutePath
                )
            } catch (t: Throwable) {
                finish(ExportOutcome(success = false, transmuxed = false))
            }
        }
        outcome
    }
}
