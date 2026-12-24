package com.modesthumanbrands.mframe

import android.app.Activity
import android.app.WallpaperManager
import android.content.BroadcastReceiver
import android.content.ActivityNotFoundException
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import androidx.annotation.Keep
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Hands a video or image from the app to [LiveWallpaperService]. The service runs in its own
 * process, so the two only share files: `current` names the one to show, `cover-lock` asks for the
 * lock screen too.
 *
 * Android asks the user to confirm the service. Once that is done, images go through it as well:
 * setting one the usual way would remove the service, and the next video would ask again.
 */
@Keep
object LiveWallpaper {
  private const val CHANGED = ".LIVE_WALLPAPER_CHANGED"

  private const val WHERE = ".LIVE_WALLPAPER_WHERE"

  /** Asks the service's engines which screens they draw. */
  fun whereAction(context: Context) = context.packageName + WHERE

  fun changedAction(context: Context) = context.packageName + CHANGED

  private fun dir(context: Context) = File(context.filesDir, "live")

  private fun lockRequest(context: Context) = File(dir(context), "cover-lock")

  /** The video or image to show, or null when none was chosen. */
  fun current(context: Context): File? =
    try {
      File(dir(context), File(dir(context), "current").readText()).takeIf { it.isFile }
    } catch (_: java.io.IOException) {
      null
    }

  /**
   * The screens MFrame draws now, as [WallpaperManager] flags. The service answers for itself,
   * because on some phones `WallpaperManager.getWallpaperInfo` hides it. Not for the main thread.
   */
  private fun activeOn(context: Context): Int {
    val answered = CountDownLatch(1)
    var screens = 0
    val answer = object : BroadcastReceiver() {
      override fun onReceive(context: Context, intent: Intent) {
        screens = resultCode
        answered.countDown()
      }
    }
    val question = Intent(whereAction(context)).setPackage(context.packageName)
      .addFlags(Intent.FLAG_RECEIVER_FOREGROUND)
    context.sendOrderedBroadcast(
      question, null, answer, Handler(Looper.getMainLooper()), 0, null, null,
    )
    answered.await(3, TimeUnit.SECONDS)
    Log.i("MFrameLive", "Active on screens: $screens")
    return screens
  }

  /**
   * Whether the service can also draw the lock screen. Xiaomi keeps a separate still image there
   * and shows its default one if that is removed.
   */
  private fun lockFollows(screens: Int): Boolean {
    if (Build.VERSION.SDK_INT < 34) return !Build.MANUFACTURER.equals("Xiaomi", ignoreCase = true)
    return screens and WallpaperManager.FLAG_LOCK != 0
  }

  /**
   * Shows the video or, with [still], the image at [source] as the wallpaper. Called from Rust
   * (`live.rs`).
   *
   * Returns `playing` when MFrame already is the live wallpaper, `playing-home` when the lock
   * screen needs its own still besides, `confirm` or `confirm-home` when Android now shows its own
   * screen to confirm it, `background` when that screen cannot be opened because MFrame is not in
   * front, `inactive` when an image should be set the usual way, or `unsupported`.
   */
  @JvmStatic
  fun show(context: Context, source: String, coverLock: Boolean, still: Boolean): String {
    if (!context.packageManager.hasSystemFeature(PackageManager.FEATURE_LIVE_WALLPAPER)) {
      return "unsupported"
    }
    val screens = activeOn(context)
    val active = screens and WallpaperManager.FLAG_SYSTEM != 0
    if (!active && still) return "inactive"
    if (!active && !MainActivity.inFront) return "background"
    // From Android 14 on, the confirmation screen asks about the lock screen itself.
    val lockStill =
      coverLock && !lockFollows(screens) && (active || Build.VERSION.SDK_INT < 34)
    val scope = if (lockStill) "-home" else ""

    // A copy, because Android may empty the cache the source is in.
    val dir = dir(context).apply { mkdirs() }
    val from = File(source)
    val video = File(dir, "${System.currentTimeMillis()}.${from.extension}")
    from.copyTo(video, overwrite = true)
    val next = File(dir, "current.tmp")
    next.writeText(video.name)
    check(next.renameTo(File(dir, "current"))) { "Could not save the live wallpaper." }
    dir.listFiles()?.forEach {
      if (it.name != video.name && it.name != "current") it.delete()
    }
    if (coverLock && !lockStill) lockRequest(context).createNewFile()

    if (active) {
      coverLockIfAsked(context)
      context.sendBroadcast(Intent(changedAction(context)).setPackage(context.packageName))
      return "playing$scope"
    }
    val component = ComponentName(context, LiveWallpaperService::class.java)
    val direct = Intent(WallpaperManager.ACTION_CHANGE_LIVE_WALLPAPER)
      .putExtra(WallpaperManager.EXTRA_LIVE_WALLPAPER_COMPONENT, component)
    val chooser = Intent(WallpaperManager.ACTION_LIVE_WALLPAPER_CHOOSER)
    for (intent in listOf(direct, chooser)) {
      if (context !is Activity) intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      try {
        context.startActivity(intent)
        return "confirm$scope"
      } catch (_: ActivityNotFoundException) {
        // Some systems only have the chooser, some have neither.
      }
    }
    return "unsupported"
  }

  /** Deletes the files once another wallpaper has replaced it. Called from Rust. */
  @JvmStatic
  fun cleanUp(context: Context) {
    lockRequest(context).delete()
    if (activeOn(context) == 0) dir(context).deleteRecursively()
  }

  /**
   * A still image set for the lock screen hides the live wallpaper there. Removes it once if the
   * user chose both screens. From Android 14 on, the confirmation screen asks which ones instead.
   */
  fun coverLockIfAsked(context: Context) {
    if (!lockRequest(context).delete() || Build.VERSION.SDK_INT >= 34) return
    val manager = WallpaperManager.getInstance(context)
    if (manager.getWallpaperId(WallpaperManager.FLAG_LOCK) >= 0) {
      manager.clear(WallpaperManager.FLAG_LOCK)
    }
  }
}
