require 'json'

package = JSON.parse(File.read(File.join(__dir__, 'package.json')))

# Farmslot: the XCFramework is not in Git. Fetch it, checked by SHA-256, or fail `pod install`.
# realpath: CocoaPods reaches this file through a node_modules symlink.
installer = File.expand_path('../../scripts/install-ghostty-prebuilts.mjs', File.realpath(__dir__))
raise 'libghostty-vt prebuilts are missing (see above)' unless system('node', installer, 'ios')

Pod::Spec.new do |s|
  s.name = 'T3TerminalNative'
  s.version = package['version']
  s.summary = 'Native terminal surface for T3 Code mobile.'
  s.description = 'Native terminal surface bridge used by the T3 Code React Native app.'
  s.homepage = 'https://t3tools.com'
  s.license = { :type => 'UNLICENSED' }
  s.author = { 'T3 Tools' => 'hello@t3tools.com' }
  s.platforms = { :ios => '16.1' }
  s.source = { :path => '.' }
  s.source_files = 'ios/**/*.{h,m,mm,swift}'
  s.vendored_frameworks = 'Vendor/libghostty-vt/ghostty-vt.xcframework'
  # libghostty-vt has no x86_64 simulator slice, so a simulator build for every
  # architecture (EAS's generic destination) fails to resolve it.
  s.pod_target_xcconfig = { 'EXCLUDED_ARCHS[sdk=iphonesimulator*]' => 'x86_64' }
  s.user_target_xcconfig = { 'EXCLUDED_ARCHS[sdk=iphonesimulator*]' => 'x86_64' }
  s.frameworks = 'UIKit'
  s.swift_version = '5.9'
  s.dependency 'ExpoModulesCore'
end
