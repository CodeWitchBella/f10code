require 'json'

package = JSON.parse(File.read(File.join(__dir__, 'package.json')))
# iOS has no build of libf10_rtc_native yet (a macOS runner will make it): until this
# xcframework exists, a stub links instead and F10Rtc.supported is false.
xcframework = 'prebuilt/F10RtcNative.xcframework'
native = File.exist?(File.join(__dir__, xcframework))

Pod::Spec.new do |s|
  s.name = 'F10RtcNative'
  s.version = package['version']
  s.summary = 'WebRTC data channels, signaling crypto and the loopback bridge for F10 Code mobile.'
  s.homepage = 'https://f10code.app'
  s.license = { :type => 'UNLICENSED' }
  s.author = { 'F10 Code' => 'hello@f10code.app' }
  s.platforms = { :ios => min_ios_version_supported }
  s.source = { :path => '.' }
  # The Keychain vault (ios/) needs no native library, so stub builds keep it too.
  s.source_files = native ? ['cpp/**/*.{cpp,hpp}', 'ios/**/*.mm'] : ['cpp/**/*.{c,cpp,hpp}', 'ios/**/*.mm']
  s.public_header_files = []
  s.vendored_frameworks = xcframework if native
  s.frameworks = 'Security'
  s.pod_target_xcconfig = {
    'HEADER_SEARCH_PATHS' => '$(inherited) "${PODS_TARGET_SRCROOT}/cpp" "${PODS_TARGET_SRCROOT}/../../../../nix/f10-rtc-native/native/include"',
    'GCC_PREPROCESSOR_DEFINITIONS' => "$(inherited) F10_RTC_STUB=#{native ? 0 : 1}",
  }

  load 'nitrogen/generated/ios/F10RtcNative+autolinking.rb'
  add_nitrogen_files(s)

  s.dependency 'React-jsi'
  s.dependency 'React-callinvoker'
  install_modules_dependencies(s)
end
