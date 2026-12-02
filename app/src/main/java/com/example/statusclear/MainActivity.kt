package com.example.statusclear

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File

class MainActivity : ComponentActivity() {

    private val vm: StatusViewModel by viewModels()

    private var hd by mutableStateOf(HdUi())
    private var update by mutableStateOf(UpdateUi())
    private var whatsNew by mutableStateOf(false)
    private var partSeconds by mutableStateOf(90)
    private var autoUpdate by mutableStateOf(true)
    private var donateOn by mutableStateOf(false)
    private var nudgeDismissed by mutableStateOf(false)

    private var connectPoll: Job? = null
    private var connectLink: String? = null
    private var downloadedApk: File? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        partSeconds = Prefs.partSeconds(this)
        Transcoder.partSeconds = partSeconds
        autoUpdate = Prefs.autoUpdateCheck(this)
        whatsNew = Updates.showWhatsNew(this)
        donateOn = Donate.url(this) != null
        hd = HdUi(connected = HdPlus.isConnected(this), enabled = HdPlus.isOn(this) || !HdPlus.isConnected(this))

        // Opened from another app's Share menu (e.g. Gallery → Share → StatusClear).
        if (savedInstanceState == null) handleShareIntent(intent)

        lifecycleScope.launch {
            withContext(Dispatchers.IO) { Updates.check(this@MainActivity) }
            update = UpdateUi(Updates.available(this@MainActivity))
            donateOn = Donate.url(this@MainActivity) != null
        }

        setContent {
            val state by vm.state.collectAsStateWithLifecycle()

            val pickVideo = rememberLauncherForActivityResult(ActivityResultContracts.PickVisualMedia()) { uri ->
                uri?.let { vm.pick(it, true) }
            }
            val pickPhoto = rememberLauncherForActivityResult(ActivityResultContracts.PickVisualMedia()) { uri ->
                uri?.let { vm.pick(it, false) }
            }
            // For files the photo picker hides (Downloads, other folders).
            val browse = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
                uri?.let { vm.pick(it, null) }
            }

