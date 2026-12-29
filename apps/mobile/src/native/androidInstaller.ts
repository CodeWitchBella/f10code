import { requireOptionalNativeModule } from "expo";
import { Platform } from "react-native";

const PLAY_STORE_PACKAGE = "com.android.vending";

/**
 * Whether Google Play installed or last updated this app. Asked at run time because the Play build
 * and the APK on our download host run the same over-the-air JavaScript, and either can replace the
 * other. False when Android doesn't say, and in binaries older than the native function.
 */
export function isInstalledFromPlay(): boolean {
  if (Platform.OS !== "android") return false;
  const native = requireOptionalNativeModule<{ getInstallerPackageName?(): string | null }>(
    "T3NativeControls",
  );
  return native?.getInstallerPackageName?.() === PLAY_STORE_PACKAGE;
}
