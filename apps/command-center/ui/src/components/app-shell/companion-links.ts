// Mobile Companion install and access links for the lazy Gateway connection panel.
// Mirrors apps/docs/src/data/companion-links.js; pairing.test.ts keeps both aligned.
// Import only from pairing-renderers.ts so these strings stay out of the cold-start bundle.

export const COMPANION_PACKAGE_ID = 'net.siteed.farmslot';
export const COMPANION_IOS_ASC_APP_ID = '6774911412';
export const COMPANION_GITHUB_RELEASES_URL = 'https://github.com/deeeed/farmslot/releases';
export const COMPANION_PLAY_TESTING_URL = `https://play.google.com/apps/testing/${COMPANION_PACKAGE_ID}`;
/** Empty until the TestFlight public link is enabled in App Store Connect. */
export const COMPANION_TESTFLIGHT_PUBLIC_URL = '';
export const COMPANION_MAINTAINER_SITE_URL = 'https://siteed.net';
export const COMPANION_INSTALL_DOCS_PATH = '/docs/products/mobile-companion#install';
export const COMPANION_INSTALL_DOCS_URL = `https://farmslot.io${COMPANION_INSTALL_DOCS_PATH}`;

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
export const COMPANION_ACCESS_REQUEST_URL =
  'https://github.com/deeeed/farmslot/issues/new' +
  `?title=${encodeURIComponent(ACCESS_REQUEST_TITLE)}` +
  `&body=${encodeURIComponent(ACCESS_REQUEST_BODY)}`;

export interface CompanionInstallLink {
  id:
    | 'android-apk'
    | 'play-testing'
    | 'testflight'
    | 'request-access'
    | 'contact'
    | 'install-guide';
  label: string;
  href: string;
}

/** Install actions; a TestFlight public link replaces the request-access and contact actions. */
export function companionInstallLinks(
  testflightPublicUrl: string = COMPANION_TESTFLIGHT_PUBLIC_URL,
): CompanionInstallLink[] {
  const iosLinks: CompanionInstallLink[] = testflightPublicUrl
    ? [{ id: 'testflight', label: 'iOS TestFlight', href: testflightPublicUrl }]
    : [
        {
          id: 'request-access',
          label: 'Request TestFlight access',
          href: COMPANION_ACCESS_REQUEST_URL,
        },
        { id: 'contact', label: 'Contact Arthur', href: COMPANION_MAINTAINER_SITE_URL },
      ];
  return [
    { id: 'android-apk', label: 'Android APK', href: COMPANION_GITHUB_RELEASES_URL },
    { id: 'play-testing', label: 'Play testing', href: COMPANION_PLAY_TESTING_URL },
    ...iosLinks,
    { id: 'install-guide', label: 'Install guide →', href: COMPANION_INSTALL_DOCS_URL },
  ];
}
