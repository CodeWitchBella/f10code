#pragma once

#include <array>
#include <memory>

#include "HybridF10RtcKeysSpec.hpp"
#include "F10RtcAbi.hpp"

namespace margelo::nitro::f10rtc {

// A Rust key slot. JS holds this object, never key bytes; the slot is freed with it.
class HybridF10RtcKeys : public HybridF10RtcKeysSpec {
public:
  // Takes ownership of `slot` (freed if reading its public keys fails).
  static std::shared_ptr<HybridF10RtcKeys> adopt(uint32_t slot);
  // The keys behind a JS argument, or throws for an object from elsewhere.
  static std::shared_ptr<HybridF10RtcKeys> from(const char* operation,
                                                const std::shared_ptr<HybridF10RtcKeysSpec>& keys);

  explicit HybridF10RtcKeys(uint32_t slot) : HybridObject(TAG), _slot(slot) {}
  ~HybridF10RtcKeys() override;

  std::shared_ptr<ArrayBuffer> getSigPublicKey() override;
  std::shared_ptr<ArrayBuffer> getKemPublicKey() override;

  uint32_t slot() const { return _slot; }

private:
  uint32_t _slot;
  std::array<uint8_t, F10_PUBLIC_KEY_LEN> _sig{};
  std::array<uint8_t, F10_PUBLIC_KEY_LEN> _kem{};
};

} // namespace margelo::nitro::f10rtc
