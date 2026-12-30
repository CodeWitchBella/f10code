package com.margelo.nitro.f10rtc

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.system.Os
import android.system.OsConstants
import androidx.annotation.Keep
import com.facebook.proguard.annotations.DoNotStrip
import com.margelo.nitro.NitroModules
import java.io.File
import java.io.FileOutputStream
import java.security.GeneralSecurityException
import java.security.InvalidKeyException
import java.security.KeyStore
import java.security.MessageDigest
import java.security.ProviderException
import java.security.UnrecoverableKeyException
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

// The Android key vault behind cpp/KeyVault.hpp, called from C++ (KeyVaultAndroid.cpp) off the JS
// thread. Each alias is one file in noBackupFilesDir, which the OS keeps out of Auto Backup and
// device-to-device transfer: nonce(12) ‖ AES-256-GCM(alias ‖ 0x00 ‖ blob) under a Keystore key that
// never leaves the device. The file name is only a hash, so the alias inside lets a listing name it.
// The format has no version byte: a new one needs a new directory or wrap key alias, which leaves
// the old files unreadable, so aliases() removes them.
//
// A wrap key the Keystore can no longer use (lost on an OS upgrade or a Keystore reset) is deleted:
// every key file becomes unreadable (load answers null, so the app asks to pair again) and the next
// store makes a new wrap key, instead of failing every store and load forever. Any other Keystore
// failure (a ProviderException while keystore2 is busy or restarting) keeps the wrap key and every
// file and throws F10RtcVaultUnavailableException, which the app retries.
@Keep
@DoNotStrip
object F10RtcKeyVault {
  private const val KEYSTORE = "AndroidKeyStore"
  private const val WRAP_KEY_ALIAS = "f10.rtc.wrap.v1"
  private const val TRANSFORMATION = "AES/GCM/NoPadding"
  private const val NONCE_BYTES = 12
  private const val TAG_BITS = 128
  private const val SUFFIX = ".bin"
  private const val TEMP_SUFFIX = ".tmp"

  @JvmStatic
  @DoNotStrip
  @Synchronized
  fun load(alias: String): ByteArray? {
    val file = fileOf(alias)
    if (!file.exists()) return null
    val plain = open(file.readBytes()) ?: return null
    try {
      val (stored, blobStart) = split(plain) ?: return null
      // A file renamed onto another alias's name must not answer for it.
      if (stored != alias) return null
      return plain.copyOfRange(blobStart, plain.size)
    } finally {
      plain.fill(0)
    }
  }

  @JvmStatic
  @DoNotStrip
  @Synchronized
  fun store(alias: String, blob: ByteArray) {
    val aliasBytes = alias.toByteArray(Charsets.UTF_8)
    val plain = ByteArray(aliasBytes.size + 1 + blob.size)
    aliasBytes.copyInto(plain)
    blob.copyInto(plain, aliasBytes.size + 1)
    blob.fill(0)
    val sealed =
      try {
        try {
          seal(plain)
        } catch (error: GeneralSecurityException) {
          if (!isWrapKeyLost(error)) throw F10RtcVaultUnavailableException(error)
          dropWrapKey()
          seal(plain)
        } catch (error: ProviderException) {
          throw F10RtcVaultUnavailableException(error)
        }
      } finally {
        plain.fill(0)
      }
    val dir = directory()
    val target = fileOf(alias)
    val temp = File(dir, target.name + TEMP_SUFFIX)
    FileOutputStream(temp).use { out ->
      out.write(sealed)
      out.fd.sync()
    }
    if (!temp.renameTo(target)) {
      temp.delete()
      throw IllegalStateException("F10RtcKeyVault: could not replace a key file")
    }
    syncDirectory(dir)
  }

  @JvmStatic
  @DoNotStrip
  @Synchronized
  fun remove(alias: String) {
    val file = fileOf(alias)
    if (file.exists() && !file.delete()) {
      throw IllegalStateException("F10RtcKeyVault: could not delete a key file")
    }
    syncDirectory(directory())
  }

