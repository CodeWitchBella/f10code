import { expect, it } from "vite-plus/test";

import { pageSealing } from "./pageSealing.logic";

it("asks first for a VM thread's page the WebView can't hold, and opens no other thread's", () => {
  const vm = { isolation: "vm" } as const;
  for (const [holdsPagesBack, thread, shown, expected] of [
    [true, vm, false, { heldBack: true, vmPage: true }],
    [true, vm, true, { heldBack: false, vmPage: true }],
    [false, vm, false, { heldBack: false, vmPage: true }],
    [true, {}, false, { heldBack: false, vmPage: false }],
    [true, null, false, { heldBack: true, vmPage: false }],
  ] as const) {
    expect(pageSealing({ holdsPagesBack, thread, shown })).toEqual(expected);
  }
});
