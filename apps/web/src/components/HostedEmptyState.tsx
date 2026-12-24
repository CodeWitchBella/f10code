import { CLI_COMMAND } from "@t3tools/shared/distribution";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { type ReactNode, useState } from "react";

import { APP_DISPLAY_NAME, DESKTOP_DOWNLOAD_URL } from "~/branding";
import { isElectron } from "../env";
import { isLocalEnvironmentDisabled } from "../localEnvironment";
import { CommandBlock } from "./CommandBlock";
import { CommandList, SERVER_INSTALL_COMMANDS } from "./ServerInstallCommands";
import { Button } from "./ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "./ui/empty";
import { SidebarInset } from "./ui/sidebar";
import { Toggle, ToggleGroup } from "./ui/toggle-group";
import { WorkspacePageHeader } from "./WorkspacePageHeader";

/** Home screen for the hosted app before any computer is added. */
export function HostedEmptyState() {
  const localEnvironmentOff = isLocalEnvironmentDisabled();

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b border-border">
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium text-foreground md:text-muted-foreground/60">
              {APP_DISPLAY_NAME}
            </span>
          </div>
        </WorkspacePageHeader>

        <Empty className="flex-1">
          <EmptyHeader>
            <EmptyTitle>
              {localEnvironmentOff ? <T>This computer is off</T> : <T>No computer connected</T>}
            </EmptyTitle>
            <EmptyDescription>
              {localEnvironmentOff ? (
                <T>Turn it back on, or connect a different computer.</T>
              ) : (
                <T>Your agents run on your computer. Start T3 Code there first.</T>
              )}
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent className="max-w-lg">
            {localEnvironmentOff ? (
              <Button render={<Link to="/settings/connections" />} size="sm">
                <T>Open Environments</T>
              </Button>
            ) : (
              <ol className="w-full space-y-4 text-left">
                <PairingSteps />
              </ol>
            )}
          </EmptyContent>
        </Empty>
      </div>
    </SidebarInset>
  );
}

function PairingSteps() {
  const gt = useGT();
  const [distro, setDistro] = useState<"fedora" | "ubuntu">("fedora");

  return (
    <>
      <SetupStep number={1}>
        <p>
          <T>Install T3 Code on your Linux computer:</T>
        </p>
        <div className="mt-2 mb-3 flex flex-wrap items-center gap-x-4 gap-y-2">
          <ToggleGroup
            aria-label={gt`Linux distribution`}
            value={[distro]}
            onValueChange={(next) => {
              const value = next[0];
              if (value === "fedora" || value === "ubuntu") setDistro(value);
            }}
          >
            {/* oxlint-disable-next-line t3code/no-untranslated-copy -- distribution name */}
            <Toggle value="fedora">Fedora</Toggle>
            {/* oxlint-disable-next-line t3code/no-untranslated-copy -- distribution name */}
            <Toggle value="ubuntu">Ubuntu 26.04+</Toggle>
          </ToggleGroup>
          <a
            className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
            href={DESKTOP_DOWNLOAD_URL}
            target="_blank"
            rel="noreferrer noopener"
          >
            <T>Or download the desktop app</T>
          </a>
        </div>
        <CommandList commands={SERVER_INSTALL_COMMANDS[distro]} />
      </SetupStep>
      <SetupStep number={2}>
        <p>
          <T>Run on your computer:</T>
        </p>
        <CommandBlock command={`${CLI_COMMAND} pair`} className="mt-2" />
        <p className="mt-2 text-xs text-muted-foreground">
          <T>
            In the desktop app, turn on remote access and create a pairing link in Settings →
            Sharing & access instead.
          </T>
        </p>
      </SetupStep>
      <SetupStep number={3}>
        <Button render={<Link to="/settings/connections" />} size="sm">
          <T>Add pairing link</T>
        </Button>
      </SetupStep>
    </>
  );
}

function SetupStep({
  number,
  children,
}: {
  readonly number: number;
  readonly children: ReactNode;
}) {
  return (
    <li className="flex items-baseline gap-3">
      <span className="w-2 shrink-0 text-muted-foreground">{number}</span>
      <div className="min-w-0 flex-1">{children}</div>
    </li>
  );
}
