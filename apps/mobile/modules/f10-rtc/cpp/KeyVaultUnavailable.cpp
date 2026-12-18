#include <stdexcept>

#include "KeyVault.hpp"

namespace margelo::nitro::f10rtc {

namespace {

  // Until the platform vaults land (step 5b), keys live only as long as their F10RtcKeys object.
  class UnavailableKeyVault final : public KeyVault {
  public:
    std::optional<KeyBlob> load(const std::string&) override { fail(); }
    void store(const std::string&, const KeyBlob&) override { fail(); }
    void remove(const std::string&) override { fail(); }
    std::vector<std::string> aliases() override { fail(); }

  private:
    [[noreturn]] static void fail() { throw std::runtime_error("F10Rtc: this build has no key vault"); }
  };

} // namespace

std::shared_ptr<KeyVault> platformKeyVault() {
  return std::make_shared<UnavailableKeyVault>();
}

} // namespace margelo::nitro::f10rtc