            val actions = UiActions(
                version = remember { Updates.version(this) },
                checkUpdates = { checkUpdatesNow() },
                pickVideo = { pickVideo.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.VideoOnly)) },
                pickPhoto = { pickPhoto.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)) },
                browseFiles = { browse.launch(arrayOf("video/*", "image/*")) },
                shareAll = { Sharing.shareClips(this, it) },
                shareClip = { Sharing.shareClips(this, listOf(it)) },
                playClip = { playClip(this, it) },
                update = update,
                updateNow = ::updateNow,
                updateLater = { update.release?.let { Updates.dismiss(this, it) }; update = UpdateUi() },
                whatsNew = whatsNew,
                closeWhatsNew = { whatsNew = false },
                hd = hd,
                connectHd = ::connectHd,
                openHdWhatsApp = { connectLink?.let(::openWhatsAppLink) },
                cancelHd = { connectPoll?.cancel(); hd = hd.copy(code = null, busy = false) },
                setHdEnabled = { on -> HdPlus.setEnabled(this, on); hd = hd.copy(enabled = on); vm.refreshReady() },
                disconnectHd = ::disconnectHd,
                openChat = { d -> HdPlus.openChat(this, d) },
                partSeconds = partSeconds,
                setPartSeconds = { s -> Prefs.setPartSeconds(this, s); partSeconds = s; vm.refreshReady() },
                autoUpdate = autoUpdate,
                setAutoUpdate = { on -> Prefs.setAutoUpdateCheck(this, on); autoUpdate = on },
                donateOn = donateOn,
                openDonate = { Donate.open(this); nudgeDismissed = true },
                // Re-checked whenever the screen changes (the count goes up when a Status is ready).
                donateNudge = !nudgeDismissed && remember(state.screen) { Donate.shouldNudge(this) },
                dismissDonateNudge = { Donate.setNudged(this); nudgeDismissed = true }
            )
            StatusClearTheme { StatusClearApp(state, vm, actions) }
        }
    }

    override fun onResume() {
        super.onResume()
        // Back from Android's "install unknown apps" setting.
        downloadedApk?.let {
            if ((Build.VERSION.SDK_INT < 26 || packageManager.canRequestPackageInstalls()) && Updates.install(this, it)) downloadedApk = null
        }
        // Back from WhatsApp after sending the connect message.
        if (hd.code != null) pollConnect()
        if (hd.connected) refreshHd()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleShareIntent(intent)
    }

    // ---------------------------------------------------------------- HD+

    private fun connectHd() {
        HdPlus.setConsented(this)
        hd = hd.copy(busy = true, error = null)
        lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) { runCatching { HdPlus.requestCode(this@MainActivity) } }
            result.onSuccess { c ->
                val link = c.waLink
                if (link == null) {
                    hd = hd.copy(busy = false, error = "HD+ isn't available right now. Try again later.")
                    return@onSuccess
                }
                connectLink = link
                hd = hd.copy(busy = false, code = c.code)
                openWhatsAppLink(link)
                pollConnect()
            }.onFailure { e ->
                hd = hd.copy(busy = false, error = friendlyError(e, "Couldn't reach StatusClear HD+."))
            }
        }
    }

    /** Checks every few seconds (for up to 15 minutes) whether the connect message arrived. */
    private fun pollConnect() {
        if (connectPoll?.isActive == true) return
        connectPoll = lifecycleScope.launch {
            val until = System.currentTimeMillis() + 15 * 60_000
            while (System.currentTimeMillis() < until && hd.code != null) {
                val me = withContext(Dispatchers.IO) { runCatching { HdPlus.me(this@MainActivity) }.getOrNull() }
                if (me?.linked == true) {
                    HdPlus.setEnabled(this@MainActivity, true)
                    hd = HdUi(connected = true, enabled = true, clipsToday = me.clipsToday, clipsPerDay = me.clipsPerDay)
                    vm.refreshReady()
                    Toast.makeText(this@MainActivity, "HD+ is on. Your next videos go out in full HD.", Toast.LENGTH_LONG).show()
                    return@launch
                }
                delay(3000)
            }
        }
    }

    private fun refreshHd() {
        lifecycleScope.launch {
            val me = withContext(Dispatchers.IO) { runCatching { HdPlus.me(this@MainActivity) } }
            me.onSuccess {
                hd = if (it.linked) hd.copy(connected = true, clipsToday = it.clipsToday, clipsPerDay = it.clipsPerDay, error = null)
                else HdUi(error = "WhatsApp was disconnected. Connect again to use HD+.")
                vm.refreshReady()
            }.onFailure { e ->
                // Unknown device (server reset) → show "connect" again; network errors stay quiet.
                if (e is HdPlus.HdError && e.httpCode == 401) {
                    HdPlus.disconnect(this@MainActivity)
                    hd = HdUi(error = "Please connect WhatsApp again.")
                    vm.refreshReady()
                }
            }
        }
    }

    private fun disconnectHd() {
        lifecycleScope.launch {
            withContext(Dispatchers.IO) { HdPlus.disconnect(this@MainActivity) }
            hd = HdUi()
            vm.refreshReady()
        }
    }

    private fun openWhatsAppLink(link: String) {
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(link))
        listOf("com.whatsapp", "com.whatsapp.w4b").firstOrNull { Sharing.isInstalled(this, it) }?.let { intent.setPackage(it) }
        runCatching { startActivity(intent) }.onFailure {
            runCatching { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(link))) }
        }
    }

    // ---------------------------------------------------------------- updates

    private fun checkUpdatesNow() {
        lifecycleScope.launch {
            withContext(Dispatchers.IO) { Updates.check(this@MainActivity, force = true) }
            val r = Updates.available(this@MainActivity)
            donateOn = Donate.url(this@MainActivity) != null
            if (r != null) update = UpdateUi(r)
            else Toast.makeText(this@MainActivity, "You have the latest version (${Updates.version(this@MainActivity)}).", Toast.LENGTH_SHORT).show()
        }
    }

    private fun updateNow() {
        val r = update.release ?: return
        if (r.apkUrl == null) { Updates.openSite(this); return }
        update = update.copy(downloading = 0f, error = null)
        lifecycleScope.launch {
            val apk = withContext(Dispatchers.IO) {
                runCatching { Updates.download(this@MainActivity, r) { p -> update = update.copy(downloading = p) } }
            }
            apk.onSuccess {
                update = update.copy(downloading = null)
                // If Android first needs "allow installs", onResume finishes the job.
                downloadedApk = if (Updates.install(this@MainActivity, it)) null else it
            }.onFailure { e ->
                update = update.copy(downloading = null, error = e.message ?: "Download failed. Try again.")
            }
        }
    }

    // ---------------------------------------------------------------- misc

    private fun handleShareIntent(intent: Intent?) {
        if (intent?.action != Intent.ACTION_SEND) return
        val uri: Uri? = if (Build.VERSION.SDK_INT >= 33) {
            intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
        } else {
            @Suppress("DEPRECATION") intent.getParcelableExtra(Intent.EXTRA_STREAM)
        }
        if (uri == null) return
        val type = intent.type.orEmpty()
        vm.pick(uri, when {
            type.startsWith("video/") -> true
            type.startsWith("image/") -> false
            else -> null
        })
    }

    private fun playClip(context: Context, clip: Clip) {
        val uri = Sharing.shareUri(context, clip) ?: return
        val intent = Intent(Intent.ACTION_VIEW)
            .setDataAndType(uri, "video/mp4")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        try {
            context.startActivity(intent)
        } catch (_: Exception) {
            Toast.makeText(context, "No video player found. The clip is in Gallery › Movies › ${Transcoder.SAVE_FOLDER}.", Toast.LENGTH_LONG).show()
        }
    }
}
