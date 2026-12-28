package expo.modules.tailfincastreceiver

import android.app.Activity
import android.app.Application
import android.content.Context
import android.content.Intent
import android.os.Bundle
import expo.modules.core.interfaces.ApplicationLifecycleListener
import expo.modules.core.interfaces.Package
import expo.modules.core.interfaces.ReactActivityLifecycleListener

/**
 * Hooks the Cast receiver into the app's start and the main activity's intents, as Google's Android TV
 * receiver guide asks: the receiver exists from Application.onCreate (a cast can start the app), and the
 * activity hands its launch and load intents over.
 */
class TailfinCastReceiverPackage : Package {
  override fun createApplicationLifecycleListeners(context: Context): List<ApplicationLifecycleListener> =
    listOf(object : ApplicationLifecycleListener {
      override fun onCreate(application: Application) {
        CastReceiver.init(application)
      }
    })

  override fun createReactActivityLifecycleListeners(activityContext: Context): List<ReactActivityLifecycleListener> =
    listOf(object : ReactActivityLifecycleListener {
      override fun onCreate(activity: Activity, savedInstanceState: Bundle?) {
        CastReceiver.handleIntent(activity.intent)
      }

      override fun onResume(activity: Activity) {
        // Stands in for onStart, which Expo doesn't pass on. An intent is only ever handed over once.
        CastReceiver.handleIntent(activity.intent)
      }

      override fun onNewIntent(intent: Intent?): Boolean = CastReceiver.handleIntent(intent)
    })
}
