cmake_minimum_required(VERSION 3.22.1)

project(f10rtc LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(F10_RTC_ROOT "${CMAKE_SOURCE_DIR}/..")
set(F10_RTC_PIN_FILE "${F10_RTC_ROOT}/prebuilt.json")
set(F10_RTC_NATIVE_DEV "" CACHE STRING "A local nix f10-rtc-native-android result (debug builds only)")

# Links only the libf10_rtc_native.a that prebuilt.json pins for this ABI (`vp run
# mobile:rtc-native` puts it in prebuilt/), so a build can't silently ship another one.
file(READ "${F10_RTC_PIN_FILE}" F10_RTC_PIN)
string(JSON F10_RTC_LIBRARY_SHA256 ERROR_VARIABLE F10_RTC_ABI_ERROR GET "${F10_RTC_PIN}" abis
       "${ANDROID_ABI}" library sha256)
if(F10_RTC_ABI_ERROR)
  message(FATAL_ERROR "f10-rtc: no pinned native library for ${ANDROID_ABI}; it ships for "
                      "arm64-v8a and x86_64 only (set reactNativeArchitectures to those).")
endif()

function(f10_rtc_require_sha256 file expected what)
  if(NOT EXISTS "${file}")
    message(FATAL_ERROR "f10-rtc: ${what} is missing (${file}). Run `vp run mobile:rtc-native`.")
  endif()
  file(SHA256 "${file}" actual)
  if(NOT actual STREQUAL expected)
    message(FATAL_ERROR "f10-rtc: ${what} (${file}) has sha256 ${actual}, but prebuilt.json pins "
                        "${expected}. Run `vp run mobile:rtc-native`.")
  endif()
endfunction()

if(F10_RTC_NATIVE_DEV)
  if(NOT CMAKE_BUILD_TYPE STREQUAL "Debug")
    message(FATAL_ERROR "f10-rtc: F10_RTC_NATIVE_DEV links an unpinned library; debug builds only.")
  endif()
  set(F10_RTC_LIBRARY "${F10_RTC_NATIVE_DEV}/lib/${ANDROID_ABI}/libf10_rtc_native.a")
  set(F10_RTC_INCLUDE "${F10_RTC_NATIVE_DEV}/include")
  if(NOT EXISTS "${F10_RTC_LIBRARY}")
    message(FATAL_ERROR "f10-rtc: F10_RTC_NATIVE_DEV has no ${F10_RTC_LIBRARY}")
  endif()
  message(WARNING "f10-rtc: linking the unpinned dev library ${F10_RTC_LIBRARY}")
else()
  set(F10_RTC_LIBRARY "${F10_RTC_ROOT}/prebuilt/${ANDROID_ABI}/libf10_rtc_native.a")
  set(F10_RTC_INCLUDE "${F10_RTC_ROOT}/../../../../nix/f10-rtc-native/native/include")
  string(JSON F10_RTC_HEADER_SHA256 GET "${F10_RTC_PIN}" header sha256)
  string(JSON F10_RTC_NOTICES_SHA256 GET "${F10_RTC_PIN}" notices sha256)
  f10_rtc_require_sha256("${F10_RTC_LIBRARY}" "${F10_RTC_LIBRARY_SHA256}" "The native library")
  # The header and notices are checked in: these fail when nix/ changed without a re-pin.
  f10_rtc_require_sha256("${F10_RTC_INCLUDE}/f10_rtc.h" "${F10_RTC_HEADER_SHA256}" "The C header")
  f10_rtc_require_sha256("${F10_RTC_ROOT}/NOTICES.txt" "${F10_RTC_NOTICES_SHA256}" "NOTICES.txt")
endif()

# A replaced library or pin re-runs these checks.
set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS "${F10_RTC_PIN_FILE}" "${F10_RTC_LIBRARY}"
                                                               "${F10_RTC_INCLUDE}/f10_rtc.h")

add_library(f10_rtc_native STATIC IMPORTED)
set_target_properties(f10_rtc_native PROPERTIES IMPORTED_LOCATION "${F10_RTC_LIBRARY}")

add_library(
  f10rtc SHARED
  src/main/cpp/cpp-adapter.cpp
  "${F10_RTC_ROOT}/cpp/F10RtcSupport.cpp"
  "${F10_RTC_ROOT}/cpp/HybridF10Rtc.cpp"
  "${F10_RTC_ROOT}/cpp/HybridF10RtcKeys.cpp"
  "${F10_RTC_ROOT}/cpp/HybridF10RtcPeer.cpp"
  "${F10_RTC_ROOT}/cpp/KeyVaultUnavailable.cpp"
)

include(${CMAKE_SOURCE_DIR}/../nitrogen/generated/android/f10rtc+autolinking.cmake)

target_include_directories(f10rtc PRIVATE "${F10_RTC_ROOT}/cpp" "${F10_RTC_INCLUDE}")

target_link_libraries(f10rtc f10_rtc_native log)

target_link_options(
  f10rtc
  PRIVATE
  "-Wl,-z,common-page-size=16384"
  "-Wl,-z,max-page-size=16384"
  # Keeps Rust's and aws-lc's symbols out of the .so's exports.
  "-Wl,--exclude-libs,libf10_rtc_native.a"
  "-Wl,--gc-sections"
  # aws-lc calls its weak sdallocx/OPENSSL_memory_* hooks when non-null, and
  # libjsi exports a data object named sdallocx. Pin the hooks to a local 0.
  "-Wl,--defsym=sdallocx=0"
  "-Wl,--defsym=OPENSSL_memory_alloc=0"
  "-Wl,--defsym=OPENSSL_memory_free=0"
  "-Wl,--defsym=OPENSSL_memory_get_size=0"
  "-Wl,--defsym=OPENSSL_memory_realloc=0"
  "-Wl,--version-script=${CMAKE_CURRENT_SOURCE_DIR}/f10rtc.map"
)
set_target_properties(f10rtc PROPERTIES LINK_DEPENDS "${CMAKE_CURRENT_SOURCE_DIR}/f10rtc.map")
