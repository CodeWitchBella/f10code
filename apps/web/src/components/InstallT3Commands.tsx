import { CLI_COMMAND, INSTALL_SCRIPT_URL } from "@t3tools/shared/distribution";
import { T, Var } from "gt-react";
import { cn } from "~/lib/utils";

import { CommandBlock } from "./CommandBlock";

/** Setup steps for another computer: install the CLI, then run `command`. */
export function InstallT3Commands({
  command,
  className,
}: {
  readonly command: string;
  readonly className?: string;
}) {
  return (
    <div className={cn("space-y-2", className)}>
      <p className="text-xs text-muted-foreground">Linux x86_64</p>
      <CommandBlock command={`curl -fsSL ${INSTALL_SCRIPT_URL} | sh`} />
      <p className="text-xs text-muted-foreground">
        <T>Then</T>
      </p>
      <CommandBlock command={command} />
      <p className="text-xs text-muted-foreground">
        <T>
          Skip the install if you already have{" "}
          <code className="font-mono">
            <Var>{CLI_COMMAND}</Var>
          </code>
          . If{" "}
          <code className="font-mono">
            <Var>{CLI_COMMAND}</Var>
          </code>{" "}
          is not found after installing, add the folder the installer names to your PATH.
        </T>
      </p>
    </div>
  );
}
