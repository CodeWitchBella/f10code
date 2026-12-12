import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { ServerConfig } from "./server.ts";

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
