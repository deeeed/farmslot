import type { InteractiveMediaCard, InteractiveMediaItem } from '@farmslot/protocol';

function makeDevSvgPreview(title: string, subtitle: string, accent: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="280" viewBox="0 0 480 280"><rect width="480" height="280" fill="#10101e"/><rect x="14" y="14" width="452" height="252" rx="12" fill="#17172b" stroke="${accent}" stroke-width="2"/><text x="32" y="112" fill="#f5f5ff" font-family="monospace" font-size="22" font-weight="700">${title}</text><text x="32" y="146" fill="#9ca3af" font-family="monospace" font-size="14">${subtitle}</text><rect x="32" y="176" width="160" height="28" rx="14" fill="${accent}" fill-opacity="0.2"/><text x="48" y="195" fill="${accent}" font-family="monospace" font-size="12" font-weight="700">DEV FIXTURE PROOF</text></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

// Minimal valid 1-second 160x90 Baseline H.264 MP4 (faststart) so the Dev Harness video lightbox plays cleanly offline.
const DEV_PLAYABLE_MP4_DATA_URI =
  'data:video/mp4;base64,' +
  'AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAM4bW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAA+gAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAmN0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAA+gAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAKAAAABaAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAPoAAAAAAABAAAAAAHbbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAAoAAAAKABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABhm1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAUZzdGJsAAAAunN0c2QAAAAAAAAAAQAAAKphdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAKAAWgBIAAAASAAAAAAAAAABFExhdmM2My4xLjEwMiBsaWJ4MjY0AAAAAAAAAAAAAAAAGP//AAAAMGF2Y0MBQsAe/+EAGGdCwB7ZAo35MBEAAAMAAQAAAwAKDxYuSAEABWjLg8sgAAAAEHBhc3AAAAABAAAAAQAAABRidHJ0AAAAAAAAFxAAAAAAAAAAGHN0dHMAAAAAAAAAAQAAAAUAAAgAAAAAFHN0c3MAAAAAAAAAAQAAAAEAAAAcc3RzYwAAAAAAAAABAAAAAQAAAAUAAAABAAAAKHN0c3oAAAAAAAAAAAAAAAUAAAK4AAAACwAAAAsAAAAKAAAACgAAABRzdGNvAAAAAAAAAAEAAANoAAAAYXVkdGEAAABZbWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAbWRpcmFwcGwAAAAAAAAAAAAAAAAsaWxzdAAAACSpdG9vAAAAHGRhdGEAAAABAAAAAExhdmY2My4xLjEwMgAAAAhmcmVlAAAC6m1kYXQAAAJwBgX//2zcRem95tlIt5Ys2CDZI+7veDI2NCAtIGNvcmUgMTY1IHIzMjIyIGIzNTYwNWEgLSBILjI2NC9NUEVHLTQgQVZDIGNvZGVjIC0gQ29weWxlZnQgMjAwMy0yMDI1IC0gaHR0cDovL3d3dy52aWRlb2xhbi5vcmcveDI2NC5odG1sIC0gb3B0aW9uczogY2FiYWM9MCByZWY9MyBkZWJsb2NrPTE6MDowIGFuYWx5c2U9MHgxOjB4MTExIG1lPWhleCBzdWJtZT03IHBzeT0xIHBzeV9yZD0xLjAwOjAuMDAgbWl4ZWRfcmVmPTEgbWVfcmFuZ2U9MTYgY2hyb21hX21lPTEgdHJlbGxpcz0xIDh4OGRjdD0wIGNxbT0wIGRlYWR6b25lPTIxLDExIGZhc3RfcHNraXA9MSBjaHJvbWFfcXBfb2Zmc2V0PS0yIHRocmVhZHM9MyBsb29rYWhlYWRfdGhyZWFkcz0xIHNsaWNlZF90aHJlYWRzPTAgbnI9MCBkZWNpbWF0ZT0xIGludGVybGFjZWQ9MCBibHVyYXlfY29tcGF0PTAgY29uc3RyYWluZWRfaW50cmE9MCBiZnJhbWVzPTAgd2VpZ2h0cD0wIGtleWludD0yNTAga2V5aW50X21pbj01IHNjZW5lY3V0PTQwIGludHJhX3JlZnJlc2g9MCByY19sb29rYWhlYWQ9NDAgcmM9Y3JmIG1idHJlZT0xIGNyZj0yMy4wIHFjb21wPTAuNjAgcXBtaW49MCBxcG1heD02OSBxcHN0ZXA9NCBpcF9yYXRpbz0xLjQwIGFxPTE6MS4wMACAAAAAQGWIhAR8RigADG/HAAEGaOAycnJycnJycnJ111111111111111111111111111111111111111111111111114AAAAAHQZo4CPg9gAAAAAdBmlQCPg9gAAAABkGaYBDwewAAAAZBmoA/wew=';

const DEV_MEDIA_PREVIEWS: Record<string, string> = {
  'artifacts/before/order-ticket.png': makeDevSvgPreview(
    'Before — Order Ticket',
    'Stale warning overlapped CTA',
    '#f59e0b',
  ),
  'artifacts/after/order-ticket.png': makeDevSvgPreview(
    'After — Order Ticket',
    'Clean spacing & fresh quote badge',
    '#00ff88',
  ),
  'artifacts/after/companion-mobile.png': makeDevSvgPreview(
    'Companion iOS 16 Pro',
    'Horizontal media strip + touch pills',
    '#818cf8',
  ),
  'artifacts/recordings/review-walkthrough.mp4': DEV_PLAYABLE_MP4_DATA_URI,
};

export function resolveDevArtifactPreview(item: InteractiveMediaItem): string {
  return (
    DEV_MEDIA_PREVIEWS[item.artifactPath] ??
    (item.kind === 'video'
      ? DEV_PLAYABLE_MP4_DATA_URI
      : makeDevSvgPreview(item.label, item.artifactPath, '#6366f1'))
  );
}

export const DEV_BUNDLE_DIGEST = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';

export const MEDIA_CARD: InteractiveMediaCard = {
  version: 1,
  kind: 'media',
  id: 'dev-media-proof',
  title: 'Captured visual proof — run-2658',
  detail:
    'Thumbnails resolve via authenticated, bundle-pinned gateway artifact URLs in production and a local fixture resolver in the Dev Harness. Video playback is deferred until click.',
  items: [
    {
      kind: 'image',
      label: 'Before — Order ticket',
      caption: 'Banner overlapped primary button on narrow viewport',
      runId: 'run-2658',
      artifactPath: 'artifacts/before/order-ticket.png',
      bundleDigest: DEV_BUNDLE_DIGEST,
    },
    {
      kind: 'image',
      label: 'After — Order ticket',
      caption: 'Spacing corrected; button visible without scrolling',
      runId: 'run-2658',
      artifactPath: 'artifacts/after/order-ticket.png',
      bundleDigest: DEV_BUNDLE_DIGEST,
    },
    {
      kind: 'video',
      label: 'Walkthrough clip',
      caption: 'Deferred playback grant — loads only when opened in lightbox',
      runId: 'run-2658',
      artifactPath: 'artifacts/recordings/review-walkthrough.mp4',
      bundleDigest: DEV_BUNDLE_DIGEST,
    },
  ],
  openTarget: { view: 'run', runId: 'run-2658', tab: 'evidence' },
};
