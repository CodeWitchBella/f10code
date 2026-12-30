// The gateway (nix/f10-rtc-native/gateway/src/scopes.rs) compiles its own scope lists: the
// scopes a device or pairing link can hold, and those `authScopeResponse` keeps in `scopes`.
// This fails when either drifts from contracts.
/// <reference types="vite-plus/client" />
import { describe, expect, it } from "vite-plus/test";

import source from "../../../nix/f10-rtc-native/gateway/src/scopes.rs?raw";

import { AuthEnvironmentScope, AuthGrantScope, authScopeResponse } from "./auth.ts";

const rustList = (source: string, name: string): ReadonlyArray<string> => {
  const match = new RegExp(`pub const ${name}: &\\[&str\\] = &\\[([^\\]]*)\\];`).exec(source);
  if (match === null) throw new Error(`${name} not found in scopes.rs`);
  return [...match[1]!.matchAll(/"([^"]+)"/g)].map((entry) => entry[1]!);
};

describe("gateway scope parity", () => {
  it("grants exactly AuthGrantScope, in order", () => {
    expect(rustList(source, "GRANT_SCOPES")).toEqual(AuthGrantScope.literals);
  });

  it("keeps the same legacy scopes as authScopeResponse", () => {
    const legacy = authScopeResponse(AuthEnvironmentScope.literals).scopes;
    expect(rustList(source, "LEGACY_RESPONSE_SCOPES")).toEqual(legacy);
  });
});
