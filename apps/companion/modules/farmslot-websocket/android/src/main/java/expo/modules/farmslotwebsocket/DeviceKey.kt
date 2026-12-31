package expo.modules.farmslotwebsocket

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.math.BigInteger
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec

/**
 * The P-256 key that proves this device to its gateways (ADR-087). The app has one for all of them,
 * because one gateway can be saved under several addresses. The private half never leaves the
 * Android Keystore.
 */
internal object DeviceKey {
  private const val STORE = "AndroidKeyStore"
  private const val ALIAS = "net.siteed.farmslot.device-key"
  private const val COORDINATE_BYTES = 32

  fun publicKey(): Map<String, String> {
    val point = (entry().certificate.publicKey as ECPublicKey).w
    return mapOf(
      "x" to base64Url(coordinate(point.affineX)),
      "y" to base64Url(coordinate(point.affineY)),
    )
  }

  fun sign(text: String): String {
    val der = Signature.getInstance("SHA256withECDSA").run {
      initSign(entry().privateKey)
      update(text.toByteArray())
      sign()
    }
    return base64Url(rawSignature(der))
  }

  fun sha256(text: String): String =
    base64Url(MessageDigest.getInstance("SHA-256").digest(text.toByteArray()))

  fun randomId(): String = base64Url(ByteArray(16).also { SecureRandom().nextBytes(it) })

  /** A key that exists but cannot be opened throws. Replacing it would end every bound sign-in. */
  @Synchronized
  private fun entry(): KeyStore.PrivateKeyEntry {
    val store = KeyStore.getInstance(STORE).apply { load(null) }
    if (!store.containsAlias(ALIAS)) {
      KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, STORE).run {
        initialize(
          KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_SIGN)
            .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
            .setDigests(KeyProperties.DIGEST_SHA256)
            .build(),
        )
        generateKeyPair()
      }
    }
    return store.getEntry(ALIAS, null) as KeyStore.PrivateKeyEntry
  }

  /**
   * Java signs as DER, `SEQUENCE { INTEGER r, INTEGER s }`; ES256 is `r || s`, 32 bytes each. Both
   * lengths fit in one byte for P-256.
   */
  internal fun rawSignature(der: ByteArray): ByteArray {
    val rLength = der[3].toInt()
    val r = BigInteger(der.copyOfRange(4, 4 + rLength))
    val s = BigInteger(der.copyOfRange(6 + rLength, 6 + rLength + der[5 + rLength]))
    return coordinate(r) + coordinate(s)
  }

  private fun coordinate(value: BigInteger): ByteArray {
    // At most one leading zero byte more than the field size.
    val bytes = value.toByteArray().takeLast(COORDINATE_BYTES).toByteArray()
    return ByteArray(COORDINATE_BYTES - bytes.size) + bytes
  }

  private fun base64Url(bytes: ByteArray): String =
    Base64.encodeToString(bytes, Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP)
}
