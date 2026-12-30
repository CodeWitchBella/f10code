import { describe, expect, it } from "vite-plus/test";

import { makeStreamResponse } from "./streamResponse.ts";

describe("makeStreamResponse", () => {
  it("reads a streamed body once, as FetchHttpClient does", async () => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        controller.enqueue(encoder.encode('{"a":'));
        controller.enqueue(encoder.encode("1}"));
        controller.close();
      },
    });
    const response = makeStreamResponse(body, { status: 201, headers: new Headers({ x: "y" }) });
    expect([response.ok, response.status, response.headers.get("x")]).toEqual([true, 201, "y"]);
    expect(await response.json()).toEqual({ a: 1 });
    expect(response.bodyUsed).toBe(true);
    await expect(response.arrayBuffer()).rejects.toThrow(TypeError);
  });
});
