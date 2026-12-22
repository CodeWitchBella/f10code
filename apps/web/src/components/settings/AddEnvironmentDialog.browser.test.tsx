import { Atom, AsyncResult } from "effect/reactivity";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { useState } from "react";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { render, stubGlobal } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";

const mocks = vi.hoisted(() => ({
  pairSshEnvironment: vi.fn<DesktopBridge["pairSshEnvironment"]>(),
  removeRoute: vi.fn<(input: unknown) => Promise<AtomCommandResult<void, Error>>>(async () =>
    AsyncResult.success(undefined),
  ),
  connectRtcPairing: vi.fn<(input: unknown) => Promise<AtomCommandResult<void, Error>>>(async () =>
    AsyncResult.success(undefined),
  ),
  connectPairing: vi.fn<(input: unknown) => Promise<AtomCommandResult<void, Error>>>(async () =>
    AsyncResult.success(undefined),
  ),
  refresh: () => {},
}));

vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: unknown) => command) as never,
}));
vi.mock(import("~/connection/onboarding"), async (original) => ({
  ...(await original()),
  connectRtcPairing: mocks.connectRtcPairing as never,
  connectPairing: mocks.connectPairing as never,
}));
vi.mock(import("~/connection/catalog"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentCatalog: { ...actual.environmentCatalog, removeRoute: mocks.removeRoute as never },
  };
});
vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: [],
    isPending: false,
    error: null,
    refresh: mocks.refresh,
  })) as never,
}));
vi.mock(import("~/state/server"), async (original) => ({
  ...(await original()),
  primaryServerKeybindingsAtom: Atom.make([]) as never,
}));

