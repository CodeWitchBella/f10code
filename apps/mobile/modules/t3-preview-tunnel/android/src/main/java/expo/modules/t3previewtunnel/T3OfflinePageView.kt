package expo.modules.t3previewtunnel

import android.annotation.SuppressLint
import android.content.Context
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.os.SystemClock
import android.view.GestureDetector
import android.view.MotionEvent
import android.webkit.ConsoleMessage
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.ProxyConfig
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import java.io.ByteArrayInputStream

/**
 * Shows one HTML file from the app's loopback bridge with its scripts running and nothing to
 * reach: `http://127.0.0.1:<port>/<secret>/` is all it can load. The page is hostile until proven
 * otherwise, and its content policy alone leaves ways out, each closed here:
 * - `<link rel=dns-prefetch>` looks up any name, which is enough to send data. Only the bridge's
 *   `Connection-Allowlist` stops that, from Chromium 152 on ([MIN_WEBVIEW]).
 * - `<link rel=preconnect>` ignores the policy, so the proxy override sends every other address to
 *   a port no app can listen on.
 * - WebRTC ignores the policy and the proxy. `Connection-Allowlist` blocks it; as a second layer a
 *   script that runs before each document removes it.
 * - `javascript:` frames skip that script. The bridge's `require-trusted-types-for` refuses them,
 *   and only documents that ran the script have a policy that lets other string code through.
 * Without the header, the proxy or the script the view doesn't load ([supported], [onUnavailable]).
 */
