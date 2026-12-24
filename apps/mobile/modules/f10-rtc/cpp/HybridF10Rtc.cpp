#include "HybridF10Rtc.hpp"

#include <atomic>
#include <mutex>
#include <unordered_set>

#include "F10RtcSupport.hpp"
#include "HybridF10RtcKeys.hpp"
#include "HybridF10RtcPeer.hpp"

#ifndef F10_RTC_STUB
#define F10_RTC_STUB 0
#endif

namespace margelo::nitro::f10rtc {

namespace {

  // The loopback bridge is one listener per process, so its queue is too. It needs no bound:
  // each of the bridge's (at most 16) connections has one request or pull outstanding at a time.
  class BridgeEvents {
  public:
    static BridgeEvents& shared() {
      static BridgeEvents events;
      return events;
    }

    static void onEvent(void* ctx, const ::F10BridgeEvent* event) {
      try {
        static_cast<BridgeEvents*>(ctx)->deliver(*event);
      } catch (...) {
        // Nothing may unwind into Rust.
      }
    }

    // A new JS runtime (reload) takes the bridge over: the old one's unanswered requests end
    // (502) and its queued events go, or the new runtime would never be notified. Its secrets go
    // too: nothing would ever unregister them, and they would pile up to the registry's cap.
    void setOnReady(const std::function<void()>& onReady, uint64_t owner) {
      std::unordered_set<uint64_t> stale;
      bool takeover;
      {
        std::lock_guard lock(_mutex);
        takeover = _owner != 0 && _owner != owner;
        _owner = owner;
        _onReady = onReady;
        _queue.clear();
        _notified = false;
        stale.swap(_open);
      }
      if (takeover) f10_bridge_unregister_all();
      for (uint64_t request : stale) f10_bridge_end(request, 1);
    }

    void ended(uint64_t request) {
      std::lock_guard lock(_mutex);
      _open.erase(request);
    }

    std::vector<margelo::nitro::f10rtc::F10BridgeEvent> take() {
      std::lock_guard lock(_mutex);
      std::vector<margelo::nitro::f10rtc::F10BridgeEvent> events;
      events.swap(_queue);
      _notified = false;
      return events;
    }

  private:
    static std::optional<std::string> text(const F10Str& str) {
      if (str.ptr == nullptr) return std::nullopt;
      return std::string(str.ptr, str.len);
    }

    void deliver(const ::F10BridgeEvent& raw) {
      margelo::nitro::f10rtc::F10BridgeEvent event;
      event.request = static_cast<double>(raw.req);
      switch (raw.kind) {
        case F10_BRIDGE_REQUEST:
          event.kind = F10BridgeEventKind::REQUEST;
          event.method = raw.method == F10_BRIDGE_HEAD ? F10BridgeMethod::HEAD : F10BridgeMethod::GET;
          event.secretKind =
              raw.secret_kind == F10_BRIDGE_KIND_RENDER ? F10BridgeSecretKind::RENDER : F10BridgeSecretKind::ENV;
          event.scope = text(raw.scope);
          event.path = text(raw.path);
          event.range = text(raw.range);
          event.ifNoneMatch = text(raw.if_none_match);
          event.ifModifiedSince = text(raw.if_modified_since);
          event.accept = text(raw.accept);
          break;
        case F10_BRIDGE_PULL:
          event.kind = F10BridgeEventKind::PULL;
          break;
        case F10_BRIDGE_CANCEL:
          event.kind = F10BridgeEventKind::CANCEL;
          break;
        default:
          return;
      }
      std::function<void()> onReady;
      {
        std::lock_guard lock(_mutex);
        if (raw.kind == F10_BRIDGE_REQUEST) _open.insert(raw.req);
        if (raw.kind == F10_BRIDGE_CANCEL) _open.erase(raw.req);
        _queue.push_back(std::move(event));
        if (_notified) return;
        _notified = true;
        onReady = _onReady;
      }
      if (!onReady) return;
      try {
        onReady();
      } catch (...) {
        // The JS runtime is gone (reload).
      }
    }

    std::mutex _mutex;
    std::vector<margelo::nitro::f10rtc::F10BridgeEvent> _queue;
    bool _notified = false;
    // Requests neither ended by JS nor cancelled by the bridge.
    std::unordered_set<uint64_t> _open;
    std::function<void()> _onReady;
    uint64_t _owner = 0;
  };

