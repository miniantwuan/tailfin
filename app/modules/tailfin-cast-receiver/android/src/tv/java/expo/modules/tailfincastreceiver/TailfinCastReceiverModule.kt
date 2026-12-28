package expo.modules.tailfincastreceiver

import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * JS side of the TV app's Cast receiver; the work is in CastReceiver. JS contract:
 * app/src/tv/lib/castReceiver.ts. None of these throw.
 */
class TailfinCastReceiverModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("TailfinCastReceiver")

    Events("onLoad", "onCommand", "onMessage")

    OnCreate {
      CastReceiver.emit = { name, body ->
        try {
          sendEvent(name, body)
        } catch (_: Throwable) {
        }
      }
    }

    OnDestroy {
      CastReceiver.emit = null
      CastReceiver.loadObserved = false
      CastReceiver.messageObserved = false
    }

    OnStartObserving("onLoad") { CastReceiver.loadObserved = true }
    OnStopObserving("onLoad") { CastReceiver.loadObserved = false }
    OnStartObserving("onMessage") { CastReceiver.messageObserved = true }
    OnStopObserving("onMessage") { CastReceiver.messageObserved = false }

    // The phone's messages that arrived before JS listened, once, oldest first (JSON text each).
    AsyncFunction("takePendingMessages") { CastReceiver.takePendingMessages() }.runOnQueue(Queues.MAIN)

    // JSON text to every connected phone, on the app's own Cast channel.
    AsyncFunction("sendMessage") { text: String ->
      CastReceiver.sendMessage(text)
    }.runOnQueue(Queues.MAIN)

    // True once Google's receiver started in this process (a TV build with a Cast app ID, on a TV with
    // Google Play services).
    Function("isAvailable") { CastReceiver.isAvailable }

    // Whether a cast from the phone's video player may open this app (the TV is signed in).
    Function("setAcceptsCasts") { value: Boolean ->
      CastReceiver.setAcceptsCasts(appContext.reactContext?.applicationContext, value)
    }

    // The load that arrived before JS listened (the cast started the app), once; then null.
    AsyncFunction("takePendingLoad") { CastReceiver.takePendingLoad() }.runOnQueue(Queues.MAIN)

    AsyncFunction("setPlayback") { playback: Map<String, Any?> ->
      CastReceiver.setPlayback(playback)
    }.runOnQueue(Queues.MAIN)

    // Both carry the load they are about (its playSessionId; setPlayback in its map as "session") and are
    // ignored unless that is the latest load.
    AsyncFunction("endPlayback") { reason: String, session: String? ->
      CastReceiver.endPlayback(reason, session)
    }.runOnQueue(Queues.MAIN)
  }
}
