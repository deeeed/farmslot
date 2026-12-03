package expo.modules.farmslotshareintake

import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.OpenableColumns
import android.webkit.MimeTypeMap
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.io.FileOutputStream
import java.util.ArrayDeque
import java.util.Locale
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

class FarmslotShareIntakeModule : Module() {
  private val lock = Any()
  private val pendingShares = ArrayDeque<Map<String, Any?>>()
  private val observing = AtomicBoolean(false)
  private val activeAuthorityEpoch = AtomicReference<String?>(null)
  private val ioExecutor = Executors.newSingleThreadExecutor { runnable ->
    Thread(runnable, "FarmslotShareIntakeIO").apply { isDaemon = true }
  }

  override fun definition() = ModuleDefinition {
    Name(MODULE_NAME)

    Events(EVENT_SHARE_RECEIVED)

    OnCreate {
      scheduleStaleCacheSweep()
      captureCurrentActivityIntent()
    }

    OnActivityEntersForeground {
      captureCurrentActivityIntent()
    }

    OnNewIntent { intent ->
      handleIncomingIntent(intent)
    }

    OnStartObserving(EVENT_SHARE_RECEIVED) {
      observing.set(true)
    }

    OnStopObserving(EVENT_SHARE_RECEIVED) {
      observing.set(false)
    }

    OnDestroy {
      observing.set(false)
      activeAuthorityEpoch.set(null)
      ioExecutor.shutdown()
    }

    Function("setActiveAuthorityEpoch") { epoch: String? ->
      activeAuthorityEpoch.set(epoch?.trim()?.takeIf { it.isNotEmpty() })
    }

    AsyncFunction("consumePendingShares") { promise: Promise ->
      captureCurrentActivityIntent()
      val drain: () -> Unit = {
        val drained = synchronized(lock) {
          val copy = ArrayList<Map<String, Any?>>(pendingShares.size)
          while (pendingShares.isNotEmpty()) {
            copy.add(pendingShares.removeFirst())
          }
          copy
        }
        promise.resolve(drained)
      }
      // Dispatch onto the single-threaded FIFO IO executor so Expo's shared module queue is
      // never blocked while still waiting for any in-flight content:// copy to finish.
      if (!ioExecutor.isShutdown) {
        try {
          ioExecutor.execute(drain)
        } catch (_: Exception) {
          drain()
        }
      } else {
        drain()
      }
    }

    AsyncFunction("acknowledgeShare") { shareId: String ->
      synchronized(lock) {
        val iterator = pendingShares.iterator()
        while (iterator.hasNext()) {
          val entry = iterator.next()
          if (entry["id"] == shareId) {
            iterator.remove()
            break
          }
        }
      }
    }
  }

  private fun captureCurrentActivityIntent() {
    val activity = appContext.currentActivity ?: return
    handleIncomingIntent(activity.intent)
  }

  private fun handleIncomingIntent(intent: Intent?) {
    if (intent == null) return
    if ((intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) return
    if (intent.getBooleanExtra(EXTRA_CONSUMED, false)) return

    val action = intent.action ?: return
    if (action != Intent.ACTION_SEND && action != Intent.ACTION_SEND_MULTIPLE) return

    // Mark consumed immediately so activity recreation or foreground transitions never re-deliver.
    intent.putExtra(EXTRA_CONSUMED, true)

    val context = appContext.reactContext?.applicationContext
      ?: appContext.currentActivity?.applicationContext
      ?: return

    val uris = extractSharedUris(intent, action)
    val rawText = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)
      ?.toString()
      ?.trim()
      ?.takeIf { it.isNotEmpty() }
      ?.take(MAX_TEXT_CHARS)
    val rawSubject = intent.getCharSequenceExtra(Intent.EXTRA_SUBJECT)
      ?.toString()
      ?.trim()
      ?.takeIf { it.isNotEmpty() }
      ?.take(MAX_SUBJECT_CHARS)
    val intentMimeType = intent.type?.trim()?.lowercase(Locale.US)

    if (uris.isEmpty() && rawText == null && rawSubject == null) return
    if (ioExecutor.isShutdown) return

    // Snapshot the active authority epoch BEFORE background I/O so a profile switch mid-copy
    // never binds an in-flight share to the newly activated farm.
    val capturedAuthorityEpoch = activeAuthorityEpoch.get()

    ioExecutor.execute {
      stageSharedPayload(
        context = context,
        action = action,
        uris = uris,
        intentMimeType = intentMimeType,
        text = rawText,
        subject = rawSubject,
        authorityEpoch = capturedAuthorityEpoch,
      )
    }
  }

