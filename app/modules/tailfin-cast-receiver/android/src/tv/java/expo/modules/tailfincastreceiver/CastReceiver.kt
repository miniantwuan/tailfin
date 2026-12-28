package expo.modules.tailfincastreceiver

import android.app.Application
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.support.v4.media.MediaMetadataCompat
import android.support.v4.media.session.MediaSessionCompat
import android.support.v4.media.session.PlaybackStateCompat
import android.util.Log
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import com.google.android.gms.cast.MediaError
import com.google.android.gms.cast.MediaLoadRequestData
import com.google.android.gms.cast.MediaStatus
import com.google.android.gms.cast.tv.CastReceiverContext
import com.google.android.gms.cast.tv.SenderDisconnectedEventInfo
import com.google.android.gms.cast.tv.media.MediaException
import com.google.android.gms.cast.tv.media.MediaLoadCommandCallback
import com.google.android.gms.cast.tv.media.MediaManager
import com.google.android.gms.tasks.Task
import com.google.android.gms.tasks.TaskCompletionSource
import com.google.android.gms.tasks.Tasks
import org.json.JSONObject
import java.lang.ref.WeakReference

/**
 * The one Cast receiver of the TV app. It lives for the whole process (a cast can start the app before any
 * screen or JS exists), so it is an object and the Expo module only forwards to it.
 *
 * Nothing here may crash the app: a TV without Google Play services, or any error from Google's library,
 * is caught, logged once and leaves the receiver "unavailable" (every call then does nothing).
 *
 * Everything that touches Google's library or the media session runs on the main thread.
 */
internal object CastReceiver {
  const val NAMESPACE = "urn:x-cast:app.tailfin"
  /** The launch credentials the phone's video player sends (app/src/lib: setLaunchCredentialsData). */
  const val VIDEO_CREDENTIALS = "tailfin-video"

  private const val TAG = "TailfinCastReceiver"
  private const val PREFS = "tailfin_cast_receiver"
  private const val KEY_ACCEPT = "accept_casts"
  private const val OPTIONS_META = "com.google.android.gms.cast.tv.RECEIVER_OPTIONS_PROVIDER_CLASS_NAME"
  /** Put on an intent once it was handed to Google's library, so it is never handed over twice. */
  private const val EXTRA_HANDLED = "expo.modules.tailfincastreceiver.HANDLED"
  private const val HELLO = "{\"type\":\"hello\",\"app\":\"tv\",\"music\":1}"
  private const val MAX_PENDING = 20

  private const val ACTIONS =
    PlaybackStateCompat.ACTION_PLAY or PlaybackStateCompat.ACTION_PAUSE or PlaybackStateCompat.ACTION_PLAY_PAUSE or
      PlaybackStateCompat.ACTION_SEEK_TO or PlaybackStateCompat.ACTION_STOP

  private val main = Handler(Looper.getMainLooper())

  @Volatile private var available = false
  @Volatile private var failureLogged = false
  @Volatile private var appContext: Context? = null

  /** Sends an event to JS; set by the module while it exists. */
  @Volatile var emit: ((name: String, body: Map<String, Any?>) -> Unit)? = null
  /** Whether JS has a listener on onLoad right now. Without one a load waits in pendingLoad. */
  @Volatile var loadObserved = false

  /**
   * True from an accepted load until that video is over (endPlayback for it) or Cast stops the app. Read by
   * the launch check on any thread: while it is true, anyone may join.
   */
  @Volatile var videoLive = false
    private set

  /**
   * The playSessionId of the latest load, until endPlayback for it. setPlayback and endPlayback are only
   * obeyed for this one: a player that is closing because a newer video arrived must not end the new one.
   */
  private var currentSession: String? = null

  private var pendingLoad: Map<String, Any?>? = null
  /** Messages from the phone that arrived before JS listened (a cast can start the app), oldest first. */
  private val pendingMessages = ArrayList<String>()
  /** Sender ids of the phones that have written on our channel, newest last. Main thread. */
  private val talkers = ArrayList<String>()
  private const val MAX_TALKERS = 4
  private var sendsLogged = 0
  /** Whether JS has a listener on onMessage right now. */
  @Volatile var messageObserved = false
  private var session: MediaSessionCompat? = null
  private var lastState: String? = null
  private var lastMetadata: Triple<String, String?, Long>? = null
  private var lastIntent = WeakReference<Intent>(null)

