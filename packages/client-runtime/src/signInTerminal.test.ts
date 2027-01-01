import { expect, it } from "vite-plus/test";

import { readSignInTerminal } from "./signInTerminal.ts";

it("reads the address and the newest code from a terminal that redraws its lines", () => {
  const waiting = (frame: string) => `\u001b[1G\u001b[J${frame}  Waiting for authorization`;
  const output = [
    "\u001b[?25l\u001b[90m│\u001b[39m\r\n",
    "●  Go to: \u001b[36mhttps://github.com/login/device\u001b[39m\r\n",
    "●  Enter code: AAAA-1111\r\n",
    "\u001b[1A\u001b[2K●  Enter code: \u001b[1mBBBB-2222\u001b[22m\r\n",
    waiting("◒"),
    waiting("◐"),
  ].join("");

  expect(readSignInTerminal(output)).toEqual({
    text: [
      "│",
      "●  Go to: https://github.com/login/device",
      "●  Enter code: BBBB-2222",
      "◐  Waiting for authorization",
    ].join("\n"),
    url: "https://github.com/login/device",
    code: "BBBB-2222",
  });
});
