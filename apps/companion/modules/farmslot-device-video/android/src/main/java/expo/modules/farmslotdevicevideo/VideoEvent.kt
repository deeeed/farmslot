package expo.modules.farmslotdevicevideo

/** What the operator is looking at. A change in any part takes a new confirmation. */
internal data class PictureIdentity(
  val captureGen: Int,
  val geomGen: Int,
  val geometryTrusted: Boolean,
  val width: Int,
  val height: Int,
)

internal sealed interface VideoEvent {
  data class Painted(val picture: PictureIdentity) : VideoEvent

  data object InputSuspended : VideoEvent

  data class Progress(val stats: Map<String, Any>) : VideoEvent

  data object NeedKeyframe : VideoEvent

  data class DecodeError(val message: String, val code: Int) : VideoEvent
}

/**
 * `decodeError` codes that end the native attempt; a failed decode carries another number.
 * `NativePlayerFailure` in `index.ts` mirrors them.
 */
internal enum class PlayerFailure(val code: Int) {
  TRUNCATED_MESSAGE(1),
  NOTHING_PAINTED(2),
  UNCONFIRMED_PICTURE(3),
}