  val isAvailable: Boolean get() = available

  // ---- Start ----

  /** Application.onCreate. */
  fun init(application: Application) {
    appContext = application.applicationContext
    guard("init") {
      // No options provider in the manifest (a build without a Cast app ID): stay unavailable, quietly.
      val meta = application.packageManager.getApplicationInfo(application.packageName, PackageManager.GET_META_DATA).metaData
      if (meta?.getString(OPTIONS_META).isNullOrEmpty()) return@guard
      CastReceiverContext.initInstance(application)
      val context = CastReceiverContext.getInstance()
      context.mediaManager.setMediaLoadCommandCallback(LoadCallback)
      // The phone's own messages (music: the queue and its commands; app/src/tv/lib/castMusic.ts).
      context.setMessageReceivedListener(NAMESPACE, CastReceiverContext.MessageReceivedListener { _, senderId, message ->
        onMain { received(senderId, message) }
      })
      context.registerEventCallback(object : CastReceiverContext.EventCallback() {
        // A phone has gone (also the old id of one that came back under a new id): no more reports to it.
        // The new id is added when it writes to us (its "hello?"; see received).
        override fun onSenderDisconnected(eventInfo: SenderDisconnectedEventInfo) {
          val id = eventInfo.senderInfo?.senderId
          val reason = eventInfo.disconnectReason
          onMain {
            val dropped = id != null && talkers.remove(id)
            Log.i(TAG, "sender disconnected (reason $reason): dropped=$dropped, ${talkers.size} phone(s) left")
          }
        }

        // The phone chose "This phone" or "Stop casting" (or another app took the TV): close the player.
        override fun onStopApplication() {
          videoLive = false
          onMain {
            talkers.clear()
            sendsLogged = 0
          }
          onMain { command("stop", null) }
        }
      })
      // Google's recommended place to start and stop: the whole app coming to the front or leaving it.
      ProcessLifecycleOwner.get().lifecycle.addObserver(object : DefaultLifecycleObserver {
        override fun onStart(owner: LifecycleOwner) {
          guard("start") { CastReceiverContext.getInstance().start() }
        }

        override fun onStop(owner: LifecycleOwner) {
          guard("stop") { CastReceiverContext.getInstance().stop() }
        }
      })
      available = true
    }
  }

  /** The main activity's intent (on create, on resume, on a new intent). True when it was a Cast intent. */
  fun handleIntent(intent: Intent?): Boolean {
    if (intent == null || !available || lastIntent.get() === intent) return false
    lastIntent = WeakReference(intent)
    return guard("intent") {
      // Never the same cast twice: not when the activity is rebuilt with the intent it was started with,
      // and not when the app is reopened from Recents with an old one.
      if (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0) return@guard false
      if (intent.getBooleanExtra(EXTRA_HANDLED, false)) return@guard false
      intent.putExtra(EXTRA_HANDLED, true)
      CastReceiverContext.getInstance().mediaManager.onNewIntent(intent)
    } ?: false
  }

  // ---- Messages on our own channel ----

  /** Main thread. */
  private fun received(senderId: String?, message: String) {
    // Whoever writes to us gets our reports, by name (see sendMessage).
    if (senderId != null && senderId.isNotEmpty()) {
      talkers.remove(senderId)
      talkers.add(senderId)
      while (talkers.size > MAX_TALKERS) talkers.removeAt(0)
    }
    guard("message") {
      val type = try {
        JSONObject(message).optString("type")
      } catch (_: Throwable) {
        ""
      }
      // "Who is there?" is answered here, at once: the phone asks as soon as it connects, and JS may not
      // be up yet when the cast started the app. The answer tells the phone this is the TV app (not the
      // receiver page) and that it takes music over this channel.
      if (type == "hello?") {
        Log.i(TAG, "message: hello? (answered)")
        CastReceiverContext.getInstance().sendMessage(NAMESPACE, senderId, HELLO)
        return@guard
      }
      Log.i(TAG, "message: $type")
      val send = emit
      if (send != null && messageObserved) send("onMessage", mapOf("text" to message))
      else {
        if (pendingMessages.size >= MAX_PENDING) pendingMessages.removeAt(0)
        pendingMessages.add(message)
      }
    }
  }

