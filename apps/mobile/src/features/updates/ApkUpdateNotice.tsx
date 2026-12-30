import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react-native";

import { Toast } from "../../components/ui/Toast";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { downloadApk, neededApkAtom } from "./apk-updates";

/** Offers each new APK once; Settings > About keeps offering it. */
export function ApkUpdateNotice(props: {
  readonly onCollapsedHeightChange: (height: number) => void;
}) {
  const gt = useGT();
  const release = useAtomValue(neededApkAtom);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  if (release === null || !AsyncResult.isSuccess(preferences)) return null;
  if (release.versionCode <= (preferences.value.dismissedApkVersionCode ?? 0)) return null;
  const dismiss = () => void savePreferences({ dismissedApkVersionCode: release.versionCode });
  return (
    <Toast
      key={release.versionCode}
      message={gt`A new version is ready to download`}
      action={{
        label: gt({ context: "verb" })`Download`,
        onPress: async () => {
          if (await downloadApk(release)) dismiss();
        },
      }}
      dismissMode="swipe"
      onDismiss={dismiss}
      onCollapsedHeightChange={props.onCollapsedHeightChange}
    />
  );
}
