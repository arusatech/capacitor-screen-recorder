package ai.annadata.screenrecorder

import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.MediaRecorder
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Binder
import android.os.Build
import android.os.IBinder
import android.util.Log
import androidx.core.app.NotificationCompat
import java.io.File

data class AndroidRecordingConfig(
    val width: Int,
    val height: Int,
    val densityDpi: Int,
    val frameRate: Int,
    val videoBitsPerSecond: Int,
    val recordMic: Boolean,
    val outputFile: File
)

data class AndroidRecordingResult(
    val filePath: String,
    val mimeType: String,
    val durationMs: Long,
    val sizeBytes: Long,
    val width: Int,
    val height: Int
)

/**
 * Foreground service owning MediaProjection, VirtualDisplay, and MediaRecorder.
 * Required on Android 10+ (and strictly enforced on Android 14+) for screen capture.
 */
class ScreenRecorderService : Service() {

    companion object {
        private const val TAG = "ScreenRecorderService"
        private const val CHANNEL_ID = "annadata_screen_recorder_channel"
        private const val NOTIFICATION_ID = 44019
    }

    inner class LocalBinder : Binder() {
        fun getService(): ScreenRecorderService = this@ScreenRecorderService
    }

    private val binder = LocalBinder()
    private var mediaProjection: MediaProjection? = null
    private var virtualDisplay: VirtualDisplay? = null
    private var mediaRecorder: MediaRecorder? = null
    private var activeConfig: AndroidRecordingConfig? = null
    private var startedAtMs: Long = 0L
    private var pausedAtMs: Long? = null
    private var accumulatedPausedMs: Long = 0L
    private var isRecordingActive: Boolean = false
    private var isPausedState: Boolean = false
    var onProjectionStopped: (() -> Unit)? = null

    override fun onBind(intent: Intent?): IBinder {
        return try {
            binder
        } catch (e: Exception) {
            Log.e(TAG, "onBind failed", e)
            binder
        }
    }

    override fun onDestroy() {
        try {
            releaseResources(deleteFile = false)
        } catch (e: Exception) {
            Log.e(TAG, "onDestroy cleanup failed", e)
        } finally {
            super.onDestroy()
        }
    }

