import type { HybridObject } from "react-native-nitro-modules";

// The JS face of libf10_rtc_native (nix/f10-rtc-native, C ABI in include/f10_rtc.h). Bytes cross
// as ArrayBuffer, never base64. Channels are 1 ("rpc"), 2 ("http") and 3 ("f10-auth").

export type F10RtcEventKind =
  | "gather"
  | "open"
  | "message"
  | "bufferedlow"
  | "channelclosed"
  | "failed"
  | "closed";

export type F10RtcFailure =
  | "ice"
  | "dtls"
  | "sctp"
  | "remote-closed"
  | "panic"
  | "answer"
  | "internal"
  | "send-overflow"
  // More inbound events queued than JS drained (the peer is closed past the bound).
  | "receive-overflow";

export interface F10RtcEvent {
  readonly kind: F10RtcEventKind;
  /** 1, 2 or 3; 0 for peer-wide events. */
  readonly channel: number;
  /** gather: a server-reflexive candidate was added. */
  readonly srflx: boolean;
  /** gather: gathering finished. */
  readonly complete: boolean;
  readonly failure?: F10RtcFailure;
  /** message: a text message (valid UTF-8; invalid sequences arrive as U+FFFD). */
  readonly text?: string;
  /** message: a binary message, owned by JS. */
  readonly data?: ArrayBuffer;
}

export type F10RtcCandidateType = "host" | "srflx" | "prflx" | "relay";

export interface F10RtcPathEnd {
  readonly type: F10RtcCandidateType;
  readonly address: string;
  readonly port: number;
}

export interface F10RtcPath {
  readonly local: F10RtcPathEnd;
  readonly remote: F10RtcPathEnd;
}

export interface F10RtcPeer extends HybridObject<{ ios: "c++"; android: "c++" }> {
  startGathering(): void;
  /** Once per peer: the offer with the candidates gathered so far. */
  finishOffer(): Promise<string>;
  acceptAnswer(sdp: string): void;
  /** Opens "http" (2) or "f10-auth" (3), each once, after "rpc" is open. */
  openChannel(channel: number): void;
  sendText(channel: number, text: string): void;
  /** Copies `data[offset, offset + length)` before returning; at most 256 KiB. */
  sendBinary(channel: number, data: ArrayBuffer, offset: number, length: number): void;
  /** Includes a message as soon as its send returned. */
  bufferedAmount(channel: number): number;
  setBufferedAmountLowThreshold(channel: number, bytes: number): void;
  /** Undefined before the first stats tick after connecting. */
  selectedPath(): Promise<F10RtcPath | undefined>;
  /**
   * Drains the events queued since the last call. The peer's `onEventsReady` fires once when the
   * queue becomes non-empty; it fires again only after a drain, so a burst costs one JS turn.
   * `onEventsReady` must call this first and unconditionally: if it returns or throws before
   * draining, it is never called again and the peer fails with "receive-overflow".
   */
  takeEvents(): F10RtcEvent[];
  /** Asynchronous: "channelclosed" per open channel, then "closed", follow. */
  close(): void;
}

export interface F10RtcKeys extends HybridObject<{ ios: "c++"; android: "c++" }> {
  /** Uncompressed P-384 points (97 bytes), a fresh copy per read. Private keys never reach JS. */
  readonly sigPublicKey: ArrayBuffer;
  readonly kemPublicKey: ArrayBuffer;
}

export interface F10RtcSealed {
  /** The 97-byte encapsulated key. */
  readonly enc: ArrayBuffer;
  readonly ciphertext: ArrayBuffer;
}

export type F10RtcDigest = "SHA-256" | "SHA-384";

export type F10BridgeEventKind = "request" | "pull" | "cancel";
export type F10BridgeMethod = "GET" | "HEAD";
export type F10BridgeSecretKind = "env" | "render";

export interface F10BridgeEvent {
  readonly kind: F10BridgeEventKind;
  readonly request: number;
  /** The rest are set on "request" only. */
  readonly method?: F10BridgeMethod;
  readonly secretKind?: F10BridgeSecretKind;
  /** The scope `bridgeRegister` was given. */
  readonly scope?: string;
  /** Path and query after the secret, percent-encoded as received; starts with "/". */
  readonly path?: string;
  readonly range?: string;
  readonly ifNoneMatch?: string;
  readonly ifModifiedSince?: string;
  readonly accept?: string;
}

export interface F10Rtc extends HybridObject<{ ios: "c++"; android: "c++" }> {
  /** False where the native library isn't linked (iOS until its build exists). */
  readonly supported: boolean;

  createPeer(stunUrl: string | undefined, onEventsReady: () => void): F10RtcPeer;

  generateKeys(): Promise<F10RtcKeys>;
  /** This device's key vault, by alias `f10.rtc.v1.<connectionId>` (see `rtcKeyAlias`). */
  loadKeys(alias: string): Promise<F10RtcKeys | undefined>;
  storeKeys(alias: string, keys: F10RtcKeys): Promise<void>;
  deleteKeys(alias: string): Promise<void>;
  listKeyAliases(): Promise<string[]>;

  /** Hex SHA-256 of the usable interface addresses; equal values mean no network change. */
  networkFingerprint(): string;
  /** ES384, IEEE P1363 (96 bytes). */
  sign(keys: F10RtcKeys, message: ArrayBuffer): Promise<ArrayBuffer>;
  verify(publicKey: ArrayBuffer, message: ArrayBuffer, signature: ArrayBuffer): Promise<boolean>;
  /** Base mode without a PSK, PSK mode with both `psk` and `pskId`. */
  hpkeSeal(
    kemPublicKey: ArrayBuffer,
    info: ArrayBuffer,
    psk: ArrayBuffer | undefined,
    pskId: ArrayBuffer | undefined,
    plaintext: ArrayBuffer,
  ): Promise<F10RtcSealed>;
  hpkeOpen(
    keys: F10RtcKeys,
    enc: ArrayBuffer,
    info: ArrayBuffer,
    psk: ArrayBuffer | undefined,
    pskId: ArrayBuffer | undefined,
    ciphertext: ArrayBuffer,
  ): Promise<ArrayBuffer>;
  digest(algorithm: F10RtcDigest, data: ArrayBuffer): Promise<ArrayBuffer>;

  /**
   * Listens on 127.0.0.1 and answers the port. Call once per JS runtime: each call takes the
   * bridge over, ending unanswered requests (502) and dropping undrained events.
   */
  bridgeStart(onEventsReady: () => void): number;
  /** Drains like a peer's `takeEvents`, with the same call-first rule. */
  bridgeTakeEvents(): F10BridgeEvent[];
  bridgeStop(): Promise<void>;
  /** A new secret for URLs `http://127.0.0.1:<port>/<secret>/…`. Never log it. */
  bridgeRegister(kind: F10BridgeSecretKind, scope: string): string;
  bridgeUnregister(secret: string): void;
  /** `headers` are `name: value` lines separated by CRLF. */
  bridgeRespond(request: number, status: number, headers: string): void;
  /** Answers one "pull" with `data[offset, offset + length)` (at most 1 MiB). */
  bridgeChunk(request: number, data: ArrayBuffer, offset: number, length: number): void;
  bridgeEnd(request: number, error: boolean): void;
}
