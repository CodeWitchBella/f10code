#include <fbjni/fbjni.h>

#include <stdexcept>

#include "F10RtcSupport.hpp"
#include "KeyVault.hpp"

namespace margelo::nitro::f10rtc {

namespace {

  namespace jni = facebook::jni;

  struct JF10RtcKeyVault : jni::JavaClass<JF10RtcKeyVault> {
    static constexpr auto kJavaDescriptor = "Lcom/margelo/nitro/f10rtc/F10RtcKeyVault;";
  };

  struct JF10RtcVaultUnavailable : jni::JavaClass<JF10RtcVaultUnavailable, jni::JThrowable> {
    static constexpr auto kJavaDescriptor = "Lcom/margelo/nitro/f10rtc/F10RtcVaultUnavailableException;";
  };

  // Vault calls run on Nitro's pool threads: WithClassLoader attaches them and finds app classes.
  // Java's messages can name file paths, so only the operation goes into the error. nativeRtcKeyStore.ts
  // matches "the key vault is unavailable" (a transient Keystore failure) to retry.
  template <typename F>
  void call(const char* operation, F&& body) {
    bool failed = false;
    bool unavailable = false;
    jni::ThreadScope::WithClassLoader([&] {
      try {
        body();
      } catch (const jni::JniException& error) {
        failed = true;
        unavailable = error.getThrowable()->isInstanceOf(JF10RtcVaultUnavailable::javaClassStatic());
      }
    });
    if (failed) {
      throw std::runtime_error(std::string("F10Rtc.") + operation +
                               (unavailable ? ": the key vault is unavailable" : ": the key vault failed"));
    }
  }

  class AndroidKeyVault final : public KeyVault {
  public:
    std::optional<KeyBlob> load(const std::string& alias) override {
      std::optional<KeyBlob> out;
      bool malformed = false;
      try {
        call("loadKeys", [&] {
          static const auto method =
              JF10RtcKeyVault::javaClassStatic()->getStaticMethod<jni::JArrayByte::javaobject(jni::alias_ref<jni::JString>)>(
                  "load");
          auto bytes = method(JF10RtcKeyVault::javaClassStatic(), jni::make_jstring(alias));
          if (!bytes) return;
          size_t size = bytes->size();
          if (size == F10_KEY_BLOB_LEN) {
            // Straight into the result, which the caller zeroes: no second copy to clean up.
            out.emplace();
            bytes->getRegion(0, F10_KEY_BLOB_LEN, reinterpret_cast<jbyte*>(out->data()));
          } else {
            malformed = true;
          }
          std::vector<jbyte> zeros(size, 0);
          bytes->setRegion(0, size, zeros.data());
        });
      } catch (...) {
        if (out) secureZero(out->data(), out->size());
        throw;
      }
      if (malformed) throwCode("loadKeys", F10_ERR_CRYPTO);
      return out;
    }

    void store(const std::string& alias, const KeyBlob& blob) override {
      call("storeKeys", [&] {
        static const auto method = JF10RtcKeyVault::javaClassStatic()
                                       ->getStaticMethod<void(jni::alias_ref<jni::JString>,
                                                              jni::alias_ref<jni::JArrayByte>)>("store");
        auto bytes = jni::JArrayByte::newArray(F10_KEY_BLOB_LEN);
        bytes->setRegion(0, F10_KEY_BLOB_LEN, reinterpret_cast<const jbyte*>(blob.data()));
        // The Kotlin side zeroes the array once it has encrypted it.
        method(JF10RtcKeyVault::javaClassStatic(), jni::make_jstring(alias), bytes);
      });
    }

    void remove(const std::string& alias) override {
      call("deleteKeys", [&] {
        static const auto method =
            JF10RtcKeyVault::javaClassStatic()->getStaticMethod<void(jni::alias_ref<jni::JString>)>("remove");
        method(JF10RtcKeyVault::javaClassStatic(), jni::make_jstring(alias));
      });
    }

    std::vector<std::string> aliases() override {
      std::vector<std::string> out;
      call("listKeyAliases", [&] {
        static const auto method =
            JF10RtcKeyVault::javaClassStatic()->getStaticMethod<jni::JArrayClass<jni::JString>::javaobject()>("aliases");
        auto array = method(JF10RtcKeyVault::javaClassStatic());
        for (size_t i = 0; i < array->size(); i++) out.push_back(array->getElement(i)->toStdString());
      });
      return out;
    }
  };

} // namespace

std::shared_ptr<KeyVault> platformKeyVault() {
  return std::make_shared<AndroidKeyVault>();
}

} // namespace margelo::nitro::f10rtc
