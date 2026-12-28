package expo.modules.tailfincastreceiver

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * Stub of the Cast receiver (phone build, or a TV build without a Cast app ID): the same functions as
 * src/tv, all doing nothing, and no Google library. JS contract: app/src/tv/lib/castReceiver.ts.
 */
class TailfinCastReceiverModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("TailfinCastReceiver")

    Events("onLoad", "onCommand", "onMessage")

    Function("isAvailable") { false }

    Function("setAcceptsCasts") { _: Boolean -> }

    AsyncFunction("takePendingLoad") { null as Map<String, Any?>? }

    AsyncFunction("setPlayback") { _: Map<String, Any?> -> }

    AsyncFunction("endPlayback") { _: String, _: String? -> }

    AsyncFunction("takePendingMessages") { emptyList<String>() }

    AsyncFunction("sendMessage") { _: String -> }
  }
}
