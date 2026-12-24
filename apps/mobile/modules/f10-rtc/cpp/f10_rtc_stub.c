// Stands in for libf10_rtc_native where it isn't built yet (iOS, until its xcframework exists),
// so the app still links. Every call fails with F10_ERR_IO, and F10Rtc.supported is false.
#include "f10_rtc.h"

int32_t f10_peer_new(const char *stun_url, F10EventCb cb, void *ctx, uint64_t *peer) { return F10_ERR_IO; }
int32_t f10_peer_start_gathering(uint64_t peer) { return F10_ERR_IO; }
int32_t f10_peer_finish_offer(uint64_t peer, F10SdpCb cb, void *ctx) { return F10_ERR_IO; }
int32_t f10_peer_accept_answer(uint64_t peer, const char *sdp, size_t len) { return F10_ERR_IO; }
int32_t f10_peer_open_channel(uint64_t peer, uint8_t chan) { return F10_ERR_IO; }
int32_t f10_peer_send(uint64_t peer, uint8_t chan, uint8_t binary, const uint8_t *data, size_t len) {
  return F10_ERR_IO;
}
uint64_t f10_peer_buffered(uint64_t peer, uint8_t chan) { return 0; }
int32_t f10_peer_set_low_threshold(uint64_t peer, uint8_t chan, uint64_t bytes) { return F10_ERR_IO; }
int32_t f10_peer_selected_path(uint64_t peer, F10PathCb cb, void *ctx) { return F10_ERR_IO; }
int32_t f10_peer_close(uint64_t peer) { return F10_ERR_IO; }
void f10_peer_free(uint64_t peer) {}
int32_t f10_bridge_start(F10BridgeCb cb, void *ctx, uint16_t *port) { return F10_ERR_IO; }
int32_t f10_bridge_stop(void) { return F10_ERR_IO; }
int32_t f10_bridge_unregister_all(void) { return F10_ERR_IO; }
int32_t f10_bridge_register(uint8_t kind, const char *scope, char *secret_out) { return F10_ERR_IO; }
int32_t f10_bridge_unregister(const char *secret) { return F10_ERR_IO; }
int32_t f10_bridge_respond(uint64_t req, uint16_t status, const char *headers, size_t len) { return F10_ERR_IO; }
int32_t f10_bridge_chunk(uint64_t req, const uint8_t *data, size_t len) { return F10_ERR_IO; }
int32_t f10_bridge_end(uint64_t req, uint8_t error) { return F10_ERR_IO; }
int32_t f10_keys_generate(uint32_t *slot) { return F10_ERR_IO; }
int32_t f10_keys_public(uint32_t slot, uint8_t *sig_pub, uint8_t *kem_pub) { return F10_ERR_IO; }
int32_t f10_keys_export_blob(uint32_t slot, uint8_t *out) { return F10_ERR_IO; }
int32_t f10_keys_import_blob(const uint8_t *blob, size_t len, uint32_t *slot) { return F10_ERR_IO; }
void f10_keys_free(uint32_t slot) {}
int32_t f10_sign(uint32_t slot, const uint8_t *msg, size_t len, uint8_t *sig) { return F10_ERR_IO; }
int32_t f10_verify(const uint8_t *pub_key, const uint8_t *msg, size_t len, const uint8_t *sig) { return F10_ERR_IO; }
int32_t f10_hpke_seal(const uint8_t *kem_pub, const uint8_t *info, size_t info_len, const uint8_t *psk_key,
                      size_t psk_len, const uint8_t *psk_id, size_t psk_id_len, const uint8_t *pt, size_t pt_len,
                      uint8_t *enc, struct F10Bytes *ct) {
  return F10_ERR_IO;
}
int32_t f10_hpke_open(uint32_t slot, const uint8_t *enc, const uint8_t *info, size_t info_len,
                      const uint8_t *psk_key, size_t psk_len, const uint8_t *psk_id, size_t psk_id_len,
                      const uint8_t *ct, size_t ct_len, struct F10Bytes *pt) {
  return F10_ERR_IO;
}
void f10_bytes_free(struct F10Bytes b) {}
int32_t f10_digest(uint8_t alg, const uint8_t *data, size_t len, uint8_t *out) { return F10_ERR_IO; }
int32_t f10_net_fingerprint(uint8_t *out) { return F10_ERR_IO; }
