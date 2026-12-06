package dot.jcversa.novay.downloads

import android.app.Notification
import android.content.ComponentName
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.ResultReceiver
import android.provider.MediaStore
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.BufferOverflow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull
import kotlin.coroutines.resume
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit

/**
 * Moteur de téléchargement FICHIER (V2.5 « novabox », design du bot) :
 * les épisodes finissent en VRAIS MP4 dans Download/NoVaY/ du téléphone —
 * visibles dans Fichiers, la galerie, VLC — et se lisent dans l'app
 * depuis ces fichiers. Depuis V3.4 c'est VRAI pour le HLS TS aussi :
 * le flux assemblé est remuxé en MP4 (media3 Transformer) à la
 * publication — index, seek exact, lecture fluide partout.
 *
 * Chaîne (comme le bot) :
 *  1. playlist de la variante choisie (résolution du user) ;
 *  2. segments téléchargés un par un (reprise à l'octet près via
 *     segmentsDone persisté + fichiers temporaires) ;
 *  3. assemblage + REMUX TS → MP4 (V3.4, media3 Transformer — index,
 *     lecture fluide partout ; repli .ts tel quel si l'export échoue,
 *     jamais de perte) + sonde codec isolée ;
 *  4. publication : MediaStore.Downloads (Android 10+, sans permission)
 *     ou Download/NoVaY/ classique (Android 7-9, permission stockage).
 *
 * File SÉQUENTIELLE (une seule à la fois), pause/reprise globale, Wi-Fi
 * uniquement avec reprise automatique au retour du réseau non facturé.
 */
object FileDownloadEngine {

    /** États d'une tâche (moteur — les écrans voient DownloadInfo). */
    enum class State { QUEUED, WAITING_WIFI, RUNNING, PAUSED, DONE, FAILED }

    /** Une tâche de téléchargement persistée. */
    data class Task(
        val id: String,
        var meta: EpisodeDownloadMeta,
        var state: State = State.QUEUED,
        var bytesDone: Long = 0L,
        var bytesTotal: Long = 0L,
        var segmentsDone: Int = 0,
        var segmentCount: Int = 0,
        var error: String? = null,
        /**
         * V3.4 : progression (0..100) de l'export MP4 en cours — remux
         * après téléchargement OU optimisation d'un épisode déjà publié.
         * -1 = aucune exportation en cours. NON persisté (transitoire).
         */
        var exportProgress: Int = -1,
        /** V3.4 : la dernière optimisation a échoué (message d'UI). Transitoire. */
        var optimizeFailed: Boolean = false
    ) {
        val isCompleted: Boolean get() = state == State.DONE
        val isFailed: Boolean get() = state == State.FAILED
        val isActive: Boolean
            get() = state == State.RUNNING || state == State.QUEUED ||
                state == State.WAITING_WIFI
    }

    private const val PREFS = "novay_file_downloads"
    private const val KEY = "tasks"

    /** Délai max de la sonde codec isolée (diagnostic, jamais bloquant). */
    private const val PROBE_TIMEOUT_MS = 60_000L

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var pumpJob: Job? = null

    @Volatile private var appContext: Context? = null
    // Audit S-01 : liste lue/modifiee depuis le thread principal (enqueue,
    // cancel, pause) ET la coroutine IO de la boucle + le callback reseau.
    // CopyOnWriteArrayList elimine le dernier risque de crash theorique
    // (ConcurrentModificationException pendant un parcours de la file).
    @Volatile private var tasksInternal: MutableList<Task> = CopyOnWriteArrayList()
    @Volatile private var paused = false
    @Volatile private var wifiOnly = false

    private val http: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .build()

    /** Listener de notification (le service s'y branche). */
    @Volatile var onNotification: (() -> Unit)? = null

    /** Flux réactif des changements d'état (file réactive des écrans). */
    private val changeEvents = MutableSharedFlow<Unit>(
        replay = 0,
        extraBufferCapacity = 1,
        onBufferOverflow = BufferOverflow.DROP_OLDEST
    )

    fun changes() = changeEvents.asSharedFlow()

    // ── Cycle de vie ─────────────────────────────────────────────────────

