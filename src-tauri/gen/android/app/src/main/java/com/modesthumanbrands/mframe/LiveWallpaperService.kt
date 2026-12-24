package com.modesthumanbrands.mframe

import android.app.WallpaperColors
import android.app.WallpaperManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.graphics.Bitmap
import android.media.MediaPlayer
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.service.wallpaper.WallpaperService
import android.util.Log
import android.view.SurfaceHolder
import androidx.core.content.ContextCompat

private const val TAG = "MFrameLive"
private const val MAX_RETRIES = 5
/** Answer of an engine that only runs in Android's confirmation screen. */
private const val PREVIEW = 1 shl 8
private const val RETRY_MS = 1000L

private val IMAGES = setOf("png", "jpg", "jpeg", "webp")

/**
 * Shows what was chosen in [LiveWallpaper]: an image, or a video that loops muted and only while
 * the wallpaper is visible.
 */
class LiveWallpaperService : WallpaperService() {
  override fun onCreateEngine(): Engine = VideoEngine()

  private inner class VideoEngine : Engine() {
    private val handler = Handler(Looper.getMainLooper())
    private val reopen = Runnable { open() }
    private var player: MediaPlayer? = null
    private var prepared = false
    private var failures = 0
    private var stillShown = false
    private var stillColors: WallpaperColors? = null

    private val changed = object : BroadcastReceiver() {
      override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == LiveWallpaper.whereAction(context)) {
          resultCode = resultCode or screens()
          return
        }
        failures = 0
        open()
      }
    }

    private fun screens(): Int = when {
      isPreview -> PREVIEW
      Build.VERSION.SDK_INT >= 34 -> wallpaperFlags
      else -> WallpaperManager.FLAG_SYSTEM
    }

    override fun onCreate(surfaceHolder: SurfaceHolder) {
      super.onCreate(surfaceHolder)
      ContextCompat.registerReceiver(
        this@LiveWallpaperService,
        changed,
        IntentFilter(LiveWallpaper.changedAction(this@LiveWallpaperService)).apply {
          addAction(LiveWallpaper.whereAction(this@LiveWallpaperService))
        },
        ContextCompat.RECEIVER_NOT_EXPORTED,
      )
    }

    override fun onSurfaceCreated(holder: SurfaceHolder) {
      super.onSurfaceCreated(holder)
      open()
    }

    override fun onSurfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) {
      super.onSurfaceChanged(holder, format, width, height)
      if (stillShown) open() else fill()
    }

    override fun onVisibilityChanged(visible: Boolean) {
      super.onVisibilityChanged(visible)
      if (visible) {
        if (!isPreview) coverLock()
        if (player == null && !stillShown) {
          failures = 0
          open()
        } else if (prepared) {
          player?.start()
        }
      } else if (prepared) {
        player?.pause()
      }
    }

    override fun onSurfaceDestroyed(holder: SurfaceHolder) {
      close()
      super.onSurfaceDestroyed(holder)
    }

    override fun onDestroy() {
      close()
      unregisterReceiver(changed)
      super.onDestroy()
    }

    private fun coverLock() {
      try {
        LiveWallpaper.coverLockIfAsked(this@LiveWallpaperService)
      } catch (err: Exception) {
        Log.w(TAG, "Could not show the video on the lock screen", err)
      }
    }

    /** Crops the video to the screen's shape instead of stretching it. */
    private fun fill() {
      if (prepared) player?.setVideoScalingMode(MediaPlayer.VIDEO_SCALING_MODE_SCALE_TO_FIT_WITH_CROPPING)
    }

    /** Lets the launcher pick readable text colours, as it does for any still image. */
    override fun onComputeColors(): WallpaperColors? = stillColors

    private fun setColors(image: Bitmap?) {
      if (Build.VERSION.SDK_INT < 27) return
      stillColors = image?.let { WallpaperColors.fromBitmap(it) }
      notifyColorsChanged()
    }

    private fun showStill(path: String) {
      try {
        val size = surfaceHolder.surfaceFrame
        val image = checkNotNull(StillPainter.decode(path, size.width(), size.height())) {
          "Could not read the image"
        }
        StillPainter.draw(surfaceHolder.surface, image, size.width(), size.height())
        stillShown = true
        setColors(image)
        image.recycle()
      } catch (err: Exception) {
        retry("Could not show the image: $err")
      }
    }

    private fun open() {
      close()
      val surface = surfaceHolder.surface
      if (!surface.isValid) return
      val video = LiveWallpaper.current(this@LiveWallpaperService) ?: return
      if (video.extension.lowercase() in IMAGES) return showStill(video.path)
      if (stillColors != null) setColors(null)
      val next = MediaPlayer()
      player = next
      try {
        // Not setDisplay(): it tries to keep the screen on, which a wallpaper may not do.
        next.setSurface(surface)
        next.setDataSource(video.path)
        next.isLooping = true
        next.setVolume(0f, 0f)
        next.setOnPreparedListener {
          if (player === it) {
            prepared = true
            fill()
            if (isVisible) it.start()
          }
        }
        next.setOnErrorListener { it, what, extra ->
          if (player === it) retry("Player error $what/$extra")
          true
        }
        next.prepareAsync()
      } catch (err: Exception) {
        retry("Could not open the video: $err")
      }
    }

    /** The system can take the video decoder away, for example for the camera. */
    private fun retry(reason: String) {
      Log.w(TAG, reason)
      close()
      failures += 1
      if (failures <= MAX_RETRIES) handler.postDelayed(reopen, RETRY_MS * failures)
    }

    private fun close() {
      handler.removeCallbacks(reopen)
      prepared = false
      stillShown = false
      player?.release()
      player = null
    }
  }
}
