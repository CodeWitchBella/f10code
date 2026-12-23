package expo.modules.t3previewtunnel

import androidx.webkit.ProxyConfig
import androidx.webkit.ProxyController

/**
 * Android has one proxy override for every WebView in the app. Whoever holds it keeps it: a tunnel
 * that replaced an offline page's override would put that page back on the network.
 * Main thread only.
 */
internal object WebViewProxy {
  private var kind: Class<*>? = null
  private val holders = mutableSetOf<Any>()

  /** False while another kind of view holds the override. Views of one kind share it. */
  fun set(holder: Any, config: ProxyConfig, onSet: Runnable): Boolean {
    if (holders.isNotEmpty() && kind != holder.javaClass) return false
    ProxyController.getInstance().setProxyOverride(config, { it.run() }, onSet)
    kind = holder.javaClass
    holders.add(holder)
    return true
  }

  fun clear(holder: Any) {
    if (!holders.remove(holder) || holders.isNotEmpty()) return
    kind = null
    ProxyController.getInstance().clearProxyOverride({ it.run() }) {}
  }
}