    @Synchronized
    fun init(context: Context) {
        if (appContext != null) return
        appContext = context.applicationContext
        wifiOnly = Downloads.isWifiOnly(context)
        tasksInternal = CopyOnWriteArrayList(loadIndex(context))
        // Une tâche interrompue par un kill reprend là où elle en était —
        // SAUF si elle est morte en FINALISATION (tous les segments reçus) :
        // relancer la finalisation automatiquement à chaque ouverture est
        // ce qui bouclait le crash constaté sur l'appareil du owner
        // (V2.9). Elle passe en pause : l'utilisateur relance quand il
        // veut, et la sonde codec est désormais isolée dans le processus
        // :probe (V2.9.3 — la publication elle-même est sans risque).
        tasksInternal.forEach {
            it.state = interruptedStateOnLoad(it.state, it.segmentsDone, it.segmentCount)
        }
        persist()
        watchNetwork()
        pump()
    }

    @Synchronized
    fun tasks(): List<Task> = tasksInternal.toList()

    @Synchronized
    fun find(id: String): Task? = tasksInternal.firstOrNull { it.id == id }

    fun setWifiOnly(value: Boolean) {
        wifiOnly = value
        pump()
    }

    fun downloadsPaused(): Boolean = paused

    fun pauseAll() {
        paused = true
        tasksInternal.forEach {
            if (it.state == State.QUEUED || it.state == State.WAITING_WIFI) {
                it.state = State.PAUSED
            }
        }
        persist()
        notifyUpdate()
    }

    fun resumeAll() {
        paused = false
        tasksInternal.forEach { if (it.state == State.PAUSED) it.state = State.QUEUED }
        persist()
        pump()
    }

    /** Annule + SUPPRIME le fichier publié et l'entrée d'index. */
    fun cancel(context: Context, id: String) {
        val task = find(id) ?: return
        tasksInternal.remove(task)
        persist()
        task.meta.localUri?.let { uri -> runCatching { deletePublished(context, uri) } }
        tempDir(context, id).deleteRecursively()
        pump()
    }

    /**
     * V3.3 : remet une tâche ÉCHOUÉE en file (réessai manuel). Les segments
     * déjà reçus sont conservés — la reprise repart de segmentsDone.
     */
    fun retry(id: String) {
        val task = find(id) ?: return
        if (task.state != State.FAILED) return
        task.state = State.QUEUED
        task.error = null
        persist()
        pump()
    }

    /** V3.3 : suspend toutes les tâches d'un lot (l'item en cours s'arrête au segment près). */
    fun pauseBatch(batchId: String) {
        var changed = false
        tasksInternal.forEach {
            if (it.meta.batchId == batchId &&
                it.state in setOf(State.QUEUED, State.WAITING_WIFI, State.RUNNING)
            ) {
                it.state = State.PAUSED
                changed = true
            }
        }
        if (changed) {
            persist()
            notifyUpdate()
        }
    }

    /** V3.3 : reprend toutes les tâches suspendues d'un lot. */
    fun resumeBatch(batchId: String) {
        var changed = false
        tasksInternal.forEach {
            if (it.meta.batchId == batchId && it.state == State.PAUSED) {
                it.state = State.QUEUED
                changed = true
            }
        }
        if (changed) {
            persist()
            pump()
        }
    }

    /**
     * V3.3 : fait passer une tâche en tête de file (priorisation) —
     * insérée juste avant la première tâche en attente.
     */
    fun prioritize(id: String) {
        val task = find(id) ?: return
        if (task.isCompleted || task.state == State.RUNNING) return
        val targetIndex = tasksInternal.indexOfFirst {
            it.state == State.QUEUED || it.state == State.WAITING_WIFI
        }.let { if (it < 0) 0 else it }
        val current = tasksInternal.indexOf(task)
        if (current < 0 || current <= targetIndex) return
        tasksInternal.remove(task)
        tasksInternal.add(targetIndex, task)
        persist()
        pump()
    }

    /**
     * V3.3 : retire une tâche de la file SANS toucher au fichier publié —
     * « retirer de la liste » ≠ « supprimer le téléchargement ».
     */
    fun removeKeepingFile(id: String) {
        val task = find(id) ?: return
        tasksInternal.remove(task)
        persist()
        pump()
    }

    /** Ajoute une tâche (dédupliquée par id) et lance la file. */
    fun enqueue(context: Context, task: Task) {
        init(context)
        if (tasksInternal.any { it.id == task.id }) return
        tasksInternal.add(task)
        persist()
        pump()
    }

    // ── V3.4 : optimisation MP4 des épisodes déjà publiés en .ts ────────

    /** Fin d'optimisation signalée à l'UI (toast de l'écran). */
    @Volatile var onOptimizeResult:
        ((id: String, success: Boolean, transmuxed: Boolean) -> Unit)? = null

