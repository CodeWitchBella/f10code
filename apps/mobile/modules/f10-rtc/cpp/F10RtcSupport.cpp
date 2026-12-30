#include "F10RtcSupport.hpp"

#include <cstring>

namespace margelo::nitro::f10rtc {

std::string errorName(int32_t code) {
  switch (code) {
    case F10_ERR_PANIC:
      return "panic";
    case F10_ERR_INVALID:
      return "invalid argument";
    case F10_ERR_NO_PEER:
      return "no such peer";
    case F10_ERR_CLOSED:
      return "closed";
    case F10_ERR_NOT_OPEN:
      return "channel not open";
    case F10_ERR_TOO_BIG:
      return "message too big";
    case F10_ERR_STATE:
      return "wrong state";
    case F10_ERR_ANSWER:
      return "bad answer";
    case F10_ERR_IO:
      return "I/O error";
    case F10_ERR_CRYPTO:
      return "crypto operation failed";
    case F10_ERR_NO_KEYS:
      return "no such keys";
    case F10_ERR_FULL:
      return "too many live objects";
    case F10_ERR_NO_REQUEST:
      return "no such request";
    default:
      return "error " + std::to_string(code);
  }
}

void throwCode(const char* operation, int32_t code) {
  throw std::runtime_error(std::string("F10Rtc.") + operation + ": " + errorName(code) + " (" +
                           std::to_string(code) + ")");
}

void secureZero(void* data, size_t size) {
  if (data == nullptr || size == 0) return;
  std::memset(data, 0, size);
  // Keeps the compiler from dropping the memset as a dead store.
  __asm__ __volatile__("" : : "r"(data) : "memory");
}

Bytes::~Bytes() {
  secureZero(_bytes.data(), _bytes.size());
}

Bytes copyBytes(const char* operation, const std::shared_ptr<ArrayBuffer>& buffer) {
  if (buffer == nullptr) throw std::invalid_argument(std::string("F10Rtc.") + operation + ": no buffer");
  size_t size = buffer->size();
  const uint8_t* data = buffer->data();
  if (data == nullptr && size > 0) {
    throw std::invalid_argument(std::string("F10Rtc.") + operation + ": the buffer is detached");
  }
  return Bytes(size == 0 ? std::vector<uint8_t>() : std::vector<uint8_t>(data, data + size));
}

uint64_t wholeNumber(const char* operation, double value) {
  if (!std::isfinite(value) || value < 0 || value > 9007199254740991.0 || std::floor(value) != value) {
    throw std::invalid_argument(std::string("F10Rtc.") + operation + ": expected a whole number");
  }
  return static_cast<uint64_t>(value);
}

const uint8_t* viewOf(const char* operation, const std::shared_ptr<ArrayBuffer>& buffer, double offset,
                      double length) {
  static const uint8_t empty = 0;
  uint64_t start = wholeNumber(operation, offset);
  uint64_t count = wholeNumber(operation, length);
  if (buffer == nullptr) throw std::invalid_argument(std::string("F10Rtc.") + operation + ": no buffer");
  size_t size = buffer->size();
  if (start > size || count > size - start) {
    throw std::out_of_range(std::string("F10Rtc.") + operation + ": the view lies outside the buffer");
  }
  if (count == 0) return &empty;
  const uint8_t* data = buffer->data();
  if (data == nullptr) {
    throw std::invalid_argument(std::string("F10Rtc.") + operation + ": the buffer is detached");
  }
  return data + start;
}

uint8_t channelOf(const char* operation, double channel) {
  if (channel == F10_CHAN_RPC || channel == F10_CHAN_HTTP || channel == F10_CHAN_AUTH)
    return static_cast<uint8_t>(channel);
  throw std::invalid_argument(std::string("F10Rtc.") + operation + ": unknown channel");
}

} // namespace margelo::nitro::f10rtc