  private fun extractSharedUris(intent: Intent, action: String): List<Uri> {
    val seen = LinkedHashSet<Uri>()

    if (action == Intent.ACTION_SEND) {
      val single = getParcelableExtraCompat(intent, Intent.EXTRA_STREAM)
      if (single != null) {
        seen.add(single)
      }
    } else if (action == Intent.ACTION_SEND_MULTIPLE) {
      val multiple = getParcelableArrayListExtraCompat(intent, Intent.EXTRA_STREAM)
      if (multiple != null) {
        for (uri in multiple) {
          seen.add(uri)
        }
      }
    }

    if (seen.isEmpty()) {
      val clipData = intent.clipData
      if (clipData != null) {
        for (index in 0 until clipData.itemCount) {
          val uri = clipData.getItemAt(index)?.uri
          if (uri != null) {
            seen.add(uri)
          }
        }
      }
    }

    return seen.toList()
  }

  private fun stageSharedPayload(
    context: Context,
    action: String,
    uris: List<Uri>,
    intentMimeType: String?,
    text: String?,
    subject: String?,
    authorityEpoch: String?,
  ) {
    val cacheDir = File(context.cacheDir, SHARED_CACHE_DIR)
    if (!cacheDir.exists()) {
      cacheDir.mkdirs()
    }

    val stagedFiles = mutableListOf<Map<String, Any?>>()
    var skippedCount = 0
    val skippedReasons = mutableListOf<String>()

    val toProcess = uris.take(MAX_SHARED_FILES)
    if (uris.size > MAX_SHARED_FILES) {
      skippedCount += uris.size - MAX_SHARED_FILES
      skippedReasons.add("Only up to $MAX_SHARED_FILES files can be shared at once.")
    }

    for (uri in toProcess) {
      val outcome = copyContentUriToCache(context, cacheDir, uri, intentMimeType)
      if (outcome.file != null) {
        stagedFiles.add(outcome.file)
      } else {
        skippedCount += 1
        if (outcome.skippedReason != null) {
          skippedReasons.add(outcome.skippedReason)
        }
      }
    }

    if (stagedFiles.isEmpty() && text == null && subject == null && skippedCount == 0) {
      return
    }

    val payload = linkedMapOf<String, Any?>(
      "id" to UUID.randomUUID().toString(),
      "action" to action,
      "files" to stagedFiles,
      "receivedAtMs" to System.currentTimeMillis().toDouble(),
    )
    if (text != null) payload["text"] = text
    if (subject != null) payload["subject"] = subject
    if (authorityEpoch != null) payload["authorityEpoch"] = authorityEpoch
    if (skippedCount > 0) payload["skippedCount"] = skippedCount
    if (skippedReasons.isNotEmpty()) payload["skippedReason"] = skippedReasons.first()

    val evicted = synchronized(lock) {
      pendingShares.addLast(payload)
      val dropped = mutableListOf<Map<String, Any?>>()
      while (pendingShares.size > MAX_PENDING_PAYLOADS) {
        dropped.add(pendingShares.removeFirst())
      }
      dropped
    }

    for (dropped in evicted) {
      deletePayloadCacheFiles(dropped)
    }

    if (observing.get()) {
      try {
        sendEvent(EVENT_SHARE_RECEIVED, payload)
      } catch (_: Exception) {
        // Keep payload queued in pendingShares for consumePendingShares() if event emit fails.
      }
    }
  }

  private data class CopyOutcome(
    val file: Map<String, Any?>? = null,
    val skippedReason: String? = null,
  )

