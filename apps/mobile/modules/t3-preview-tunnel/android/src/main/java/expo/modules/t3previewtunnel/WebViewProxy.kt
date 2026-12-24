package expo.modules.t3previewtunnel

import androidx.webkit.ProxyConfig
import androidx.webkit.ProxyController

/**
 * Android has one proxy override for every WebView in the app. Whoever holds it keeps it: a tunnel
 * that replaced an offline page's override would put that page back on the network.
 * Main thread only.
 */
internal object WebViewProxy {
  /** All of one kind; the last one's config is in force. */
  private val holders = LinkedHashMap<Any, ProxyConfig>()
  private val waiting = LinkedHashMap<Any, () -> Unit>()

  /** False while another kind of view holds the override. Views of one kind share it. */
  fun set(holder: Any, config: ProxyConfig, onSet: Runnable): Boolean {
    if (heldFrom(holder)) return false
    ProxyController.getInstance().setProxyOverride(config, { it.run() }, onSet)
    holders.remove(holder)
    holders[holder] = config
    return true
  }

  /** Runs [use] now, or returns false and runs it once the other kind of view lets go. */
  fun whenFree(holder: Any, use: () -> Unit): Boolean {
    if (heldFrom(holder)) {
      waiting[holder] = use
      return false
    }
    use()
    return true
  }

  fun clear(holder: Any) {
    waiting.remove(holder)
    if (holders.remove(holder) == null) return
    val left = holders.values.lastOrNull()
    if (left != null) {
      ProxyController.getInstance().setProxyOverride(left, { it.run() }) {}
      return
    }
    ProxyController.getInstance().clearProxyOverride({ it.run() }) {}
    val next = waiting.values.toList()
    waiting.clear()
    next.forEach { it() }
  }

  private fun heldFrom(holder: Any) = holders.keys.any { it.javaClass != holder.javaClass }
}
