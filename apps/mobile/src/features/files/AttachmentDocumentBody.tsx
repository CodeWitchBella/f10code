import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { VmPageBlockedHost } from "@t3tools/contracts/vm";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { EmptyState } from "../../components/ui/EmptyState";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { PageBlockedNotice } from "../vm-access/PageBlockedNotice";
import { useContentTopInset } from "../../components/ui/useBarInset";
import type { useAttachmentDocument } from "../../lib/attachmentDocument";
import { usePageSealing } from "../../lib/pageSealing";
import { HtmlRenderWebView } from "../threads/HtmlRenderWebView";
import { UnsealedPageCard } from "../threads/UnsealedPageCard";
import { AudioFilePreview } from "./AudioFilePreview";
import { DelimitedFilePreview } from "./DelimitedFilePreview";
import { EpubFilePreview } from "./EpubFilePreview";
import { FileMarkdownPreview } from "./FileMarkdownPreview";
import { FilePreviewLoading, FilePreviewNotice } from "./FilePreviewFeedback";
import { SourceFileSurface } from "./SourceFileSurface";
import { WorkspaceFileWebPreview } from "./WorkspaceFileWebPreview";

export function nativeViewerKind(kind: ReturnType<typeof useAttachmentDocument>["kind"]) {
  if (kind === "image") return "image" as const;
  if (kind === "pdf") return "pdf" as const;
  if (kind === "video" || kind === "unsupported") return "document" as const;
  return null;
}

function HtmlRenderDocument(props: {
  readonly pageId: string;
  readonly thread: ScopedThreadRef | null;
  readonly source: ScopedThreadRef | null;
  readonly uri: string;
  readonly title: string;
  readonly blockedHosts: ReadonlyArray<VmPageBlockedHost> | undefined;
  readonly onReload: () => void;
  readonly onCite?: ((text: string) => boolean) | undefined;
  readonly onLoad?: () => void;
  readonly onLoadError?: () => void;
}) {
  const insets = useSafeAreaInsets();
  const { heldBack, vmPage } = usePageSealing(props.pageId, props.thread);
  return heldBack ? (
    <View className="flex-1 items-center justify-center bg-sheet px-6">
      <UnsealedPageCard pageId={props.pageId} />
    </View>
  ) : (
    <View className="flex-1">
      <HtmlRenderWebView
        uri={props.uri}
        title={props.title}
        nested={false}
        vmPage={vmPage}
        onCite={props.onCite}
        {...(props.onLoad ? { onLoad: props.onLoad } : {})}
        {...(props.onLoadError ? { onLoadError: props.onLoadError } : {})}
      />
      {props.blockedHosts === undefined || props.source === null ? null : (
        <View className="bg-sheet" style={{ paddingBottom: insets.bottom }}>
          <PageBlockedNotice
            threadRef={props.source}
            blockedHosts={props.blockedHosts}
            onAllowed={props.onReload}
            className="border-t border-border px-4 py-1"
          />
        </View>
      )}
    </View>
  );
}

export function AttachmentDocumentBody(props: {
  readonly document: Pick<
    ReturnType<typeof useAttachmentDocument>,
    | "kind"
    | "activeMode"
    | "uri"
    | "blockedHosts"
    | "content"
    | "table"
    | "error"
    | "needsText"
    | "retry"
    | "revision"
  > &
    Partial<Pick<ReturnType<typeof useAttachmentDocument>, "loadEvents">>;
  readonly name: string;
  readonly environmentId: EnvironmentId | null;
  readonly onCite?: ((text: string) => boolean) | undefined;
  /** The page and the thread it is shown in, for an `html_render` page. */
  readonly htmlRender: {
    readonly pageId: string;
    readonly thread: ScopedThreadRef | null;
    /** The thread that made it. */
    readonly source: ScopedThreadRef | null;
  } | null;
  readonly nativeViewer: "pending" | "open" | "unavailable" | null;
  readonly nativeError: string | null;
  readonly onOpenNative: () => void;
}) {
  const { document } = props;
  const gt = useGT();
  const headerInset = useContentTopInset();
  if (document.error) {
    return (
      <View className="flex-1 items-center justify-center bg-sheet px-6">
        <EmptyState
          title={gt`File unavailable`}
          detail={document.error}
          actionLabel={gt`Try again`}
          onAction={document.retry}
        />
      </View>
    );
  }
  if (props.nativeViewer !== null && props.nativeViewer !== "unavailable") {
    return <FilePreviewLoading message={gt`Opening in file viewer...`} />;
  }
  // ZIP text entries are read into memory and have no file URI.
  if (document.needsText ? !document.content : !document.uri) {
    return <FilePreviewLoading message={gt`Loading file...`} />;
  }
  if (document.needsText && document.content) {
    const { content, table } = document;
    return (
      <View className="flex-1 bg-sheet" style={{ paddingTop: content.truncated ? headerInset : 0 }}>
        {content.truncated ? (
          <FilePreviewNotice title={gt`Partial file`}>
            {gt`Preview limited to the first 1 MB. Save or share the file to read it in full.`}
          </FilePreviewNotice>
        ) : null}
        {table && document.activeMode === "table" ? (
          <DelimitedFilePreview table={table} />
        ) : document.activeMode === "markdown" && props.environmentId ? (
          <FileMarkdownPreview
            cwd=""
            relativePath=""
            environmentId={props.environmentId}
            threadId={null}
            markdown={content.text}
            captured
          />
        ) : (
          <SourceFileSurface contents={content.text} path={props.name} selectable />
        )}
      </View>
    );
  }
  if (!document.uri) return null;
  if (document.kind === "epub")
    return (
      <EpubFilePreview
        key={document.uri}
        uri={document.uri}
        name={props.name}
        {...document.loadEvents}
      />
    );
  if (document.kind === "audio") {
    return (
      <AudioFilePreview
        key={document.revision}
        uri={document.uri}
        environmentId={props.environmentId}
        onRetry={document.retry}
      />
    );
  }
  if (document.kind === "html") {
    return props.htmlRender ? (
      <HtmlRenderDocument
        key={document.uri}
        {...props.htmlRender}
        uri={document.uri}
        title={props.name}
        blockedHosts={document.blockedHosts}
        onReload={document.retry}
        onCite={props.onCite}
        {...document.loadEvents}
      />
    ) : (
      <WorkspaceFileWebPreview uri={document.uri} {...document.loadEvents} />
    );
  }
  return (
    <View className="flex-1 items-center justify-center bg-sheet px-6">
      <EmptyState
        title={gt`No preview for this file`}
        detail={
          props.nativeError ??
          gt`No app on this device can show this format. Save or share it to open it elsewhere.`
        }
        actionLabel={gt`Try again`}
        onAction={props.onOpenNative}
      />
    </View>
  );
}
