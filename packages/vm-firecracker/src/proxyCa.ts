// oxlint-disable effecttsgo/node-builtin-import -- Node's crypto signs the certificates; it has no API to build them.
/**
 * The certificate authority the guest proxy signs intercepted hosts' certificates with. Guests
 * trust its certificate; its key never leaves the host. Node can't build certificates, so this
 * writes the few DER structures X.509 needs and signs them with Node's crypto.
 */
import * as NodeCrypto from "node:crypto";

import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import type * as PlatformError from "effect/PlatformError";
import * as Path from "effect/Path";

export interface VmProxyCa {
  /** PEM; what guests trust. */
  readonly certificate: string;
  readonly privateKey: NodeCrypto.KeyObject;
  readonly keyIdentifier: Buffer;
  /** Epoch milliseconds. A VM booted earlier fetched another CA and can't trust this one. */
  readonly madeAt: number;
}

export interface VmProxyLeaf {
  readonly certificate: string;
  /** Epoch milliseconds. */
  readonly notAfter: number;
}

const CA_NAME = "T3 Code VM proxy CA";
const CA_DAYS = 3650;
// Short-lived: the proxy issues a new one when it runs out. A day back covers a guest clock that
// lags after a restore.
const LEAF_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

const length = (size: number) => {
  if (size < 0x80) return Buffer.from([size]);
  const bytes: Array<number> = [];
  for (let rest = size; rest > 0; rest >>= 8) bytes.unshift(rest & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
};
const der = (tag: number, ...content: ReadonlyArray<Uint8Array>) => {
  const body = Buffer.concat(content);
  return Buffer.concat([Buffer.from([tag]), length(body.length), body]);
};
const sequence = (...content: ReadonlyArray<Uint8Array>) => der(0x30, ...content);
const set = (...content: ReadonlyArray<Uint8Array>) => der(0x31, ...content);
const integer = (bytes: Uint8Array) =>
  der(0x02, (bytes[0] ?? 0) & 0x80 ? Buffer.concat([Buffer.from([0]), bytes]) : bytes);
const bitString = (bytes: Uint8Array, unusedBits = 0) =>
  der(0x03, Buffer.from([unusedBits]), bytes);
const octetString = (bytes: Uint8Array) => der(0x04, bytes);
const TRUE = der(0x01, Buffer.from([0xff]));
const oid = (dotted: string) => {
  const [first = 0, second = 0, ...rest] = dotted.split(".").map(Number);
  const bytes = [first * 40 + second];
  for (const arc of rest) {
    const groups = [arc & 0x7f];
    for (let value = arc >> 7; value > 0; value >>= 7) groups.unshift((value & 0x7f) | 0x80);
    bytes.push(...groups);
  }
  return der(0x06, Buffer.from(bytes));
};
const time = (epochMillis: number) => {
  const date = DateTime.makeUnsafe(epochMillis);
  const text = DateTime.formatIso(date).replace(/[-:T]|\.\d+/gu, "");
  // UTCTime until 2049, then GeneralizedTime (RFC 5280).
  return DateTime.getPartUtc(date, "year") < 2050
    ? der(0x17, Buffer.from(text.slice(2)))
    : der(0x18, Buffer.from(text));
};
const name = (commonName: string) =>
  sequence(set(sequence(oid("2.5.4.3"), der(0x0c, Buffer.from(commonName)))));
const extension = (id: string, critical: boolean, value: Uint8Array) =>
  sequence(oid(id), ...(critical ? [TRUE] : []), octetString(value));

const ECDSA_SHA256 = sequence(oid("1.2.840.10045.4.3.2"));

const keyIdentifier = (publicKey: NodeCrypto.KeyObject) =>
  NodeCrypto.createHash("sha1")
    .update(publicKey.export({ type: "spki", format: "der" }))
    .digest();

const certificatePem = (bytes: Buffer) =>
  `-----BEGIN CERTIFICATE-----\n${bytes
    .toString("base64")
    .replace(/.{64}/gu, "$&\n")
    .replace(/\n$/u, "")}\n-----END CERTIFICATE-----\n`;

const certificate = (input: {
  readonly subject: string;
  readonly publicKey: NodeCrypto.KeyObject;
  readonly issuer: string;
  readonly signer: NodeCrypto.KeyObject;
  readonly notBefore: number;
  readonly notAfter: number;
  readonly extensions: ReadonlyArray<Uint8Array>;
}) => {
  const serial = NodeCrypto.randomBytes(16);
  // Positive and without a leading zero byte, which DER forbids.
  serial[0] = (serial[0]! & 0x3f) | 0x40;
  const tbs = sequence(
    der(0xa0, integer(Buffer.from([2]))),
    integer(serial),
    ECDSA_SHA256,
    name(input.issuer),
    sequence(time(input.notBefore), time(input.notAfter)),
    name(input.subject),
    input.publicKey.export({ type: "spki", format: "der" }),
    der(0xa3, sequence(...input.extensions)),
  );
  const signature = NodeCrypto.sign("sha256", tbs, input.signer);
  return certificatePem(sequence(tbs, ECDSA_SHA256, bitString(signature)));
};

const generateKey = () => NodeCrypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });

