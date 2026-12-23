import * as Effect from "effect/Effect";
import * as CliError from "effect/cli/CliError";

/** Why network options and settings do nothing where f10-gateway runs the server. */
export const NO_NETWORK_PORT =
  "On Linux, T3 Code's server opens no network port: other devices connect end-to-end encrypted through f10-gateway. Run `t3 pair` on this machine to connect one.";

/** Refuses the named options that were given. */
export const refuseNetworkOptions = Effect.fn("cli.refuse_network_options")(function* (
  given: Readonly<Record<string, boolean>>,
) {
  const options = Object.keys(given).filter((option) => given[option]);
  if (options.length === 0) return;
  return yield* new CliError.UserError({
    cause: options.join(" "),
    userMessage: `${options.join(", ")} can't work here. ${NO_NETWORK_PORT}`,
  });
});

const isOff = (value: string) => /^(?:false|no|off|0|)$/iu.test(value.trim());

/** The settings of `env` that ask for a network port. */
export const ignoredNetworkSettings = (
  env: Readonly<Record<string, string | undefined>>,
): ReadonlyArray<string> =>
  ["T3CODE_HOST", "T3CODE_PORT", "T3CODE_LAN", "T3CODE_TAILSCALE_SERVE"].filter(
    (name) => !isOff(env[name] ?? ""),
  );
