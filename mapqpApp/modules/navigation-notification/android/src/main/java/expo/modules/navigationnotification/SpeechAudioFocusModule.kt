package expo.modules.navigationnotification

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Build
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class SpeechAudioFocusModule : Module() {
  private var owner: String? = null
  private var manager: AudioManager? = null
  private var request: AudioFocusRequest? = null
  private val listener = AudioManager.OnAudioFocusChangeListener { change ->
    if (change < 0) abandon()
  }

  @Suppress("DEPRECATION")
  @Synchronized
  private fun abandon() {
    val audioManager = manager
    if (audioManager != null && owner != null) {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        request?.let { audioManager.abandonAudioFocusRequest(it) }
      } else {
        audioManager.abandonAudioFocus(listener)
      }
    }
    owner = null
    request = null
    manager = null
  }

  @Suppress("DEPRECATION")
  @Synchronized
  private fun acquire(id: String): Boolean {
    // Transfer an existing request to the new utterance without resuming music
    // between consecutive prompts. Stale callbacks cannot release its focus.
    if (owner != null) {
      owner = id
      return true
    }
    val context = appContext.reactContext ?: return false
    val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return false
    val result = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val focusRequest = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
        .setAudioAttributes(AudioAttributes.Builder()
          .setUsage(AudioAttributes.USAGE_ASSISTANCE_NAVIGATION_GUIDANCE)
          .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
          .build())
        .setOnAudioFocusChangeListener(listener)
        .build()
      request = focusRequest
      audioManager.requestAudioFocus(focusRequest)
    } else {
      audioManager.requestAudioFocus(listener, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
    }
    if (result != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) {
      request = null
      return false
    }
    manager = audioManager
    owner = id
    return true
  }

  override fun definition() = ModuleDefinition {
    Name("SpeechAudioFocus")
    Function("acquire") { id: String -> acquire(id) }
    Function("release") { id: String -> release(id) }
    OnDestroy { abandon() }
  }

  @Synchronized
  private fun release(id: String) {
    if (owner == id) abandon()
  }
}
