import { describe, expect, it } from "vite-plus/test";

import { takeGuestAddress } from "./guestAddress";

const SHARE = "q83vEjRWeJASNFZ4kBI0Vg";

describe("takeGuestAddress", () => {
  it.each([
    [
      "a link leaves only its share",
      `#token=23456789ABCD&env=e&g=${SHARE}`,
      { fragment: `token=23456789ABCD&env=e&g=${SHARE}`, shareId: SHARE },
      `/guest#g=${SHARE}`,
    ],
    ["a reload keeps it", `#g=${SHARE}`, { fragment: null, shareId: SHARE }, `/guest#g=${SHARE}`],
    [
      "a damaged link leaves nothing",
      "#token=23456789ABCD&g=x",
      { fragment: "token=23456789ABCD&g=x", shareId: null },
      "/guest",
    ],
    ["no link", "", { fragment: null, shareId: null }, "/guest"],
  ])("%s", (_case, hash, address, left) => {
    const written: Array<unknown> = [];
    const history = {
      state: null,
      replaceState: (_state: unknown, _title: string, url?: string | URL | null) => {
        written.push(url);
      },
    };
    expect(takeGuestAddress({ pathname: "/guest", hash }, history)).toEqual(address);
    expect(written).toEqual([left]);
  });
});
