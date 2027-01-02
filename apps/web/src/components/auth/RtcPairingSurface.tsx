import { useAtomValue } from "@effect/atom-react";
import {
  ConnectionBlockedError,
  ConnectionTransientError,
  PAIRING_CODE_HINT,
  PAIRING_CODE_PLACEHOLDER,
  pairingCodeProblem,
} from "@t3tools/client-runtime/connection";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { formatPairingAppLink, formatPairingCode } from "@t3tools/shared/rtc/pairingLink";
import { useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";

import { DESKTOP_DOWNLOAD_URL } from "../../branding";
import { requestConfirmDialog } from "../../confirmDialog";
import { ConfirmDialogHost } from "../ConfirmDialogHost";
import { environmentCatalog } from "../../connection/catalog";
import { defaultDeviceLabel } from "../../connection/clientMetadata";
import { connectRtcPairing } from "../../connection/onboarding";
import { currentClientMetadata } from "../../connection/platform";
import { isElectron } from "../../env";
import { hostedNtfyRefusal } from "../../hostedApp";
import type { RtcPairingHost, RtcPairingRequest } from "../../rtc/rtcPairingGate";
import { savedEncryptedPairingLabel } from "../../rtc/rtcRepair";
import { useAtomCommand } from "../../state/use-atom-command";
import { rtcPairingLinkRefusal } from "../settings/ConnectionsSettings.logic";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { StandalonePage, StandalonePageHeader } from "../ui/standalone-page";
import { HostedTrustNotice } from "./HostedTrustNotice";

const isBlocked = Schema.is(ConnectionBlockedError);
const isTransient = Schema.is(ConnectionTransientError);

type Status = "confirm" | "pairing" | "paired" | "error";

/** Hands the link to the desktop app, never with its code: the person types that there. */
function OpenInDesktopApp({
  request,
  offered = true,
}: {
  /** False hides it but remembers that the app was chosen, so its code is there after an error. */
  readonly offered?: boolean;
  readonly request: Extract<RtcPairingRequest, { _tag: "Valid" | "NeedsCode" }>;
}) {
  const [chosen, setChosen] = useState(false);
  const { deviceType, os } = currentClientMetadata();
  // F10's desktop app is for Linux only, and Android opens these links in its own app.
  if (!offered || isElectron || deviceType !== "desktop" || os !== "Linux") return null;
  return (
    <div className="mt-6 border-t border-border/70 pt-5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Button
          size="sm"
          variant="outline"
          render={<a href={formatPairingAppLink(request.fragment)} />}
          onClick={() => setChosen(true)}
        >
          <T>Open in the desktop app</T>
        </Button>
        <a
          className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
          href={DESKTOP_DOWNLOAD_URL}
          rel="noreferrer"
          target="_blank"
        >
          <T>Get the desktop app</T>
        </a>
      </div>
      <div aria-live="polite" className="text-xs text-muted-foreground">
        {!chosen ? null : request._tag === "Valid" ? (
          <div className="mt-3 space-y-1.5">
            <p>
              <T>The app opens with the link filled in. Type this code there:</T>
            </p>
            <code
              data-broadcast-private
              className="block font-mono text-sm tracking-wider text-foreground select-all"
            >
              {formatPairingCode(request.fragment.token)}
            </code>
          </div>
        ) : (
          <p className="mt-3">
            <T>
              The app opens with the link filled in. Type the code that was shown next to the link
              when it was created.
            </T>
          </p>
        )}
      </div>
    </div>
  );
}

/** Pairs with an environment from an end-to-end encrypted (RTC) pairing link opened at /pair. */
export function RtcPairingSurface({
  request,
  host,
}: {
  readonly request: RtcPairingRequest;
  readonly host: RtcPairingHost;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const pair = useAtomCommand(connectRtcPairing, { reportFailure: false });
  const savedEntries = useAtomValue(environmentCatalog.catalogValueAtom).entries;
  const [label, setLabel] = useState(() => defaultDeviceLabel(currentClientMetadata()));
  const [status, setStatus] = useState<Status>("confirm");
  const [errorMessage, setErrorMessage] = useState("");
  const [linkMayBeUsed, setLinkMayBeUsed] = useState(false);
  const [code, setCode] = useState("");
  const [codeError, setCodeError] = useState<string | null>(null);
  const openApp = () => void navigate({ to: "/", replace: true });

  if (request._tag !== "Valid" && request._tag !== "NeedsCode") {
    return (
      <StandalonePage>
        <StandalonePageHeader
          title={request._tag === "Guest" ? gt`Not a pairing link` : gt`Pairing link not valid`}
          description={m(rtcPairingLinkRefusal(request))}
        />
        <div className="mt-6">
          <Button size="sm" variant="outline" onClick={openApp}>
            <T>Open app</T>
          </Button>
        </div>
      </StandalonePage>
    );
  }

  const ntfyHost = new URL(request.fragment.nt).host;

  if (host === "signed-out") {
    return (
      <StandalonePage>
        <StandalonePageHeader
          title={gt`Sign in first`}
          description={gt`This page is served by an environment this browser isn't signed in to, so it can't save another environment. Sign in to it first and open the link again, or paste the link into Add environment in the desktop app.`}
        />
        <OpenInDesktopApp request={request} />
      </StandalonePage>
    );
  }

  const refusal = hostedNtfyRefusal(request.fragment.nt);
  if (refusal !== null) {
    return (
      <StandalonePage>
        <StandalonePageHeader title={gt`This link doesn't work here`} description={m(refusal)} />
        <div className="mt-6">
          <Button size="sm" variant="outline" onClick={openApp}>
            <T>Open app</T>
          </Button>
        </div>
        <OpenInDesktopApp request={request} />
      </StandalonePage>
    );
  }

  const needsCode = request._tag === "NeedsCode";

  const submit = async () => {
    const problem = needsCode ? pairingCodeProblem(code) : null;
    setCodeError(problem === null ? null : m(problem));
    if (problem !== null) return;
    const saved = savedEncryptedPairingLabel(savedEntries.get(request.fragment.env));
    if (
      saved !== null &&
      (await requestConfirmDialog(
        gt`Replace the encrypted pairing for ${{ environment: saved }}?`,
        {
          variant: "destructive",
        },
      )) !== true
    ) {
      return;
    }
    setStatus("pairing");
    setErrorMessage("");
    const trimmed = label.trim();
    const result = await pair({
      pairingLink: `#${new URLSearchParams({ ...request.fragment }).toString()}`,
      ...(needsCode ? { pairingCode: code } : {}),
      ...(trimmed ? { label: trimmed } : {}),
      ...(saved === null ? {} : { replaceRtcPairing: true }),
    });
    if (result._tag === "Success") {
      setStatus("paired");
      return;
    }
    const error = squashAtomCommandFailure(result);
    setErrorMessage(
      error instanceof Error
        ? (thrownErrorMessage(error, m) ?? error.message)
        : gt`Pairing failed.`,
    );
    // A refusal doesn't use up the link's code. A pairing whose keys couldn't be stored did, and one
    // that timed out or lost its connection may have; with a typed code, no answer says so itself.
    setLinkMayBeUsed(
      isBlocked(error)
        ? error.failureCause === "rtc_keys_missing"
        : !(needsCode && isTransient(error) && error.failureCause === "rtc_no_answer"),
    );
    setStatus("error");
  };

  return (
    <StandalonePage>
      {/* /pair is shell-less, so the app's host isn't mounted for the replace confirmation. */}
      <ConfirmDialogHost />
      <StandalonePageHeader
        title={
          status === "paired"
            ? gt`Environment paired`
            : status === "error"
              ? gt`Pairing failed`
              : gt`Pair with an environment?`
        }
        description={
          status === "paired"
            ? gt`The environment is saved on this device and is connecting end-to-end encrypted.`
            : status === "pairing"
              ? gt`Pairing over an end-to-end encrypted connection. This can take up to half a minute.`
              : gt`This link adds an environment to this device over an end-to-end encrypted connection. Continue only if you trust whoever sent it.`
        }
      />

      <div className="mt-5 rounded-lg border border-border/70 bg-background/55 px-3 py-3 text-xs leading-relaxed text-muted-foreground">
        <T>
          Signaling server:{" "}
          <span className="font-mono text-foreground/80">
            <Var>{ntfyHost}</Var>
          </span>
          . It passes messages along but can't read the connection.
        </T>
      </div>

      {status === "confirm" ? <HostedTrustNotice className="mt-5" /> : null}

      {status === "confirm" || status === "error" ? (
        <div className="mt-5 space-y-2">
          {needsCode ? (
            <div className="space-y-2 pb-3">
              <label className="text-sm font-medium" htmlFor="rtc-pairing-code">
                <T>Pairing code</T>
              </label>
              <Input
                id="rtc-pairing-code"
                aria-describedby="rtc-pairing-code-help"
                aria-invalid={codeError !== null}
                autoComplete="off"
                autoFocus
                data-broadcast-field
                nativeInput
                onChange={(event) => {
                  setCode(event.currentTarget.value);
                  setCodeError(null);
                }}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                  event.preventDefault();
                  void submit();
                }}
                placeholder={PAIRING_CODE_PLACEHOLDER}
                spellCheck={false}
                value={code}
              />
              <p
                id="rtc-pairing-code-help"
                role={codeError === null ? undefined : "alert"}
                className={
                  codeError === null ? "text-xs text-muted-foreground" : "text-xs text-destructive"
                }
              >
                {codeError ?? m(PAIRING_CODE_HINT)}
              </p>
            </div>
          ) : null}
          <label className="text-sm font-medium" htmlFor="rtc-pairing-label">
            <T>This device's name</T>
          </label>
          <Input
            id="rtc-pairing-label"
            autoComplete="off"
            maxLength={80}
            nativeInput
            onChange={(event) => setLabel(event.currentTarget.value)}
            spellCheck={false}
            value={label}
          />
          <p className="text-xs text-muted-foreground">
            <T>Used when the pairing link has no label.</T>
          </p>
        </div>
      ) : null}

      {status === "error" ? (
        <Alert variant="error" className="mt-5">
          <AlertDescription>
            {errorMessage}
            {linkMayBeUsed ? (
              <>
                {" "}
                <T>
                  If the environment already accepted this link, ask for a new one before retrying.
                </T>
              </>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}

      <div className="mt-6 flex flex-wrap gap-2">
        {status === "confirm" || status === "error" ? (
          <>
            <Button size="sm" onClick={() => void submit()}>
              {status === "error"
                ? gt`Try again`
                : gt({ context: "verb, button that pairs this device with an environment" })`Pair`}
            </Button>
            <Button size="sm" variant="outline" onClick={openApp}>
              <T>Cancel</T>
            </Button>
          </>
        ) : status === "pairing" ? (
          <Button disabled size="sm">
            <T>Pairing...</T>
          </Button>
        ) : (
          <Button size="sm" onClick={openApp}>
            <T>Open app</T>
          </Button>
        )}
      </div>
      <OpenInDesktopApp request={request} offered={status === "confirm" || status === "error"} />
    </StandalonePage>
  );
}
