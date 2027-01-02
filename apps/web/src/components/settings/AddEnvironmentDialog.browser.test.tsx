import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { useState } from "react";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render, stubGlobal } from "../../../test/render";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";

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
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopBridge, DesktopSshPairResult } from "@t3tools/contracts/ipc";
import * as Option from "effect/Option";
import type { EnvironmentPresentation } from "~/state/environments";
import { type AddEnvironmentPrefill, openedPairingLinkAtom } from "~/state/linkedThreadView";
import { toastManager } from "../ui/toast";
import { AddEnvironmentDialog } from "./AddEnvironmentDialog";

const LINK_ENVIRONMENT = EnvironmentId.make("6f1d2c3b-4a59-4e8d-9c7b-0a1b2c3d4e5f");
const LINK = `https://f10.example.com/pair#token=23456789ABCD&env=${LINK_ENVIRONMENT}&sig=AtmNkqRy4mfmV_xZuyfIoPWX1PMRo-P0MKpVglM4YrZji2ejZsOQktbm6Tx0sbjzQA&kem=Aita1LjZWcvNHkoAPvuQEhGQhkpkE8A4fEiUI0TAszgxpqNnTgohzdRU70_cX8p2ag&nt=https://ntfy.example.com&mb=f10-in-abcdEFGH1234-R_wg58fhOhP7_iJjkdXT6g`;

const APP_LINK = LINK.replace("https://f10.example.com/", "f10code://").replace(
  "token=23456789ABCD&",
  "",
);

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
  mocks.pairSshEnvironment.mockReset().mockResolvedValue({
    type: "paired",
    pairingLink: LINK,
    remoteSetUp: false,
  });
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
  await expect.element(page.getByPlaceholder("Paste the pairing link")).toBeInTheDocument();
}

