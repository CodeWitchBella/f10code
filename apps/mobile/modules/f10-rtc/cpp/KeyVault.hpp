#pragma once

#include <array>
#include <memory>
#include <optional>
#include <string>
#include <vector>

#include "F10RtcAbi.hpp"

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

// The platform's vault.
std::shared_ptr<KeyVault> platformKeyVault();

} // namespace margelo::nitro::f10rtc
