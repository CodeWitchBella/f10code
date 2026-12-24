// Imported by `cli/serverFlags.ts`, so `t3 --help` loads this file: keep its imports light.
import * as HostProcess from "@t3tools/shared/HostProcess";

// Release builds of the server bundle set this (F10_PACKAGED=1); dev and test runs leave it unset.
// Not the telemetry channel: F10 releases report "dev" telemetry on purpose.
declare const __F10_PACKAGED__: boolean | undefined;
export const packaged: boolean = typeof __F10_PACKAGED__ === "undefined" ? false : __F10_PACKAGED__;

/** `gatewayRequired` for command help, which is built before any service. */
export const GATEWAY_BUILD = packaged && HostProcess.Platform.defaultValue() === "linux";
