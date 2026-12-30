#include <fbjni/fbjni.h>
#include <jni.h>

#include "f10rtcOnLoad.hpp"

JNIEXPORT jint JNICALL JNI_OnLoad(JavaVM* vm, void*) {
  return facebook::jni::initialize(vm, [] { margelo::nitro::f10rtc::registerAllNatives(); });
}
