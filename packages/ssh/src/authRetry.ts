import type { DesktopSshEnvironmentTarget } from "@t3tools/contracts/ipc";
import * as Effect from "effect/Effect";

import * as SshAuth from "./auth.ts";
import { buildSshHostSpecEffect, sshTargetLogFields, targetConnectionKey } from "./command.ts";
import { type SshInvalidTargetError, SshPasswordPromptError } from "./errors.ts";

/** Passwords the user typed, by target, so one flow of several connections asks once. */
export type SshAuthSecrets = Map<string, string>;

const MAX_PASSWORD_PROMPTS = 2;

const promptForPassword = Effect.fn("ssh/authRetry.promptForPassword")(function* (
  target: DesktopSshEnvironmentTarget,
  attempt: number,
) {
  const promptService = yield* SshAuth.SshPasswordPrompt;
  const hostSpec = yield* buildSshHostSpecEffect(target);
  yield* Effect.logInfo("ssh.auth.passwordPrompt.request", {
    ...sshTargetLogFields(target),
    attempt,
  });
  const password = yield* promptService.request({
    attempt,
    destination: target.alias.trim() || target.hostname.trim(),
    username: target.username,
    prompt: `Enter the SSH password or verification code for ${hostSpec}.`,
  });
  if (password === null) {
    return yield* new SshPasswordPromptError({
      message: `SSH authentication cancelled for ${hostSpec}.`,
    });
  }
  return password;
});

/**
 * Runs `operation` with the user's keys and agent, then with a password they are asked for when
 * the host refuses those.
 */
export const runWithSshAuth = Effect.fn("ssh/authRetry.runWithSshAuth")(function* <A, E, R>(
  target: DesktopSshEnvironmentTarget,
  secrets: SshAuthSecrets,
  operation: (options: SshAuth.SshAuthOptions) => Effect.Effect<A, E, R>,
): Effect.fn.Return<
  A,
  E | SshInvalidTargetError | SshPasswordPromptError,
  R | SshAuth.SshPasswordPrompt
> {
  const { isAvailable } = yield* SshAuth.SshPasswordPrompt;
  const key = targetConnectionKey(target);

  const attempt = (
    authSecret: string | null,
    promptCount: number,
  ): Effect.Effect<
    A,
    E | SshInvalidTargetError | SshPasswordPromptError,
    R | SshAuth.SshPasswordPrompt
  > =>
    operation(
      authSecret === null
        ? { batchMode: isAvailable ? "yes" : "no", interactiveAuth: !isAvailable }
        : { authSecret, batchMode: "no", interactiveAuth: true },
    ).pipe(
      Effect.catch(
        Effect.fnUntraced(function* (error: E) {
          if (!SshAuth.isSshAuthFailure(error) || !isAvailable) return yield* Effect.fail(error);
          secrets.delete(key);
          if (promptCount >= MAX_PASSWORD_PROMPTS || SshAuth.isSshAgentSigningFailure(error)) {
            return yield* Effect.fail(error);
          }
          const password = yield* promptForPassword(target, promptCount + 1);
          secrets.set(key, password);
          return yield* attempt(password, promptCount + 1);
        }),
      ),
    );

  return yield* attempt(secrets.get(key) ?? null, 0);
});
