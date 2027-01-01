import {
  readSignInTerminal,
  SIGN_IN_TERMINAL_KEYS,
} from "@t3tools/client-runtime/sign-in-terminal";
import { msg, T, useGT, useMessages } from "gt-react";
import { CheckIcon, CopyIcon, ExternalLinkIcon } from "lucide-react";
import { useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { ensureLocalApi } from "../../localApi";
import { Button } from "../ui/button";
import { CopySignInLinkButton } from "./ProviderAuthenticationSection";

function CopyCodeButton({
  code,
  onError,
}: {
  readonly code: string;
  readonly onError: () => void;
}) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: {
      target: "Provider sign-in code",
      unavailableMessage: msg("The clipboard isn't available here."),
      failureMessage: msg("Could not copy the sign-in code."),
    },
    onError,
  });
  return (
    <Button
      size="sm"
      variant="outline"
      aria-label={gt`Copy the code ${{ code }}`}
      onClick={() => copyToClipboard(code, undefined)}
    >
      <code className="font-mono">{code}</code>
      {isCopied ? <CheckIcon /> : <CopyIcon />}
    </Button>
  );
}

/** What a sign-in's terminal asks for, as buttons, and the keys that a phone's keyboard lacks. */
export function SignInTerminalActions({
  output,
  onKey,
}: {
  readonly output: string;
  readonly onKey: (data: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { url, code } = readSignInTerminal(output);
  const [error, setError] = useState<string | null>(null);
  const openPage = (page: string) =>
    ensureLocalApi()
      .shell.openExternal(page)
      .then(() => setError(null))
      .catch(() =>
        setError(gt`Could not open the sign-in page. Copy the link and open it in your browser.`),
      );
  return (
    <>
      {url === null && code === null ? null : (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {url === null ? null : (
            <>
              <Button size="sm" onClick={() => void openPage(url)}>
                <T>Open sign-in page</T>
                <ExternalLinkIcon />
              </Button>
              <CopySignInLinkButton
                url={url}
                onError={() => setError(gt`Could not copy the sign-in link.`)}
              />
            </>
          )}
          {code === null ? null : (
            <CopyCodeButton
              code={code}
              onError={() => setError(gt`Could not copy the sign-in code.`)}
            />
          )}
        </div>
      )}
      <div className="mt-2 hidden flex-wrap gap-2 pointer-coarse:flex">
        {SIGN_IN_TERMINAL_KEYS.map(({ id, glyph, name, data }) => (
          <Button
            key={id}
            size="sm"
            variant="outline"
            aria-label={m(name)}
            onClick={() => onKey(data)}
          >
            {glyph}
          </Button>
        ))}
      </div>
      {error ? (
        <p role="alert" className="mt-2 text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </>
  );
}
