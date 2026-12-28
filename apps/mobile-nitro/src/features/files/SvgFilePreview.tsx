import { msg } from "gt-i18n";
import { useMemo, useState } from "react";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useTheme } from "../../ui/theme.ts";
import { WebView } from "../../ui/WebView.tsx";
import { ListMessage } from "../forge/ForgeUI.tsx";

function svgDocument(svg: string, background: string): string {
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=6,user-scalable=yes"><style>html,body{margin:0;width:100%;height:100%;display:flex;align-items:center;justify-content:center;background:${background};overflow:auto;}svg{max-width:100%;max-height:100%;height:auto;width:auto;display:block;}</style></head><body>${svg}</body></html>`;
}

/**
 * An SVG that a VM thread's agent wrote, which must load nothing: an address in it could carry what
 * the agent read. A browser loads nothing for an SVG shown as an image, and the policy holds that.
 */
function guestSvgDocument(svg: string, background: string): string {
  return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=6,user-scalable=yes"><style>html,body{margin:0;width:100%;height:100%;display:flex;align-items:center;justify-content:center;background:${background};overflow:auto;}img{max-width:100%;max-height:100%;display:block;}</style></head><body><img alt="" src="data:image/svg+xml,${encodeURIComponent(svg.replace(/[\uD800-\uDFFF]/gu, ""))}"></body></html>`;
}

/** Crisp, pinch-zoomable sandboxed SVG viewer (JavaScript disabled). */
export function SvgFilePreview(props: {
  /** Whether it is the host's or the user's own, not a VM thread's. */
  readonly hostFile: boolean;
  readonly svg?: string | null;
  readonly url?: string | null;
}) {
  const theme = useTheme();
  const m = useMessages();
  const [failed, setFailed] = useState(false);

  const source = useMemo(() => {
    if (props.svg !== undefined && props.svg !== null) {
      const document = props.hostFile ? svgDocument : guestSvgDocument;
      return { html: document(props.svg, theme.card) };
    }
    if (props.url !== undefined && props.url !== null) {
      return { url: props.url };
    }
    return null;
  }, [props.hostFile, props.svg, props.url, theme.card]);

  if (source === null) {
    return <ListMessage icon="ellipsis" title={m(msg("Loading file..."))} />;
  }

  if (failed) {
    return (
      <ListMessage
        icon="exclamationmark.triangle"
        title={m(msg("No preview for this file"))}
        detail={m(msg("The file could not be rendered."))}
      />
    );
  }

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.card }}>
      <WebView
        source={source}
        allowedURLs={["about:blank", ...(props.url ? [props.url] : [])]}
        javaScriptEnabled={false}
        ephemeral
        onLoadError={() => setFailed(true)}
        layout={{ flex: 1 }}
      />
    </View>
  );
}
