// Its own module so config resolution doesn't load the link and the RTC router.
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

export const GATEWAY_FD_ENV = "F10_GATEWAY_FD";

/**
 * The link's fd (8 on every install), read once and removed from the environment: children
 * never inherit the fd, so a nested server or CLI must not believe a gateway started it.
 */
export const takeGatewayFd = Config.Int(GATEWAY_FD_ENV).pipe(
  Config.option,
  Effect.orElseSucceed(() => Option.none<number>()),
  Effect.tap(() =>
    Effect.sync(() => {
      // oxlint-disable-next-line effecttsgo/process-env-in-effect -- Removes it so children never inherit it; Config can't.
      delete process.env[GATEWAY_FD_ENV];
    }),
  ),
);
