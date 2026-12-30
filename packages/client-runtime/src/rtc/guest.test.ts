import { expect, it } from "vite-plus/test";

import { makeGuestConnection } from "./guest.ts";

// The dial is still checking the certificate then, so no "close" event comes any more.
it("is closed from the start over a channel that closed before anyone listened", async () => {
  const connection = makeGuestConnection({
    channel: {
      readyState: "closed",
      bufferedAmount: 0,
      bufferedAmountLowThreshold: 0,
      send: () => {},
      close: () => {},
      addEventListener: () => {},
    },
    httpChannel: () => undefined,
    createOffer: async () => "",
    acceptAnswer: async () => {},
    remoteCertificates: () => "unsupported",
    onFailed: () => {},
    path: async () => undefined,
    close: () => {},
  });
  await expect(connection.closed).resolves.toBeUndefined();
});