describe("AddEnvironmentDialog", () => {
  it("pairs with a machine chosen elsewhere only if it answers as that machine", async () => {
    using _bridge = setup();
    const vm = EnvironmentId.make("vm");
    await using _screen = await render(
      <Owner prefill={{ environmentId: vm, label: "vm", host: "vm.example.ts.net" }} />,
    );

    const link = page.getByPlaceholder("Paste the pairing link");
    await expect.element(link).toHaveValue("");
    await userEvent.fill(link, LINK);
    await userEvent.click(
      page.getByRole("dialog").getByRole("button", { name: "Add environment" }),
    );

    await vi.waitFor(() => expect(mocks.connectRtcPairing).toHaveBeenCalledOnce());
    expect(mocks.connectRtcPairing.mock.calls[0]![0]).toMatchObject({ expectedEnvironmentId: vm });
  });

  it("refuses a pasted direct link and keeps its code", async () => {
    using _bridge = setup();
    await using _screen = await render(<Owner />);

    await userEvent.click(page.getByRole("button", { name: "Add environment" }));
    await userEvent.fill(
      page.getByPlaceholder("Paste the pairing link"),
      "https://vm.example.ts.net/pair#token=PAIRCODE",
    );
    await userEvent.click(
      page.getByRole("dialog").getByRole("button", { name: "Add environment" }),
    );

    await expect
      .element(page.getByRole("dialog").getByText(/F10 only connects end-to-end encrypted/))
      .toBeInTheDocument();
    expect(mocks.connectPairing).not.toHaveBeenCalled();
  });

  it("fills in a link the app was opened with, and never pairs one link with another's code", async () => {
    using _bridge = setup();
    await using _screen = await render(<Owner />);
    const openLink = (link: string) =>
      act(async () => appAtomRegistry.set(openedPairingLinkAtom, link));
    const next = APP_LINK.replace("R_wg58fhOhP7", "S_wg58fhOhP7");
    const linkField = page.getByLabelText("Encrypted pairing link");
    const code = page.getByPlaceholder("XXXX-XXXX-XXXX");
    const add = page.getByRole("dialog").getByRole("button", { name: "Add environment" });

    await openLink(APP_LINK);
    await expect.element(page.getByText(/Another app, such as your browser/)).toBeVisible();
    expect(mocks.connectRtcPairing).not.toHaveBeenCalled();
    await userEvent.fill(code, "2345-6789-ABCD");
    await openLink(APP_LINK);
    await expect.element(code).toHaveValue("2345-6789-ABCD");

    // One that arrives while this one pairs waits for it, then opens with an empty code.
    const paired = Promise.withResolvers<AtomCommandResult<void, Error>>();
    mocks.connectRtcPairing.mockReturnValueOnce(paired.promise);
    await userEvent.click(add);
    await vi.waitFor(() => expect(mocks.connectRtcPairing).toHaveBeenCalledOnce());
    await openLink(next);
    await expect.element(linkField).toHaveValue(APP_LINK);
    await act(async () => paired.resolve(AsyncResult.success(undefined)));
    await expect.element(linkField).toHaveValue(next);
    await expect.element(code).toHaveValue("");
    expect(mocks.connectRtcPairing.mock.calls[0]![0]).toMatchObject({
      pairingLink: APP_LINK,
      pairingCode: "2345-6789-ABCD",
    });

    // One with its code needs no typing, but still says where it came from and waits for a yes.
    const withCode = next.replace("#", "#token=23456789ABCD&");
    await openLink(withCode);
    await expect.element(linkField).toHaveValue(withCode);
    await expect.element(code).not.toBeInTheDocument();
    await expect.element(page.getByText(/Another app, such as your browser/)).toBeVisible();
    expect(mocks.connectRtcPairing).toHaveBeenCalledOnce();
    await userEvent.fill(linkField, next);
    await expect.element(page.getByText(/Another app, such as your browser/)).toBeVisible();

    await userEvent.keyboard("{Escape}");
    await expectDefaultModeAfterReopen();
    await expect.element(page.getByPlaceholder("Paste the pairing link")).toHaveValue("");
  });

  it("keeps what SSH pairing answered when a link was opened meanwhile", async () => {
    using _bridge = setup();
    const answer = Promise.withResolvers<DesktopSshPairResult>();
    mocks.pairSshEnvironment.mockReturnValueOnce(answer.promise);
    await using _screen = await render(<Owner />);
    await openDialogOnSsh();
    await submitSshHost();
    await vi.waitFor(() => expect(mocks.pairSshEnvironment).toHaveBeenCalledOnce());
    await act(async () => appAtomRegistry.set(openedPairingLinkAtom, APP_LINK));
    await act(async () =>
      answer.resolve({ type: "ssh-password-prompt-cancelled", message: "No password given" }),
    );
    await expect.element(page.getByText("No password given")).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "Use the link now" }));
    await expect.element(page.getByLabelText("Encrypted pairing link")).toHaveValue(APP_LINK);
    await expect.element(page.getByText("No password given")).not.toBeInTheDocument();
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

  it("says so when it was closed while remote access was being set up", async () => {
    using _bridge = setup();
    const answer = Promise.withResolvers<DesktopSshPairResult>();
    mocks.pairSshEnvironment.mockReturnValueOnce(answer.promise);
    await using _screen = await render(<Owner />);

    await openDialogOnSsh();
    await submitSshHost();
    await vi.waitFor(() => expect(mocks.pairSshEnvironment).toHaveBeenCalledOnce());
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    const toast = vi.spyOn(toastManager, "add");
    answer.resolve({ type: "paired", pairingLink: LINK, remoteSetUp: true });

    await vi.waitFor(() => expect(toast).toHaveBeenCalledOnce());
    expect(toast.mock.calls[0]![0]).toMatchObject({ type: "warning" });
    expect(mocks.connectRtcPairing).not.toHaveBeenCalled();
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
      sshTarget: { alias: "devbox", username: "dev", port: 2222 },
    });
    expect(mocks.removeRoute.mock.calls[0]![0]).toEqual({
      environmentId: LINK_ENVIRONMENT,
      routeId: "ssh:1",
    });
  });
});
