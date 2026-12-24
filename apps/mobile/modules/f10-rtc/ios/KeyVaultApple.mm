#import <Foundation/Foundation.h>
#import <Security/Security.h>

#include <stdexcept>

#include "F10RtcSupport.hpp"
#include "KeyVault.hpp"

namespace margelo::nitro::f10rtc {

namespace {

  // Generic-password items: this device only (never synced or restored to another device), readable
  // whenever the phone has been unlocked once since boot. They survive an app reinstall on purpose.
  NSString* const kService = @"app.f10code.rtc.keys.v1";

  NSMutableDictionary* itemQuery(const std::string& alias) {
    return [@{
      (__bridge id)kSecClass : (__bridge id)kSecClassGenericPassword,
      (__bridge id)kSecAttrService : kService,
      (__bridge id)kSecAttrAccount : [NSString stringWithUTF8String:alias.c_str()],
      (__bridge id)kSecAttrSynchronizable : @NO,
    } mutableCopy];
  }

  [[noreturn]] void fail(const char* operation, OSStatus status) {
    // Before the first unlock since boot the items can't be read yet; JS tells this apart from a
    // lost key (nativeRtcKeyStore.ts matches the text), so the app retries instead of asking to pair again.
    if (status == errSecInteractionNotAllowed) {
      throw std::runtime_error(std::string("F10Rtc.") + operation + ": the keychain is locked");
    }
    throw std::runtime_error(std::string("F10Rtc.") + operation + ": the keychain failed (" +
                             std::to_string(static_cast<int>(status)) + ")");
  }

  class AppleKeyVault final : public KeyVault {
  public:
    // Exceptions are thrown outside the @autoreleasepool blocks: unwinding through one skips its drain.
    std::optional<KeyBlob> load(const std::string& alias) override {
      OSStatus status = errSecSuccess;
      bool malformed = false;
      std::optional<KeyBlob> out;
      @autoreleasepool {
        NSMutableDictionary* query = itemQuery(alias);
        query[(__bridge id)kSecReturnData] = @YES;
        query[(__bridge id)kSecMatchLimit] = (__bridge id)kSecMatchLimitOne;
        CFTypeRef result = nullptr;
        status = SecItemCopyMatching((__bridge CFDictionaryRef)query, &result);
        if (status == errSecSuccess) {
          NSData* data = (__bridge_transfer NSData*)result;
          if (data.length == F10_KEY_BLOB_LEN) {
            out.emplace();
            memcpy(out->data(), data.bytes, F10_KEY_BLOB_LEN);
          } else {
            malformed = true;
          }
        }
      }
      if (status == errSecItemNotFound) return std::nullopt;
      if (status != errSecSuccess) fail("loadKeys", status);
      if (malformed) throwCode("loadKeys", F10_ERR_CRYPTO);
      return out;
    }

    void store(const std::string& alias, const KeyBlob& blob) override {
      OSStatus status = errSecSuccess;
      @autoreleasepool {
        // Mutable so the copy can be zeroed once the keychain has it.
        NSMutableData* data = [NSMutableData dataWithBytes:blob.data() length:blob.size()];
        NSDictionary* update = @{
          (__bridge id)kSecValueData : data,
          (__bridge id)kSecAttrAccessible : (__bridge id)kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        };
        NSMutableDictionary* query = itemQuery(alias);
        status = SecItemUpdate((__bridge CFDictionaryRef)query, (__bridge CFDictionaryRef)update);
        if (status == errSecItemNotFound) {
          [query addEntriesFromDictionary:update];
          status = SecItemAdd((__bridge CFDictionaryRef)query, nullptr);
        } else if (status == errSecDuplicateItem || status == errSecParam) {
          // An item SecItemUpdate can't change in place (e.g. other attributes): replace it.
          SecItemDelete((__bridge CFDictionaryRef)itemQuery(alias));
          NSMutableDictionary* add = itemQuery(alias);
          [add addEntriesFromDictionary:update];
          status = SecItemAdd((__bridge CFDictionaryRef)add, nullptr);
        }
        [data resetBytesInRange:NSMakeRange(0, data.length)];
      }
      if (status != errSecSuccess) fail("storeKeys", status);
    }

    void remove(const std::string& alias) override {
      OSStatus status = errSecSuccess;
      @autoreleasepool {
        status = SecItemDelete((__bridge CFDictionaryRef)itemQuery(alias));
      }
      if (status != errSecSuccess && status != errSecItemNotFound) fail("deleteKeys", status);
    }

    std::vector<std::string> aliases() override {
      OSStatus status = errSecSuccess;
      std::vector<std::string> out;
      @autoreleasepool {
        NSDictionary* query = @{
          (__bridge id)kSecClass : (__bridge id)kSecClassGenericPassword,
          (__bridge id)kSecAttrService : kService,
          (__bridge id)kSecAttrSynchronizable : @NO,
          (__bridge id)kSecReturnAttributes : @YES,
          (__bridge id)kSecMatchLimit : (__bridge id)kSecMatchLimitAll,
        };
        CFTypeRef result = nullptr;
        status = SecItemCopyMatching((__bridge CFDictionaryRef)query, &result);
        if (status == errSecSuccess) {
          NSArray* items = (__bridge_transfer NSArray*)result;
          for (NSDictionary* item in items) {
            NSString* account = item[(__bridge id)kSecAttrAccount];
            if ([account isKindOfClass:[NSString class]] && account.UTF8String != nullptr) {
              out.emplace_back(account.UTF8String);
            }
          }
        }
      }
      if (status == errSecItemNotFound) return {};
      if (status != errSecSuccess) fail("listKeyAliases", status);
      return out;
    }
  };

} // namespace

std::shared_ptr<KeyVault> platformKeyVault() {
  return std::make_shared<AppleKeyVault>();
}

} // namespace margelo::nitro::f10rtc