  std::string hex(const uint8_t* data, size_t size) {
    static const char digits[] = "0123456789abcdef";
    std::string out;
    out.reserve(size * 2);
    for (size_t i = 0; i < size; i++) {
      out.push_back(digits[data[i] >> 4]);
      out.push_back(digits[data[i] & 0xf]);
    }
    return out;
  }

  // Takes Rust's bytes into an ArrayBuffer and frees (zeroes) Rust's copy.
  std::shared_ptr<ArrayBuffer> takeRustBytes(F10Bytes bytes) {
    static const uint8_t empty = 0;
    auto buffer = ArrayBuffer::copy(bytes.ptr != nullptr ? bytes.ptr : &empty, bytes.len);
    f10_bytes_free(bytes);
    return buffer;
  }

  struct Psk {
    Bytes key;
    Bytes id;
  };

  Psk pskOf(const char* operation, const std::optional<std::shared_ptr<ArrayBuffer>>& key,
            const std::optional<std::shared_ptr<ArrayBuffer>>& id) {
    if (key.has_value() != id.has_value()) {
      throw std::invalid_argument(std::string("F10Rtc.") + operation + ": psk and pskId go together");
    }
    if (!key) return {};
    return {copyBytes(operation, *key), copyBytes(operation, *id)};
  }

