// Mobile Companion install and access links for the docs site.
// Command Center mirrors these values in
// apps/command-center/ui/src/components/app-shell/companion-links.ts; its pairing test keeps both aligned.

const COMPANION_PACKAGE_ID = 'net.siteed.farmslot';
const COMPANION_IOS_ASC_APP_ID = '6774911412';
const COMPANION_GITHUB_RELEASES_URL = 'https://github.com/deeeed/farmslot/releases';
const COMPANION_PLAY_TESTING_URL = `https://play.google.com/apps/testing/${COMPANION_PACKAGE_ID}`;
// Empty until the TestFlight public link is enabled in App Store Connect.
const COMPANION_TESTFLIGHT_PUBLIC_URL = '';
const COMPANION_MAINTAINER_SITE_URL = 'https://siteed.net';
const COMPANION_INSTALL_DOCS_PATH = '/docs/products/mobile-companion#install';
const COMPANION_INSTALL_DOCS_URL = `https://farmslot.io${COMPANION_INSTALL_DOCS_PATH}`;

const ACCESS_REQUEST_TITLE = 'Companion tester access request';
const ACCESS_REQUEST_BODY = [
  'Please add me as a Farmslot Companion tester.',
  '',
  'Platform (iOS / Android / both):',
  'Pairing (LAN / Tailscale):',
  '',
  'Issues are public: do not paste your Apple ID or Google Play email here.',
  `Send it through ${COMPANION_MAINTAINER_SITE_URL} and mention this issue.`,
].join('\n');
const COMPANION_ACCESS_REQUEST_URL =
  'https://github.com/deeeed/farmslot/issues/new' +
  `?title=${encodeURIComponent(ACCESS_REQUEST_TITLE)}` +
  `&body=${encodeURIComponent(ACCESS_REQUEST_BODY)}`;

module.exports = {
  COMPANION_PACKAGE_ID,
  COMPANION_IOS_ASC_APP_ID,
  COMPANION_GITHUB_RELEASES_URL,
  COMPANION_PLAY_TESTING_URL,
  COMPANION_TESTFLIGHT_PUBLIC_URL,
  COMPANION_MAINTAINER_SITE_URL,
  COMPANION_INSTALL_DOCS_PATH,
  COMPANION_INSTALL_DOCS_URL,
  COMPANION_ACCESS_REQUEST_URL,
};
