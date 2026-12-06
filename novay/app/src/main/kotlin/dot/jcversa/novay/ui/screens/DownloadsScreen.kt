package dot.jcversa.novay.ui.screens

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ExtendedFloatingActionButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.material3.minimumInteractiveComponentSize
import androidx.compose.material3.rememberTopAppBarState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dot.jcversa.novay.R
import dot.jcversa.novay.data.AnimeEpisode
import dot.jcversa.novay.data.AnimeSeason
import dot.jcversa.novay.data.ResolvedStream
import dot.jcversa.novay.downloads.Downloads
import dot.jcversa.novay.downloads.FileDownloadEngine
import dot.jcversa.novay.downloads.SpeedMeter
import dot.jcversa.novay.downloads.formatEta
import dot.jcversa.novay.downloads.formatSpeed
import dot.jcversa.novay.ui.LocalBottomChromePadding
import dot.jcversa.novay.ui.components.AppBarTitle
import dot.jcversa.novay.ui.components.EmptyScreen
import dot.jcversa.novay.ui.components.LocalNovayToast
import dot.jcversa.novay.ui.components.LocalSlateMotion
import dot.jcversa.novay.ui.components.NovayAppBar
import dot.jcversa.novay.ui.components.NovayIcons
import dot.jcversa.novay.ui.components.NovayLottieIcon
import dot.jcversa.novay.ui.components.NovayPlayPauseMorphIcon
import dot.jcversa.novay.ui.components.NovaySectionHeader
import dot.jcversa.novay.ui.components.NovayToastTone
import dot.jcversa.novay.ui.components.Pill
import dot.jcversa.novay.ui.components.SlateMotion
import dot.jcversa.novay.ui.components.novayCinemaGlass
import dot.jcversa.novay.ui.state.DownloadSection
import dot.jcversa.novay.ui.theme.NovayTheme
import java.util.Locale
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch

