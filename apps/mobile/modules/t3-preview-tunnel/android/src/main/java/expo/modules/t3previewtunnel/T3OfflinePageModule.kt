package expo.modules.t3previewtunnel

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class T3OfflinePageModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("T3OfflinePage")

    Function("supported") { T3OfflinePageView.supported() }

    View(T3OfflinePageView::class) {
      Events("onLoaded", "onFailed", "onUnavailable", "onOpenLink")

      OnViewDestroys { view: T3OfflinePageView -> view.close() }

      Prop("url") { view: T3OfflinePageView, url: String -> view.setUrl(url) }
    }
  }
}
