import { splitRtcPairingLink } from "@t3tools/shared/rtc/pairingLink";
import * as Option from "effect/Option";
import { T, useGT } from "gt-react";
import { CheckIcon, CopyIcon } from "lucide-react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { QRCodeSvg } from "../ui/qr-code";
import { stackedThreadToast, toastManager } from "../ui/toast";

function CopyRow({
  value,
  valueClassName,
  copyLabel,
  failedTitle,
}: {
  readonly value: string;
  readonly valueClassName: string;
  readonly copyLabel: string;
  readonly failedTitle: string;
}) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    onError: (error) =>
      toastManager.add(
        stackedThreadToast({ type: "error", title: failedTitle, description: error.message }),
      ),
  });
  return (
    <div className="flex w-full min-w-0 items-center gap-2 rounded-lg border border-border/60 bg-muted/30 px-2.5 py-1.5">
      <code data-broadcast-private className={cn("min-w-0 flex-1 font-mono", valueClassName)}>
        {value}
      </code>
      <Button
        size="xs"
        variant="ghost"
        className="shrink-0"
        onClick={() => copyToClipboard(value, undefined)}
      >
        {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
        {isCopied ? gt`Copied` : copyLabel}
      </Button>
    </div>
  );
}

/**
 * An encrypted pairing link the gateway issued. The QR code holds all of it, so a scan pairs in one
 * step; as text, the link and its one-time code are apart, so a leaked link alone can't pair.
 */
export function PairingLinkShare({
  url,
  qrSize,
  className,
}: {
  readonly url: string;
  readonly qrSize: number;
  readonly className?: string;
}) {
  const gt = useGT();
  const text = Option.getOrNull(splitRtcPairingLink(url));
  return (
    <div className={cn("flex flex-col gap-4", className)}>
      <div className="flex shrink-0 flex-col items-center gap-2 self-center">
        <div className="w-fit rounded-xl bg-white p-3">
          <QRCodeSvg
            value={url}
            size={qrSize}
            level="L"
            marginSize={1}
            title={gt`Pairing link. Scan to open on another device`}
          />
        </div>
        <p className="max-w-52 text-center text-2xs text-muted-foreground">
          <T>The QR code includes the pairing code, so don't share a picture of it.</T>
        </p>
      </div>
      {text === null ? null : (
        <div className="flex w-full min-w-0 flex-1 flex-col gap-2">
          <p className="text-xs text-muted-foreground">
            <T>Or open this link there and type the code:</T>
          </p>
          <CopyRow
            value={text.link}
            valueClassName="truncate text-2xs text-muted-foreground"
            copyLabel={gt`Copy link`}
            failedTitle={gt`Could not copy pairing URL`}
          />
          <CopyRow
            value={text.code}
            valueClassName="text-sm tracking-wider text-foreground"
            copyLabel={gt({ context: "pairing code" })`Copy code`}
            failedTitle={gt`Could not copy the pairing code`}
          />
          <p className="text-xs text-muted-foreground">
            <T>Don't send the two together: whoever has both can pair.</T>
          </p>
        </div>
      )}
    </div>
  );
}
