#pragma once

#include <memory>

#include "HybridF10RtcSpec.hpp"
#include "KeyVault.hpp"

namespace margelo::nitro::f10rtc {

class HybridF10Rtc : public HybridF10RtcSpec {
public:
  HybridF10Rtc() : HybridObject(TAG), _vault(platformKeyVault()), _bridgeOwner(nextBridgeOwner()) {}

  bool getSupported() override;

  std::shared_ptr<HybridF10RtcPeerSpec> createPeer(const std::optional<std::string>& stunUrl,
                                                   const std::function<void()>& onEventsReady) override;

  std::shared_ptr<Promise<std::shared_ptr<HybridF10RtcKeysSpec>>> generateKeys() override;
  std::shared_ptr<Promise<std::optional<std::shared_ptr<HybridF10RtcKeysSpec>>>> loadKeys(
      const std::string& alias) override;
  std::shared_ptr<Promise<void>> storeKeys(const std::string& alias,
                                           const std::shared_ptr<HybridF10RtcKeysSpec>& keys) override;
  std::shared_ptr<Promise<void>> deleteKeys(const std::string& alias) override;
  std::shared_ptr<Promise<std::vector<std::string>>> listKeyAliases() override;

  std::string networkFingerprint() override;
  std::shared_ptr<Promise<std::shared_ptr<ArrayBuffer>>> sign(const std::shared_ptr<HybridF10RtcKeysSpec>& keys,
                                                              const std::shared_ptr<ArrayBuffer>& message) override;
  std::shared_ptr<Promise<bool>> verify(const std::shared_ptr<ArrayBuffer>& publicKey,
                                        const std::shared_ptr<ArrayBuffer>& message,
                                        const std::shared_ptr<ArrayBuffer>& signature) override;
  std::shared_ptr<Promise<F10RtcSealed>> hpkeSeal(const std::shared_ptr<ArrayBuffer>& kemPublicKey,
                                                  const std::shared_ptr<ArrayBuffer>& info,
                                                  const std::optional<std::shared_ptr<ArrayBuffer>>& psk,
                                                  const std::optional<std::shared_ptr<ArrayBuffer>>& pskId,
                                                  const std::shared_ptr<ArrayBuffer>& plaintext) override;
  std::shared_ptr<Promise<std::shared_ptr<ArrayBuffer>>> hpkeOpen(
      const std::shared_ptr<HybridF10RtcKeysSpec>& keys, const std::shared_ptr<ArrayBuffer>& enc,
      const std::shared_ptr<ArrayBuffer>& info, const std::optional<std::shared_ptr<ArrayBuffer>>& psk,
      const std::optional<std::shared_ptr<ArrayBuffer>>& pskId,
      const std::shared_ptr<ArrayBuffer>& ciphertext) override;
  std::shared_ptr<Promise<std::shared_ptr<ArrayBuffer>>> digest(F10RtcDigest algorithm,
                                                                const std::shared_ptr<ArrayBuffer>& data) override;

  double bridgeStart(const std::function<void()>& onEventsReady) override;
  std::vector<F10BridgeEvent> bridgeTakeEvents() override;
  std::shared_ptr<Promise<void>> bridgeStop() override;
  std::string bridgeRegister(F10BridgeSecretKind kind, const std::string& scope) override;
  void bridgeUnregister(const std::string& secret) override;
  void bridgeRespond(double request, double status, const std::string& headers) override;
  void bridgeChunk(double request, const std::shared_ptr<ArrayBuffer>& data, double offset, double length) override;
  void bridgeEnd(double request, bool error) override;

private:
  static uint64_t nextBridgeOwner();

  std::shared_ptr<KeyVault> _vault;
  // Each JS runtime creates its own instance, so a new owner calling bridgeStart is a reload.
  const uint64_t _bridgeOwner;
};

} // namespace margelo::nitro::f10rtc
