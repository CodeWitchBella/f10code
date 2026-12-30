import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isAllowedRtcServiceUrl, isRtcHostPort } from "@t3tools/contracts/rtc";
import type {
  RtcGatewaySettings,
  RtcGatewaySettingsPatch,
  RtcGatewayStatus,
} from "@t3tools/contracts/rtcAuth";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { authEnvironment } from "~/state/auth";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { DraftInput } from "../ui/draft-input";
import { gatewayCommandErrorMessage, isUnsavedByGateway } from "./RtcRemoteAccessSettings.logic";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const FIELD_CLASSNAME = "w-full max-w-full @min-[32rem]/settings-row:w-[min(20rem,50cqw)]";
const DEFAULT_LISTEN = "127.0.0.1:8787";

type Webhooks = NonNullable<RtcGatewayStatus["webhooks"]>;

function ListenerStatus({ webhooks }: { readonly webhooks: Webhooks }) {
  const gt = useGT();
  switch (webhooks.state) {
    case "off":
    case "unknown":
      return null;
    case "listening":
      return gt`Taking deliveries.`;
    case "blocked":
      return gt`Your organization's policy turns webhook tasks off.`;
    case "failed":
      return (
        <span className="text-destructive">
          {webhooks.error === "in_use"
            ? gt`Another program uses this address. Trying again every minute.`
            : webhooks.error === "no_address"
              ? gt`This host doesn't have that address right now. Trying again every minute.`
              : gt`This address can't be opened. Trying again every minute.`}
        </span>
      );
  }
}

/** The gateway's webhook listener: off until the user names an address for it. */
export function GatewayWebhookSettings({
  environmentId,
  webhooks,
  settings,
  canEditSettings,
  onSaved,
  onUnsaved,
}: {
  readonly environmentId: EnvironmentId;
  readonly webhooks: Webhooks;
  readonly settings: RtcGatewaySettings;
  readonly canEditSettings: boolean;
  readonly onSaved: (settings: RtcGatewaySettings) => void;
  /** The settings changed, but may be the old ones again after a restart. */
  readonly onUnsaved: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const searchableSetting = useSearchableSetting();
  const updateSettings = useAtomCommand(authEnvironment.updateGatewaySettings, {
    reportFailure: false,
  });
  const [saving, setSaving] = useState(false);
  const [listenInvalid, setListenInvalid] = useState(false);
  const [publicUrlInvalid, setPublicUrlInvalid] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);

  const readOnly = !canEditSettings || saving;
  const listening = settings.hooksListen !== "";
  const blocked = webhooks.state === "blocked";

  const save = async (patch: RtcGatewaySettingsPatch) => {
    setSaving(true);
    setRefusal(null);
    const result = await updateSettings({ environmentId, input: patch });
    setSaving(false);
    if (result._tag === "Success") {
      onSaved(result.value);
    } else if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      if (isUnsavedByGateway(failure)) onUnsaved();
      setRefusal(gatewayCommandErrorMessage(failure, gt`The settings could not be saved.`, m));
    }
  };

  return (
    <SettingsSection
      {...searchableSetting("gateway-webhooks")}
      description={gt`Lets other services start webhook tasks and workflows on this environment. Only deliveries get in, and each URL carries its own secret token.`}
    >
      {canEditSettings ? null : (
        <p className="px-3 py-2 text-xs text-muted-foreground sm:px-4">
          <T>Read only: only a device that holds every permission can change these settings.</T>
        </p>
      )}
      {refusal === null ? null : (
        <p role="alert" className="px-3 py-2 text-xs text-destructive sm:px-4">
          {refusal}
        </p>
      )}
      <SettingsRow
        title={<label htmlFor="gateway-hooks-listen">{gt`Listen address`}</label>}
        description={gt`The IP address and port on this host that take deliveries, over plain HTTP. For senders on the internet, put an HTTPS proxy or tunnel in front of it.`}
        status={
          listenInvalid ? (
            <span className="text-destructive">
              {gt`Enter an address and port, such as 127.0.0.1:8787.`}
            </span>
          ) : (
            <ListenerStatus webhooks={webhooks} />
          )
        }
        control={
          <div className={cn("flex min-w-0 items-center gap-2", FIELD_CLASSNAME)}>
            <DraftInput
              id="gateway-hooks-listen"
              size="sm"
              className="min-w-0 flex-1"
              value={settings.hooksListen}
              placeholder={gt({ context: "an empty webhook listener field" })`Off`}
              disabled={readOnly || blocked}
              spellCheck={false}
              onCommit={(next) => {
                const trimmed = next.trim();
                const valid = trimmed === "" || isRtcHostPort(trimmed);
                setListenInvalid(!valid);
                if (valid && trimmed !== settings.hooksListen) void save({ hooksListen: trimmed });
              }}
            />
            {readOnly || (blocked && !listening) ? null : (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => {
                  setListenInvalid(false);
                  void save({ hooksListen: listening ? "" : DEFAULT_LISTEN });
                }}
              >
                {listening
                  ? gt({ context: "verb, the webhook listener" })`Turn off`
                  : gt({ context: "verb, the webhook listener" })`Turn on`}
              </Button>
            )}
          </div>
        }
      />
      <SettingsRow
        title={<label htmlFor="gateway-hooks-public-url">{gt`Public address`}</label>}
        description={gt`Optional. The HTTPS address senders use, such as your proxy's. Webhook URLs you copy start with it.`}
        status={
          publicUrlInvalid ? (
            <span className="text-destructive">{gt`Enter an https:// URL.`}</span>
          ) : null
        }
        control={
          <DraftInput
            id="gateway-hooks-public-url"
            size="sm"
            className={FIELD_CLASSNAME}
            value={settings.hooksPublicUrl ?? ""}
            placeholder="https://hooks.example.com"
            disabled={readOnly}
            spellCheck={false}
            onCommit={(next) => {
              const trimmed = next.trim();
              const valid = trimmed === "" || isAllowedRtcServiceUrl(trimmed);
              setPublicUrlInvalid(!valid);
              if (valid && trimmed !== settings.hooksPublicUrl) {
                void save({ hooksPublicUrl: trimmed });
              }
            }}
          />
        }
      />
    </SettingsSection>
  );
}