  private fun copyContentUriToCache(
    context: Context,
    cacheDir: File,
    uri: Uri,
    intentMimeType: String?,
  ): CopyOutcome {
    if (uri.scheme != ContentResolver.SCHEME_CONTENT) {
      return CopyOutcome(skippedReason = "Shared item must use a content:// URI.")
    }

    val resolver = context.contentResolver
    val metadata = queryOpenableMetadata(resolver, uri)
    val resolvedMime = resolveMimeType(resolver, uri, metadata.displayName, intentMimeType)
    val rawName = metadata.displayName
      ?.takeIf { it.isNotBlank() }
      ?: uri.lastPathSegment?.substringAfterLast('/')?.takeIf { it.isNotBlank() }
      ?: defaultFilenameForMime(resolvedMime)
    val displayName = ensureFilenameExtension(rawName, resolvedMime)

    if (metadata.sizeBytes != null) {
      if (metadata.sizeBytes <= 0L) {
        return CopyOutcome(skippedReason = "\"$displayName\" is empty.")
      }
      if (metadata.sizeBytes > MAX_SHARED_FILE_BYTES) {
        return CopyOutcome(skippedReason = "\"$displayName\" exceeds the 16 MB attachment limit.")
      }
    }

    val sanitizedBase = sanitizeCacheFilename(displayName)
    val destFile = File(cacheDir, "${UUID.randomUUID()}-$sanitizedBase")

    try {
      val inputStream = resolver.openInputStream(uri)
        ?: return CopyOutcome(skippedReason = "Could not open \"$displayName\".")

      var totalBytes = 0L
      var exceededLimit = false
      inputStream.use { input ->
        FileOutputStream(destFile).use { output ->
          val buffer = ByteArray(COPY_BUFFER_BYTES)
          while (true) {
            val read = input.read(buffer)
            if (read <= 0) break
            totalBytes += read
            if (totalBytes > MAX_SHARED_FILE_BYTES) {
              exceededLimit = true
              break
            }
            output.write(buffer, 0, read)
          }
        }
      }

      if (exceededLimit) {
        destFile.delete()
        return CopyOutcome(
          skippedReason = "\"$displayName\" exceeds the 16 MB attachment limit.",
        )
      }

      if (totalBytes <= 0L) {
        destFile.delete()
        return CopyOutcome(skippedReason = "\"$displayName\" is empty.")
      }

      val item = linkedMapOf<String, Any?>(
        "uri" to Uri.fromFile(destFile).toString(),
        "filename" to displayName,
        "byteLength" to totalBytes.toDouble(),
      )
      if (resolvedMime != null) {
        item["mimeType"] = resolvedMime
      }
      return CopyOutcome(file = item)
    } catch (_: SecurityException) {
      destFile.delete()
      return CopyOutcome(skippedReason = "Permission denied while reading \"$displayName\".")
    } catch (_: Exception) {
      destFile.delete()
      return CopyOutcome(skippedReason = "Could not read \"$displayName\".")
    }
  }

  private data class OpenableMetadata(
    val displayName: String? = null,
    val sizeBytes: Long? = null,
  )