/**
 * Écran File de téléchargements — Cinema Glassmorphism & Editorial Noir :
 * sections par anime, télémétrie monospace (vitesse + ETA), lignes distillées,
 * lecture hors-ligne et FAB Pause / Reprendre positionné au-dessus du chrome bas.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun DownloadsScreen(
    canBack: Boolean = true,
    onBack: () -> Unit = {},
    onPlay: (season: AnimeSeason, episode: AnimeEpisode, stream: ResolvedStream) -> Unit
) {
    val context = LocalContext.current
    val toast = LocalNovayToast.current
    val bottomChrome = LocalBottomChromePadding.current
    var infos by remember { mutableStateOf<List<Downloads.DownloadInfo>>(emptyList()) }
    var speeds by remember { mutableStateOf<Map<String, SpeedMeter.Reading>>(emptyMap()) }
    val meters = remember { mutableMapOf<String, SpeedMeter>() }
    var wifiOnly by remember { mutableStateOf(Downloads.isWifiOnly(context)) }
    // V3.3 : distinction Retirer (garde le fichier) / Supprimer (l'efface).
    var pendingDelete by remember { mutableStateOf<Downloads.DownloadInfo?>(null) }
    var paused by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()

    LaunchedEffect(context) {
        Downloads.observeQueue(context).collect { queue ->
            infos = queue.items
            paused = queue.paused
            speeds = queue.items.filter { it.isActive }.associate { info ->
                val meter = meters.getOrPut(info.id) { SpeedMeter() }
                info.id to meter.sample(info.bytesDownloaded, info.totalBytes)
            }
        }
    }

    // V3.4 : résultat d'une optimisation MP4 (bouton Optimiser) → toast.
    // V3.4.1 : le toast dit ce qui s'est VRAIMENT passé — copie directe
    // (rapide, zéro perte) ou réencodage H.264 (source HEVC).
    DisposableEffect(toast) {
        FileDownloadEngine.onOptimizeResult = { _, success, transmuxed ->
            toast.show(
                when {
                    success && transmuxed -> "Épisode optimisé — copie directe en MP4"
                    success -> "Épisode optimisé — réencodage H.264"
                    else -> "Optimisation impossible — épisode conservé en .ts"
                },
                if (success) NovayToastTone.SUCCESS else NovayToastTone.INFO
            )
        }
        onDispose { FileDownloadEngine.onOptimizeResult = null }
    }

    val motion = LocalSlateMotion.current
    val scrollBehavior = TopAppBarDefaults.enterAlwaysScrollBehavior(rememberTopAppBarState())
    // V3.3 : regroupement par LOT (saison/panneau) — chaque carte de lot
    // resume son etat et pilote pause/reprise de tout le lot.
    val sections = remember(infos) {
        infos.groupBy { info ->
            info.meta?.batchId?.takeIf { it.isNotEmpty() }
                ?: info.meta?.animeTitle?.takeIf { t -> t.isNotEmpty() }
                ?: "Épisodes"
        }.map { (groupKey, list) ->
            DownloadSection(
                animeTitle = list.firstOrNull()?.meta?.batchLabel
                    ?.takeIf { it.isNotEmpty() }
                    ?: list.firstOrNull()?.meta?.animeTitle?.takeIf { it.isNotEmpty() }
                    ?: "Épisodes",
                items = list,
                completedCount = list.count { it.isCompleted },
                groupKey = groupKey,
            )
        }
    }
    val pending = remember(infos) { infos.count { !it.isCompleted } }

    Box(modifier = Modifier.fillMaxSize()) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .nestedScroll(scrollBehavior.nestedScrollConnection),
        ) {
            NovayAppBar(
                titleContent = {
                    AppBarTitle(title = "Téléchargements")
                    if (pending > 0) {
                        Pill(
                            text = "$pending",
                            color = MaterialTheme.colorScheme.secondaryContainer,
                            contentColor = MaterialTheme.colorScheme.onSecondaryContainer,
                        )
                    }
                },
                navigateUp = if (canBack) onBack else null,
                scrollBehavior = scrollBehavior,
            )

            AnimatedVisibility(visible = infos.isNotEmpty()) {
                DownloadsWifiOnlyCard(
                    wifiOnly = wifiOnly,
                    onToggle = { checked ->
                        wifiOnly = checked
                        scope.launch(Dispatchers.IO) {
                            Downloads.setWifiOnly(context, checked)
                        }
                    },
                )
            }

            AnimatedContent(
                targetState = infos.isEmpty(),
                transitionSpec = { motion.stateCrossfade() },
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
                label = "downloads_body_state",
            ) { isEmpty ->
                if (isEmpty) {
                    EmptyScreen(
                        icon = NovayIcons.DownloadDone,
                        lottieRes = R.raw.lottie_download,
                        headingText = "Aucun téléchargement",
                        subtitleText = "Ouvre une saison et touche l'icône de téléchargement sur un épisode pour choisir sa résolution hors-ligne.",
                        modifier = Modifier.padding(bottom = bottomChrome),
                    )
                } else {
                    Box(
                        modifier = Modifier.fillMaxSize(),
                        contentAlignment = Alignment.TopCenter,
                    ) {
                        LazyColumn(
                            modifier = Modifier
                                .fillMaxSize()
                                .widthIn(max = 840.dp),
                            contentPadding = PaddingValues(bottom = 104.dp + bottomChrome),
                        ) {
                            item(
                                key = "downloads_dashboard",
                                contentType = "downloads_dashboard",
                            ) {
                                DownloadsDashboardCard(
                                    infos = infos,
                                    speeds = speeds,
                                    paused = paused,
                                    wifiOnly = wifiOnly,
                                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
                                )
                            }
                            sections.forEach { section ->
                                item(
                                    key = "header_${section.groupKey}",
                                    contentType = "download_section_header",
                                ) {
                                    BatchHeaderCard(
                                        title = section.animeTitle,
                                        summary = Downloads.summarizeBatch(section.items),
                                        onToggleBatch = { pause ->
                                            val batchId = section.items.firstOrNull()
                                                ?.meta?.batchId?.takeIf { it.isNotEmpty() }
                                            if (batchId != null) {
                                                if (pause) {
                                                    Downloads.pauseBatch(batchId)
                                                    toast.show("Lot suspendu", NovayToastTone.INFO)
                                                } else {
                                                    Downloads.resumeBatch(batchId)
                                                    toast.show("Lot repris", NovayToastTone.SUCCESS)
                                                }
                                            }
                                        },
                                        modifier = Modifier
                                            .animateItem()
                                            .fillMaxWidth()
                                            .padding(horizontal = 16.dp, vertical = 6.dp),
                                    )
                                }
                                items(
                                    section.items,
                                    key = { it.id },
                                    contentType = { "download_row" },
                                ) { info ->
                                    val rowMod = if (motion.reduceMotion) Modifier else Modifier.animateItem()
                                    DownloadRow(
                                        modifier = rowMod,
                                        info = info,
                                        reading = speeds[info.id],
                                        wifiOnly = wifiOnly,
                                        onPlay = {
                                            val meta = info.meta ?: return@DownloadRow
                                            val season = AnimeSeason(
                                                name = meta.seasonName,
                                                url = meta.seasonUrl
                                            )
                                            val episode = AnimeEpisode(
                                                number = meta.episodeNumber,
                                                url = meta.seasonUrl,
                                                label = meta.episodeLabel
                                            )
                                            onPlay(season, episode, meta.toStream())
                                        },
                                        onRetry = {
                                            Downloads.retry(info.id)
                                            toast.show("Réessai lancé", NovayToastTone.INFO)
                                        },
                                        onOptimize = {
                                            Downloads.optimize(context, info.id)
                                            toast.show("Optimisation MP4 lancée", NovayToastTone.INFO)
                                        },
                                        onPrioritize = {
                                            Downloads.prioritize(info.id)
                                            toast.show("Passé en tête de file", NovayToastTone.INFO)
                                        },
                                        onRemove = {
                                            if (info.isCompleted) {
                                                pendingDelete = info
                                            } else {
                                                Downloads.remove(context, info.id, deleteFile = true)
                                                toast.show("Téléchargement annulé", NovayToastTone.INFO)
                                            }
                                        },
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }

        // V3.3 : confirmation Retirer / Supprimer pour un téléchargement terminé.
        pendingDelete?.let { target ->
            AlertDialog(
                onDismissRequest = { pendingDelete = null },
                containerColor = MaterialTheme.colorScheme.surfaceContainerHigh,
                title = {
                    Text(
                        text = target.meta?.episodeLabel ?: "Téléchargement",
                        style = MaterialTheme.typography.titleLarge,
                    )
                },
                text = {
                    Text(
                        text = "Retirer de la liste garde le fichier dans Download/NoVaY/. " +
                            "Supprimer efface définitivement le fichier du téléphone.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                },
                confirmButton = {
                    TextButton(
                        onClick = {
                            Downloads.remove(context, target.id, deleteFile = true)
                            pendingDelete = null
                            toast.show("Fichier supprimé", NovayToastTone.INFO)
                        },
                    ) { Text("Supprimer le fichier", color = MaterialTheme.colorScheme.error) }
                },
                dismissButton = {
                    TextButton(
                        onClick = {
                            Downloads.remove(context, target.id, deleteFile = false)
                            pendingDelete = null
                            toast.show("Retiré de la liste — fichier conservé", NovayToastTone.INFO)
                        },
                    ) { Text("Retirer de la liste") }
                },
            )
        }

        AnimatedVisibility(
            visible = pending > 0,
            enter = if (motion.reduceMotion) {
                EnterTransition.None
            } else {
                fadeIn(tween(200, easing = SlateMotion.EaseOutExpo)) +
                    scaleIn(initialScale = 0.9f, animationSpec = tween(200, easing = SlateMotion.EaseOutExpo))
            },
            exit = if (motion.reduceMotion) {
                ExitTransition.None
            } else {
                fadeOut(tween(130, easing = SlateMotion.FastOutExit))
            },
            modifier = Modifier
                .align(Alignment.BottomEnd)
                .then(if (bottomChrome == 0.dp) Modifier.navigationBarsPadding() else Modifier)
                .padding(start = 16.dp, end = 16.dp, top = 16.dp, bottom = 16.dp + bottomChrome),
        ) {
            val overlays = NovayTheme.overlays
            ExtendedFloatingActionButton(
                onClick = {
                    if (paused) {
                        Downloads.resumeAll(context)
                        toast.show("Téléchargements repris", NovayToastTone.SUCCESS)
                    } else {
                        Downloads.pauseAll(context)
                        toast.show("Téléchargements mis en pause", NovayToastTone.INFO)
                    }
                },
                shape = CircleShape,
                modifier = Modifier.testTag("downloads_pause_resume_fab"),
                containerColor = overlays.ctaContainer,
                contentColor = overlays.onCtaContainer,
            ) {
                NovayPlayPauseMorphIcon(
                    isPlaying = !paused,
                    tint = overlays.onCtaContainer,
                    size = 20.dp,
                )
                Spacer(Modifier.width(8.dp))
                Text(text = if (paused) "Reprendre" else "Mettre en pause")
            }
        }
    }
}

@Composable
private fun DownloadRow(
    info: Downloads.DownloadInfo,
    reading: SpeedMeter.Reading?,
    wifiOnly: Boolean,
    onPlay: () -> Unit,
    onRemove: () -> Unit,
    modifier: Modifier = Modifier,
    onRetry: () -> Unit = {},
    onPrioritize: () -> Unit = {},
    onOptimize: () -> Unit = {},
) {
    val meta = info.meta
    val title = meta?.episodeLabel?.takeIf { it.isNotEmpty() } ?: "Épisode"
    val subtitle = meta?.seasonName?.takeIf { it.isNotEmpty() && it != meta.animeTitle }
    val shape = MaterialTheme.shapes.medium
    // V3.4 : épisode terminé publié en .ts → optimisable en MP4 (remux).
    val optimizable = info.isCompleted && info.meta?.isScan != true &&
        info.meta?.fileName?.endsWith(".ts", ignoreCase = true) == true
    // 0..100 : à 100, la conversion est finie et la finalisation
    // (publication) est en cours — l'écran reste honnête.
    val optimizing = info.optimizePercent in 0..100

    Surface(
        shape = shape,
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 4.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(start = 14.dp, top = 12.dp, end = 6.dp, bottom = 12.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    Text(
                        text = title,
                        style = MaterialTheme.typography.titleSmall,
                        color = MaterialTheme.colorScheme.onSurface,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (subtitle != null) {
                        Text(
                            text = subtitle,
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    val codecBadge = meta?.videoCodec
                    Text(
                        text = when {
                            optimizing -> "Conversion MP4 · ${info.optimizePercent} % · " +
                                (if (info.optimizePercent >= 100) "finalisation" else "en cours")
                            info.optimizeFailed && optimizable ->
                                "Optimisation impossible — épisode conservé"
                            info.isCompleted && codecBadge != null -> "Prêt hors-ligne · $codecBadge"
                            info.isCompleted -> "Prêt hors-ligne"
                            info.isFailed -> "Échec — relancer depuis la saison"
                            info.isActive -> {
                                if (reading != null && reading.bytesPerSecond > 0) {
                                    "${info.percent.toInt()} % · ${formatSpeed(reading.bytesPerSecond)}" +
                                        (if (reading.etaMillis > 0) " · ${formatEta(reading.etaMillis)}" else "")
                                } else {
                                    "${info.percent.toInt()} %"
                                }
                            }
                            wifiOnly -> "En attente du Wi-Fi"
                            else -> "En pause"
                        },
                        style = MaterialTheme.typography.labelSmall,
                        color = when {
                            optimizing -> MaterialTheme.colorScheme.primary
                            info.optimizeFailed && optimizable ->
                                MaterialTheme.colorScheme.error
                            info.isCompleted && codecBadge == "HEVC" ->
                                MaterialTheme.colorScheme.error
                            info.isCompleted -> MaterialTheme.colorScheme.tertiary
                            info.isFailed -> MaterialTheme.colorScheme.error
                            else -> MaterialTheme.colorScheme.onSurfaceVariant
                        },
                    )
                }
                // V3.4 : Optimiser — remux TS → MP4 pour les épisodes déjà
                // publiés en .ts (index, lecture fluide dans VLC et la
                // galerie). Le .ts n'est effacé qu'après réussite.
                if (optimizing) {
                    val motion = LocalSlateMotion.current
                    val animatedOptimize by animateFloatAsState(
                        targetValue = (info.optimizePercent / 100f).coerceIn(0f, 1f),
                        animationSpec = motion.enterSpec(220),
                        label = "download_row_optimize",
                    )
                    CircularProgressIndicator(
                        progress = { animatedOptimize },
                        modifier = Modifier
                            .size(20.dp)
                            .testTag("download_optimizing_indicator"),
                        strokeWidth = 2.dp,
                        color = MaterialTheme.colorScheme.primary,
                    )
                } else if (optimizable) {
                    IconButton(
                        onClick = onOptimize,
                        modifier = Modifier
                            .minimumInteractiveComponentSize()
                            .testTag("download_optimize_button"),
                    ) {
                        Icon(
                            imageVector = NovayIcons.Refresh,
                            contentDescription = "Optimiser en MP4",
                            tint = MaterialTheme.colorScheme.secondary,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }
                if (info.isCompleted) {
                    IconButton(
                        onClick = onPlay,
                        modifier = Modifier
                            .minimumInteractiveComponentSize()
                            .testTag("download_play_button"),
                    ) {
                        NovayLottieIcon(
                            res = R.raw.lottie_playpausecircle,
                            contentDescription = "Lire hors-ligne",
                            tint = MaterialTheme.colorScheme.tertiary,
                            size = 24.dp,
                        )
                    }
                }
                if (info.state == Downloads.STATE_QUEUED_INT) {
                    IconButton(
                        onClick = onPrioritize,
                        modifier = Modifier
                            .minimumInteractiveComponentSize()
                            .testTag("download_prioritize_button"),
                    ) {
                        Icon(
                            imageVector = NovayIcons.Play,
                            contentDescription = "Passer en premier",
                            tint = MaterialTheme.colorScheme.secondary,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }
                if (info.isFailed) {
                    IconButton(
                        onClick = onRetry,
                        modifier = Modifier
                            .minimumInteractiveComponentSize()
                            .testTag("download_retry_button"),
                    ) {
                        Icon(
                            imageVector = NovayIcons.Refresh,
                            contentDescription = "Réessayer le téléchargement",
                            tint = MaterialTheme.colorScheme.primary,
                            modifier = Modifier.size(22.dp),
                        )
                    }
                }
                IconButton(
                    onClick = onRemove,
                    modifier = Modifier
                        .minimumInteractiveComponentSize()
                        .testTag("download_remove_button"),
                ) {
                    NovayLottieIcon(
                        res = R.raw.lottie_trash2,
                        contentDescription = "Supprimer le téléchargement",
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                        size = 24.dp,
                    )
                }
            }
            if (!info.isCompleted) {
                Spacer(Modifier.height(8.dp))
                val motion = LocalSlateMotion.current
                val animatedProgress by animateFloatAsState(
                    targetValue = (info.percent / 100f).coerceIn(0f, 1f),
                    animationSpec = motion.enterSpec(220),
                    label = "download_row_progress",
                )
                LinearProgressIndicator(
                    progress = { animatedProgress },
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(end = 8.dp)
                        .height(4.dp)
                        .clip(MaterialTheme.shapes.extraSmall),
                    color = if (info.isFailed) {
                        MaterialTheme.colorScheme.error
                    } else {
                        MaterialTheme.colorScheme.primary
                    },
                    trackColor = MaterialTheme.colorScheme.surfaceContainerHighest,
                )
            }
        }
    }
}

@Composable
internal fun DownloadsDashboardCard(
    infos: List<Downloads.DownloadInfo>,
    speeds: Map<String, SpeedMeter.Reading>,
    paused: Boolean,
    wifiOnly: Boolean,
    modifier: Modifier = Modifier,
) {
    val overlays = NovayTheme.overlays
    val motion = LocalSlateMotion.current
    val completedCount = remember(infos) { infos.count { it.isCompleted } }
    val activeCount = remember(infos) { infos.count { it.isActive } }
    val failedCount = remember(infos) { infos.count { it.isFailed } }
    val totalSpeed = remember(speeds) { speeds.values.sumOf { it.bytesPerSecond } }
    val totalStoredBytes = remember(infos) {
        infos.sumOf { info ->
            if (info.isCompleted) info.totalBytes.coerceAtLeast(info.bytesDownloaded)
            else info.bytesDownloaded.coerceAtLeast(0L)
        }
    }
    val averagePercent = remember(infos) {
        if (infos.isEmpty()) 0f
        else (infos.sumOf { if (it.isCompleted) 100.0 else it.percent.toDouble() } / infos.size / 100.0)
            .toFloat()
            .coerceIn(0f, 1f)
    }
    val animatedAverage by animateFloatAsState(
        targetValue = averagePercent,
        animationSpec = motion.enterSpec(240),
        label = "downloads_dashboard_progress",
    )
    val statusLabel = when {
        activeCount > 0 && totalSpeed > 0 -> formatSpeed(totalSpeed)
        activeCount > 0 -> "$activeCount actif${if (activeCount > 1) "s" else ""}"
        paused -> "En pause"
        failedCount > 0 -> "$failedCount en échec"
        wifiOnly && completedCount < infos.size -> "Attente Wi-Fi"
        else -> "Tout est prêt"
    }
    val statusTint = when {
        activeCount > 0 -> MaterialTheme.colorScheme.primary
        failedCount > 0 -> MaterialTheme.colorScheme.error
        completedCount == infos.size && infos.isNotEmpty() -> MaterialTheme.colorScheme.tertiary
        else -> MaterialTheme.colorScheme.onSurfaceVariant
    }

    Column(
        modifier = modifier
            .fillMaxWidth()
            .novayCinemaGlass(
                shape = RoundedCornerShape(18.dp),
                tint = overlays.glassSurface,
                borderColor = overlays.glassBorder,
                showBorder = true,
            )
            .padding(horizontal = 16.dp, vertical = 14.dp)
            .testTag("downloads_dashboard_card"),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Text(
                text = stringResource(R.string.downloads_dashboard_title),
                style = MaterialTheme.typography.titleSmall,
                color = MaterialTheme.colorScheme.onSurface,
                modifier = Modifier.weight(1f),
            )
            Pill(
                text = statusLabel,
                color = statusTint.copy(alpha = 0.16f),
                contentColor = statusTint,
            )
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(16.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            DashboardMetric(
                label = "Hors-ligne",
                value = "$completedCount / ${infos.size}",
                modifier = Modifier.weight(1f),
            )
            DashboardMetric(
                label = "En file",
                value = "$activeCount",
                modifier = Modifier.weight(1f),
            )
            DashboardMetric(
                label = "Volume",
                value = formatStorageSize(totalStoredBytes),
                modifier = Modifier.weight(1f),
            )
        }

        LinearProgressIndicator(
            progress = { animatedAverage },
            modifier = Modifier
                .fillMaxWidth()
                .height(5.dp)
                .clip(RoundedCornerShape(999.dp)),
            color = if (completedCount == infos.size && infos.isNotEmpty()) {
                MaterialTheme.colorScheme.tertiary
            } else {
                MaterialTheme.colorScheme.primary
            },
            trackColor = MaterialTheme.colorScheme.surfaceContainerHighest,
        )
    }
}

@Composable
private fun DashboardMetric(
    label: String,
    value: String,
    modifier: Modifier = Modifier,
) {
    Column(
        modifier = modifier,
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            maxLines = 1,
        )
        Text(
            text = value,
            style = MaterialTheme.typography.titleMedium,
            color = MaterialTheme.colorScheme.onSurface,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

private fun formatStorageSize(bytes: Long): String {
    if (bytes <= 0L) return "0 Mo"
    val mb = bytes / (1024.0 * 1024.0)
    return if (mb >= 1024.0) {
        String.format(Locale.FRENCH, "%.1f Go", mb / 1024.0)
    } else {
        String.format(Locale.FRENCH, "%.0f Mo", mb.coerceAtLeast(1.0))
    }
}

@Composable
internal fun DownloadsWifiOnlyCard(
    wifiOnly: Boolean,
    onToggle: (Boolean) -> Unit,
) {
    Box(
        modifier = Modifier.fillMaxWidth(),
        contentAlignment = Alignment.Center,
    ) {
        Surface(
            shape = MaterialTheme.shapes.medium,
            color = MaterialTheme.colorScheme.surfaceContainerLow,
            modifier = Modifier
                .fillMaxWidth()
                .widthIn(max = 840.dp)
                .padding(horizontal = 16.dp, vertical = 6.dp)
                .clip(MaterialTheme.shapes.medium)
                .toggleable(
                    value = wifiOnly,
                    role = Role.Switch,
                    onValueChange = onToggle,
                )
                .minimumInteractiveComponentSize()
                .testTag("downloads_wifi_switch"),
        ) {
            Row(
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = "Wi-Fi uniquement",
                        style = MaterialTheme.typography.titleSmall,
                    )
                    Text(
                        text = "Met en pause en données mobiles et reprend en Wi-Fi.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                Spacer(Modifier.width(12.dp))
                Switch(
                    checked = wifiOnly,
                    onCheckedChange = null,
                    colors = SwitchDefaults.colors(
                        checkedThumbColor = NovayTheme.overlays.onCtaContainer,
                        checkedTrackColor = NovayTheme.overlays.ctaContainer,
                    ),
                )
            }
        }
    }
}


/**
 * V3.3 — carte de lot : titre (saison ou panneau), comptes par état,
 * progression agrégée honnête (indéterminée si une taille est inconnue)
 * et pause/reprise de tout le lot. Même graphie que les cartes existantes.
 */
