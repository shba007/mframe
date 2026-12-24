package com.modesthumanbrands.mframe

import android.content.res.Configuration
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.net.wifi.WifiManager
import android.os.Bundle
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge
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

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    applyWindowSurfaceColor(resources.configuration)
  }

  override fun onResume() {
    super.onResume()
    discovery.acquire()
    inFront = true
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
    webView.addJavascriptInterface(ScreenBridge(), "MFrameAndroid")
  }

  /** Lets the slideshow hide the system bars, which the WebView fullscreen API cannot do. */
  inner class ScreenBridge {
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
    /** Whether Android lets the app open another screen now. */
    @Volatile
    var inFront = false
      private set
  }
}
