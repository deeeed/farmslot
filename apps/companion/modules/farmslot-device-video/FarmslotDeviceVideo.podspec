require 'json'

package = JSON.parse(File.read(File.join(__dir__, 'package.json')))

Pod::Spec.new do |s|
  s.name = 'FarmslotDeviceVideo'
  s.version = package['version']
  s.summary = 'Native H.264 player for Farmslot Companion device video.'
  s.description = 'Decodes the gateway video stream with VideoToolbox, outside JavaScript (ADR-085).'
  s.homepage = 'https://github.com/deeeed/farmslot'
  s.license = { :type => 'MIT' }
  s.author = { 'Farmslot' => 'farmslot@siteed.net' }
  s.platforms = { :ios => '16.1' }
  s.source = { :path => '.' }
  s.source_files = 'ios/**/*.swift'
  s.swift_version = '5.9'
  s.dependency 'ExpoModulesCore'
  s.dependency 'FarmslotWebSocket'
end
