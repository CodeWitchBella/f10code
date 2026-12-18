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
    throw std::runtime_error(std::string("F10Rtc.") + operation + ": the keychain failed (" +
                             std::to_string(static_cast<int>(status)) + ")");
  }

  class AppleKeyVault final : public KeyVault {
  public:
    std::optional<KeyBlob> load(const std::string& alias) override {
      @autoreleasepool {
        NSMutableDictionary* query = itemQuery(alias);
        query[(__bridge id)kSecReturnData] = @YES;
        query[(__bridge id)kSecMatchLimit] = (__bridge id)kSecMatchLimitOne;
        CFTypeRef result = nullptr;
        OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)query, &result);
        if (status == errSecItemNotFound) return std::nullopt;
        if (status != errSecSuccess) fail("loadKeys", status);
        NSData* data = (__bridge_transfer NSData*)result;
        if (data.length != F10_KEY_BLOB_LEN) throwCode("loadKeys", F10_ERR_CRYPTO);
        KeyBlob blob{};
        memcpy(blob.data(), data.bytes, F10_KEY_BLOB_LEN);
        return blob;
      }
    }

    void store(const std::string& alias, const KeyBlob& blob) override {
      @autoreleasepool {
        NSData* data = [NSData dataWithBytes:blob.data() length:blob.size()];
        NSDictionary* update = @{
          (__bridge id)kSecValueData : data,
          (__bridge id)kSecAttrAccessible : (__bridge id)kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        };
        NSMutableDictionary* query = itemQuery(alias);
        OSStatus status = SecItemUpdate((__bridge CFDictionaryRef)query, (__bridge CFDictionaryRef)update);
        if (status == errSecItemNotFound) {
          [query addEntriesFromDictionary:update];
          status = SecItemAdd((__bridge CFDictionaryRef)query, nullptr);
        }
        if (status != errSecSuccess) {
          // An item SecItemUpdate can't change (e.g. other attributes): replace it.
          SecItemDelete((__bridge CFDictionaryRef)itemQuery(alias));
          NSMutableDictionary* add = itemQuery(alias);
          [add addEntriesFromDictionary:update];
          status = SecItemAdd((__bridge CFDictionaryRef)add, nullptr);
        }
        if (status != errSecSuccess) fail("storeKeys", status);
      }
    }

    void remove(const std::string& alias) override {
      @autoreleasepool {
        OSStatus status = SecItemDelete((__bridge CFDictionaryRef)itemQuery(alias));
        if (status != errSecSuccess && status != errSecItemNotFound) fail("deleteKeys", status);
      }
    }

    std::vector<std::string> aliases() override {
      @autoreleasepool {
        NSDictionary* query = @{
          (__bridge id)kSecClass : (__bridge id)kSecClassGenericPassword,
          (__bridge id)kSecAttrService : kService,
          (__bridge id)kSecAttrSynchronizable : @NO,
          (__bridge id)kSecReturnAttributes : @YES,
          (__bridge id)kSecMatchLimit : (__bridge id)kSecMatchLimitAll,
        };
        CFTypeRef result = nullptr;
        OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)query, &result);
        std::vector<std::string> out;
        if (status == errSecItemNotFound) return out;
        if (status != errSecSuccess) fail("listKeyAliases", status);
        NSArray* items = (__bridge_transfer NSArray*)result;
        for (NSDictionary* item in items) {
          NSString* account = item[(__bridge id)kSecAttrAccount];
          if ([account isKindOfClass:[NSString class]]) out.emplace_back(account.UTF8String);
        }
        return out;
      }
    }
  };

} // namespace

std::shared_ptr<KeyVault> platformKeyVault() {
  return std::make_shared<AppleKeyVault>();
}

} // namespace margelo::nitro::f10rtc
