package expo.modules.twuanflixfiles

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.StatFs
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * File and network helpers for downloads. JS contract: app/src/lib/files.ts. None of these throw.
 */
class TwuanflixFilesModule : Module() {
  private val context: Context?
    get() = appContext.reactContext

  override fun definition() = ModuleDefinition {
    Name("TwuanflixFiles")

    // iOS only (iCloud / device backup flag). Nothing to do on Android.
    AsyncFunction("excludeFromBackup") { _: String -> }

    // Bytes free on the volume that holds the app's own storage (filesDir, where downloads live).
    // StatFs.availableBytes is what the app can write right now. StorageManager.getAllocatableBytes would be
    // larger (it counts cache the system may clear) but that space is only guaranteed after allocateBytes(),
    // which the downloaders don't call, so it could promise space a download then can't get.
    AsyncFunction("freeSpace") {
      try {
        val dir = context?.filesDir ?: return@AsyncFunction UNKNOWN_FREE_SPACE
        StatFs(dir.path).availableBytes.toDouble()
      } catch (_: Throwable) {
        UNKNOWN_FREE_SPACE
      }
    }

    // Whether the active network is metered (mobile data, a metered hotspot or Wi-Fi marked as metered).
    // No network, or no way to tell, counts as metered: "Wi-Fi only" downloads then wait, like Android does.
    AsyncFunction("isNetworkMetered") {
      try {
        val cm = context?.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
          ?: return@AsyncFunction true
        try {
          cm.isActiveNetworkMetered
        } catch (_: Throwable) {
          val caps = cm.activeNetwork?.let { cm.getNetworkCapabilities(it) } ?: return@AsyncFunction true
          !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
        }
      } catch (_: Throwable) {
        true
      }
    }
  }

  private companion object {
    // Same as UNKNOWN_FREE_SPACE in app/src/lib/files.ts (1 TB): unknown never blocks a download.
    const val UNKNOWN_FREE_SPACE = 1099511627776.0
  }
}