/** `now` in epoch milliseconds. */
export const makeCa = (now: number): VmProxyCa => {
  const { publicKey, privateKey } = generateKey();
  const identifier = keyIdentifier(publicKey);
  return {
    certificate: certificate({
      subject: CA_NAME,
      publicKey,
      issuer: CA_NAME,
      signer: privateKey,
      notBefore: now - DAY_MS,
      notAfter: now + CA_DAYS * DAY_MS,
      extensions: [
        extension("2.5.29.19", true, sequence(TRUE, integer(Buffer.from([0])))),
        // keyCertSign and cRLSign.
        extension("2.5.29.15", true, bitString(Buffer.from([0x06]), 1)),
        extension("2.5.29.14", false, octetString(identifier)),
      ],
    }),
    privateKey,
    keyIdentifier: identifier,
    madeAt: now,
  };
};

/** A server certificate for one host name, for `publicKey` (one key serves every leaf). */
export const issueLeaf = (
  ca: VmProxyCa,
  hostname: string,
  publicKey: NodeCrypto.KeyObject,
  now: number,
): VmProxyLeaf => {
  const notAfter = now + LEAF_DAYS * DAY_MS;
  return {
    certificate: certificate({
      subject: hostname,
      publicKey,
      issuer: CA_NAME,
      signer: ca.privateKey,
      notBefore: now - DAY_MS,
      notAfter,
      extensions: [
        extension("2.5.29.19", true, sequence()),
        // digitalSignature.
        extension("2.5.29.15", true, bitString(Buffer.from([0x80]), 7)),
        extension("2.5.29.37", false, sequence(oid("1.3.6.1.5.5.7.3.1"))),
        extension("2.5.29.17", false, sequence(der(0x82, Buffer.from(hostname)))),
        extension("2.5.29.35", false, sequence(der(0x80, ca.keyIdentifier))),
        extension("2.5.29.14", false, octetString(keyIdentifier(publicKey))),
      ],
    }),
    notAfter,
  };
};

export const generateLeafKey = generateKey;

const PRIVATE_KEY_PEM = /-----BEGIN PRIVATE KEY-----[^-]+-----END PRIVATE KEY-----\n?/u;
const CERTIFICATE_PEM = /-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----\n?/u;

const parseCa = (text: string, now: number): VmProxyCa | undefined => {
  try {
    const key = PRIVATE_KEY_PEM.exec(text)?.[0];
    const cert = CERTIFICATE_PEM.exec(text)?.[0];
    if (key === undefined || cert === undefined) return undefined;
    const privateKey = NodeCrypto.createPrivateKey(key);
    const parsed = new NodeCrypto.X509Certificate(cert);
    if (!parsed.ca || !parsed.checkPrivateKey(privateKey)) return undefined;
    if (parsed.validToDate.getTime() <= now) return undefined;
    return {
      certificate: cert,
      privateKey,
      keyIdentifier: keyIdentifier(parsed.publicKey),
      madeAt: parsed.validFromDate.getTime() + DAY_MS,
    };
  } catch {
    return undefined;
  }
};

/** The DER value at `start`: where its content starts and where it ends. */
const derValue = (bytes: Buffer, start: number) => {
  const first = bytes.readUInt8(start + 1);
  const long = first < 0x80 ? 0 : first & 0x7f;
  const content = start + 2 + long;
  return { content, end: content + (long === 0 ? first : bytes.readUIntBE(start + 2, long)) };
};

/**
 * Whether the file is one this module wrote before it kept leading zero bytes out of serial
 * numbers: only our key and a certificate that key signed, which would be a valid CA with another
 * first byte in its serial. OpenSSL never read such a certificate, so no guest trusts it.
 */
