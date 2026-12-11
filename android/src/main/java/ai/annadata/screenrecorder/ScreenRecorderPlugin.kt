package ai.annadata.screenrecorder

import android.Manifest
import android.app.Activity
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.IBinder
import android.util.DisplayMetrics
import android.util.Log
import androidx.activity.result.ActivityResult
import androidx.core.content.ContextCompat
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.PermissionState
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import java.io.File

@CapacitorPlugin(
    name = "ScreenRecorder",
    permissions = [
        Permission(strings = [Manifest.permission.RECORD_AUDIO], alias = "microphone"),
        Permission(strings = [Manifest.permission.POST_NOTIFICATIONS], alias = "notifications")
    ]
)
class ScreenRecorderPlugin : Plugin() {

    companion object {
        private const val TAG = "ScreenRecorderPlugin"
        private const val PLATFORM = "android"
    }

    private var recorderService: ScreenRecorderService? = null
    private var isServiceBound = false
    private var pendingStartCall: PluginCall? = null
    private var pendingConfig: AndroidRecordingConfig? = null

    private val serviceConnection = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName?, service: IBinder?) {
            try {
                val binder = service as? ScreenRecorderService.LocalBinder
                recorderService = binder?.getService()
                isServiceBound = recorderService != null
                recorderService?.onProjectionStopped = {
                    try {
                        val event = JSObject().apply {
                            put("reason", "user_stopped_sharing")
                            put("platform", PLATFORM)
                        }
                        notifyListeners("trackEnded", event)
                        emitStateChange("idle", 0L)
                    } catch (e: Exception) {
                        Log.e(TAG, "Failed handling projection stopped callback", e)
                    }
                }
            } catch (e: Exception) {
                Log.e(TAG, "onServiceConnected failed", e)
            }
        }

        override fun onServiceDisconnected(name: ComponentName?) {
            try {
                recorderService = null
                isServiceBound = false
            } catch (e: Exception) {
                Log.e(TAG, "onServiceDisconnected failed", e)
            }
        }
    }

    override fun load() {
        try {
            super.load()
            bindRecorderService()
        } catch (e: Exception) {
            Log.e(TAG, "Plugin load failed", e)
        }
    }

    override fun handleOnDestroy() {
        try {
            if (isServiceBound) {
                context.unbindService(serviceConnection)
                isServiceBound = false
            }
            recorderService = null
        } catch (e: Exception) {
            Log.e(TAG, "handleOnDestroy cleanup failed", e)
        } finally {
            super.handleOnDestroy()
        }
    }

    private fun bindRecorderService() {
        try {
            val intent = Intent(context, ScreenRecorderService::class.java)
            context.bindService(intent, serviceConnection, Context.BIND_AUTO_CREATE)
        } catch (e: Exception) {
            Log.e(TAG, "Failed to bind ScreenRecorderService", e)
        }
    }

    private fun emitStateChange(state: String, durationMs: Long) {
        try {
            val payload = JSObject().apply {
                put("state", state)
                put("platform", PLATFORM)
                put("durationMs", durationMs)
            }
            notifyListeners("stateChange", payload)
        } catch (e: Exception) {
            Log.w(TAG, "emitStateChange failed", e)
        }
    }

    private fun emitError(code: String, message: String) {
        try {
            val payload = JSObject().apply {
                put("code", code)
                put("message", message)
                put("platform", PLATFORM)
            }
            notifyListeners("error", payload)
        } catch (e: Exception) {
            Log.w(TAG, "emitError failed", e)
        }
    }

    private fun resolveTargetDimensions(quality: String): Triple<Int, Int, Int> {
        return try {
            val metrics = DisplayMetrics()
            @Suppress("DEPRECATION")
            activity.windowManager.defaultDisplay.getRealMetrics(metrics)
            val screenW = metrics.widthPixels.coerceAtLeast(360)
            val screenH = metrics.heightPixels.coerceAtLeast(360)
            val density = metrics.densityDpi.coerceAtLeast(160)

            val maxLongEdge = when (quality) {
                "480p" -> 854
                "1080p" -> 1920
                "source" -> maxOf(screenW, screenH)
                else -> 1280
            }
            val currentLong = maxOf(screenW, screenH)
            val scale = if (currentLong > maxLongEdge) {
                maxLongEdge.toFloat() / currentLong.toFloat()
            } else {
                1.0f
            }

            // H.264 requires even dimensions.
            val targetW = ((screenW * scale).toInt() / 2) * 2
            val targetH = ((screenH * scale).toInt() / 2) * 2
            Triple(targetW.coerceAtLeast(320), targetH.coerceAtLeast(320), density)
        } catch (e: Exception) {
            Log.w(TAG, "Falling back to 720x1280 metrics", e)
            Triple(720, 1280, 320)
        }
    }

    @PluginMethod
    fun isSupported(call: PluginCall) {
        try {
            val result = JSObject().apply {
                put("supported", Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP)
                put("platform", PLATFORM)
                put("supportsMultiScreenSelection", Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
                put("supportsSystemAudio", Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q)
                put("supportsMicrophone", true)
                put("supportsPauseResume", Build.VERSION.SDK_INT >= Build.VERSION_CODES.N)
            }
            call.resolve(result)
        } catch (e: Exception) {
            Log.e(TAG, "isSupported failed", e)
            call.reject("Failed to check support: ${e.message}", "INTERNAL_ERROR", e)
        }
    }

    @PluginMethod
    override fun checkPermissions(call: PluginCall) {
        try {
            val micGranted = ContextCompat.checkSelfPermission(
                context,
                Manifest.permission.RECORD_AUDIO
            ) == PackageManager.PERMISSION_GRANTED

            val result = JSObject().apply {
                put("screen", "prompt")
                put("microphone", if (micGranted) "granted" else "prompt")
            }
            call.resolve(result)
        } catch (e: Exception) {
            Log.e(TAG, "checkPermissions failed", e)
            call.reject("Failed to check permissions: ${e.message}", "PERMISSION_DENIED", e)
        }
    }

    @PluginMethod
    override fun requestPermissions(call: PluginCall) {
        try {
            val needMic = call.getBoolean("mic", false) ?: false
            if (needMic && getPermissionState("microphone") != PermissionState.GRANTED) {
                requestPermissionForAlias("microphone", call, "micPermissionCallback")
                return
            }
            checkPermissions(call)
        } catch (e: Exception) {
            Log.e(TAG, "requestPermissions failed", e)
            call.reject("Failed to request permissions: ${e.message}", "PERMISSION_DENIED", e)
        }
    }

    @PermissionCallback
    private fun micPermissionCallback(call: PluginCall) {
        try {
            checkPermissions(call)
        } catch (e: Exception) {
            Log.e(TAG, "micPermissionCallback failed", e)
            call.reject("Microphone permission callback failed: ${e.message}", "PERMISSION_DENIED", e)
        }
    }

    @PluginMethod
    fun listSources(call: PluginCall) {
        try {
            // Android MediaProjection displays the native system consent/target dialog.
            val result = JSObject().apply {
                put("sources", JSArray())
                put("usesNativePicker", true)
            }
            call.resolve(result)
        } catch (e: Exception) {
            Log.e(TAG, "listSources failed", e)
            call.reject("Failed to list sources: ${e.message}", "INTERNAL_ERROR", e)
        }
    }

    @PluginMethod
    fun start(call: PluginCall) {
        try {
            val svc = recorderService
            if (svc != null && svc.getCurrentState() != "idle") {
                call.reject("Recording is already in progress", "ALREADY_RECORDING")
                return
            }

            val quality = call.getString("quality") ?: "720p"
            val frameRate = (call.getInt("frameRate") ?: 30).coerceIn(1, 60)
            val bitrate = (call.getInt("videoBitsPerSecond") ?: when (quality) {
                "480p" -> 1_200_000
                "1080p" -> 5_000_000
                "source" -> 6_000_000
                else -> 2_500_000
            }).coerceAtLeast(500_000)
            val recordMic = call.getBoolean("mic", false) ?: false

            if (recordMic && getPermissionState("microphone") != PermissionState.GRANTED) {
                call.reject(
                    "Microphone permission not granted. Call requestPermissions({ mic: true }) first.",
                    "PERMISSION_DENIED"
                )
                return
            }

            val (width, height, density) = resolveTargetDimensions(quality)
            val baseName = (call.getString("fileName") ?: "screen_${System.currentTimeMillis()}")
                .replace(Regex("[^a-zA-Z0-9._-]"), "_")
            val outDir = File(context.cacheDir, "screen_recordings").apply { mkdirs() }
            val outFile = File(outDir, "$baseName.mp4")

            pendingConfig = AndroidRecordingConfig(
                width = width,
                height = height,
                densityDpi = density,
                frameRate = frameRate,
                videoBitsPerSecond = bitrate,
                recordMic = recordMic,
                outputFile = outFile
            )
            pendingStartCall = call

            val projectionManager =
                context.getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
            val captureIntent = projectionManager.createScreenCaptureIntent()
            emitStateChange("starting", 0L)
            startActivityForResult(call, captureIntent, "handleMediaProjectionResult")
        } catch (e: Exception) {
            Log.e(TAG, "start failed", e)
            pendingStartCall = null
            pendingConfig = null
            emitStateChange("idle", 0L)
            emitError("CAPTURE_FAILED", e.message ?: "Failed to initiate screen capture")
            call.reject("Failed to start screen recording: ${e.message}", "CAPTURE_FAILED", e)
        }
    }

    @ActivityCallback
    private fun handleMediaProjectionResult(call: PluginCall, result: ActivityResult) {
        try {
            val config = pendingConfig
            pendingConfig = null
            pendingStartCall = null

            if (result.resultCode != Activity.RESULT_OK || result.data == null || config == null) {
                emitStateChange("idle", 0L)
                emitError("USER_CANCELLED", "Screen capture consent was denied or cancelled")
                call.reject("User cancelled screen recording permission", "USER_CANCELLED")
                return
            }

            val serviceIntent = Intent(context, ScreenRecorderService::class.java)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(serviceIntent)
            } else {
                context.startService(serviceIntent)
            }

            val svc = recorderService
                ?: throw IllegalStateException("ScreenRecorderService is not bound")

            val startedAt = svc.startRecording(result.resultCode, result.data!!, config)
            emitStateChange("recording", 0L)

            val response = JSObject().apply {
                put("state", "recording")
                put("startedAt", startedAt)
                put("mimeType", "video/mp4")
                put("platform", PLATFORM)
            }
            call.resolve(response)
        } catch (e: Exception) {
            Log.e(TAG, "handleMediaProjectionResult failed", e)
            emitStateChange("idle", 0L)
            emitError("CAPTURE_FAILED", e.message ?: "Screen capture startup failed")
            call.reject("Failed to start MediaProjection recording: ${e.message}", "CAPTURE_FAILED", e)
        }
    }

    @PluginMethod
    fun pause(call: PluginCall) {
        try {
            val svc = recorderService
                ?: throw IllegalStateException("ScreenRecorderService is unavailable")
            val durationMs = svc.pauseRecording()
            emitStateChange("paused", durationMs)
            val response = JSObject().apply {
                put("state", "paused")
                put("durationMs", durationMs)
                put("platform", PLATFORM)
            }
            call.resolve(response)
        } catch (e: Exception) {
            Log.e(TAG, "pause failed", e)
            emitError("CAPTURE_FAILED", e.message ?: "Pause failed")
            call.reject("Failed to pause recording: ${e.message}", "CAPTURE_FAILED", e)
        }
    }

    @PluginMethod
    fun resume(call: PluginCall) {
        try {
            val svc = recorderService
                ?: throw IllegalStateException("ScreenRecorderService is unavailable")
            val durationMs = svc.resumeRecording()
            emitStateChange("recording", durationMs)
            val response = JSObject().apply {
                put("state", "recording")
                put("durationMs", durationMs)
                put("platform", PLATFORM)
            }
            call.resolve(response)
        } catch (e: Exception) {
            Log.e(TAG, "resume failed", e)
            emitError("CAPTURE_FAILED", e.message ?: "Resume failed")
            call.reject("Failed to resume recording: ${e.message}", "CAPTURE_FAILED", e)
        }
    }

    @PluginMethod
    fun stop(call: PluginCall) {
        try {
            val svc = recorderService
                ?: throw IllegalStateException("ScreenRecorderService is unavailable")
            if (svc.getCurrentState() == "idle") {
                call.reject("No active screen recording to stop", "NOT_RECORDING")
                return
            }

            emitStateChange("stopping", svc.currentDurationMs())
            val recorded = svc.stopRecording()
            emitStateChange("idle", recorded.durationMs)

            val response = JSObject().apply {
                put("filePath", recorded.filePath)
                put("mimeType", recorded.mimeType)
                put("durationMs", recorded.durationMs)
                put("sizeBytes", recorded.sizeBytes)
                put("width", recorded.width)
                put("height", recorded.height)
                put("platform", PLATFORM)
            }
            call.resolve(response)
        } catch (e: Exception) {
            Log.e(TAG, "stop failed", e)
            emitStateChange("idle", 0L)
            emitError("ENCODING_FAILED", e.message ?: "Stop failed")
            call.reject("Failed to stop recording: ${e.message}", "ENCODING_FAILED", e)
        }
    }

    @PluginMethod
    fun cancel(call: PluginCall) {
        try {
            val cancelled = recorderService?.cancelRecording() ?: false
            emitStateChange("idle", 0L)
            val response = JSObject().apply {
                put("cancelled", cancelled)
            }
            call.resolve(response)
        } catch (e: Exception) {
            Log.e(TAG, "cancel failed", e)
            call.reject("Failed to cancel recording: ${e.message}", "INTERNAL_ERROR", e)
        }
    }

    @PluginMethod
    fun getStatus(call: PluginCall) {
        try {
            val svc = recorderService
            val response = JSObject().apply {
                put("state", svc?.getCurrentState() ?: "idle")
                put("durationMs", svc?.currentDurationMs() ?: 0L)
                put("platform", PLATFORM)
            }
            call.resolve(response)
        } catch (e: Exception) {
            Log.e(TAG, "getStatus failed", e)
            call.reject("Failed to get status: ${e.message}", "INTERNAL_ERROR", e)
        }
    }
}
