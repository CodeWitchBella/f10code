import {
  readSignInTerminal,
  SIGN_IN_TERMINAL_KEYS,
} from "@t3tools/client-runtime/sign-in-terminal";
import { msg } from "gt-i18n";
import type { ReactNode } from "react";
import { View } from "nitro-ui-renderer";

import type { MessageResolver } from "../../i18n/messages.ts";
import { Button } from "../../ui/Button.tsx";
import { copyText } from "../../ui/uikit.ts";
import { ActionRow, TextBlock } from "./controls.tsx";

/**
 * What a sign-in's terminal shows, the page and code it names, and the keys a phone lacks. An array,
 * as a section lays out its own children.
 */
export function signInTerminalRows(
  m: MessageResolver,
  props: {
    readonly output: string;
    readonly disabled: boolean;
    readonly onKey: (data: string) => void;
    readonly onOpen: (url: string) => void;
  },
): ReadonlyArray<ReactNode> {
  const { text, url, code } = readSignInTerminal(props.output);
  return [
    <TextBlock key="output" lines={[text]} />,
    code === null ? null : (
      <ActionRow
        key="code"
        icon="doc.on.doc"
        title={m(msg`Copy the code ${{ code }}`)}
        onPress={() => copyText(code)}
      />
    ),
    url === null ? null : (
      <ActionRow
        key="page"
        icon="globe"
        title={m(msg("Open sign-in page"))}
        onPress={() => props.onOpen(url)}
      />
    ),
    <View
      key="keys"
      layout={{
        flexDirection: "row",
        flexWrap: "wrap",
        gap: 8,
        paddingLeft: 18,
        paddingRight: 18,
        paddingTop: 10,
        paddingBottom: 10,
      }}
    >
      {SIGN_IN_TERMINAL_KEYS.map(({ id, glyph, name, data }) => (
        <Button
          key={id}
          compact
          label={glyph}
          accessibilityTitle={m(name)}
          disabled={props.disabled}
          onPress={() => props.onKey(data)}
        />
      ))}
    </View>,
  ];
}