  uint8_t digestAlgorithm(F10RtcDigest algorithm) {
    return algorithm == F10RtcDigest::SHA_384 ? F10_DIGEST_SHA384 : F10_DIGEST_SHA256;
  }

} // namespace

bool HybridF10Rtc::getSupported() {
  return !F10_RTC_STUB;
}

std::shared_ptr<HybridF10RtcPeerSpec> HybridF10Rtc::createPeer(const std::optional<std::string>& stunUrl,
                                                               const std::function<void()>& onEventsReady) {
  return HybridF10RtcPeer::create(stunUrl, onEventsReady);
}

std::shared_ptr<Promise<std::shared_ptr<HybridF10RtcKeysSpec>>> HybridF10Rtc::generateKeys() {
  return Promise<std::shared_ptr<HybridF10RtcKeysSpec>>::async([]() -> std::shared_ptr<HybridF10RtcKeysSpec> {
    uint32_t slot = 0;
    check("generateKeys", f10_keys_generate(&slot));
    return HybridF10RtcKeys::adopt(slot);
  });
}

std::shared_ptr<Promise<std::optional<std::shared_ptr<HybridF10RtcKeysSpec>>>> HybridF10Rtc::loadKeys(
    const std::string& alias) {
  using Loaded = std::optional<std::shared_ptr<HybridF10RtcKeysSpec>>;
  return promiseOf<Loaded>([&] {
    checkAlias("loadKeys", alias);
    return Promise<Loaded>::async([vault = _vault, alias]() -> Loaded {
      auto blob = vault->load(alias);
      if (!blob) return std::nullopt;
      uint32_t slot = 0;
      int32_t code = f10_keys_import_blob(blob->data(), blob->size(), &slot);
      secureZero(blob->data(), blob->size());
      check("loadKeys", code);
      return HybridF10RtcKeys::adopt(slot);
    });
  });
}

std::shared_ptr<Promise<void>> HybridF10Rtc::storeKeys(const std::string& alias,
                                                       const std::shared_ptr<HybridF10RtcKeysSpec>& keys) {
  return promiseOf<void>([&] {
    checkAlias("storeKeys", alias);
    auto own = HybridF10RtcKeys::from("storeKeys", keys);
    return Promise<void>::async([vault = _vault, alias, own]() {
      KeyBlob blob{};
      int32_t code = f10_keys_export_blob(own->slot(), blob.data());
      if (code == F10_OK) {
        try {
          vault->store(alias, blob);
        } catch (...) {
          secureZero(blob.data(), blob.size());
          throw;
        }
      }
      secureZero(blob.data(), blob.size());
      check("storeKeys", code);
    });
  });
}

std::shared_ptr<Promise<void>> HybridF10Rtc::deleteKeys(const std::string& alias) {
  return promiseOf<void>([&] {
    checkAlias("deleteKeys", alias);
    return Promise<void>::async([vault = _vault, alias]() { vault->remove(alias); });
  });
}

std::shared_ptr<Promise<std::vector<std::string>>> HybridF10Rtc::listKeyAliases() {
  return Promise<std::vector<std::string>>::async([vault = _vault]() { return vault->aliases(); });
}

std::string HybridF10Rtc::networkFingerprint() {
  uint8_t out[32];
  check("networkFingerprint", f10_net_fingerprint(out));
  return hex(out, sizeof(out));
}

std::shared_ptr<Promise<std::shared_ptr<ArrayBuffer>>> HybridF10Rtc::sign(
    const std::shared_ptr<HybridF10RtcKeysSpec>& keys, const std::shared_ptr<ArrayBuffer>& message) {
  return promiseOf<std::shared_ptr<ArrayBuffer>>([&] {
    auto own = HybridF10RtcKeys::from("sign", keys);
    auto bytes = std::make_shared<Bytes>(copyBytes("sign", message));
    return Promise<std::shared_ptr<ArrayBuffer>>::async([own, bytes]() {
      uint8_t signature[F10_SIGNATURE_LEN];
      check("sign", f10_sign(own->slot(), bytes->data(), bytes->size(), signature));
      return ArrayBuffer::copy(signature, sizeof(signature));
    });
  });
}

std::shared_ptr<Promise<bool>> HybridF10Rtc::verify(const std::shared_ptr<ArrayBuffer>& publicKey,
                                                    const std::shared_ptr<ArrayBuffer>& message,
                                                    const std::shared_ptr<ArrayBuffer>& signature) {
  return promiseOf<bool>([&] {
    auto key = std::make_shared<Bytes>(copyBytes("verify", publicKey));
    auto bytes = std::make_shared<Bytes>(copyBytes("verify", message));
    auto sig = std::make_shared<Bytes>(copyBytes("verify", signature));
    return Promise<bool>::async([key, bytes, sig]() {
      // Rust reads fixed lengths: a key or signature of another size is simply not valid.
      if (key->size() != F10_PUBLIC_KEY_LEN || sig->size() != F10_SIGNATURE_LEN) return false;
      int32_t result = f10_verify(key->data(), bytes->data(), bytes->size(), sig->data());
      if (result < 0) throwCode("verify", result);
      return result == 1;
    });
  });
}

std::shared_ptr<Promise<F10RtcSealed>> HybridF10Rtc::hpkeSeal(const std::shared_ptr<ArrayBuffer>& kemPublicKey,
                                                              const std::shared_ptr<ArrayBuffer>& info,
                                                              const std::optional<std::shared_ptr<ArrayBuffer>>& psk,
                                                              const std::optional<std::shared_ptr<ArrayBuffer>>& pskId,
                                                              const std::shared_ptr<ArrayBuffer>& plaintext) {
  return promiseOf<F10RtcSealed>([&] {
    auto key = std::make_shared<Bytes>(copyBytes("hpkeSeal", kemPublicKey));
    if (key->size() != F10_PUBLIC_KEY_LEN) throwCode("hpkeSeal", F10_ERR_INVALID);
    auto infoBytes = std::make_shared<Bytes>(copyBytes("hpkeSeal", info));
    auto pskBytes = std::make_shared<Psk>(pskOf("hpkeSeal", psk, pskId));
    auto pt = std::make_shared<Bytes>(copyBytes("hpkeSeal", plaintext));
    return Promise<F10RtcSealed>::async([key, infoBytes, pskBytes, pt]() {
      uint8_t enc[F10_PUBLIC_KEY_LEN];
      F10Bytes ct{nullptr, 0};
      check("hpkeSeal", f10_hpke_seal(key->data(), infoBytes->data(), infoBytes->size(), pskBytes->key.data(),
                                      pskBytes->key.size(), pskBytes->id.data(), pskBytes->id.size(), pt->data(),
                                      pt->size(), enc, &ct));
      return F10RtcSealed(ArrayBuffer::copy(enc, sizeof(enc)), takeRustBytes(ct));
    });
  });
}

std::shared_ptr<Promise<std::shared_ptr<ArrayBuffer>>> HybridF10Rtc::hpkeOpen(
    const std::shared_ptr<HybridF10RtcKeysSpec>& keys, const std::shared_ptr<ArrayBuffer>& enc,
    const std::shared_ptr<ArrayBuffer>& info, const std::optional<std::shared_ptr<ArrayBuffer>>& psk,
    const std::optional<std::shared_ptr<ArrayBuffer>>& pskId, const std::shared_ptr<ArrayBuffer>& ciphertext) {
  return promiseOf<std::shared_ptr<ArrayBuffer>>([&] {
    auto own = HybridF10RtcKeys::from("hpkeOpen", keys);
    auto encBytes = std::make_shared<Bytes>(copyBytes("hpkeOpen", enc));
    if (encBytes->size() != F10_PUBLIC_KEY_LEN) throwCode("hpkeOpen", F10_ERR_CRYPTO);
    auto infoBytes = std::make_shared<Bytes>(copyBytes("hpkeOpen", info));
    auto pskBytes = std::make_shared<Psk>(pskOf("hpkeOpen", psk, pskId));
    auto ct = std::make_shared<Bytes>(copyBytes("hpkeOpen", ciphertext));
    return Promise<std::shared_ptr<ArrayBuffer>>::async([own, encBytes, infoBytes, pskBytes, ct]() {
      F10Bytes pt{nullptr, 0};
      check("hpkeOpen", f10_hpke_open(own->slot(), encBytes->data(), infoBytes->data(), infoBytes->size(),
                                      pskBytes->key.data(), pskBytes->key.size(), pskBytes->id.data(),
                                      pskBytes->id.size(), ct->data(), ct->size(), &pt));
      return takeRustBytes(pt);
    });
  });
}

std::shared_ptr<Promise<std::shared_ptr<ArrayBuffer>>> HybridF10Rtc::digest(F10RtcDigest algorithm,
                                                                            const std::shared_ptr<ArrayBuffer>& data) {
  return promiseOf<std::shared_ptr<ArrayBuffer>>([&] {
    auto bytes = std::make_shared<Bytes>(copyBytes("digest", data));
    uint8_t alg = digestAlgorithm(algorithm);
    return Promise<std::shared_ptr<ArrayBuffer>>::async([bytes, alg]() {
      uint8_t out[48];
      check("digest", f10_digest(alg, bytes->data(), bytes->size(), out));
      return ArrayBuffer::copy(out, alg == F10_DIGEST_SHA384 ? 48 : 32);
    });
  });
}

uint64_t HybridF10Rtc::nextBridgeOwner() {
  static std::atomic<uint64_t> next{1};
  return next.fetch_add(1);
}

double HybridF10Rtc::bridgeStart(const std::function<void()>& onEventsReady) {
  auto& events = BridgeEvents::shared();
  events.setOnReady(onEventsReady, _bridgeOwner);
  uint16_t port = 0;
  check("bridgeStart", f10_bridge_start(&BridgeEvents::onEvent, &events, &port));
  return port;
}

std::vector<F10BridgeEvent> HybridF10Rtc::bridgeTakeEvents() {
  return BridgeEvents::shared().take();
}

std::shared_ptr<Promise<void>> HybridF10Rtc::bridgeStop() {
  // Blocks while bridge threads exit: off the JS thread.
  return Promise<void>::async([]() { check("bridgeStop", f10_bridge_stop()); });
}

std::string HybridF10Rtc::bridgeRegister(F10BridgeSecretKind kind, const std::string& scope) {
  char secret[F10_BRIDGE_SECRET_BUF] = {};
  uint8_t rawKind = kind == F10BridgeSecretKind::RENDER ? F10_BRIDGE_KIND_RENDER : F10_BRIDGE_KIND_ENV;
  check("bridgeRegister", f10_bridge_register(rawKind, scope.c_str(), secret));
  std::string out(secret, strnlen(secret, sizeof(secret)));
  secureZero(secret, sizeof(secret));
  return out;
}

void HybridF10Rtc::bridgeUnregister(const std::string& secret) {
  check("bridgeUnregister", f10_bridge_unregister(secret.c_str()));
}

void HybridF10Rtc::bridgeRespond(double request, double status, const std::string& headers) {
  uint64_t code = wholeNumber("bridgeRespond", status);
  if (code < 200 || code > 599) throwCode("bridgeRespond", F10_ERR_INVALID);
  check("bridgeRespond", f10_bridge_respond(wholeNumber("bridgeRespond", request), static_cast<uint16_t>(code),
                                            headers.data(), headers.size()));
}

void HybridF10Rtc::bridgeChunk(double request, const std::shared_ptr<ArrayBuffer>& data, double offset,
                               double length) {
  const uint8_t* view = viewOf("bridgeChunk", data, offset, length);
  check("bridgeChunk",
        f10_bridge_chunk(wholeNumber("bridgeChunk", request), view, static_cast<size_t>(length)));
}

void HybridF10Rtc::bridgeEnd(double request, bool error) {
  uint64_t req = wholeNumber("bridgeEnd", request);
  BridgeEvents::shared().ended(req);
  check("bridgeEnd", f10_bridge_end(req, error ? 1 : 0));
}

} // namespace margelo::nitro::f10rtc