    /** Les optimisations sont sérialisées : une seule à la fois. */
    private val optimizeMutex = kotlinx.coroutines.sync.Mutex()

    /**
     * V3.4 : convertit un épisode DÉJÀ téléchargé (.ts) en MP4 — le
     * bouton « Optimiser » de l'écran Téléchargements. Sécurité : le
     * .ts n'est supprimé qu'APRÈS la publication réussie du MP4 validé ;
     * au moindre échec l'épisode original reste en .ts, intact.
     */
    fun optimize(context: Context, id: String) {
        init(context)
        val task = find(id) ?: return
        if (task.state != State.DONE) return
        if (task.meta.isScan) return
        if (task.meta.localUri.isNullOrBlank()) return
        if (Mp4ExportPolicy.targetMp4Name(task.meta.fileName ?: "") == null) return
        if (task.exportProgress >= 0) return
        scope.launch {
            optimizeMutex.withLock { optimizeLocked(context, task) }
        }
    }

    private suspend fun optimizeLocked(context: Context, task: Task) {
        task.optimizeFailed = false
        task.exportProgress = 0
        notifyUpdate()
        val dir = tempDir(context, task.id)
        var success = false
        var transmuxed = false
        try {
            dir.mkdirs()
            val input = File(dir, "optimize_in.ts")
            val output = File(dir, "optimize_out.mp4")
            copyPublishedToFile(context, task.meta.localUri!!, input)
            // V3.5 : remux maison d'abord (copie bit à bit, SAR non carré
            // OK, quelques secondes) — V3.4.1 (badge/sonde) en repli.
            val remux = runCatching {
                NovayTsRemuxer.remux(input, output) { p ->
                    onExportProgress(task, p)
                }
            }.getOrNull()
            var outputReady = remux != null && Mp4ExportPolicy.acceptableOutputSize(
                output.length(), input.length()
            )
            var newCodec: String? = null
            if (!outputReady) {
                output.delete()
                val transcode = Mp4ExportPolicy.shouldTranscodeToH264(task.meta.videoCodec)
                val outcome = runCatching {
                    NovayExport.exportToMp4(context, input, output, transcode) { p ->
                        onExportProgress(task, p)
                    }
                }.getOrNull()
                outputReady = outcome != null && outcome.success &&
                    Mp4ExportPolicy.acceptableOutputSize(output.length(), input.length())
                if (outputReady) {
                    transmuxed = outcome!!.transmuxed
                    newCodec = if (transcode) "H.264" else task.meta.videoCodec
                }
            } else {
                transmuxed = true
                newCodec = remux!!.codecLabel
            }
            if (outputReady) {
                val baseName = Mp4ExportPolicy.targetMp4Name(task.meta.fileName!!)!!
                val oldUri = task.meta.localUri
                // Publication du MP4 AVANT toute suppression du .ts : un
                // échec d'écriture laisse l'épisode original intact.
                val uri = writePublishedFile(context, output, baseName)
                task.meta = task.meta.copy(
                    localUri = uri.toString(),
                    fileName = displayNameOf(context, uri, baseName),
                    videoCodec = newCodec ?: task.meta.videoCodec
                )
                persist()
                success = true
                oldUri?.let { runCatching { deletePublished(context, it) } }
            } else {
                // Export échoué ou douteux : on garde le .ts (aucune perte).
                output.delete()
                task.optimizeFailed = true
            }
        } catch (t: Throwable) {
            task.optimizeFailed = true
        } finally {
            task.exportProgress = -1
            persist()
            notifyUpdate()
            runCatching { dir.deleteRecursively() }
            onOptimizeResult?.invoke(task.id, success, transmuxed)
        }
    }

    /** Copie un fichier publié (file:// ou content://) vers un fichier local. */
    private fun copyPublishedToFile(context: Context, uriString: String, target: File) {
        val uri = android.net.Uri.parse(uriString)
        val stream = if (uri.scheme == "file") {
            File(uri.path ?: throw IOException("Fichier publié illisible")).inputStream()
        } else {
            context.contentResolver.openInputStream(uri)
                ?: throw IOException("Fichier publié illisible (content)")
        }
        stream.use { input ->
            FileOutputStream(target).use { output -> input.copyTo(output) }
        }
    }

    /** Progression d'un export MP4 : notifie l'UI par pas d'au moins 4 %. */
    private fun onExportProgress(task: Task, percent: Int) {
        val p = percent.coerceIn(0, 100)
        val previous = task.exportProgress
        task.exportProgress = p
        if (p >= 100 || p - previous >= 4) notifyUpdate()
    }

