// oxlint-disable effecttsgo/global-console -- Standalone helper for the skill scripts.
// Prints the dev gateway's state dir for a dev server's T3 home, or refuses with exit 1 when it is
// the installed F10's or no dev server started a gateway there.
import * as NodeOS from "node:os";

import { devGatewayStateDir, devGatewayStateRefusal } from "@t3tools/host-files/manifest";

const [home] = process.argv.slice(2);
if (home === undefined || home.trim() === "") {
  console.error("Usage: dev-gateway-state.ts <dev server's T3 home>");
  process.exit(2);
}
const stateDir = devGatewayStateDir(home, NodeOS.homedir());
const refusal = devGatewayStateRefusal(stateDir, NodeOS.homedir());
if (refusal !== undefined) {
  console.error(refusal);
  process.exit(1);
}
console.log(stateDir);
