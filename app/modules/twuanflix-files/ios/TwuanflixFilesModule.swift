import ExpoModulesCore
import Foundation

// Contract: app/src/lib/files.ts. Neither function throws; failures are swallowed (excludeFromBackup)
// or reported as -1 (freeSpace), which the JS side maps to "unknown".
public final class TwuanflixFilesModule: Module {
  public func definition() -> ModuleDefinition {
    Name("TwuanflixFiles")

    // Keeps a downloaded file or folder out of iCloud / iTunes backup. Apple asks apps to set this again
    // after each save, since some file operations reset it. Accepts a file:// URI or a plain path.
    AsyncFunction("excludeFromBackup") { (path: String) in
      guard var url = Self.fileURL(from: path),
            FileManager.default.fileExists(atPath: url.path) else {
        return
      }
      var values = URLResourceValues()
      values.isExcludedFromBackup = true
      do {
        try url.setResourceValues(values)
      } catch {
        // Best effort: a file that stays in backup still works.
      }
    }

    // Bytes free for things the person asked for (counts space the system can purge), in bytes.
    AsyncFunction("freeSpace") { () -> Double in
      let home = URL(fileURLWithPath: NSHomeDirectory(), isDirectory: true)
      if let values = try? home.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]),
         let important = values.volumeAvailableCapacityForImportantUsage,
         important > 0 {
        return Double(important)
      }
      if let values = try? home.resourceValues(forKeys: [.volumeAvailableCapacityKey]),
         let available = values.volumeAvailableCapacity {
        return Double(available)
      }
      return -1
    }
  }

  private static func fileURL(from path: String) -> URL? {
    if path.hasPrefix("file://") {
      if let url = URL(string: path), url.isFileURL {
        return url
      }
      // A file:// string with characters URL(string:) rejects (for example an unencoded space).
      let raw = String(path.dropFirst("file://".count))
      return raw.isEmpty ? nil : URL(fileURLWithPath: raw.removingPercentEncoding ?? raw)
    }
    return path.isEmpty ? nil : URL(fileURLWithPath: path)
  }
}
