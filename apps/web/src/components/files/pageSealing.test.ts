import { expect, it } from "vite-plus/test";

import { canSealPages } from "./pageSealing";

const linux = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko)";
const mac =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)";
const brands = (version: string) => ({
  brands: [
    { brand: "Not;A=Brand", version: "8" },
    { brand: "Chromium", version },
  ],
});

it.each([
  ["Chrome 152", `${linux} Chrome/152.0.0.0 Safari/537.36`, brands("152"), true, true],
  ["Chrome over plain http", `${linux} Chrome/157.0.0.0 Safari/537.36`, undefined, true, true],
  [
    "Electron without brands",
    `${linux} F10Code/0.1.15 Chrome/152.0.7820.2 Electron/44.10.1 Safari/537.36`,
    { brands: [] },
    true,
    true,
  ],
  ["Chrome 151", `${linux} Chrome/151.0.0.0 Safari/537.36`, brands("151"), true, false],
  ["Chrome 99", `${linux} Chrome/99.0.0.0 Safari/537.36`, undefined, true, false],
  ["an old Chromium with a newer name", `${linux} Chrome/157.0.0.0`, brands("140"), true, false],
  ["an unreadable version", `${linux} Chrome/157.0.0.0`, brands("unknown"), true, false],
  ["no user agent", "", undefined, true, false],
  ["Firefox", "Mozilla/5.0 (X11; Linux x86_64; rv:162.0) Firefox/162.0", undefined, false, false],
  ["Firefox posing as Chrome", `${linux} Chrome/157.0.0.0`, brands("157"), false, false],
  ["Safari", `${mac} Version/27.0 Safari/605.1.15`, undefined, false, false],
  ["Chrome on iOS", `${mac} CriOS/157.0.0.0 Mobile/15E148 Safari/604.1`, undefined, false, false],
])("knows whether %s can seal a page", (_, userAgent, userAgentData, hasFeaturePolicy, seals) => {
  expect(canSealPages({ userAgent, userAgentData, hasFeaturePolicy })).toBe(seals);
});
