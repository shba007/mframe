package com.modesthumanbrands.mframe

import android.content.res.Configuration
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.os.Bundle
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    applyWindowSurfaceColor(resources.configuration)
  }

  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    applyWindowSurfaceColor(newConfig)
  }

  private fun applyWindowSurfaceColor(config: Configuration) {
    val isNight =
      (config.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES
    val color = if (isNight) Color.parseColor("#0B0B0F") else Color.parseColor("#F3F3F6")
    window.setBackgroundDrawable(ColorDrawable(color))
    window.decorView.setBackgroundColor(color)
  }
}
