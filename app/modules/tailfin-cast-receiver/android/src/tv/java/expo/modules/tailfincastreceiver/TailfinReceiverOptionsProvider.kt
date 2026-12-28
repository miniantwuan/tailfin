package expo.modules.tailfincastreceiver

import android.content.Context
import com.google.android.gms.cast.tv.CastReceiverOptions
import com.google.android.gms.cast.tv.ReceiverOptionsProvider
import com.google.android.gms.tasks.Tasks

/**
 * Named in the TV manifest (com.google.android.gms.cast.tv.RECEIVER_OPTIONS_PROVIDER_CLASS_NAME; added by
 * withCastReceiver in app/app.config.js), so this class name must not change without that.
 *
 * The launch check decides whether a cast opens this app or Google falls back to the web receiver page.
 * It says yes only to the phone's video player (which sends CastReceiver.VIDEO_CREDENTIALS as its launch
 * credentials) and only while the TV app has said it takes casts (signed in; setAcceptsCasts). Music casts
 * and signed-out TVs keep the web receiver. The one exception: while a cast video is playing here, every
 * request gets a yes, so a phone can join what is already on the TV.
 */
class TailfinReceiverOptionsProvider : ReceiverOptionsProvider {
  override fun getOptions(context: Context): CastReceiverOptions {
    val app = context.applicationContext
    val label = try {
      app.applicationInfo.loadLabel(app.packageManager).toString()
    } catch (_: Throwable) {
      ""
    }
    return CastReceiverOptions.Builder(app)
      .setStatusText(label)
      .setCustomNamespaces(listOf(CastReceiver.NAMESPACE))
      .setLaunchRequestChecker { request ->
        val ok = try {
          // While a cast video plays here, anyone may join it (the phone app reopened, a second phone).
          CastReceiver.videoLive ||
            (request.credentialsData?.credentials == CastReceiver.VIDEO_CREDENTIALS && CastReceiver.acceptsCasts(app))
        } catch (_: Throwable) {
          false
        }
        Tasks.forResult(ok)
      }
      .build()
  }
}