@Composable
private fun BatchHeaderCard(
    title: String,
    summary: Downloads.BatchSummary,
    onToggleBatch: (pause: Boolean) -> Unit,
    modifier: Modifier = Modifier,
) {
    val shape = MaterialTheme.shapes.medium
    val batchPaused = summary.paused > 0 && summary.active == 0 && summary.queued == 0
    Surface(
        shape = shape,
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        modifier = modifier.fillMaxWidth(),
    ) {
        Column(modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp)) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    text = title,
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = MaterialTheme.colorScheme.onSurface,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                if (summary.failed > 0) {
                    Pill(
                        text = "${summary.failed} échec${if (summary.failed > 1) "s" else ""}",
                        color = MaterialTheme.colorScheme.errorContainer,
                        contentColor = MaterialTheme.colorScheme.onErrorContainer,
                    )
                }
                Pill(
                    text = "${summary.completed}/${summary.total}",
                    color = MaterialTheme.colorScheme.tertiaryContainer,
                    contentColor = MaterialTheme.colorScheme.onTertiaryContainer,
                )
                if (summary.completed < summary.total) {
                    IconButton(
                        onClick = { onToggleBatch(!batchPaused) },
                        modifier = Modifier
                            .minimumInteractiveComponentSize()
                            .testTag("download_batch_toggle"),
                    ) {
                        Icon(
                            imageVector = if (batchPaused) NovayIcons.Play else NovayIcons.Pause,
                            contentDescription = if (batchPaused) "Reprendre le lot" else "Suspendre le lot",
                            tint = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.size(20.dp),
                        )
                    }
                }
            }
            if (summary.completed < summary.total) {
                Spacer(Modifier.height(8.dp))
                val motion = LocalSlateMotion.current
                val fraction = summary.fraction
                if (fraction != null) {
                    val animated by animateFloatAsState(
                        targetValue = fraction.coerceIn(0f, 1f),
                        animationSpec = motion.enterSpec(220),
                        label = "batch_progress",
                    )
                    LinearProgressIndicator(
                        progress = { animated },
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(4.dp)
                            .clip(MaterialTheme.shapes.extraSmall),
                        color = MaterialTheme.colorScheme.primary,
                        trackColor = MaterialTheme.colorScheme.surfaceContainerHighest,
                    )
                } else {
                    LinearProgressIndicator(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(4.dp)
                            .clip(MaterialTheme.shapes.extraSmall),
                        color = MaterialTheme.colorScheme.primary,
                        trackColor = MaterialTheme.colorScheme.surfaceContainerHighest,
                    )
                }
                Spacer(Modifier.height(6.dp))
                Text(
                    text = buildString {
                        append(
                            when {
                                summary.active > 0 -> "${summary.active} en cours"
                                summary.queued > 0 -> "${summary.queued} en file"
                                summary.paused > 0 -> "suspendu"
                                else -> "en attente"
                            }
                        )
                        if (summary.bytesTotal != null && summary.bytesTotal > 0) {
                            append(" · ${Downloads.formatBytes(summary.bytesDone)} / ${Downloads.formatBytes(summary.bytesTotal)}")
                        } else if (summary.bytesDone > 0) {
                            append(" · ${Downloads.formatBytes(summary.bytesDone)} reçus · taille totale inconnue")
                        }
                    },
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}
