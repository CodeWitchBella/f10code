import { describe, expect, it } from "@effect/vitest";

import { rtcPathOf } from "./peer.ts";

const stats = (
  local: Record<string, unknown>,
  remote: Record<string, unknown>,
  select: "transport" | "selected" | "nominated" = "transport",
) => [
  ...(select === "transport" ? [{ id: "T", type: "transport", selectedCandidatePairId: "P" }] : []),
  { id: "X", type: "candidate-pair", localCandidateId: "L", remoteCandidateId: "R" },
  {
    id: "P",
    type: "candidate-pair",
    localCandidateId: "L",
    remoteCandidateId: "R",
    ...(select === "selected" ? { selected: true } : {}),
    ...(select === "nominated" ? { nominated: true, state: "succeeded" } : {}),
  },
  { id: "L", type: "local-candidate", ...local },
  { id: "R", type: "remote-candidate", ...remote },
];

describe("rtcPathOf", () => {
  it.each([
    ["host to host", { candidateType: "host" }, { candidateType: "host" }, "direct"],
    [
      "srflx on either side",
      { candidateType: "host" },
      { candidateType: "srflx" },
      "nat-traversal",
    ],
    [
      "prflx on a LAN",
      { candidateType: "prflx", address: "192.168.1.20" },
      { candidateType: "host" },
      "direct",
    ],
    [
      "prflx on a tailnet",
      { candidateType: "host" },
      { candidateType: "prflx", address: "fd7a:115c:a1e0::1" },
      "direct",
    ],
    [
      "prflx with a redacted address",
      { candidateType: "host" },
      { candidateType: "prflx", address: "" },
      "direct",
    ],
    [
      "prflx at a public address",
      { candidateType: "prflx", address: "203.0.113.7" },
      { candidateType: "host" },
      "nat-traversal",
    ],
  ] as const)("%s", (_case, local, remote, path) => {
    expect(rtcPathOf(stats(local, remote))).toBe(path);
  });

  it.each(["selected", "nominated"] as const)(
    "falls back to the %s pair without selectedCandidatePairId (Firefox)",
    (select) => {
      expect(rtcPathOf(stats({ candidateType: "srflx" }, { candidateType: "host" }, select))).toBe(
        "nat-traversal",
      );
    },
  );

  it("can't tell without a selected pair", () => {
    expect(rtcPathOf([{ id: "L", type: "local-candidate", candidateType: "srflx" }])).toBe(
      undefined,
    );
  });
});
