import { useNavigation } from "@react-navigation/native";
import { useState } from "react";
import { View } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import { AppText, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import {
  runBridgeSmoke,
  runCryptoSmoke,
  runSendSmoke,
  runVaultSmoke,
  type SmokeResult,
  type VaultStep,
} from "./rtcSmoke";

const VAULT_STEPS: ReadonlyArray<VaultStep> = [
  "store",
  "load",
  "delete",
  "plant-orphan",
  "cleanup",
  "after-wrap-loss",
];

// Dev builds only (f10code-dev://dev/rtc). The send test needs an answerer that echoes every
// message, reachable from the device (e.g. through `adb reverse`).
export function RtcSmokeScreen() {
  const navigation = useNavigation();
  const [answererUrl, setAnswererUrl] = useState("http://127.0.0.1:8765/offer");
  const [results, setResults] = useState<ReadonlyArray<SmokeResult>>([]);
  const [running, setRunning] = useState(false);
  const run = (smoke: (report: (result: SmokeResult) => void) => Promise<void>) => {
    setResults([]);
    setRunning(true);
    const report = (result: SmokeResult) => {
      console.log(`F10RTC_SMOKE ${result.ok ? "PASS" : "FAIL"} ${result.name}: ${result.detail}`);
      setResults((previous) => [...previous, result]);
    };
    void smoke(report)
      .catch((error: unknown) => report({ name: "run", ok: false, detail: String(error) }))
      .finally(() => {
        console.log("F10RTC_SMOKE DONE");
        setRunning(false);
      });
  };
  return (
    <View className="flex-1 bg-screen">
      <AppBar title="RTC smoke test" onBack={() => navigation.goBack()} />
      <ScreenScrollView contentContainerStyle={{ padding: 16, gap: 12, paddingBottom: 40 }}>
        <Button label="Run crypto checks" disabled={running} onPress={() => run(runCryptoSmoke)} />
        <Button label="Run bridge checks" disabled={running} onPress={() => run(runBridgeSmoke)} />
        <View className="flex-row flex-wrap gap-2">
          {VAULT_STEPS.map((step) => (
            <Button
              key={step}
              label={`Vault ${step}`}
              disabled={running}
              onPress={() => run((report) => runVaultSmoke(report, step))}
            />
          ))}
        </View>
        <AppTextInput
          value={answererUrl}
          onChangeText={setAnswererUrl}
          autoCapitalize="none"
          autoCorrect={false}
          className="rounded-lg border border-border px-3 py-2 text-foreground"
        />
        <Button
          label="Run send checks"
          disabled={running}
          onPress={() => run((report) => runSendSmoke(report, answererUrl))}
        />
        {results.map((result) => (
          <AppText key={result.name} className={result.ok ? "text-foreground" : "text-destructive"}>
            {`${result.ok ? "PASS" : "FAIL"} ${result.name}: ${result.detail}`}
          </AppText>
        ))}
      </ScreenScrollView>
    </View>
  );
}
