require 'json'

package = JSON.parse(File.read(File.join(__dir__, 'package.json')))

Pod::Spec.new do |s|
  s.name = 'FarmslotWebSocket'
  s.version = package['version']
  s.summary = 'WebSocket with permessage-deflate for Farmslot Companion.'
  s.description = 'URLSessionWebSocketTask client: React Native ships SocketRocket, which has no compression.'
  s.homepage = 'https://github.com/deeeed/farmslot'
  s.license = { :type => 'MIT' }
  s.author = { 'Farmslot' => 'farmslot@siteed.net' }
  s.platforms = { :ios => '16.1' }
  s.source = { :path => '.' }
  s.source_files = 'ios/**/*.swift'
  s.swift_version = '5.9'
  s.dependency 'ExpoModulesCore'
end
