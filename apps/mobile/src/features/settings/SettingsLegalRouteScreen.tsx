import { LEGAL_URL } from "@t3tools/shared/distribution";
import { useGT } from "gt-react-native";
import { SettingsLegalDocumentRouteScreen } from "./components/SettingsLegalDocumentRouteScreen";

export function SettingsLegalRouteScreen() {
  const gt = useGT();
  return (
    <SettingsLegalDocumentRouteScreen
      documentName={gt({ context: "legal documents page title" })`Legal`}
      documentUrl={LEGAL_URL}
    />
  );
}