const hasIllegalSerial = (text: string, now: number) => {
  try {
    const key = PRIVATE_KEY_PEM.exec(text)?.[0];
    const cert = CERTIFICATE_PEM.exec(text)?.[0];
    if (key === undefined || cert === undefined || text !== key + cert) return false;
    const bytes = Buffer.from(cert.replace(/-----[^-]+-----|\s/gu, ""), "base64");
    const tbs = derValue(bytes, 0).content;
    const algorithm = derValue(bytes, tbs).end;
    const signature = derValue(bytes, derValue(bytes, algorithm).end);
    const signed = NodeCrypto.verify(
      "sha256",
      bytes.subarray(tbs, algorithm),
      NodeCrypto.createPublicKey(key),
      // After the BIT STRING's count of unused bits.
      bytes.subarray(signature.content + 1, signature.end),
    );
    const serial = derValue(bytes, derValue(bytes, derValue(bytes, tbs).content).end);
    const illegal =
      serial.end - serial.content === 16 &&
      bytes[serial.content] === 0 &&
      bytes[serial.content + 1]! < 0x80;
    if (!signed || !illegal || parseCa(text, now) !== undefined) return false;
    bytes[serial.content] = 0x40;
    return parseCa(`${key}${certificatePem(bytes)}`, now) !== undefined;
  } catch {
    return false;
  }
};

/**
 * The CA kept in `file`, made on first use and shared by the servers of a T3 home, so a VM one
 * restores trusts what another signs. While the file can't be used, this server signs with a CA of
 * its own until it restarts; VMs saved before the CA in use was made boot instead of restoring.
 */
export const loadOrCreateCa = Effect.fn("VmProxyCa.loadOrCreate")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const now = yield* Clock.currentTimeMillis;
  const read = fs.readFileString(file).pipe(Effect.map((text) => parseCa(text, now)));
  const linkNew = Effect.fnUntraced(function* (target: string) {
    const ca = makeCa(now);
    const temporary = `${file}.${NodeCrypto.randomUUID()}.tmp`;
    const pem = `${ca.privateKey.export({ type: "pkcs8", format: "pem" }).toString()}${ca.certificate}`;
    yield* fs.writeFileString(temporary, pem, { flag: "wx", mode: 0o600 });
    const linked = yield* fs.link(temporary, target).pipe(
      Effect.as(true),
      Effect.catchIf(
        (error: PlatformError.PlatformError) => error.reason._tag === "AlreadyExists",
        () => Effect.succeed(false),
      ),
      Effect.ensuring(fs.remove(temporary).pipe(Effect.ignore)),
    );
    return linked ? ca : undefined;
  });
  const created = Effect.gen(function* () {
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    return (yield* linkNew(file)) ?? (yield* read);
  });
  const isIllegal = fs.readFileString(file).pipe(Effect.map((text) => hasIllegalSerial(text, now)));
  // Everyone puts the same linked replacement in place, so two servers end with one CA. Three can
  // still disagree: one puts it in place while another, which read the old file, links a second and
  // a third, past its check, moves that over it. The first then signs with a CA no file holds, until
  // it restarts. A lock for that isn't worth it: only a broken file gets here, once.
  const repaired = Effect.gen(function* () {
    const replacement = `${file}.replacement`;
    yield* linkNew(replacement);
    if (yield* isIllegal) {
      yield* fs.rename(replacement, file).pipe(
        Effect.catchIf(
          (error: PlatformError.PlatformError) => error.reason._tag === "NotFound",
          () => Effect.void,
        ),
      );
      yield* Effect.logInfo("Replaced the VM proxy CA, which no VM could read", { file });
    } else {
      yield* fs.remove(replacement, { force: true });
    }
    return yield* read;
  });
  const ca = yield* read.pipe(
    Effect.filterOrElse(
      (ca) => ca !== undefined,
      () => Effect.flatMap(isIllegal, (illegal) => (illegal ? repaired : Effect.undefined)),
    ),
    Effect.catchIf(
      (error: PlatformError.PlatformError) => error.reason._tag === "NotFound",
      () => created,
    ),
    Effect.catch((cause) =>
      Effect.logWarning("Could not read or write the VM proxy CA", { file, cause }).pipe(
        Effect.as(makeCa(now)),
      ),
    ),
  );
  if (ca !== undefined) return ca;
  yield* Effect.logWarning("The VM proxy CA file is unusable; delete it to make a new one", {
    file,
  });
  return makeCa(now);
});