  /** The messages JS hasn't seen, once, oldest first. Main thread. */
  fun takePendingMessages(): List<String> {
    val all = ArrayList(pendingMessages)
    pendingMessages.clear()
    return all
  }

  /**
   * To every phone that has written to us, each by its own sender id, the way "hello" is answered. On the
   * owner's Shield (2026-12-26) the answer to "hello?" reached the phone and the reports sent with a null
   * sender id ("everyone") did not: the music played on the TV while the phone waited on "Moving to…".
   * With no phone known yet, null is still tried. Any thread.
   */
  fun sendMessage(text: String) {
    if (!available) return
    onMain {
      val to = ArrayList(talkers)
      if (sendsLogged < 6) {
        sendsLogged++
        Log.i(TAG, "send to ${to.size} phone(s)")
      }
      if (to.isEmpty()) guard("sendMessage") { CastReceiverContext.getInstance().sendMessage(NAMESPACE, null, text) }
      for (id in to) {
        try {
          CastReceiverContext.getInstance().sendMessage(NAMESPACE, id, text)
        } catch (e: Throwable) {
          // That phone has gone.
          talkers.remove(id)
          Log.w(TAG, "send failed, phone dropped: ${e.javaClass.simpleName}")
        }
      }
    }
  }

  // ---- Whether casts open this app (read by the launch check, possibly before any screen exists) ----

  fun acceptsCasts(context: Context): Boolean =
    try {
      context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean(KEY_ACCEPT, false)
    } catch (_: Throwable) {
      false
    }

  fun setAcceptsCasts(context: Context?, value: Boolean) {
    try {
      (context ?: appContext)?.getSharedPreferences(PREFS, Context.MODE_PRIVATE)?.edit()?.putBoolean(KEY_ACCEPT, value)?.apply()
    } catch (e: Throwable) {
      logOnce("setAcceptsCasts", e)
    }
  }

  // ---- Loads ----

  private object LoadCallback : MediaLoadCommandCallback() {
    override fun onLoad(senderId: String?, request: MediaLoadRequestData): Task<MediaLoadRequestData> =
      try {
        val data = request.mediaInfo?.customData
        val itemId = data?.optString("itemId").orEmpty()
        val playSessionId = data?.optString("playSessionId").orEmpty()
        // Without a play session nothing could report on the video or end it (see currentSession).
        if (data == null || data.optString("kind") != "video" || itemId.isEmpty() || playSessionId.isEmpty()) {
          Log.i(TAG, "load refused: not a video of ours")
          Tasks.forException(invalidRequest())
        } else {
          val startMs = request.currentTime // milliseconds; negative when the sender gave none
          val load = mapOf<String, Any?>(
            "itemId" to itemId,
            "startSeconds" to (if (startMs > 0) startMs / 1000.0 else 0.0),
            "audio" to data.intOrNull("audio"),
            "sub" to data.intOrNull("sub"),
            "playSessionId" to playSessionId,
            // Everything the phone sent (castVideoData in app/src/lib/castTypes.ts), as JSON text.
            "customData" to data.toString()
          )
          // The media session belongs to the main thread, so the whole hand-over happens there; the
          // answer to Google waits for it (at once when this already is the main thread).
          // What the phone knows the video by, for the media session that stands in until the player is up.
          val offset = data.optDouble("offset", 0.0).let { if (it.isNaN() || it < 0) 0.0 else it }
          val length = data.optDouble("duration", 0.0).let { if (it.isNaN()) 0.0 else it }
          val first = Waiting(
            title = data.optString("title"),
            subtitle = data.optString("subtitle").ifEmpty { null },
            durationMs = ((length - offset) * 1000).toLong().coerceAtLeast(0L),
            positionMs = startMs.coerceAtLeast(0L)
          )
          val done = TaskCompletionSource<MediaLoadRequestData>()
          onMain {
            try {
              accept(request, playSessionId, load, first)
              done.setResult(request)
            } catch (e: Throwable) {
              logOnce("load", e)
              done.setException(invalidRequest())
            }
          }
          done.task
        }
      } catch (e: Throwable) {
        logOnce("load", e)
        Tasks.forException(invalidRequest())
      }
  }

  /** The video as the phone described it, shown as "buffering" from the load until the player reports. */
  private class Waiting(val title: String, val subtitle: String?, val durationMs: Long, val positionMs: Long)

