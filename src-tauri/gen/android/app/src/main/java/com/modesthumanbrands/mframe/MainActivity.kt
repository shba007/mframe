package com.modesthumanbrands.mframe

import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.net.Uri
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat

class MainActivity : TauriActivity() {
  /** Without it Android drops the messages with which devices on the Wi-Fi find each other. */
  private val discovery by lazy {
    applicationContext.getSystemService(WifiManager::class.java)
      .createMulticastLock("mframe-discovery")
      .apply { setReferenceCounted(false) }
  }

  private var web: WebView? = null

  // Its answer needs no handling: onResume follows, and the app looks again then.
  private val askForNetwork =
    registerForActivityResult(ActivityResultContracts.RequestPermission()) {}

  /** From Android 17 on, apps reach other devices on the Wi-Fi only once the user allows it. */
  private fun isLocalNetworkBlocked() =
    Build.VERSION.SDK_INT >= 37 &&
      checkSelfPermission(LOCAL_NETWORK) != PackageManager.PERMISSION_GRANTED

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    applyWindowSurfaceColor(resources.configuration)
  }

  override fun onResume() {
    super.onResume()
    discovery.acquire()
    inFront = true
    web?.evaluateJavascript("window.dispatchEvent(new Event('mframe-front'))", null)
  }

  override fun onPause() {
    inFront = false
    discovery.release()
    super.onPause()
  }

  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    applyWindowSurfaceColor(newConfig)
  }

  override fun onWebViewCreate(webView: WebView) {
    web = webView
    webView.addJavascriptInterface(Bridge(), "MFrameAndroid")
  }

  /** What the app's pages can ask of Android. */
  inner class Bridge {
    @JavascriptInterface
    fun isLocalNetworkBlocked() = this@MainActivity.isLocalNetworkBlocked()

    /** Android's own question, or its settings for MFrame once it no longer asks. */
    @JavascriptInterface
    fun askLocalNetwork() = runOnUiThread {
      val asked = getPreferences(MODE_PRIVATE)
      if (!asked.getBoolean(LOCAL_NETWORK, false) ||
        shouldShowRequestPermissionRationale(LOCAL_NETWORK)
      ) {
        asked.edit().putBoolean(LOCAL_NETWORK, true).apply()
        askForNetwork.launch(LOCAL_NETWORK)
      } else {
        startActivity(
          Intent(
            Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
            Uri.fromParts("package", packageName, null),
          ),
        )
      }
    }

    /** Lets the slideshow hide the system bars, which the WebView fullscreen API cannot do. */
    @JavascriptInterface
    fun setImmersive(on: Boolean) = runOnUiThread {
      val bars = WindowCompat.getInsetsController(window, window.decorView)
      if (on) {
        bars.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        bars.hide(WindowInsetsCompat.Type.systemBars())
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
      } else {
        bars.show(WindowInsetsCompat.Type.systemBars())
        window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
      }
    }
  }

  private fun applyWindowSurfaceColor(config: Configuration) {
    val isNight =
      (config.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES
    val color = if (isNight) Color.parseColor("#0B0B0F") else Color.parseColor("#F3F3F6")
    window.setBackgroundDrawable(ColorDrawable(color))
    window.decorView.setBackgroundColor(color)
  }

  companion object {
    /** Not in the SDK's list on older versions. */
    private const val LOCAL_NETWORK = "android.permission.ACCESS_LOCAL_NETWORK"

    /** Whether Android lets the app open another screen now. */
    @Volatile
    var inFront = false
      private set
  }
}
