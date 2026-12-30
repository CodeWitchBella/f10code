import { useAtomValue } from "@effect/atom-react";
import type { RtcPairingLinkFragment } from "@t3tools/contracts/rtc";
import { ConnectionBlockedError } from "@t3tools/client-runtime/connection";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { ConfirmDialogHost } from "../ConfirmDialogHost";
import { environmentCatalog } from "../../connection/catalog";
import { defaultDeviceLabel } from "../../connection/clientMetadata";
import { connectRtcPairing } from "../../connection/onboarding";
import { currentClientMetadata } from "../../connection/platform";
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

type Status = "confirm" | "pairing" | "paired" | "error";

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
  const [refused, setRefused] = useState(false);
  const openApp = () => void navigate({ to: "/", replace: true });

  if (request._tag !== "Valid") {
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
      </StandalonePage>
    );
  }

  const submit = async () => {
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
      pairingLink: formatFragment(request.fragment),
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
    // that timed out or lost its connection may have.
    setRefused(isBlocked(error) && error.failureCause !== "rtc_keys_missing");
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
            {refused ? null : (
              <>
                {" "}
                <T>
                  If the environment already accepted this link, ask for a new one before retrying.
                </T>
              </>
            )}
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
    </StandalonePage>
  );
}

function formatFragment(fragment: RtcPairingLinkFragment) {
  return `#${new URLSearchParams({ ...fragment }).toString()}`;
}