  /** Main thread. */
  private fun accept(request: MediaLoadRequestData, playSessionId: String, load: Map<String, Any?>, first: Waiting) {
    val manager = CastReceiverContext.getInstance().mediaManager
    // From here on the old video's player has no say (its closing calls carry the old session).
    currentSession = playSessionId
    videoLive = true
    // The old video's media session goes first, with what was remembered of it: its state must not show
    // up in the new video's status, and the same video loaded again must be able to leave "loading".
    releaseSession(manager)
    // Takes over the request's media (with the phone's customData, which the phone knows its video by) for
    // the status every sender sees, and clears what an earlier video left overridden.
    manager.setDataFromLoad(request)
    // Google's library reads the state from a media session. With none (the player isn't up yet) it told
    // the phone "idle, no media" right after the load, an override to "loading" notwithstanding, and the
    // phone took the video back (owner's Shield, 2026-12-26). So a session exists from this moment,
    // buffering at the place the phone asked for; setPlayback takes it over once the player reports.
    val s = createSession(manager)
    if (s != null) {
      val b = MediaMetadataCompat.Builder()
        .putString(MediaMetadataCompat.METADATA_KEY_TITLE, first.title)
        .putLong(MediaMetadataCompat.METADATA_KEY_DURATION, first.durationMs)
      if (!first.subtitle.isNullOrEmpty()) b.putString(MediaMetadataCompat.METADATA_KEY_DISPLAY_SUBTITLE, first.subtitle)
      s.setMetadata(b.build())
      lastMetadata = Triple(first.title, first.subtitle, first.durationMs)
      s.setPlaybackState(
        PlaybackStateCompat.Builder()
          .setActions(ACTIONS)
          .setState(PlaybackStateCompat.STATE_BUFFERING, first.positionMs, 0f, SystemClock.elapsedRealtime())
          .build()
      )
      s.isActive = true
    }
    manager.broadcastMediaStatus()
    Log.i(TAG, "load accepted, session=" + (s != null) + " startMs=" + first.positionMs + " durationMs=" + first.durationMs)
    deliverLoad(load)
  }

  private fun invalidRequest() = MediaException(
    MediaError.Builder()
      .setDetailedErrorCode(MediaError.DetailedErrorCode.LOAD_FAILED)
      .setReason(MediaError.ERROR_REASON_INVALID_REQUEST)
      .build()
  )

  private fun JSONObject.intOrNull(key: String): Int? {
    val v = opt(key)
    return if (v is Number) v.toInt() else null
  }

  private fun deliverLoad(load: Map<String, Any?>) {
    val send = emit
    if (send != null && loadObserved) {
      pendingLoad = null
      send("onLoad", load)
    } else {
      // The cast may have started the app: JS isn't listening yet. Kept for takePendingLoad().
      pendingLoad = load
    }
  }

  /** The last load JS hasn't seen, once. Main thread. */
  fun takePendingLoad(): Map<String, Any?>? {
    val load = pendingLoad
    pendingLoad = null
    return load
  }

  // ---- The media session JS drives ----

  /** Main thread. */
  fun setPlayback(p: Map<String, Any?>) {
    if (!available) return
    guard("setPlayback") {
      if (!isCurrent(p["session"] as? String)) return@guard
      val state = p["state"] as? String ?: return@guard
      val compatState = when (state) {
        "playing" -> PlaybackStateCompat.STATE_PLAYING
        "paused" -> PlaybackStateCompat.STATE_PAUSED
        "buffering" -> PlaybackStateCompat.STATE_BUFFERING
        else -> return@guard
      }
      val positionMs = ((p["positionMs"] as? Number)?.toLong() ?: 0L).coerceAtLeast(0L)
      val durationMs = ((p["durationMs"] as? Number)?.toLong() ?: 0L).coerceAtLeast(0L)
      val title = p["title"] as? String ?: ""
      val subtitle = p["subtitle"] as? String
      val speed = (p["speed"] as? Number)?.toFloat()?.takeIf { it > 0f } ?: 1f

      val manager = CastReceiverContext.getInstance().mediaManager
      val s = session ?: createSession(manager) ?: return@guard

      // Google requires a title and a duration.
      val metadata = Triple(title, subtitle, durationMs)
      if (metadata != lastMetadata) {
        val b = MediaMetadataCompat.Builder()
          .putString(MediaMetadataCompat.METADATA_KEY_TITLE, title)
          .putLong(MediaMetadataCompat.METADATA_KEY_DURATION, durationMs)
        if (!subtitle.isNullOrEmpty()) b.putString(MediaMetadataCompat.METADATA_KEY_DISPLAY_SUBTITLE, subtitle)
        s.setMetadata(b.build())
        lastMetadata = metadata
      }
      s.setPlaybackState(
        PlaybackStateCompat.Builder()
          .setActions(ACTIONS)
          .setState(compatState, positionMs, if (compatState == PlaybackStateCompat.STATE_PLAYING) speed else 0f, SystemClock.elapsedRealtime())
          .build()
      )
      if (!s.isActive) s.isActive = true

      if (state != lastState) {
        Log.i(TAG, "player reports $state at $positionMs of $durationMs")
        lastState = state
        // The session is the truth again: drop "loading" (set at load) or "idle" (endPlayback).
        manager.mediaStatusModifier.setPlayerState(null).setIdleReason(null)
        manager.broadcastMediaStatus()
      }
    }
  }

