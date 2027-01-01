import {
  readSignInTerminal,
  SIGN_IN_TERMINAL_KEYS,
} from "@t3tools/client-runtime/sign-in-terminal";
import { useGT, useMessages } from "gt-react-native";
import { ScrollView, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";

/** What a sign-in's terminal shows, the page and code it names, and the keys a phone lacks. */
export function SignInTerminalRows({
  output,
  disabled,
  onKey,
  onError,
}: {
  readonly output: string;
  readonly disabled: boolean;
  readonly onKey: (data: string) => void;
  readonly onError: (message: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { text, url, code } = readSignInTerminal(output);
  return (
    <>
      <ScrollView className="max-h-64 px-4 py-3" nestedScrollEnabled>
        <Text selectable className="font-mono text-sm text-foreground">
          {text}
        </Text>
      </ScrollView>
      {code === null ? null : (
        <ListActionRow
          icon="doc.on.doc"
          label={gt`Copy the code ${{ code }}`}
          onPress={() => tryCopyTextWithHaptic(code)}
        />
      )}
      {url === null ? null : (
        <ListActionRow
          icon="globe"
          label={gt`Open sign-in page`}
          onPress={() => {
            void tryOpenExternalUrl(url, "provider-auth").then((opened) => {
              if (!opened) onError(gt`Could not open the sign-in page.`);
            });
          }}
        />
      )}
      <View className="flex-row flex-wrap gap-2 px-4 py-3">
        {SIGN_IN_TERMINAL_KEYS.map(({ id, glyph, name, data }) => (
          <ControlPill
            key={id}
            variant="pill"
            label={glyph}
            accessibilityLabel={m(name)}
            disabled={disabled}
            onPress={() => onKey(data)}
          />
        ))}
      </View>
    </>
  );
}
