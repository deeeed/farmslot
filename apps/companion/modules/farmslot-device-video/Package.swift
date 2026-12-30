// swift-tools-version:5.9
// For tests only: the app builds the podspec. `tests/ios/run.sh` runs these on a simulator.
import PackageDescription

let package = Package(
  name: "FarmslotDeviceVideoCore",
  platforms: [.iOS("17.4"), .macOS("14.4")],
  products: [.library(name: "FarmslotDeviceVideoCore", targets: ["FarmslotDeviceVideoCore"])],
  targets: [
    .target(name: "FarmslotDeviceVideoCore", path: "ios/Core"),
    .testTarget(
      name: "FarmslotDeviceVideoCoreTests", dependencies: ["FarmslotDeviceVideoCore"],
      path: "tests/ios"),
  ]
)
