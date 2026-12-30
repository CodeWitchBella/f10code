"""Why a row has no mutation that catches it. (suite, start of the row's name, reason); the longest match wins."""
CONTROL = "control: shows the honest path works"
RECORDED = "recorded only: it passes whatever happens"
AEAD = "HPKE's integrity is the crypto library's; there is no product branch to remove"
SEALED = "sealed to a key the receiver doesn't hold, so it never opens and no product branch is reached"
NOTES = [
  ("signaling", "honest", CONTROL), ("signaling", "control:", CONTROL),
  ("signaling", "spike/tamper-offer", AEAD), ("signaling", "spike/tamper-answer", AEAD), ("signaling", "tampered revoked-kid offer", AEAD),
  ("signaling", "hostile ntfy answers the pair-offer first", SEALED + "; the KEM-key rows test the signature behind it"),
  ("signaling", "spike/reflect the offer", SEALED), ("signaling", "spike/feed the answer", SEALED), ("signaling", "spike/redirect the offer", SEALED),
  ("signaling", "tampered link names the attacker", "outside the threat model: whoever changes the link chooses the environment"),
  ("signaling", "cross-environment answer", SEALED),
  ("signaling", "MITM: answer SDP fingerprint swapped", "the test client's DTLS stack enforces it; browser row R5 checks the real one"),
  ("signaling", "oversized frame", "availability: harmless without the line bound too; the 4 MB rows test the bound"),
  ("signaling", "server restart, then replay", RECORDED),
  ("signaling", "typ confusion: answer-typed", "with the binding gone the offer's own format refuses it (`malformed`), so only the reason changes"),
  ("signaling", "spike/replay-old-offer", "only the environment's reason changes: the client no longer waits on that answer"),
  ("fence", "T2", "shows that offering 1.2 beside 1.3 still connects; T1 is the downgrade check"),
  ("http", "E3", "the channels stay open in both; `request right after` is 401 while the grant check is in place and 200 without it"),
  ("http", "A", CONTROL), ("http", "Z", CONTROL), ("http", "D6", CONTROL + " at the exact limit"),
  ("http", "B9", RECORDED),
  ("http", "E1", "availability: either outcome passes"),
  ("http", "F1", "no branch serves the prefix; the row guards against one appearing"),
  ("http", "F3", "general endpoint authentication, outside this feature"),
  ("http", "C4 ", "an unopened stream closes the channel first; C4b isolates the rule"),
  ("http", "C6 ", "an unopened stream closes the channel first; C6b isolates the rule"),
  ("http", "C10 ", "the stream is gone by then; C10b isolates the rule"),
  ("stun", "A1", CONTROL), ("stun", "A2", CONTROL),
  ("stun", "B3", "the `unit` rows, run again here"), ("stun", "E1", "the `unit` rows, run again here"), ("stun", "C3'", "follows from C3: the pin is saved from the answer"),
  ("stun", "B5 ", "ntfy's 4 KiB limit refuses it first; B5b sends it past ntfy"),
  ("stun", "D1", "the DTLS fingerprint and the signature hold; their own rows remove them"),
  ("stun", "F2", RECORDED),
  ("br", "F0", CONTROL), ("br", "F1 ", CONTROL), ("br", "F2a", CONTROL), ("br", "R1", CONTROL), ("br", "R6", CONTROL),
  ("br", "G2", CONTROL), ("br", "G6", "control: shows that revoke-others really revokes"),
  ("br", "F5a", "the browser enforces it: a cross-site frame never reaches the worker"),
  ("br", "F5b", RECORDED), ("br", "F7", "the browser enforces it: cross-site subresources never reach the worker"),
  ("br", "R3", AEAD), ("br", "R5", "the browser's own DTLS stack enforces it: only the browser compares the answer's fingerprint"),
]
# Real protections that no row and no Rust test misses when they are gone.
UNCAUGHT = {}
# Helpers that remove no protection: alone they must change nothing.
HARMLESS = {"ts-cookie": "helper: makes every response set a cookie, so the filter has one to drop"}
def why(key, name):
    hits = [(len(n), r) for s, n, r in NOTES if s == key.split(":")[0] and name.startswith(n)]
    return max(hits)[1] if hits else ""
