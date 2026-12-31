# Third-Party Notices

## Ghostty / libghostty-vt

The Android terminal renderer links upstream `libghostty-vt` shared libraries.
The iOS terminal renderer links the iOS slices of the official
[`libghostty-vt` 1.0.2 XCFramework](https://release.files.ghostty.org/libghostty-vt/1.0.2/ghostty-vt-1.0.2.xcframework.zip).
Android compiles against the C headers in the same archive. None of these files are in Git:
`scripts/install-ghostty-prebuilts.mjs` fetches them and checks their SHA-256.

- Upstream project: https://github.com/ghostty-org/ghostty
- Vendored revision: `573c4a21e02311ae87844af26b6a7a179f82858e`
- License: MIT

Ghostty's MIT license (`LICENSE.ghostty`) applies to the Android and iOS libraries. Keep this notice
in sync with the installer when updating them.
