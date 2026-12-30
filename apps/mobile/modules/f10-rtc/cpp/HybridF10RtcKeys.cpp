#include "HybridF10RtcKeys.hpp"

#include "F10RtcSupport.hpp"

namespace margelo::nitro::f10rtc {

std::shared_ptr<HybridF10RtcKeys> HybridF10RtcKeys::adopt(uint32_t slot) {
  auto keys = std::make_shared<HybridF10RtcKeys>(slot);
  check("keys", f10_keys_public(slot, keys->_sig.data(), keys->_kem.data()));
  return keys;
}

std::shared_ptr<HybridF10RtcKeys> HybridF10RtcKeys::from(const char* operation,
                                                         const std::shared_ptr<HybridF10RtcKeysSpec>& keys) {
  auto own = std::dynamic_pointer_cast<HybridF10RtcKeys>(keys);
  if (own == nullptr) {
    throw std::invalid_argument(std::string("F10Rtc.") + operation + ": not keys from F10Rtc");
  }
  return own;
}

HybridF10RtcKeys::~HybridF10RtcKeys() {
  f10_keys_free(_slot);
}

// A copy per read: JS may write to what it gets.
std::shared_ptr<ArrayBuffer> HybridF10RtcKeys::getSigPublicKey() {
  return ArrayBuffer::copy(_sig.data(), _sig.size());
}

std::shared_ptr<ArrayBuffer> HybridF10RtcKeys::getKemPublicKey() {
  return ArrayBuffer::copy(_kem.data(), _kem.size());
}

} // namespace margelo::nitro::f10rtc
