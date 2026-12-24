package com.modesthumanbrands.mframe

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import androidx.annotation.Keep
import androidx.core.content.FileProvider
import androidx.core.content.pm.PackageInfoCompat
import java.io.File

/**
 * Hands a downloaded update to Android's installer. The user confirms it there, the first time
 * also that MFrame may install apps. Android refuses a package that has another signature.
 */
@Keep
object AppInstaller {
  /** Called from Rust (`live.rs`). Returns `opened`, `background`, `invalid` or `unsupported`. */
  @JvmStatic
  fun open(context: Context, path: String): String {
    val packages = context.packageManager
    val update = packages.getPackageArchiveInfo(path, 0) ?: return "invalid"
    val installed = packages.getPackageInfo(context.packageName, 0)
    val isNewer =
      PackageInfoCompat.getLongVersionCode(update) > PackageInfoCompat.getLongVersionCode(installed)
    if (update.packageName != context.packageName || !isNewer) return "invalid"
    if (!MainActivity.inFront) return "background"

    val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", File(path))
    val intent = Intent(Intent.ACTION_VIEW)
      .setDataAndType(uri, "application/vnd.android.package-archive")
      .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    if (context !is Activity) intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    return try {
      context.startActivity(intent)
      "opened"
    } catch (_: ActivityNotFoundException) {
      "unsupported"
    }
  }
}
