// Metro hands this app's `gt-react-native` imports this module (metro.config.js), so text GT
// renders names F10 Code. Catalogs stay keyed by a hash of upstream's English, which GT also
// computes at runtime for `msg("…")`, so the rename happens on output, never in source.
import { withProductName } from "@t3tools/shared/distribution";
import * as GT from "gt-react-native";

export * from "gt-react-native";

type GTFunction = ReturnType<typeof GT.useGT>;

const renamedResolvers = new WeakMap<object, unknown>();

function renamed<Resolver extends object>(resolver: Resolver, create: () => Resolver): Resolver {
  const cached = renamedResolvers.get(resolver) as Resolver | undefined;
  if (cached !== undefined) return cached;
  const wrapper = create();
  renamedResolvers.set(resolver, wrapper);
  return wrapper;
}

const renameOutput = (output: unknown): unknown =>
  typeof output === "string" ? withProductName(output) : output;

/** `m`, with upstream's product name and command replaced in what it renders. */
export const renameMessages = (resolve: GT.M): GT.M =>
  renamed(
    resolve,
    () =>
      ((message: Parameters<GT.M>[0], values?: Parameters<GT.M>[1]) =>
        renameOutput(resolve(message, values))) as GT.M,
  );

// `t({ context })` returns another tag, so a function result is renamed the same way.
const renameGT = (t: GTFunction): GTFunction =>
  renamed(t, () => {
    const call = t as unknown as (...args: ReadonlyArray<unknown>) => unknown;
    return ((...args: ReadonlyArray<unknown>) => {
      const output = call(...args);
      return typeof output === "function" ? renameGT(output as GTFunction) : renameOutput(output);
    }) as unknown as GTFunction;
  });

export function useGT(): GTFunction {
  return renameGT(GT.useGT());
}

export function useMessages(): GT.M {
  return renameMessages(GT.useMessages());
}

export const mSource: GT.M = renameMessages(GT.mSource);

export const getMessages: typeof GT.getMessages = async () =>
  renameMessages(await GT.getMessages());
