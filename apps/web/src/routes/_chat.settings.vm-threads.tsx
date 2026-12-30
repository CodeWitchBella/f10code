import { createFileRoute } from "@tanstack/react-router";
import { VmThreadsSettingsPanel } from "../components/settings/VmIsolationSettings";

export const Route = createFileRoute("/_chat/settings/vm-threads")({
  component: VmThreadsSettingsPanel,
});
