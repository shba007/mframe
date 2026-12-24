package com.modesthumanbrands.mframe

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.opengl.EGL14
import android.opengl.EGLConfig
import android.opengl.GLES20
import android.opengl.GLUtils
import android.view.Surface
import java.nio.ByteBuffer
import java.nio.ByteOrder

private const val VERTEX =
  "attribute vec2 p; attribute vec2 t; varying vec2 v; void main() { v = t; gl_Position = vec4(p, 0.0, 1.0); }"
private const val FRAGMENT =
  "precision mediump float; varying vec2 v; uniform sampler2D s; void main() { gl_FragColor = texture2D(s, v); }"

/**
 * Draws a still image on the wallpaper surface. It uses OpenGL and not a Canvas, because a Canvas
 * keeps hold of the surface and no video could be played on it afterwards.
 */
object StillPainter {
  /** Decodes [path] at no more than about twice the size the screen needs. */
  fun decode(path: String, width: Int, height: Int): Bitmap? {
    val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeFile(path, options)
    var sample = 1
    while (options.outWidth / (sample * 2) >= width && options.outHeight / (sample * 2) >= height) {
      sample *= 2
    }
    return BitmapFactory.decodeFile(path, BitmapFactory.Options().apply { inSampleSize = sample })
  }

  /** Fills the surface with [image], cropped around its centre. */
  fun draw(surface: Surface, image: Bitmap, width: Int, height: Int) {
    val display = EGL14.eglGetDisplay(EGL14.EGL_DEFAULT_DISPLAY)
    check(EGL14.eglInitialize(display, IntArray(1), 0, IntArray(1), 0)) { "No OpenGL display" }
    val configs = arrayOfNulls<EGLConfig>(1)
    val wanted = intArrayOf(
      EGL14.EGL_RED_SIZE, 8, EGL14.EGL_GREEN_SIZE, 8, EGL14.EGL_BLUE_SIZE, 8,
      EGL14.EGL_RENDERABLE_TYPE, EGL14.EGL_OPENGL_ES2_BIT, EGL14.EGL_NONE,
    )
    EGL14.eglChooseConfig(display, wanted, 0, configs, 0, 1, IntArray(1), 0)
    val version = intArrayOf(EGL14.EGL_CONTEXT_CLIENT_VERSION, 2, EGL14.EGL_NONE)
    val context = EGL14.eglCreateContext(display, configs[0], EGL14.EGL_NO_CONTEXT, version, 0)
    val window =
      EGL14.eglCreateWindowSurface(display, configs[0], surface, intArrayOf(EGL14.EGL_NONE), 0)
    try {
      check(EGL14.eglMakeCurrent(display, window, window, context)) { "Could not use the surface" }
      paint(image, width, height)
      check(EGL14.eglSwapBuffers(display, window)) { "Could not show the image" }
    } finally {
      EGL14.eglMakeCurrent(
        display, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_CONTEXT,
      )
      EGL14.eglDestroySurface(display, window)
      EGL14.eglDestroyContext(display, context)
      EGL14.eglReleaseThread()
    }
  }

  private fun paint(image: Bitmap, width: Int, height: Int) {
    GLES20.glViewport(0, 0, width, height)
    val program = GLES20.glCreateProgram()
    for ((type, code) in listOf(
      GLES20.GL_VERTEX_SHADER to VERTEX, GLES20.GL_FRAGMENT_SHADER to FRAGMENT,
    )) {
      val shader = GLES20.glCreateShader(type)
      GLES20.glShaderSource(shader, code)
      GLES20.glCompileShader(shader)
      GLES20.glAttachShader(program, shader)
    }
    GLES20.glLinkProgram(program)
    GLES20.glUseProgram(program)

    GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, IntArray(1).also { GLES20.glGenTextures(1, it, 0) }[0])
    for (filter in listOf(GLES20.GL_TEXTURE_MIN_FILTER, GLES20.GL_TEXTURE_MAG_FILTER)) {
      GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, filter, GLES20.GL_LINEAR)
    }
    for (wrap in listOf(GLES20.GL_TEXTURE_WRAP_S, GLES20.GL_TEXTURE_WRAP_T)) {
      GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, wrap, GLES20.GL_CLAMP_TO_EDGE)
    }
    GLUtils.texImage2D(GLES20.GL_TEXTURE_2D, 0, image, 0)

    // How much of the image is cut off on each side, as a fraction.
    val ratio = (image.width.toFloat() / image.height) / (width.toFloat() / height)
    val x = if (ratio > 1) (1 - 1 / ratio) / 2 else 0f
    val y = if (ratio < 1) (1 - ratio) / 2 else 0f
    val corners = floatArrayOf(
      -1f, -1f, x, 1 - y,
      1f, -1f, 1 - x, 1 - y,
      -1f, 1f, x, y,
      1f, 1f, 1 - x, y,
    )
    val buffer = ByteBuffer.allocateDirect(corners.size * 4).order(ByteOrder.nativeOrder())
      .asFloatBuffer().put(corners)
    for ((index, name) in listOf("p", "t").withIndex()) {
      val attribute = GLES20.glGetAttribLocation(program, name)
      buffer.position(index * 2)
      GLES20.glEnableVertexAttribArray(attribute)
      GLES20.glVertexAttribPointer(attribute, 2, GLES20.GL_FLOAT, false, 16, buffer)
    }
    GLES20.glDrawArrays(GLES20.GL_TRIANGLE_STRIP, 0, 4)
  }
}