  private fun createSession(manager: MediaManager): MediaSessionCompat? {
    val context = appContext ?: return null
    val s = MediaSessionCompat(context, TAG)
    s.setCallback(object : MediaSessionCompat.Callback() {
      override fun onPlay() = command("play", null)
      override fun onPause() = command("pause", null)
      override fun onSeekTo(pos: Long) = command("seek", pos)
      override fun onStop() = command("stop", null)
    }, main)
    s.setRepeatMode(PlaybackStateCompat.REPEAT_MODE_NONE)
    s.setShuffleMode(PlaybackStateCompat.SHUFFLE_MODE_NONE)
    manager.setSessionCompatToken(s.sessionToken)
    session = s
    return s
  }

  private fun command(type: String, positionMs: Long?) {
    val body = if (positionMs == null) mapOf<String, Any?>("type" to type) else mapOf<String, Any?>("type" to type, "positionMs" to positionMs.toDouble())
    try {
      emit?.invoke("onCommand", body)
    } catch (e: Throwable) {
      logOnce("command", e)
    }
  }

  /** Whether a call from JS is about the latest load. No session given, or no load live: no. */
  private fun isCurrent(session: String?): Boolean = !session.isNullOrEmpty() && session == currentSession

  /**
   * The video of this load is over: finished, stopped (by the person) or error. Ignored for any other
   * load than the latest. Main thread.
   */
  fun endPlayback(reason: String, session: String?) {
    if (!available) return
    guard("endPlayback") {
      if (!isCurrent(session)) return@guard
      // Over: later calls for this load are ignored too, and joining is by the launch rule again.
      currentSession = null
      videoLive = false
      Log.i(TAG, "playback ended: $reason")
      val manager = CastReceiverContext.getInstance().mediaManager
      val idleReason = when (reason) {
        "finished" -> MediaStatus.IDLE_REASON_FINISHED
        "error" -> MediaStatus.IDLE_REASON_ERROR
        else -> MediaStatus.IDLE_REASON_CANCELED
      }
      // Overrides the status the senders see, on top of the media (and customData) from the load. They stay
      // until the next load (setDataFromLoad clears them) or the next setPlayback.
      manager.mediaStatusModifier.setPlayerState(MediaStatus.PLAYER_STATE_IDLE).setIdleReason(idleReason)
      releaseSession(manager)
      manager.broadcastMediaStatus()
    }
  }

  private fun releaseSession(manager: MediaManager) {
    val s = session
    session = null
    lastState = null
    lastMetadata = null
    try {
      if (s != null) {
        s.isActive = false
        s.release()
      }
    } finally {
      manager.setSessionCompatToken(null)
    }
  }

  // ---- Safety ----

  fun onMain(block: () -> Unit) {
    if (Looper.myLooper() == Looper.getMainLooper()) block() else main.post(block)
  }

  private inline fun <T> guard(what: String, block: () -> T): T? =
    try {
      block()
    } catch (e: Throwable) {
      logOnce(what, e)
      null
    }

  private fun logOnce(what: String, e: Throwable) {
    if (failureLogged) return
    failureLogged = true
    Log.w(TAG, "Cast receiver: $what failed", e)
  }
}