@SuppressLint("SetJavaScriptEnabled", "ViewConstructor")
class T3OfflinePageView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  override val shouldUseAndroidLayout = true

  private val onLoaded by EventDispatcher()
  private val onFailed by EventDispatcher()
  private val onUnavailable by EventDispatcher()
  private val onOpenLink by EventDispatcher()
  private val main = Handler(Looper.getMainLooper())
  private var webView: WebView? = null
  private var url: String? = null
  private var generation = 0
  private var hold: Hold? = null
  private var linkOpenedAt = 0L

  fun setUrl(url: String) {
    if (url == this.url) return
    this.url = url
    if (isAttachedToWindow) open()
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    open()
  }

  override fun onDetachedFromWindow() {
    super.onDetachedFromWindow()
    close()
  }

  fun close() {
    generation += 1
    // Connections the page asked for last can still be on their way after it is gone, so the
    // override that stops them goes later.
    webView?.let {
      removeView(it)
      it.destroy()
    }
    webView = null
    hold?.let { main.postDelayed({ WebViewProxy.clear(it) }, HOLD_AFTER_CLOSE_MS) }
    hold = null
  }

  private fun open() {
    close()
    val url = url ?: return
    val match = BASE.find(url)
    if (match == null || !supported()) {
      onUnavailable(mapOf())
      return
    }
    val base = match.value
    val opening = generation
    val config = ProxyConfig.Builder()
      .addProxyRule("127.0.0.1:$DEAD_PORT")
      .removeImplicitRules()
      .addBypassRule(match.groupValues[1])
      .build()
    val hold = Hold().also { hold = it }
    val held = runCatching {
      WebViewProxy.set(hold, config) {
        main.post { if (opening == generation) load(url, base) }
      }
    }.getOrDefault(false)
    if (!held) onUnavailable(mapOf())
  }

  /** One tap can arrive as a touch, a navigation and a new window. */
  private fun openLink(url: String) {
    val now = SystemClock.uptimeMillis()
    if (now - linkOpenedAt < 1000) return
    linkOpenedAt = now
    onOpenLink(mapOf("url" to url))
  }

  /** Reports the tapped link's address, if a link was tapped; [open] shows the page's own files. */
  private fun openTappedLink(view: WebView, base: String, open: (String) -> Unit = {}) {
    if (view.hitTestResult.type !in LINKS) return
    view.requestFocusNodeHref(
      Handler(Looper.getMainLooper()) { message ->
        message.data.getString("url")?.let {
          if (it.startsWith(base) && !isPdf(Uri.parse(it))) open(it) else openLink(it)
        }
        true
      }.obtainMessage()
    )
  }

  @SuppressLint("ClickableViewAccessibility")
  private fun load(url: String, base: String) {
    val webView = WebView(context)
    this.webView = webView
    WebViewCompat.addDocumentStartJavaScript(webView, BEFORE_PAGE, setOf("*"))
    webView.settings.apply {
      javaScriptEnabled = true
      domStorageEnabled = false
      allowFileAccess = false
      allowContentAccess = false
      setGeolocationEnabled(false)
      mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
      mediaPlaybackRequiresUserGesture = true
      cacheMode = WebSettings.LOAD_NO_CACHE
      setSupportMultipleWindows(true)
      useWideViewPort = true
      loadWithOverviewMode = true
      builtInZoomControls = true
      displayZoomControls = false
    }
    webView.webViewClient = object : WebViewClient() {
      override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
        // Frames answer to the page's policy.
        if (!request.isForMainFrame) return false
        val target = request.url.toString()
        if (target.startsWith(base) && !isPdf(request.url)) return false
        if (request.hasGesture() && !request.isRedirect) openLink(target)
        return true
      }

      override fun shouldInterceptRequest(
        view: WebView,
        request: WebResourceRequest
      ): WebResourceResponse? {
        val inside = request.url.toString().startsWith(base) || request.url.scheme in INLINE
        return if (inside) null else refused()
      }

      override fun onPageFinished(view: WebView, url: String?) = onLoaded(mapOf())

      override fun onReceivedError(
        view: WebView,
        request: WebResourceRequest,
        error: WebResourceError
      ) {
        if (request.isForMainFrame) onFailed(mapOf())
      }

      override fun onReceivedHttpError(
        view: WebView,
        request: WebResourceRequest,
        errorResponse: WebResourceResponse
      ) {
        if (request.isForMainFrame) onFailed(mapOf())
      }

      override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
        main.post {
          if (webView === view) {
            close()
            onFailed(mapOf())
          }
        }
        return true
      }
    }
    webView.webChromeClient = object : WebChromeClient() {
      override fun onCreateWindow(
        view: WebView,
        isDialog: Boolean,
        isUserGesture: Boolean,
        resultMsg: Message
      ): Boolean {
        if (isUserGesture) openTappedLink(view, base, view::loadUrl)
        return false
      }

      // The log would keep the page's secret address.
      override fun onConsoleMessage(message: ConsoleMessage) = true
    }
    // `Connection-Allowlist` can drop a link's navigation before the client hears of it.
    val taps = GestureDetector(
      context,
      object : GestureDetector.SimpleOnGestureListener() {
        override fun onSingleTapUp(event: MotionEvent): Boolean {
          // The view learns what was touched from the page's process; before this answer it still
          // names the previous link.
          webView.evaluateJavascript("0") { openTappedLink(webView, base) }
          return false
        }
      }
    )
    webView.setOnTouchListener { _, event ->
      taps.onTouchEvent(event)
      false
    }
    addView(webView, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
    webView.loadUrl(url)
  }

  private class Hold

  companion object {
    private const val HOLD_AFTER_CLOSE_MS = 1000L
    private val BASE = Regex("^(http://127\\.0\\.0\\.1:\\d+)/[A-Za-z0-9_-]{22}/")
    private val INLINE = setOf("data", "blob", "about")
    private val LINKS = setOf(
      WebView.HitTestResult.SRC_ANCHOR_TYPE,
      WebView.HitTestResult.SRC_IMAGE_ANCHOR_TYPE,
      WebView.HitTestResult.EMAIL_TYPE
    )
    /** Below 1024, so no app can listen there and receive what the page sends. */
    private const val DEAD_PORT = 9

    /**
     * The policy names the sinks that run code in this document; `javascript:` addresses come as
     * `Location href`. It runs in the page's world, so it calls nothing the page can replace.
     * There are no windows here, so one for a file of the page's own opens in its place
     * unless a frame has that name.
     */
    private const val BEFORE_PAGE =
      "for(const k of Object.getOwnPropertyNames(window))if(/^(webkit)?RTC/.test(k))delete window[k];" +
        "try{const {apply}=Reflect,{startsWith}=String.prototype,sinks={__proto__:null,eval:1,Function:1," +
        "'Window setTimeout':1,'Window setInterval':1,'HTMLScriptElement text':1," +
        "'HTMLScriptElement textContent':1,'HTMLScriptElement innerText':1,'SVGScriptElement text':1};" +
        "trustedTypes.createPolicy('default',{createHTML:s=>s,createScriptURL:s=>s," +
        "createScript:(s,t,k)=>sinks[k]||apply(startsWith,k,['Element on'])?s:null})}catch(e){}" +
        "if(self===top){const o=open,place=n=>!n||!/^_(self|parent|top)$/i.test(n)&&" +
        "![...document.querySelectorAll('iframe,frame')].some(f=>f.name===String(n));window.open=(u='',n,...r)=>{" +
        "try{const t=new URL(u,document.baseURI).href;if(u!==''&&place(n)&&t.startsWith(location.href.split('/',4).join('/')+'/')){location.href=t;return null}}catch(e){}" +
        "return o(u,n,...r)}}"

    /** WebView can't show one; the app's viewer does. */
    private fun isPdf(url: Uri) = url.path?.endsWith(".pdf", ignoreCase = true) == true

    private fun refused() =
      WebResourceResponse(
        "text/plain",
        "utf-8",
        403,
        "Forbidden",
        emptyMap(),
        ByteArrayInputStream(ByteArray(0))
      )

    /**
     * The first one that follows `Connection-Allowlist`. This checks the version, not the behavior:
     * a WebView with version numbers of its own, or one where Google switched the header off, still
     * passes and then leaks through `dns-prefetch`.
     */
    private const val MIN_WEBVIEW = 152

    fun supported() =
      (WebView.getCurrentWebViewPackage()?.versionName?.substringBefore('.')?.toIntOrNull() ?: 0) >=
        MIN_WEBVIEW &&
        WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT) &&
        WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)
  }
}