import { SshConnectionProfile, SshConnectionTarget } from "@t3tools/client-runtime/connection";
import { type DesktopBridge, EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import type { EnvironmentPresentation } from "~/state/environments";
import type { AddEnvironmentPrefill } from "~/state/linkedThreadView";
import { AddEnvironmentDialog } from "./AddEnvironmentDialog";

const LINK_ENVIRONMENT = EnvironmentId.make("6f1d2c3b-4a59-4e8d-9c7b-0a1b2c3d4e5f");
const LINK = `https://f10.example.com/pair#token=23456789ABCD&env=${LINK_ENVIRONMENT}&sig=AtmNkqRy4mfmV_xZuyfIoPWX1PMRo-P0MKpVglM4YrZji2ejZsOQktbm6Tx0sbjzQA&kem=Aita1LjZWcvNHkoAPvuQEhGQhkpkE8A4fEiUI0TAszgxpqNnTgohzdRU70_cX8p2ag&nt=https://ntfy.example.com&mb=f10-in-abcdEFGH1234-R_wg58fhOhP7_iJjkdXT6g`;

const savedOverSsh = (environmentId: EnvironmentId) =>
  ({
    environmentId,
    label: "Dev box",
    entry: {
      target: new SshConnectionTarget({ environmentId, label: "Dev box", connectionId: "ssh:1" }),
      profile: Option.some(
        new SshConnectionProfile({
          connectionId: "ssh:1",
          environmentId,
          label: "Dev box",
          target: { alias: "devbox", hostname: "devbox.example", username: "dev", port: 2222 },
        }),
      ),
      enabled: true,
    },
  }) as unknown as EnvironmentPresentation;

function Owner({
  prefill = null,
  pairAgain = null,
}: {
  readonly prefill?: AddEnvironmentPrefill | null;
  readonly pairAgain?: EnvironmentPresentation | null;
}) {
  const [open, setOpen] = useState(prefill !== null || pairAgain !== null);
  const [error, setError] = useState<string | null>(null);
  return (
    <AppAtomRegistryProvider>
      <AddEnvironmentDialog
        open={open}
        prefill={prefill}
        routeTarget={pairAgain}
        pairAgain={pairAgain !== null}
        error={error}
        savedEnvironments={pairAgain === null ? [] : [pairAgain]}
        onOpenChange={setOpen}
        onErrorChange={setError}
      />
    </AppAtomRegistryProvider>
  );
}

function setup() {
  mocks.pairSshEnvironment.mockReset().mockResolvedValue({ type: "paired", pairingLink: LINK });
  mocks.connectRtcPairing.mockClear();
  mocks.removeRoute.mockClear();
  mocks.connectPairing.mockClear();
  return stubGlobal("desktopBridge", {
    pairSshEnvironment: mocks.pairSshEnvironment,
    getClientPlatform: () => "linux",
  });
}

const remoteCard = () => page.getByRole("button", { name: /Remote link/ });
const sshCard = () => page.getByRole("button", { name: /^SSH/ });

async function openDialogOnSsh() {
  await userEvent.click(page.getByRole("button", { name: "Add environment" }));
  await userEvent.click(sshCard());
  await expect.element(sshCard()).toHaveAttribute("aria-pressed", "true");
}

async function submitSshHost() {
  await userEvent.fill(page.getByPlaceholder("Search hosts or type devbox"), "devbox");
  await userEvent.click(page.getByRole("dialog").getByRole("button", { name: "Add environment" }));
}

async function expectDefaultModeAfterReopen() {
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await userEvent.click(page.getByRole("button", { name: "Add environment" }));
  await expect.element(remoteCard()).toHaveAttribute("aria-pressed", "true");
  await expect.element(sshCard()).toHaveAttribute("aria-pressed", "false");
  await expect.element(page.getByPlaceholder("backend.example.com")).toBeInTheDocument();
}

describe("AddEnvironmentDialog", () => {
  it("pairs with a machine chosen elsewhere only if it answers as that machine", async () => {
    using _bridge = setup();
    const vm = EnvironmentId.make("vm");
    await using _screen = await render(
      <Owner prefill={{ environmentId: vm, label: "vm", host: "vm.example.ts.net" }} />,
    );

    await userEvent.fill(page.getByPlaceholder("PAIRCODE"), "PAIRCODE");
    await userEvent.click(
      page.getByRole("dialog").getByRole("button", { name: "Add environment" }),
    );

    await vi.waitFor(() => expect(mocks.connectPairing).toHaveBeenCalledOnce());
    expect(mocks.connectPairing.mock.calls[0]![0]).toMatchObject({ expectedEnvironmentId: vm });
  });

  it("refuses a pairing over SSH for another machine than the one chosen elsewhere", async () => {
    using _bridge = setup();
    const vm = EnvironmentId.make("vm");
    await using _screen = await render(
      <Owner prefill={{ environmentId: vm, label: "vm", host: "vm.example.ts.net" }} />,
    );

    await userEvent.click(sshCard());
    await submitSshHost();

    await expect
      .element(page.getByText(/devbox runs a different environment than vm/))
      .toBeInTheDocument();
    expect(mocks.connectRtcPairing).not.toHaveBeenCalled();
  });

  it("reopens on Remote link after adding an SSH environment", async () => {
    using _bridge = setup();
    await using _screen = await render(<Owner />);

    await openDialogOnSsh();
    await submitSshHost();
    await vi.waitFor(() => expect(mocks.connectRtcPairing).toHaveBeenCalledOnce());
    expect(mocks.connectRtcPairing.mock.calls[0]![0]).toMatchObject({ pairingLink: LINK });

    await expectDefaultModeAfterReopen();
  });

  it("changes a host's settings only after the user confirms what is copied", async () => {
    using _bridge = setup();
    mocks.pairSshEnvironment.mockResolvedValueOnce({
      type: "needs-setup",
      planId: "plan-1",
      changes: [
        { setting: "ntfy-url", to: "https://ntfy.example.org/", from: "https://old.example/" },
        { setting: "ntfy-token", action: "copy" },
      ],
    });
    await using _screen = await render(<Owner />);

    await openDialogOnSsh();
    await submitSshHost();

    await expect.element(page.getByText("https://ntfy.example.org/")).toBeInTheDocument();
    await expect.element(page.getByText("https://old.example/")).toBeInTheDocument();
    await expect.element(page.getByText("ntfy access token")).toBeInTheDocument();
    expect(mocks.pairSshEnvironment).toHaveBeenCalledOnce();
    expect(mocks.pairSshEnvironment.mock.calls[0]![0]).not.toHaveProperty("confirmedPlanId");

    await userEvent.click(page.getByRole("button", { name: "Copy settings and pair" }));
    await vi.waitFor(() => expect(mocks.connectRtcPairing).toHaveBeenCalledOnce());
    expect(mocks.pairSshEnvironment.mock.calls[1]![0]).toMatchObject({ confirmedPlanId: "plan-1" });
  });

  it("pairs a saved SSH environment again and then drops its SSH route", async () => {
    using _bridge = setup();
    await using _screen = await render(<Owner pairAgain={savedOverSsh(LINK_ENVIRONMENT)} />);

    await userEvent.click(page.getByRole("button", { name: "Pair again" }));

    await vi.waitFor(() => expect(mocks.removeRoute).toHaveBeenCalledOnce());
    expect(mocks.pairSshEnvironment.mock.calls[0]![0].target).toMatchObject({
      alias: "devbox",
      username: "dev",
      port: 2222,
    });
    expect(mocks.connectRtcPairing.mock.calls[0]![0]).toMatchObject({
      expectedEnvironmentId: LINK_ENVIRONMENT,
    });
    expect(mocks.removeRoute.mock.calls[0]![0]).toEqual({
      environmentId: LINK_ENVIRONMENT,
      routeId: "ssh:1",
    });
  });
});
