#pragma once

#include <array>
#include <memory>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>

#include "f10_rtc.h"

namespace margelo::nitro::f10rtc {

// The 97-byte private-key blob of f10_keys_export_blob; never leaves native code.
using KeyBlob = std::array<uint8_t, F10_KEY_BLOB_LEN>;

// Keeps key blobs in this device's platform store, called off the JS thread: ios/KeyVaultApple.mm
// (Keychain) and android/.../KeyVaultAndroid.cpp (F10RtcKeyVault.kt, Keystore-wrapped files).
// Aliases are `f10.rtc.v1.<connectionId>`.
class KeyVault {
public:
  virtual ~KeyVault() = default;
  virtual std::optional<KeyBlob> load(const std::string& alias) = 0;
  virtual void store(const std::string& alias, const KeyBlob& blob) = 0;
  virtual void remove(const std::string& alias) = 0;
  virtual std::vector<std::string> aliases() = 0;
};

// Aliases reach the platform stores as NSString / Java strings: printable ASCII keeps out NUL,
// invalid UTF-8 (a nil NSString aborts) and anything that is not ours.
inline void checkAlias(const char* operation, const std::string& alias) {
  static constexpr std::string_view prefix = "f10.rtc.v1.";
  bool valid = alias.size() > prefix.size() && alias.size() <= 256 && alias.compare(0, prefix.size(), prefix) == 0;
  for (size_t i = prefix.size(); valid && i < alias.size(); i++) {
    valid = alias[i] > 0x20 && alias[i] < 0x7f;
  }
  if (!valid) throw std::invalid_argument(std::string("F10Rtc.") + operation + ": not a key alias");
}

// The platform's vault.
std::shared_ptr<KeyVault> platformKeyVault();

} // namespace margelo::nitro::f10rtc
