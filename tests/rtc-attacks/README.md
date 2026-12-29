# Remote access attack suites

These suites attack F10 Code's [end-to-end encrypted route](../../docs/internals/05_remote.md#end-to-end-encrypted-route)
as someone who runs the ntfy server, sits on the network, holds a revoked device, or has taken over the Node server behind
the gateway. They start a real `f10-gateway` with the real server behind it, connect with the client code the apps ship
(on [werift](https://github.com/shinyoshiaki/werift-webrtc), a JavaScript WebRTC stack), and put a hostile ntfy proxy in
between.

If you find an attack that works, please [report it privately](../../.github/SECURITY.md).

| Suite       | What it attacks                                                                                                                                                            |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `smoke`     | Nothing: an honest device pairs and connects, and two that must not connect don't. Run it first.                                                                           |
| `refusal`   | Nothing: shows that the harness can't turn remote access on toward F10's hosted servers.                                                                                   |
| `signaling` | Pairing and reconnecting: forged, replayed, redirected and downgraded messages, guessed codes, swapped DTLS certificates, revoked devices, floods, ntfy permissions, logs  |
| `http`      | HTTP over the data channel: blocked paths, smuggled credentials and headers, broken framing, stream and memory limits, revocation                                          |
| `stun`      | STUN settings and answers, ICE candidates that point the gateway at other hosts, oversized offers                                                                          |
| `pairing`   | Replacing a pairing and removing an environment, with forged proofs and a host that stops answering                                                                        |
| `rpc`       | The app's RPC channel: scopes, revocation, expiry, abrupt disconnects (`props`); a late server (`slow`); floods (`flood`); a packaged server (`packaged`); speed (`bench`) |
| `fence`     | A hostile Node behind the gateway of a packaged server: granting itself access, breaking the link, listening on the network, reading keys                                  |
| `browser`   | The hosted web app in Chromium and Firefox: its Service Worker against other sites, its signatures, its DTLS                                                               |

## Run

Linux with user namespaces, Node, podman, Nix and `ss`. In the repository:

```sh
vp i
vp run gateway                          # a dev gateway, the only kind that takes a local ntfy
(cd apps/web && vp run build)           # for http

tests/rtc-attacks/run.sh smoke
tests/rtc-attacks/run.sh all            # everything below that has what it needs
tests/rtc-attacks/run.sh signaling      # about 5 minutes; the others take 1 to 3
tests/rtc-attacks/run.sh rpc props
```

Some suites need more:

```sh
# fence, and http and rpc on a packaged server: an unpacked t3-<version>-linux-x64.tar.gz of a release
export SERVER_ARCHIVE=<folder with f10-gateway and t3>
tests/rtc-attacks/run.sh fence
TARGET=packaged tests/rtc-attacks/run.sh http
tests/rtc-attacks/run.sh rpc packaged

# browser: a hosted build of the web app, and Playwright's Chromium and Firefox
(cd apps/web && VITE_HOSTED_APP_CHANNEL=nightly vp run build --outDir <folder>)
WEB_DIST=<folder> tests/rtc-attacks/run.sh browser      # or: browser cr, browser ff
```

A release archive tests that release's server and gateway. To test the fence of your own gateway, copy the folder and
replace its `f10-gateway` with the result of `nix build ./nix#f10-gateway`.

Every nightly runs all of these except `rpc bench`, and isn't published unless they pass
([`f10-rtc-attacks.yml`](../../.github/workflows/f10-rtc-attacks.yml)). It sets `STRICT=1`, so each row listed in
`expected-rows.txt` has to run and pass. After adding, renaming or removing a row, run its suite with `STRICT=write` and
commit the list; delete lines of removed rows from it first.

**No run contacts F10's hosted servers.** `run.sh` starts everything where `ntfy.f10code.app` and `stun.f10code.app`
resolve to addresses that lead nowhere, and the start scripts refuse to run anywhere else. ntfy runs in podman, with a podman
service of the harness's own.

| Variable     | Meaning                                                                                                                                                                |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ONLY`       | A regular expression: only the rows whose name matches. `signaling` also needs `^honest`, `rpc props` needs `^real client`                                             |
| `PARTS`      | Only these groups of `signaling`, `http`, `fence` or `browser`; each suite's `run.sh` names them                                                                       |
| `CONTROL=1`  | Takes the attack, or the thing a row watches for, away. Rows with a control must then say FAIL; rows without one still PASS                                            |
| `PORT_BASE`  | The first port (default 21100). Suites at the same time need bases 240 apart. More than about three environments at once make Node miss its start on a 16-core machine |
| `RUN`        | Where state, logs and results go. **It holds pairing links, keys and tokens** of the test servers. Keep the path short: sockets live under it                          |
| `STUN_HOST`  | A non-loopback address of this machine for the local STUN servers (default: a container bridge's, or the main one)                                                     |
| `OLD_CHROME` | A Chrome no newer than 148, for the one row that needs DTLS 1.2. Without it that row says NOT RUN                                                                      |

Each row prints `name | expected | observed | PASS`, or `FAIL`.

## Does a row see anything?

`mutation/` answers that: it takes one protection out of a copy of the code at a time and runs the rows that should notice.

```sh
tests/rtc-attacks/run.sh mutation check                # every edit still matches the source
export WORK=<scratch folder, short path>
tests/rtc-attacks/run.sh mutation run --lanes 3 'sig.*' # one or more; without a pattern all of them, in about 45 minutes
tests/rtc-attacks/run.sh mutation clean --lanes 3      # the same rows on unchanged code: all must pass
tests/rtc-attacks/run.sh mutation full --lanes 3       # every row on unchanged code
tests/rtc-attacks/mutation/doc.py                      # tables of what catches what; exit 1 names rows without an answer
```

After changing a protection, run its mutations. After changing a row, run the mutations that aim at it. When `check` finds an
edit that no longer matches, update it in `mutation/table.py` or `mutation/typescript_edits.py`.

## Traps

- The suites import the client's modules by path, so moving one breaks them. The nightly release does run them, and stops.
- The gateway isn't dumpable: `/proc/<pid>/{cwd,fd}` can't be read and `ss` doesn't show its sockets as its own. Count its
  peers in its log (`probePeer`, `noPeersLeft`).
- Pairing ends at the verified answer, without a channel. Every pairing or raw offer holds one of the 16 pending slots for
  15 to 20 seconds. At most 16 pairing links may be open.
- The limit of 8 connections per device counts live channels. To reach the connect timeout, a peer must finish ICE and then
  stay silent on DTLS (`silentPeer`).
- A refused channel is "open" on the client for a moment, because the gateway's WebRTC library acknowledges it by itself.
- After a gateway restart every offer is dropped until Node says HELLO.
- pasta mirrors the host's loopback ports into Node's network, so `/proc/<pid>/net/tcp*` lists sockets that aren't Node's.
- werift keeps data channels "open" after its connection fails. Judge by `pc.connectionState`.
- Results of "server restart, then replay" and of the other rows marked as recorded only pass whatever happens.