  // Aliases of the readable key files. Leftover temp files (a store that died before its rename)
  // and files no key here can open (a lost wrap key, a foreign or truncated file) are removed:
  // load() would never answer for them. A transient Keystore failure throws before any is removed.
  @JvmStatic
  @DoNotStrip
  @Synchronized
  fun aliases(): Array<String> {
    val files = directory().listFiles() ?: return emptyArray()
    val aliases = mutableListOf<String>()
    for (file in files) {
      if (file.name.endsWith(TEMP_SUFFIX)) {
        file.delete()
        continue
      }
      if (!file.name.endsWith(SUFFIX)) continue
      val plain = open(file.readBytes())
      if (plain == null) {
        file.delete()
        continue
      }
      try {
        val alias = split(plain)?.first
        if (alias != null && file.name == fileOf(alias).name) aliases.add(alias) else file.delete()
      } finally {
        plain.fill(0)
      }
    }
    return aliases.toTypedArray()
  }

  // Only for the debug build's F10RtcVaultDebugReceiver.
  @Synchronized
  internal fun dropWrapKeyForTesting() = dropWrapKey()

  private fun directory(): File {
    val context =
      NitroModules.applicationContext
        ?: throw IllegalStateException("F10RtcKeyVault: no application context yet")
    val dir = File(context.noBackupFilesDir, "f10-rtc")
    if (!dir.isDirectory && !dir.mkdirs() && !dir.isDirectory) {
      throw IllegalStateException("F10RtcKeyVault: could not create the key directory")
    }
    return dir
  }

  private fun fileOf(alias: String): File {
    val digest = MessageDigest.getInstance("SHA-256").digest(alias.toByteArray(Charsets.UTF_8))
    return File(directory(), digest.joinToString("") { "%02x".format(it) } + SUFFIX)
  }

  private fun seal(plain: ByteArray): ByteArray {
    val cipher = Cipher.getInstance(TRANSFORMATION)
    cipher.init(Cipher.ENCRYPT_MODE, wrapKey())
    return cipher.iv + cipher.doFinal(plain)
  }

  // Null when no key here opens the file: too short, it fails GCM authentication under our key, or
  // the wrap key is gone or unusable (and then dropped). Other Keystore failures are transient.
  private fun open(sealed: ByteArray): ByteArray? {
    if (sealed.size < NONCE_BYTES + TAG_BITS / 8) return null
    return try {
      val cipher = Cipher.getInstance(TRANSFORMATION)
      cipher.init(
        Cipher.DECRYPT_MODE,
        existingWrapKey() ?: return null,
        GCMParameterSpec(TAG_BITS, sealed, 0, NONCE_BYTES),
      )
      cipher.doFinal(sealed, NONCE_BYTES, sealed.size - NONCE_BYTES)
    } catch (_: AEADBadTagException) {
      null
    } catch (error: GeneralSecurityException) {
      if (!isWrapKeyLost(error)) throw F10RtcVaultUnavailableException(error)
      dropWrapKey()
      null
    } catch (error: ProviderException) {
      throw F10RtcVaultUnavailableException(error)
    }
  }

  // KeyPermanentlyInvalidatedException is an InvalidKeyException.
  private fun isWrapKeyLost(error: GeneralSecurityException) =
    error is UnrecoverableKeyException || error is InvalidKeyException

  private fun dropWrapKey() {
    keyStore().deleteEntry(WRAP_KEY_ALIAS)
  }

  private fun split(plain: ByteArray): Pair<String, Int>? {
    val end = plain.indexOf(0)
    if (end <= 0) return null
    return String(plain, 0, end, Charsets.UTF_8) to end + 1
  }

  private fun keyStore(): KeyStore = KeyStore.getInstance(KEYSTORE).apply { load(null) }

  private fun existingWrapKey(): SecretKey? = keyStore().getKey(WRAP_KEY_ALIAS, null) as SecretKey?

  // No user authentication and no unlocked-device binding: dials happen whenever the app runs.
  private fun wrapKey(): SecretKey =
    existingWrapKey()
      ?: KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE)
        .apply {
          init(
            KeyGenParameterSpec.Builder(
                WRAP_KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
              )
              .setKeySize(256)
              .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
              .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
              .build()
          )
        }
        .generateKey()

  // Makes a rename or delete durable.
  private fun syncDirectory(dir: File) {
    val fd = Os.open(dir.path, OsConstants.O_RDONLY, 0)
    try {
      Os.fsync(fd)
    } finally {
      Os.close(fd)
    }
  }
}

// KeyVaultAndroid.cpp looks this class up by name to report a retryable failure.
@Keep
@DoNotStrip
class F10RtcVaultUnavailableException(cause: Throwable) :
  IllegalStateException("F10RtcKeyVault: the Keystore is unavailable", cause)
