import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { ForwardCompatibleOptional } from "./baseSchemas.ts";
import { ServerConfig } from "./server.ts";
import { VmAvailability } from "./vm.ts";

describe("server config forward compatibility", () => {
  it("drops VM availability with a reason this build does not know", () => {
    const decode = Schema.decodeUnknownSync(
      Schema.Struct({ vmAvailability: ServerConfig.fields.vmAvailability }),
    );
    expect(
      decode({ vmAvailability: { available: false, reason: "rootfs-missing", detail: "/x" } }),
    ).toEqual({ vmAvailability: { available: false, reason: "rootfs-missing", detail: "/x" } });
    expect(decode({ vmAvailability: { available: false, reason: "some-future-reason" } })).toEqual(
      {},
    );
  });
});

describe("VM availability in sandbox mode", () => {
  it("still decodes as flatpak-sandbox for clients that predate the broker", () => {
    const { broker: _, ...before } = VmAvailability.fields;
    const decodeOld = Schema.decodeUnknownSync(
      Schema.Struct({ vmAvailability: ForwardCompatibleOptional(Schema.Struct(before)) }),
    );
    const sandboxed = {
      available: false,
      reason: "flatpak-sandbox",
      broker: { problem: "missing", installBranch: "stable" },
    };
    expect(decodeOld({ vmAvailability: sandboxed })).toEqual({
      vmAvailability: { available: false, reason: "flatpak-sandbox" },
    });
    const decode = Schema.decodeUnknownSync(
      Schema.Struct({ vmAvailability: ServerConfig.fields.vmAvailability }),
    );
    expect(decode({ vmAvailability: sandboxed })).toEqual({ vmAvailability: sandboxed });
  });
});
