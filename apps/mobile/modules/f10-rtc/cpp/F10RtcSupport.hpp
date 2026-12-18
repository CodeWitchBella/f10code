#pragma once

#include <NitroModules/ArrayBuffer.hpp>
#include <NitroModules/Promise.hpp>
#include <cmath>
#include <cstdint>
#include <memory>
#include <stdexcept>
#include <string>
#include <vector>

#include "f10_rtc.h"

namespace margelo::nitro::f10rtc {

std::string errorName(int32_t code);

// Never puts message contents, secrets or paths into the text: only the operation and the code.
[[noreturn]] void throwCode(const char* operation, int32_t code);

inline void check(const char* operation, int32_t code) {
  if (code != F10_OK) throwCode(operation, code);
}

// A byte copy that is zeroed when it goes away (inputs may be plaintext or a PSK).
class Bytes {
public:
  Bytes() = default;
  explicit Bytes(std::vector<uint8_t>&& bytes) : _bytes(std::move(bytes)) {}
  Bytes(const Bytes&) = delete;
  Bytes& operator=(const Bytes&) = delete;
  Bytes(Bytes&&) = default;
  Bytes& operator=(Bytes&&) = default;
  ~Bytes();

  const uint8_t* data() const { return _bytes.data(); }
  size_t size() const { return _bytes.size(); }

private:
  std::vector<uint8_t> _bytes;
};

void secureZero(void* data, size_t size);

// Copies a JS ArrayBuffer on the JS thread (its memory may only be read there).
Bytes copyBytes(const char* operation, const std::shared_ptr<ArrayBuffer>& buffer);

// `buffer[offset, offset + length)` after checking the view lies inside it.
const uint8_t* viewOf(const char* operation, const std::shared_ptr<ArrayBuffer>& buffer, double offset,
                      double length);

uint8_t channelOf(const char* operation, double channel);

// A JS number that must be a non-negative integer below 2^53.
uint64_t wholeNumber(const char* operation, double value);

// Runs `start` (which reads JS inputs, so on the JS thread) and turns what it throws into a
// rejection: a promise-returning method never throws synchronously.
template <typename T, typename Start>
std::shared_ptr<Promise<T>> promiseOf(Start&& start) {
  try {
    return start();
  } catch (...) {
    return Promise<T>::rejected(std::current_exception());
  }
}

} // namespace margelo::nitro::f10rtc