  private fun queryOpenableMetadata(resolver: ContentResolver, uri: Uri): OpenableMetadata {
    return try {
      resolver.query(
        uri,
        arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE),
        null,
        null,
        null,
      )?.use { cursor ->
        if (!cursor.moveToFirst()) return OpenableMetadata()
        val nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
        val sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE)
        val name = if (nameIdx >= 0 && !cursor.isNull(nameIdx)) cursor.getString(nameIdx) else null
        val size = if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) cursor.getLong(sizeIdx) else null
        OpenableMetadata(displayName = name, sizeBytes = size)
      } ?: OpenableMetadata()
    } catch (_: Exception) {
      OpenableMetadata()
    }
  }

  private fun resolveMimeType(
    resolver: ContentResolver,
    uri: Uri,
    displayName: String?,
    intentMimeType: String?,
  ): String? {
    val fromResolver = try {
      resolver.getType(uri)?.substringBefore(';')?.trim()?.lowercase(Locale.US)
    } catch (_: Exception) {
      null
    }
    if (!fromResolver.isNullOrBlank() && !fromResolver.endsWith("/*") && fromResolver != "*/*") {
      return fromResolver
    }

    val ext = displayName
      ?.substringAfterLast('.', missingDelimiterValue = "")
      ?.trim()
      ?.lowercase(Locale.US)
      ?.takeIf { it.isNotEmpty() && it.length <= 10 }
    if (ext != null) {
      val fromExt = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext)?.lowercase(Locale.US)
      if (!fromExt.isNullOrBlank()) return fromExt
    }

    if (!intentMimeType.isNullOrBlank() && !intentMimeType.endsWith("/*") && intentMimeType != "*/*") {
      return intentMimeType.substringBefore(';').trim()
    }
    return fromResolver ?: intentMimeType
  }

  private fun defaultFilenameForMime(mimeType: String?): String {
    val ext = mimeType?.let { MimeTypeMap.getSingleton().getExtensionFromMimeType(it) }
    return if (!ext.isNullOrBlank()) "shared.$ext" else "shared-file"
  }

  private fun ensureFilenameExtension(name: String, mimeType: String?): String {
    val cleaned = name.replace(Regex("[\\r\\n\\u0000/\\\\]+"), " ").trim()
    val base = if (cleaned.isNotEmpty()) cleaned else defaultFilenameForMime(mimeType)
    if (base.contains('.') && base.substringAfterLast('.').length in 1..10) {
      return base
    }
    val ext = mimeType?.let { MimeTypeMap.getSingleton().getExtensionFromMimeType(it) }
    return if (!ext.isNullOrBlank()) "$base.$ext" else base
  }

  private fun sanitizeCacheFilename(name: String): String {
    val sanitized = name
      .replace(Regex("[^A-Za-z0-9._-]+"), "_")
      .trimStart('.')
      .ifBlank { "shared-file" }
    return if (sanitized.length > 80) sanitized.takeLast(80) else sanitized
  }

  private fun deletePayloadCacheFiles(payload: Map<String, Any?>) {
    val files = payload["files"] as? List<*> ?: return
    for (entry in files) {
      val map = entry as? Map<*, *> ?: continue
      val uriString = map["uri"] as? String ?: continue
      try {
        val path = Uri.parse(uriString).path ?: continue
        File(path).delete()
      } catch (_: Exception) {
        // Best-effort cache cleanup.
      }
    }
  }

  private fun scheduleStaleCacheSweep() {
    val context = appContext.reactContext?.applicationContext
      ?: appContext.currentActivity?.applicationContext
      ?: return
    if (ioExecutor.isShutdown) return
    ioExecutor.execute {
      try {
        val cacheDir = File(context.cacheDir, SHARED_CACHE_DIR)
        val entries = cacheDir.listFiles() ?: return@execute
        val cutoffMs = System.currentTimeMillis() - STALE_SHARED_CACHE_TTL_MS
        for (file in entries) {
          if (file.isFile && file.lastModified() in 1L until cutoffMs) {
            file.delete()
          }
        }
      } catch (_: Exception) {
        // Best-effort stale cache sweep.
      }
    }
  }

  private fun getParcelableExtraCompat(intent: Intent, name: String): Uri? {
    return try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        intent.getParcelableExtra(name, Uri::class.java)
      } else {
        @Suppress("DEPRECATION")
        intent.extras?.get(name) as? Uri
      }
    } catch (_: Exception) {
      null
    }
  }

  private fun getParcelableArrayListExtraCompat(intent: Intent, name: String): List<Uri>? {
    return try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        intent.getParcelableArrayListExtra(name, Uri::class.java)
      } else {
        @Suppress("DEPRECATION")
        val raw = intent.extras?.get(name) as? List<*> ?: return null
        raw.filterIsInstance<Uri>()
      }
    } catch (_: Exception) {
      null
    }
  }

  companion object {
    const val MODULE_NAME = "FarmslotShareIntake"
    const val EVENT_SHARE_RECEIVED = "onShareReceived"
    private const val EXTRA_CONSUMED = "net.siteed.farmslot.SHARE_INTAKE_CONSUMED"
    private const val SHARED_CACHE_DIR = "farmslot-shared"
    private const val MAX_SHARED_FILE_BYTES = 16L * 1024L * 1024L
    private const val MAX_SHARED_FILES = 8
    private const val MAX_PENDING_PAYLOADS = 16
    private const val MAX_TEXT_CHARS = 32_768
    private const val MAX_SUBJECT_CHARS = 512
    private const val COPY_BUFFER_BYTES = 8 * 1024
    private const val STALE_SHARED_CACHE_TTL_MS = 24L * 60L * 60L * 1000L
  }
}