    // ── La boucle ────────────────────────────────────────────────────────

    private fun pump() {
        if (pumpJob?.isActive == true) return
        val context = appContext ?: return
        pumpJob = scope.launch {
            var ran = false
            while (true) {
                if (paused) break
                if (wifiOnly && isNetworkMetered(context)) {
                    tasksInternal.forEach {
                        if (it.state == State.QUEUED) it.state = State.WAITING_WIFI
                    }
                    persist()
                    notifyUpdate()
                    break
                }
                val task = tasksInternal.firstOrNull {
                    it.state == State.QUEUED || it.state == State.WAITING_WIFI
                } ?: break
                ran = true
                runTask(context, task)
            }
            // File épuisée ou suspendue : notification d'état, puis
            // silence. Rien tourné et rien de connu (première ouverture,
            // aucune tâche) : on ne réveille même pas le service.
            if (ran || tasksInternal.isNotEmpty()) notifyUpdate()
        }
    }

    private suspend fun runTask(context: Context, task: Task) {
        // Android 7-9 : l'ecriture dans Download/NoVaY/ (API File publique)
        // exige WRITE_EXTERNAL_STORAGE. Si elle manque, on echoue proprement
        // et immediatement avec un message clair plutot qu'en cours de route.
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q &&
            androidx.core.content.ContextCompat.checkSelfPermission(
                context,
                android.Manifest.permission.WRITE_EXTERNAL_STORAGE
            ) != android.content.pm.PackageManager.PERMISSION_GRANTED
        ) {
            task.state = State.FAILED
            task.error = "Permission de stockage requise - autorise le stockage dans les parametres puis relance"
            persist()
            notifyUpdate()
            return
        }
        task.state = State.RUNNING
        notifyUpdate()
        try {
            downloadSegments(context, task)
            publish(context, task)
            task.state = State.DONE
            tempDir(context, task.id).deleteRecursively()
        } catch (e: Throwable) {
            // V2.9.1 : Throwable et plus Exception — un Error non rattrapé
            // (UnsatisfiedLinkError d'une bibliothèque native récalcitrante)
            // tuait l'application entière. Désormais : état FAILED propre.
            if (e is InterruptedException || e is CancellationException || e.message == CANCELLED) {
                task.state = State.PAUSED
            } else {
                task.state = State.FAILED
                task.error = e.message ?: e.javaClass.simpleName
            }
        }
        persist()
        notifyUpdate()
    }

    private const val CANCELLED = "novay-cancelled"

    /**
     * État d'une tâche interrompue au rechargement (PUR, testable JVM) :
     * RUNNING mort pendant la FINALISATION (segments complets) → PAUSED
     * (jamais de re-finalisation automatique à l'ouverture) ; sinon la
     * reprise historique (segments → QUEUED).
     */
    fun interruptedStateOnLoad(state: State, segmentsDone: Int, segmentCount: Int): State = when {
        state == State.RUNNING && segmentCount > 0 && segmentsDone >= segmentCount -> State.PAUSED
        state == State.RUNNING || state == State.WAITING_WIFI -> State.QUEUED
        else -> state
    }
    /** Étape 1-2 : playlist + segments (reprise via segmentsDone). */
    private fun downloadSegments(context: Context, task: Task) {
        val meta = task.meta
        if (meta.isScan) {
            downloadScanPages(context, task)
            return
        }
        var playlistUrl = meta.streamUrl
        var body = fetchText(playlistUrl, meta.headers)
        // Master reçu ? On choisit la variante de la résolution demandée.
        if (meta.isHls && HlsPlaylist.isMasterPlaylist(body)) {
            val variants = dot.jcversa.novay.data.voiranime.VoiranimeParsers
                .parseHlsMasterPlaylist(body, playlistUrl)
            val wanted = meta.qualityLabel.filter { it.isDigit() }.toIntOrNull()
            val variant = variants.firstOrNull { v -> v.height == wanted }
                ?: variants.firstOrNull()
            if (variant == null) throw IOException("Aucune variante lisible dans la playlist")
            playlistUrl = variant.url
            body = fetchText(playlistUrl, meta.headers)
        }
        val playlist = HlsPlaylist.parseMediaPlaylist(body, playlistUrl)
            ?: throw IOException("Playlist illisible (ni master ni média)")

        val dir = tempDir(context, task.id)
        if (!dir.exists()) dir.mkdirs()
        task.segmentCount = playlist.segmentUrls.size
        task.bytesTotal = if (task.bytesTotal > 0) task.bytesTotal else 0L

        // Segment d'initialisation fMP4 : toujours (re)téléchargé en 1er.
        if (playlist.initSegmentUrl != null) {
            val initFile = File(dir, "init.bin")
            if (!initFile.exists() || task.segmentsDone == 0) {
                downloadTo(playlist.initSegmentUrl, meta.headers, initFile)
            }
        }

        val total = playlist.segmentUrls.size
        for (i in task.segmentsDone until total) {
            if (paused || task.state == State.PAUSED) throw InterruptedException()
            val segFile = File(dir, "seg_%05d.bin".format(i))
            downloadTo(playlist.segmentUrls[i], meta.headers, segFile)
            task.segmentsDone = i + 1
            task.bytesDone += segFile.length()
            // Estimation honnête du total (recalibrée au fil des segments).
            val expectedTotal = estimateTotal(task, total)
            if (expectedTotal > 0) task.bytesTotal = expectedTotal
            if (i % 10 == 0) persist()
            notifyUpdate()
        }
        task.bytesTotal = task.bytesDone
        persist()
    }

    /**
     * V3.0 scans : pages d'un chapitre vers page_NNNNN.jpg (reprise via
     * segmentsDone = pages déjà récupérées — mêmes mécaniques que les
     * segments vidéo : pause, persistance, estimation du total).
     */
    private fun downloadScanPages(context: Context, task: Task) {
        val meta = task.meta
        val dir = tempDir(context, task.id)
        if (!dir.exists()) dir.mkdirs()
        val pages = meta.pageUrls
        task.segmentCount = pages.size
        for (i in task.segmentsDone until pages.size) {
            if (paused || task.state == State.PAUSED) throw InterruptedException()
            val pageFile = File(dir, "page_%05d.jpg".format(i))
            downloadTo(pages[i], meta.headers, pageFile)
            task.segmentsDone = i + 1
            task.bytesDone += pageFile.length()
            val expectedTotal = estimateTotal(task, pages.size)
            if (expectedTotal > 0) task.bytesTotal = expectedTotal
            if (i % 5 == 0) persist()
            notifyUpdate()
        }
        task.bytesTotal = task.bytesDone
        persist()
    }

    /** Total estimé : moyenne des segments reçus × nombre total. */
    private fun estimateTotal(task: Task, totalSegments: Int): Long {
        val done = task.segmentsDone
        if (done <= 0 || totalSegments <= 0) return 0L
        val avg = task.bytesDone / done
        val remaining = (totalSegments - done).toLong()
        return task.bytesDone + avg * remaining
    }

    /** Étape 3-4 : assemblage, publication directe, sonde codec isolée. */
    private suspend fun publish(context: Context, task: Task) {
        val meta = task.meta
        val dir = tempDir(context, task.id)
        if (meta.isScan) {
            publishScanChapter(context, task)
            return
        }
        val language = dot.jcversa.novay.data.sama.SamaParsers
            .samaSubPathLanguage(meta.seasonUrl)

        // Assemblage : un seul flux (init éventuel + segments dans l'ordre).
        val combined = File(dir, "combined.bin")
        FileOutputStream(combined).use { out ->
            File(dir, "init.bin").takeIf { it.exists() }?.let { copy(it, out) }
            for (i in 0 until task.segmentsDone) {
                copy(File(dir, "seg_%05d.bin".format(i)), out)
            }
        }

        // V3.5 : chaîne de publication TS → MP4.
        //   1. REMUX MAISON (NovayTsRemuxer) : copie bit à bit, SAR non
        //      carré écrit via pasp (ce que media3 refuse de copier —
        //      d'où les 10-15 min de réencodage constatées). Quelques
        //      secondes par épisode, zéro perte — comme le fichier du
        //      bot, qui se lisait parfaitement.
        //   2. Repli media3 Transformer (V3.4.1) : HEVC → réencodage
        //      matériel H.264 (le remuxeur maison ne lit que le H.264).
        //   3. Repli V2.9.3 : le .ts est publié TEL QUEL — aucune perte,
        //      jamais.
        // fMP4 (init.bin) : déjà MP4, publié directement, sonde seule.
        var toPublish = combined
        var extension = if (File(dir, "init.bin").exists()) "mp4" else "ts"
        var codecLabel: String? = null
        if (extension == "ts") {
            val mp4 = File(dir, "combined.mp4")
            task.optimizeFailed = false
            task.exportProgress = 0
            notifyUpdate()
            val remux = runCatching {
                NovayTsRemuxer.remux(combined, mp4) { p ->
                    onExportProgress(task, p)
                }
            }.getOrNull()
            if (remux != null && Mp4ExportPolicy.acceptableOutputSize(
                    mp4.length(), combined.length()
                )
            ) {
                toPublish = mp4
                extension = "mp4"
                codecLabel = remux.codecLabel
            } else {
                mp4.delete()
                // Repli media3 : sonde d'abord (H.264 → copie garantie ;
                // HEVC → réencodage, seul cas où demander H.264 a un sens).
                codecLabel = probeIsolated(context, combined)
                val outcome = runCatching {
                    NovayExport.exportToMp4(
                        context,
                        combined,
                        mp4,
                        transcodeToH264 = Mp4ExportPolicy.shouldTranscodeToH264(codecLabel)
                    ) { p ->
                        onExportProgress(task, p)
                    }
                }.getOrNull()
                if (outcome != null && outcome.success && Mp4ExportPolicy.acceptableOutputSize(
                        mp4.length(), combined.length()
                    )
                ) {
                    toPublish = mp4
                    extension = "mp4"
                    if (codecLabel == "HEVC") codecLabel = "H.264"
                } else {
                    // Repli honnête : l'épisode part en .ts (comportement
                    // V2.9.3) — Transformer n'a pas livré un fichier sûr.
                    mp4.delete()
                }
            }
            task.exportProgress = -1
            notifyUpdate()
        } else {
            codecLabel = probeIsolated(context, combined)
        }

        val baseName = HlsPlaylist.buildEpisodeFileName(
            animeTitle = meta.animeTitle,
            seasonUrl = meta.seasonUrl,
            episodeNumber = meta.episodeNumber,
            language = language,
            qualityLabel = meta.qualityLabel,
            extension = extension
        )

        // Annulation pendant l'export : la tâche a été retirée de la file
        // — on ne publie pas de fichier orphelin.
        if (find(task.id) != task) return

        val uri = writePublishedFile(context, toPublish, baseName)
        task.meta = meta.copy(
            localUri = uri.toString(),
            fileName = displayNameOf(context, uri, baseName),
            videoCodec = codecLabel
        )
    }

    /**
     * V3.0 scans : publication d'un chapitre en un fichier CBZ (archive
     * ZIP standard des lecteurs manga — Mihon, Chunky…), pages dans
     * l'ordre, enracinées (pas de dossier imbriqué).
     */
    private fun publishScanChapter(context: Context, task: Task) {
        val meta = task.meta
        val dir = tempDir(context, task.id)
        val cbz = File(dir, "chapter.cbz")
        java.util.zip.ZipOutputStream(FileOutputStream(cbz)).use { zip ->
            for (i in 0 until task.segmentsDone) {
                val page = File(dir, "page_%05d.jpg".format(i))
                if (!page.exists()) continue
                zip.putNextEntry(java.util.zip.ZipEntry("%05d.jpg".format(i)))
                FileInputStream(page).use { it.copyTo(zip) }
                zip.closeEntry()
            }
        }
        val baseName = Downloads.buildScanChapterFileName(
            animeTitle = meta.animeTitle,
            chapterLabel = meta.episodeLabel,
        )
        val uri = writePublishedFile(context, cbz, baseName)
        task.meta = meta.copy(
            localUri = uri.toString(),
            fileName = displayNameOf(context, uri, baseName),
        )
    }

    // ── Sonde codec isolée (processus :probe) ────────────────────────────

    /**
     * Sonde le codec dans NovayProbeService (processus dédié) et attend le
     * badge, avec deux filets de sécurité :
     *  - le processus :probe meurt (crash natif MediaExtractor) →
     *    onServiceDisconnected ;
     *  - aucune réponse (service muet) → délai.
     * Dans tous les cas de défaillance : badge absent (null). La sonde est
     * un diagnostic — elle ne doit JAMAIS retarder ni casser un épisode.
     */
    private suspend fun probeIsolated(context: Context, input: File): String? {
        var conn: ServiceConnection? = null
        try {
            return withTimeoutOrNull(PROBE_TIMEOUT_MS) {
                suspendCancellableCoroutine { cont ->
                    val receiver = object : ResultReceiver(Handler(Looper.getMainLooper())) {
                        override fun onReceiveResult(resultCode: Int, resultData: android.os.Bundle?) {
                            runCatching { conn?.let { context.unbindService(it) } }
                            if (cont.isActive) {
                                cont.resume(resultData?.getString(NovayProbeService.EXTRA_CODEC))
                            }
                        }
                    }
                    val connection = object : ServiceConnection {
                        override fun onServiceConnected(name: ComponentName?, service: IBinder?) = Unit

                        override fun onServiceDisconnected(name: ComponentName?) {
                            // Le processus :probe est MORT (crash natif) —
                            // badge absent, l'application survit.
                            runCatching { conn?.let { context.unbindService(it) } }
                            if (cont.isActive) cont.resume(null)
                        }
                    }
                    conn = connection
                    val intent = Intent(context, NovayProbeService::class.java)
                        .putExtra(NovayProbeService.EXTRA_INPUT, input.absolutePath)
                        .putExtra(NovayProbeService.EXTRA_RECEIVER, receiver)
                    try {
                        if (!context.bindService(intent, connection, Context.BIND_AUTO_CREATE)) {
                            cont.resume(null)
                            return@suspendCancellableCoroutine
                        }
                        context.startService(intent)
                    } catch (t: Throwable) {
                        // Restriction de démarrage (app en arrière-plan
                        // sans service au premier plan, etc.) → sans badge.
                        if (cont.isActive) cont.resume(null)
                    }
                }
            } ?: null // délai écoulé
        } finally {
            runCatching { conn?.let { context.unbindService(it) } }
        }
    }

    // ── Réseau ───────────────────────────────────────────────────────────

    private fun fetchText(url: String, headers: Map<String, String>): String {
        val request = Request.Builder().url(url).apply {
            headers.forEach { (k, v) -> header(k, v) }
        }.build()
        http.newCall(request).execute().use { resp ->
            if (!resp.isSuccessful) throw IOException("HTTP ${resp.code} pour $url")
            return resp.body?.string() ?: ""
        }
    }

    private fun downloadTo(url: String, headers: Map<String, String>, target: File) {
        val request = Request.Builder().url(url).apply {
            headers.forEach { (k, v) -> header(k, v) }
        }.build()
        http.newCall(request).execute().use { resp ->
            if (!resp.isSuccessful) throw IOException("HTTP ${resp.code} pour un segment")
            val body = resp.body ?: throw IOException("Segment vide")
            FileOutputStream(target).use { out -> body.byteStream().copyTo(out) }
        }
    }

    private fun isNetworkMetered(context: Context): Boolean {
        val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            ?: return false
        return cm.isActiveNetworkMetered
    }

    /** Reprise auto au retour en Wi-Fi (requirements façon media3). */
    private fun watchNetwork() {
        val context = appContext ?: return
        val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            ?: return
        val request = NetworkRequest.Builder()
            .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            .build()
        cm.registerNetworkCallback(request, object : ConnectivityManager.NetworkCallback() {
            override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
                if (wifiOnly && !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)) {
                    return
                }
                if (!paused && tasksInternal.any { it.state == State.WAITING_WIFI || it.state == State.PAUSED }) {
                    tasksInternal.forEach {
                        if (it.state == State.WAITING_WIFI) it.state = State.QUEUED
                    }
                    pump()
                }
            }
        })
    }

    // ── Publication dans Download/NoVaY/ ─────────────────────────────────

    private fun writePublishedFile(context: Context, source: File, baseName: String): android.net.Uri {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val resolver = context.contentResolver
            val values = ContentValues().apply {
                put(MediaStore.MediaColumns.DISPLAY_NAME, baseName)
                put(MediaStore.MediaColumns.MIME_TYPE, mimeTypeOf(baseName))
                put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/NoVaY")
                put(MediaStore.MediaColumns.IS_PENDING, 1)
            }
            // Audit B-02 : si une entree MediaStore porte DEJA ce nom
            // (re-telechargement apres suppression du fichier depuis un
            // autre ecran), on l'ecrase au lieu de creer un doublon
            // "Episode (1).ts" - parite avec la branche 7-9 ci-dessous.
            val existingUri = runCatching {
                resolver.query(
                    MediaStore.Downloads.EXTERNAL_CONTENT_URI,
                    arrayOf(MediaStore.MediaColumns._ID),
                    "${MediaStore.MediaColumns.DISPLAY_NAME} = ?",
                    arrayOf(baseName),
                    null,
                )?.use { c ->
                    if (c.moveToFirst()) c.getLong(0) else null
                }?.let { id ->
                    android.net.Uri.withAppendedPath(
                        MediaStore.Downloads.EXTERNAL_CONTENT_URI, id.toString(),
                    )
                }
            }.getOrNull()
            val uri = existingUri
                ?: resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                ?: throw IOException("MediaStore a refusé l'écriture")
            // "wt" : ecriture + troncature - un ecrasement ne doit jamais
            // laisser la queue d'un fichier precedent plus long.
            resolver.openOutputStream(uri, "wt")
                ?.use { out -> FileInputStream(source).use { it.copyTo(out) } }
                ?: throw IOException("Flux de sortie indisponible")
            values.clear()
            values.put(MediaStore.MediaColumns.IS_PENDING, 0)
            resolver.update(uri, values, null, null)
            uri
        } else {
            @Suppress("DEPRECATION")
            val dir = File(
                Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS),
                "NoVaY"
            )
            if (!dir.exists() && !dir.mkdirs()) {
                throw IOException("Dossier Download/NoVaY incréable (permission stockage ?)")
            }
            val name = HlsPlaylist.availableFileName(baseName) { File(dir, it).exists() }
            val target = File(dir, name)
            FileInputStream(source).use { input ->
                FileOutputStream(target).use { output -> input.copyTo(output) }
            }
            android.net.Uri.fromFile(target)
        }
    }

    private fun displayNameOf(context: Context, uri: android.net.Uri, fallback: String): String {
        if (uri.scheme == "file") return File(uri.path ?: "").name
        return runCatching {
            context.contentResolver.query(uri, null, null, null, null)?.use { c ->
                val idx = c.getColumnIndex(MediaStore.MediaColumns.DISPLAY_NAME)
                if (idx >= 0 && c.moveToFirst()) c.getString(idx) else fallback
            } ?: fallback
        }.getOrDefault(fallback)
    }

    private fun deletePublished(context: Context, uriString: String) {
        val uri = android.net.Uri.parse(uriString)
        if (uri.scheme == "file") {
            File(uri.path ?: "").delete()
        } else {
            context.contentResolver.delete(uri, null, null)
        }
    }

    private fun mimeTypeOf(fileName: String): String =
        if (fileName.endsWith(".mp4", true)) "video/mp4" else "video/mp2t"

    private fun tempDir(context: Context, id: String): File =
        File(context.cacheDir, "novay_dl/" + id.replace(Regex("[^a-zA-Z0-9_-]"), "_"))

    private fun copy(from: File, to: java.io.OutputStream) {
        FileInputStream(from).use { it.copyTo(to) }
    }

    // ── Persistance de l'index ────────────────────────────────────────────

    @Synchronized
    private fun persist() {
        val context = appContext ?: return
        val arr = org.json.JSONArray()
        for (t in tasksInternal) {
            arr.put(
                org.json.JSONObject()
                    .put("meta", t.meta.toJson())
                    .put("state", t.state.name)
                    .put("bytesDone", t.bytesDone)
                    .put("bytesTotal", t.bytesTotal)
                    .put("segmentsDone", t.segmentsDone)
                    .put("segmentCount", t.segmentCount)
                    .put("error", t.error ?: "")
            )
        }
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .edit().putString(KEY, arr.toString()).apply()
    }

    private fun loadIndex(context: Context): List<Task> {
        val raw = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .getString(KEY, null) ?: return emptyList()
        return try {
            val arr = org.json.JSONArray(raw)
            (0 until arr.length()).mapNotNull { i ->
                val o = arr.optJSONObject(i) ?: return@mapNotNull null
                val meta = EpisodeDownloadMeta.fromJson(
                    o.optString("meta").toByteArray(Charsets.UTF_8)
                ) ?: return@mapNotNull null
                Task(
                    id = Downloads.downloadId(meta.seasonUrl, meta.episodeNumber),
                    meta = meta,
                    state = runCatching { State.valueOf(o.optString("state")) }
                        .getOrDefault(State.QUEUED),
                    bytesDone = o.optLong("bytesDone"),
                    bytesTotal = o.optLong("bytesTotal"),
                    segmentsDone = o.optInt("segmentsDone"),
                    segmentCount = o.optInt("segmentCount"),
                    error = o.optString("error").ifEmpty { null }
                )
            }
        } catch (_: Exception) {
            emptyList()
        }
    }

    private fun notifyUpdate() {
        changeEvents.tryEmit(Unit)
        onNotification?.invoke()
    }
}