    private fun ensureNotificationChannel() {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
                if (manager.getNotificationChannel(CHANNEL_ID) == null) {
                    val channel = NotificationChannel(
                        CHANNEL_ID,
                        "Screen Recording",
                        NotificationManager.IMPORTANCE_LOW
                    ).apply {
                        description = "Active screen recording notification"
                    }
                    manager.createNotificationChannel(channel)
                }
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to create notification channel", e)
            throw e
        }
    }

    private fun buildNotification(): Notification {
        return try {
            ensureNotificationChannel()
            NotificationCompat.Builder(this, CHANNEL_ID)
                .setContentTitle("Screen recording active")
                .setContentText("Recording screen content")
                .setSmallIcon(android.R.drawable.presence_video_online)
                .setOngoing(true)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .build()
        } catch (e: Exception) {
            Log.e(TAG, "Failed to build foreground notification", e)
            throw e
        }
    }

    private fun enterForeground() {
        try {
            val notification = buildNotification()
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(
                    NOTIFICATION_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
                )
            } else {
                startForeground(NOTIFICATION_ID, notification)
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to enter foreground state", e)
            throw e
        }
    }

    fun startRecording(resultCode: Int, data: Intent, config: AndroidRecordingConfig): Long {
        return try {
            if (isRecordingActive) {
                throw IllegalStateException("Screen recording is already active")
            }
            if (resultCode != Activity.RESULT_OK) {
                throw SecurityException("MediaProjection consent was not granted")
            }

            enterForeground()

            val projectionManager =
                getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
            val projection = projectionManager.getMediaProjection(resultCode, data)
                ?: throw IllegalStateException("Unable to obtain MediaProjection instance")

            projection.registerCallback(object : MediaProjection.Callback() {
                override fun onStop() {
                    try {
                        if (isRecordingActive) {
                            onProjectionStopped?.invoke()
                        }
                    } catch (e: Exception) {
                        Log.e(TAG, "Error handling MediaProjection onStop callback", e)
                    }
                }
            }, null)

            val recorder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                MediaRecorder(this)
            } else {
                @Suppress("DEPRECATION")
                MediaRecorder()
            }

            if (config.recordMic) {
                recorder.setAudioSource(MediaRecorder.AudioSource.MIC)
            }
            recorder.setVideoSource(MediaRecorder.VideoSource.SURFACE)
            recorder.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
            recorder.setOutputFile(config.outputFile.absolutePath)
            recorder.setVideoSize(config.width, config.height)
            recorder.setVideoEncoder(MediaRecorder.VideoEncoder.H264)
            if (config.recordMic) {
                recorder.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
                recorder.setAudioEncodingBitRate(128_000)
                recorder.setAudioSamplingRate(44_100)
            }
            recorder.setVideoEncodingBitRate(config.videoBitsPerSecond)
            recorder.setVideoFrameRate(config.frameRate)
            recorder.prepare()

            val display = projection.createVirtualDisplay(
                "AnnadataScreenRecorder",
                config.width,
                config.height,
                config.densityDpi,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                recorder.surface,
                null,
                null
            )

            recorder.start()

            mediaProjection = projection
            mediaRecorder = recorder
            virtualDisplay = display
            activeConfig = config
            startedAtMs = System.currentTimeMillis()
            pausedAtMs = null
            accumulatedPausedMs = 0L
            isRecordingActive = true
            isPausedState = false

            startedAtMs
        } catch (e: Exception) {
            Log.e(TAG, "startRecording failed", e)
            releaseResources(deleteFile = true)
            throw e
        }
    }

    fun pauseRecording(): Long {
        return try {
            val recorder = mediaRecorder
                ?: throw IllegalStateException("No active MediaRecorder")
            if (!isRecordingActive || isPausedState) {
                throw IllegalStateException("Cannot pause when not actively recording")
            }
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) {
                throw UnsupportedOperationException("Pause requires Android 7.0 (API 24) or higher")
            }
            recorder.pause()
            pausedAtMs = System.currentTimeMillis()
            isPausedState = true
            currentDurationMs()
        } catch (e: Exception) {
            Log.e(TAG, "pauseRecording failed", e)
            throw e
        }
    }

    fun resumeRecording(): Long {
        return try {
            val recorder = mediaRecorder
                ?: throw IllegalStateException("No active MediaRecorder")
            if (!isRecordingActive || !isPausedState) {
                throw IllegalStateException("Cannot resume when not paused")
            }
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) {
                throw UnsupportedOperationException("Resume requires Android 7.0 (API 24) or higher")
            }
            pausedAtMs?.let { pausedAt ->
                accumulatedPausedMs += (System.currentTimeMillis() - pausedAt).coerceAtLeast(0L)
            }
            pausedAtMs = null
            recorder.resume()
            isPausedState = false
            currentDurationMs()
        } catch (e: Exception) {
            Log.e(TAG, "resumeRecording failed", e)
            throw e
        }
    }

    fun stopRecording(): AndroidRecordingResult {
        return try {
            val cfg = activeConfig
                ?: throw IllegalStateException("No active recording configuration")
            val durationMs = currentDurationMs()

            try {
                mediaRecorder?.stop()
            } catch (stopErr: Exception) {
                Log.w(TAG, "MediaRecorder.stop() threw an exception", stopErr)
                throw stopErr
            } finally {
                releaseResources(deleteFile = false)
            }

            val file = cfg.outputFile
            if (!file.exists() || file.length() <= 0L) {
                throw IllegalStateException("Recorded video file is missing or empty")
            }

            AndroidRecordingResult(
                filePath = file.absolutePath,
                mimeType = "video/mp4",
                durationMs = durationMs,
                sizeBytes = file.length(),
                width = cfg.width,
                height = cfg.height
            )
        } catch (e: Exception) {
            Log.e(TAG, "stopRecording failed", e)
            releaseResources(deleteFile = false)
            throw e
        }
    }

    fun cancelRecording(): Boolean {
        return try {
            val wasActive = isRecordingActive
            try {
                mediaRecorder?.stop()
            } catch (_: Exception) {
                // Ignore stop failures when cancelling.
            }
            releaseResources(deleteFile = true)
            wasActive
        } catch (e: Exception) {
            Log.e(TAG, "cancelRecording failed", e)
            releaseResources(deleteFile = true)
            false
        }
    }

    fun currentDurationMs(): Long {
        return try {
            if (!isRecordingActive || startedAtMs <= 0L) return 0L
            val now = pausedAtMs ?: System.currentTimeMillis()
            (now - startedAtMs - accumulatedPausedMs).coerceAtLeast(0L)
        } catch (_: Exception) {
            0L
        }
    }

    fun getCurrentState(): String {
        return try {
            when {
                !isRecordingActive -> "idle"
                isPausedState -> "paused"
                else -> "recording"
            }
        } catch (_: Exception) {
            "idle"
        }
    }

    private fun releaseResources(deleteFile: Boolean) {
        try {
            try {
                virtualDisplay?.release()
            } catch (e: Exception) {
                Log.w(TAG, "virtualDisplay release warning", e)
            }
            virtualDisplay = null

            try {
                mediaRecorder?.reset()
                mediaRecorder?.release()
            } catch (e: Exception) {
                Log.w(TAG, "mediaRecorder release warning", e)
            }
            mediaRecorder = null

            try {
                mediaProjection?.stop()
            } catch (e: Exception) {
                Log.w(TAG, "mediaProjection stop warning", e)
            }
            mediaProjection = null

            if (deleteFile) {
                try {
                    activeConfig?.outputFile?.delete()
                } catch (e: Exception) {
                    Log.w(TAG, "outputFile delete warning", e)
                }
            }

            activeConfig = null
            isRecordingActive = false
            isPausedState = false
            pausedAtMs = null
            accumulatedPausedMs = 0L
            startedAtMs = 0L

            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                    stopForeground(STOP_FOREGROUND_REMOVE)
                } else {
                    @Suppress("DEPRECATION")
                    stopForeground(true)
                }
            } catch (e: Exception) {
                Log.w(TAG, "stopForeground warning", e)
            }
        } catch (e: Exception) {
            Log.e(TAG, "releaseResources failed", e)
        }
    }
}
