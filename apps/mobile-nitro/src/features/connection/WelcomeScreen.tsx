import { msg } from "gt-i18n";
import { ScrollView, ScrollViewContent, Text, useRootContext } from "nitro-ui-renderer";

import { WelcomeIntro } from "./WelcomeIntro.tsx";
import { useMessages } from "../../i18n/messages.ts";
import { useViewControllerSize } from "../../navigation/createSheetStackNavigator.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";

// Backgrounds match the edges of the welcome artwork.
const palettes = {
  dark: { background: "#000000", foreground: "#ffffff", muted: "#aaa9b2", underline: "#626168" },
  light: { background: "#ffffff", foreground: "#000000", muted: "#6c6b74", underline: "#b4b3ba" },
} as const;

const buttonLayout = {
  minHeight: 54,
  alignSelf: "stretch",
  flexDirection: "row",
  alignItems: "center",
  justifyContent: "center",
  gap: 10,
  paddingLeft: 16,
  paddingRight: 16,
  paddingTop: 12,
  paddingBottom: 12,
} as const;

export function WelcomeScreen(props: { readonly onPair: () => void }) {
  const m = useMessages();
  const { appearance } = useTheme();
  const colors = palettes[appearance];
  const { width, height } = useViewControllerSize(useRootContext());
  const insets = useSafeArea("top", "left", "right");
  const bottomInset = useBottomInset();
  const availableHeight = Math.max(0, height - insets.top - bottomInset);
  const artWidth = Math.min(600, Math.max(0, width - insets.left - insets.right));
  return (
    <ScrollView
      style={{ background: colors.background }}
      contentInsetAdjustmentBehavior="never"
      showsVerticalScrollIndicator={false}
    >
      <ScrollViewContent
        layout={{
          alignItems: "center",
          justifyContent: "center",
          minHeight: height,
          paddingTop: insets.top,
          paddingLeft: insets.left,
          paddingRight: insets.right,
          paddingBottom: bottomInset + 24,
        }}
      >
        <WelcomeIntro
          scheme={appearance}
          width={Math.min(artWidth, (Math.max(140, availableHeight - 322) * 640) / 380)}
        >
          <Text
            fontSize={32}
            lineHeight={39}
            fontWeight="bold"
            color={colors.foreground}
            numberOfLines={0}
            textAlign="center"
          >
            {m(msg`Welcome to ${{ product: "F10 Code" }}`)}
          </Text>
          <Text
            fontSize={17}
            lineHeight={24}
            color={colors.muted}
            numberOfLines={0}
            textAlign="center"
            layout={{ marginTop: 12, maxWidth: 246 }}
          >
            {m(msg("Pair this device with a computer running F10 Code to get started."))}
          </Text>
          <Pressable
            onPress={props.onPair}
            layout={{
              marginTop: 36,
              ...buttonLayout,
            }}
            style={{ background: colors.foreground, cornerRadius: 18 }}
          >
            <Text
              fontSize={17}
              fontWeight="bold"
              color={colors.background}
              numberOfLines={0}
              textAlign="center"
              layout={{ flexShrink: 1 }}
            >
              {m(msg("Pair a computer"))}
            </Text>
            <Icon name="arrow.right" size={17} color={colors.background} />
          </Pressable>
        </WelcomeIntro>
      </ScrollViewContent>
    </ScrollView>
  );
}
