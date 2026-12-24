# Mobile development lifecycle

## Hot reload and native module traps

- **HMR boundary.** The [connection runtime HMR wrapper](../../apps/mobile/src/lib/hot-swappable-atom-runtime.ts)
  swaps the Effect layer through a writable atom rather than resetting the shared atom registry;
  resetting the registry drops listeners on mounted consumers that Metro will not rerender.
- **Registry-scoped supervisors.** Environment supervisor scopes are children of the registry scope
  so interrupted startup or runtime replacement closes late arrivals instead of leaking sockets.
- **Native module `file:` copies.** Modules under `apps/mobile/modules/` are `file:` dependencies
  that pnpm copies into its virtual store. Gradle and CocoaPods compile the worktree directly, but
  Metro bundles the pnpm copy—run `vp i` after editing a local module's TypeScript or changes will
  not appear on device.

## React Compiler

Expo enables the compiler through `experiments.reactCompiler` in `app.config.ts` (not
`babel.config.js`), and release builds ship unmemoized bailouts silently (`panicThreshold: "NONE"`).
[`reactCompilerCoverage.test.ts`](../../apps/mobile/src/reactCompilerCoverage.test.ts) enforces
compilation across source files and fails on new bailouts or stale entries in `KNOWN_BAILOUTS`. When
fixing a listed file, remove its entry and manual `useMemo`/`useCallback`/`memo` in the same change
(see [Web UI](./10_web-ui.md#react-compiler) for common rewrites).

## Update tracks

The released Android app is one APK for Stable and Nightly. The track is only the `expo-channel-name` header that expo-updates sends, overridden at runtime for Nightly ([`app-updates.ts`](../../apps/mobile/src/features/updates/app-updates.ts)). expo-updates launches only updates downloaded under exactly the current header, and the JS inside the APK counts as Stable's. That has consequences outside that file:

- **Nightly's header may stay set only once a Nightly update is on the device.** Otherwise the next cold start finds nothing to launch and falls back to an emergency launch, which can't restart itself into a downloaded update. So a check that downloads nothing puts the old header back, and the saved choice is separate from the header.
- **Each channel needs its own update ids.** An update already on the device keeps the header it was downloaded under. If Stable is promoted with the id it had on Nightly, a device that switches track finds it "already downloaded" and then can't launch it.
- **Stable can be older than the data on the device.** Persisted state must survive being read by an older version: set it aside or leave it, never delete it because it doesn't decode.
