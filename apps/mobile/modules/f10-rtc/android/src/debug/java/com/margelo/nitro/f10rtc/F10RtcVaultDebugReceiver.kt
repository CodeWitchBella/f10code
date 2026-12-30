package com.margelo.nitro.f10rtc

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

// Simulates a lost Keystore wrap key, to check that the vault recovers:
// adb shell am broadcast -n <package>/com.margelo.nitro.f10rtc.F10RtcVaultDebugReceiver
class F10RtcVaultDebugReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    F10RtcKeyVault.dropWrapKeyForTesting()
  }
}
