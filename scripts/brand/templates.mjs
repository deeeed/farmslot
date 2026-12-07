// Canonical SVG templates for the Farmslot "Monolith F" brand system.
// Pure string builders so every app icon, tray icon, favicon, social card,
// Play Store graphic, and README banner derives from one deterministic source.

export const BRAND_VARIANTS = {
  production: {
    bgTop: '#1E202C',
    bgMid: '#11121A',
    bgBot: '#07080C',
    splashBg: '#0C0D14',
    glow: '#6366F1',
    cart1: '#818CF8',
    cart2: '#6366F1',
    cart3: '#4338CA',
    ledCore: '#EAFFF5',
    led: '#00FF94',
    ledEdge: '#059669',
    trayCart: '#6366F1',
    trayLed: '#00FF94',
  },
  preview: {
    bgTop: '#241706',
    bgMid: '#160F04',
    bgBot: '#090602',
    splashBg: '#160F04',
    glow: '#F59E0B',
    cart1: '#FEF08A',
    cart2: '#F59E0B',
    cart3: '#B45309',
    ledCore: '#FFFBEB',
    led: '#FBBF24',
    ledEdge: '#B45309',
    trayCart: '#F59E0B',
    trayLed: '#FDE68A',
  },
  development: {
    bgTop: '#270A14',
    bgMid: '#18070D',
    bgBot: '#090305',
    splashBg: '#18070D',
    glow: '#F43F5E',
    cart1: '#FDA4AF',
    cart2: '#F43F5E',
    cart3: '#BE123C',
    ledCore: '#FFF1F2',
    led: '#FB7185',
    ledEdge: '#BE123C',
    trayCart: '#F43F5E',
    trayLed: '#FDA4AF',
  },
};

function monolithCoreDefs(prefix, palette) {
  return `
    <linearGradient id="${prefix}-metal" x1="0" y1="0" x2="0.4" y2="1">
      <stop offset="0%" stop-color="#FFFFFF"/>
      <stop offset="32%" stop-color="#E2E8F0"/>
      <stop offset="76%" stop-color="#94A3B8"/>
      <stop offset="100%" stop-color="#64748B"/>
    </linearGradient>
    <linearGradient id="${prefix}-cartridge" x1="0" y1="0" x2="1" y2="0.4">
      <stop offset="0%" stop-color="${palette.cart1}"/>
      <stop offset="55%" stop-color="${palette.cart2}"/>
      <stop offset="100%" stop-color="${palette.cart3}"/>
    </linearGradient>
    <linearGradient id="${prefix}-sheen" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.78"/>
      <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0"/>
    </linearGradient>
    <radialGradient id="${prefix}-led" cx="38%" cy="34%" r="66%">
      <stop offset="0%" stop-color="${palette.ledCore}"/>
      <stop offset="48%" stop-color="${palette.led}"/>
      <stop offset="100%" stop-color="${palette.ledEdge}"/>
    </radialGradient>
    <filter id="${prefix}-shadow" x="-25%" y="-25%" width="150%" height="150%">
      <feDropShadow dx="0" dy="22" stdDeviation="22" flood-color="#000000" flood-opacity="0.65"/>
    </filter>
    <filter id="${prefix}-cart-glow" x="-40%" y="-40%" width="180%" height="180%">
      <feDropShadow dx="0" dy="10" stdDeviation="22" flood-color="${palette.glow}" flood-opacity="0.68"/>
    </filter>
    <filter id="${prefix}-led-glow" x="-90%" y="-90%" width="280%" height="280%">
      <feDropShadow dx="0" dy="0" stdDeviation="16" flood-color="${palette.led}" flood-opacity="0.95"/>
    </filter>`;
}

function monolithCoreArtwork(prefix) {
  return `
  <g filter="url(#${prefix}-shadow)">
    <path d="M 248 256
             C 248 214, 282 180, 324 180
             L 724 180
             C 766 180, 800 214, 800 256
             L 800 284
             C 800 326, 766 360, 724 360
             L 462 360
             C 442 360, 428 374, 428 394
             L 428 768
             C 428 810, 394 844, 352 844
             L 324 844
             C 282 844, 248 810, 248 768
             Z"
          fill="url(#${prefix}-metal)"/>
    <path d="M 250 256
             C 250 215, 283 182, 324 182
             L 724 182
             C 765 182, 798 215, 798 256
             L 798 284
             C 798 325, 765 358, 724 358
             L 462 358
             C 441 358, 426 373, 426 394
             L 426 768
             C 426 809, 393 842, 352 842
             L 324 842
             C 283 842, 250 809, 250 768
             Z"
          fill="none" stroke="url(#${prefix}-sheen)" stroke-width="3.5"/>
  </g>
  <rect x="478" y="424" width="322" height="176" rx="88" fill="#05060A" fill-opacity="0.90" stroke="#FFFFFF" stroke-opacity="0.11" stroke-width="2.5"/>
  <g filter="url(#${prefix}-cart-glow)">
    <rect x="498" y="444" width="282" height="136" rx="68" fill="url(#${prefix}-cartridge)"/>
    <rect x="500" y="446" width="278" height="132" rx="66" fill="none" stroke="url(#${prefix}-sheen)" stroke-width="3.5"/>
    <rect x="546" y="490" width="14" height="44" rx="7" fill="#FFFFFF" fill-opacity="0.34"/>
    <rect x="574" y="490" width="14" height="44" rx="7" fill="#FFFFFF" fill-opacity="0.34"/>
    <rect x="602" y="490" width="14" height="44" rx="7" fill="#FFFFFF" fill-opacity="0.34"/>
  </g>
  <g filter="url(#${prefix}-led-glow)">
    <circle cx="708" cy="512" r="28" fill="url(#${prefix}-led)"/>
  </g>
  <rect x="492" y="692" width="212" height="74" rx="37" fill="#07080D" fill-opacity="0.68" stroke="#FFFFFF" stroke-opacity="0.14" stroke-width="3"/>
  <circle cx="534" cy="729" r="12" fill="#FFFFFF" fill-opacity="0.24"/>`;
}

export function appIconSvg(variant = 'production', { rounded = false } = {}) {
  const palette = BRAND_VARIANTS[variant];
  const prefix = `fs-${variant}`;
  const clipDef = rounded
    ? `<clipPath id="${prefix}-squircle"><rect x="32" y="32" width="960" height="960" rx="216"/></clipPath>`
    : '';
  const openGroup = rounded ? `<g clip-path="url(#${prefix}-squircle)">` : '<g>';
  const borderOverlay = rounded
    ? `<rect x="33.5" y="33.5" width="957" height="957" rx="214.5" fill="none" stroke="#FFFFFF" stroke-opacity="0.14" stroke-width="3"/>`
    : '';

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024" role="img" aria-label="Farmslot logo">
  <defs>
    ${clipDef}
    <linearGradient id="${prefix}-bg" x1="0.1" y1="0" x2="0.6" y2="1">
      <stop offset="0%" stop-color="${palette.bgTop}"/>
      <stop offset="52%" stop-color="${palette.bgMid}"/>
      <stop offset="100%" stop-color="${palette.bgBot}"/>
    </linearGradient>
    <radialGradient id="${prefix}-top-light" cx="44%" cy="0%" r="72%">
      <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.11"/>
      <stop offset="60%" stop-color="#FFFFFF" stop-opacity="0.01"/>
      <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="${prefix}-accent-glow" cx="62%" cy="54%" r="44%">
      <stop offset="0%" stop-color="${palette.glow}" stop-opacity="0.38"/>
      <stop offset="60%" stop-color="${palette.glow}" stop-opacity="0.06"/>
      <stop offset="100%" stop-color="${palette.glow}" stop-opacity="0"/>
    </radialGradient>
    ${monolithCoreDefs(prefix, palette)}
  </defs>
  ${openGroup}
    <rect width="1024" height="1024" fill="url(#${prefix}-bg)"/>
    <rect width="1024" height="1024" fill="url(#${prefix}-top-light)"/>
    <rect width="1024" height="1024" fill="url(#${prefix}-accent-glow)"/>
    ${monolithCoreArtwork(prefix)}
  </g>
  ${borderOverlay}
</svg>
`;
}

export function adaptiveForegroundSvg(variant = 'production') {
  const palette = BRAND_VARIANTS[variant];
  const prefix = `fs-fg-${variant}`;
  // Android adaptive icon safe zone is the center 66% (676x676 inside 1024x1024).
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <defs>
    ${monolithCoreDefs(prefix, palette)}
  </defs>
  <g transform="translate(512 512) scale(0.68) translate(-512 -512)">
    ${monolithCoreArtwork(prefix)}
  </g>
</svg>
`;
}

export function trayIconSvg(variant = 'production') {
  const palette = BRAND_VARIANTS[variant];
  // Optical 64x64 glyph designed for razor-sharp 18px/36px macOS menu bar rendering.
  // Subtle dark stroke halo ensures crisp contrast on both dark and light menu bars.
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64">
  <path d="M12 13a7 7 0 0 1 7-7h29a7 7 0 0 1 7 7v2a7 7 0 0 1-7 7H29a2 2 0 0 0-2 2v27a7 7 0 0 1-7 7h-1a7 7 0 0 1-7-7V13Z"
        fill="#F8FAFC" stroke="#090A10" stroke-opacity="0.55" stroke-width="2.5" stroke-linejoin="round"/>
  <rect x="32" y="27" width="24" height="13" rx="6.5"
        fill="${palette.trayCart}" stroke="#090A10" stroke-opacity="0.5" stroke-width="2"/>
  <circle cx="48.5" cy="33.5" r="3.4" fill="${palette.trayLed}"/>
  <rect x="33" y="47" width="16" height="7" rx="3.5"
        fill="#CBD5E1" fill-opacity="0.45" stroke="#090A10" stroke-opacity="0.45" stroke-width="1.5"/>
</svg>
`;
}

export function faviconSvg() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" role="img" aria-label="Farmslot">
  <defs>
    <linearGradient id="fv-bg" x1="0.1" y1="0" x2="0.7" y2="1">
      <stop offset="0%" stop-color="#1E202C"/>
      <stop offset="55%" stop-color="#11121A"/>
      <stop offset="100%" stop-color="#07080C"/>
    </linearGradient>
    <linearGradient id="fv-f" x1="0" y1="0" x2="0.3" y2="1">
      <stop offset="0%" stop-color="#FFFFFF"/>
      <stop offset="65%" stop-color="#CBD5E1"/>
      <stop offset="100%" stop-color="#94A3B8"/>
    </linearGradient>
    <linearGradient id="fv-cart" x1="0" y1="0" x2="1" y2="0.4">
      <stop offset="0%" stop-color="#818CF8"/>
      <stop offset="100%" stop-color="#4F46E5"/>
    </linearGradient>
  </defs>
  <rect x="2" y="2" width="60" height="60" rx="15" fill="url(#fv-bg)" stroke="#FFFFFF" stroke-opacity="0.12" stroke-width="1.5"/>
  <path d="M15 17a5.5 5.5 0 0 1 5.5-5.5h26A5.5 5.5 0 0 1 52 17v1a5.5 5.5 0 0 1-5.5 5.5H29a2 2 0 0 0-2 2V47a5.5 5.5 0 0 1-5.5 5.5h-1A5.5 5.5 0 0 1 15 47V17Z" fill="url(#fv-f)"/>
  <rect x="31" y="28" width="21" height="11" rx="5.5" fill="url(#fv-cart)"/>
  <circle cx="46" cy="33.5" r="2.8" fill="#00FF94"/>
  <rect x="32" y="45" width="14" height="5.5" rx="2.75" fill="#FFFFFF" fill-opacity="0.18"/>
</svg>
`;
}

export function monoMarkSvg() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="currentColor" role="img" aria-label="Farmslot">
  <path d="M15 14a6 6 0 0 1 6-6h27a6 6 0 0 1 6 6v2a6 6 0 0 1-6 6H30a2 2 0 0 0-2 2v26a6 6 0 0 1-6 6h-1a6 6 0 0 1-6-6V14Z"/>
  <rect x="33" y="27" width="21" height="11" rx="5.5"/>
  <rect x="33.5" y="45" width="15" height="6.5" rx="3.25" fill="none" stroke="currentColor" stroke-width="2.5" opacity="0.45"/>
</svg>
`;
}

export function wordmarkSvg(mode = 'dark') {
  const isDark = mode === 'dark';
  const textColor = isDark ? '#F8FAFC' : '#0F172A';
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="320" height="72" viewBox="0 0 320 72" role="img" aria-label="Farmslot">
  <defs>
    <linearGradient id="wm-bg" x1="0.1" y1="0" x2="0.7" y2="1">
      <stop offset="0%" stop-color="#1E202C"/>
      <stop offset="100%" stop-color="#090A10"/>
    </linearGradient>
    <linearGradient id="wm-f" x1="0" y1="0" x2="0.3" y2="1">
      <stop offset="0%" stop-color="#FFFFFF"/>
      <stop offset="100%" stop-color="#94A3B8"/>
    </linearGradient>
    <linearGradient id="wm-cart" x1="0" y1="0" x2="1" y2="0.4">
      <stop offset="0%" stop-color="#818CF8"/>
      <stop offset="100%" stop-color="#4F46E5"/>
    </linearGradient>
  </defs>
  <g transform="translate(4 4)">
    <rect x="2" y="2" width="60" height="60" rx="15" fill="url(#wm-bg)" stroke="#FFFFFF" stroke-opacity="0.14" stroke-width="1.5"/>
    <path d="M15 17a5.5 5.5 0 0 1 5.5-5.5h26A5.5 5.5 0 0 1 52 17v1a5.5 5.5 0 0 1-5.5 5.5H29a2 2 0 0 0-2 2V47a5.5 5.5 0 0 1-5.5 5.5h-1A5.5 5.5 0 0 1 15 47V17Z" fill="url(#wm-f)"/>
    <rect x="31" y="28" width="21" height="11" rx="5.5" fill="url(#wm-cart)"/>
    <circle cx="46" cy="33.5" r="2.8" fill="#00FF94"/>
    <rect x="32" y="45" width="14" height="5.5" rx="2.75" fill="#FFFFFF" fill-opacity="0.18"/>
  </g>
  <text x="86" y="49" fill="${textColor}" font-family="Inter, -apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Segoe UI', sans-serif" font-size="40" font-weight="700" letter-spacing="-1.2">farmslot</text>
</svg>
`;
}

function embeddedIconMark(prefix, x, y, size) {
  const scale = size / 1024;
  return `
  <g transform="translate(${x} ${y}) scale(${scale})">
    <g clip-path="url(#${prefix}-clip)">
      <rect width="1024" height="1024" fill="url(#${prefix}-icon-bg)"/>
      <rect width="1024" height="1024" fill="url(#${prefix}-icon-glow)"/>
      ${monolithCoreArtwork(prefix)}
    </g>
    <rect x="4" y="4" width="1016" height="1016" rx="228" fill="none" stroke="#FFFFFF" stroke-opacity="0.18" stroke-width="8"/>
  </g>`;
}

export function socialCardSvg() {
  const palette = BRAND_VARIANTS.production;
  const prefix = 'og';
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630" role="img" aria-label="Farmslot — Supervised agentic engineering">
  <defs>
    <linearGradient id="og-canvas" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#121420"/>
      <stop offset="52%" stop-color="#0B0C13"/>
      <stop offset="100%" stop-color="#06070B"/>
    </linearGradient>
    <radialGradient id="og-halo-indigo" cx="78%" cy="46%" r="48%">
      <stop offset="0%" stop-color="#6366F1" stop-opacity="0.34"/>
      <stop offset="60%" stop-color="#6366F1" stop-opacity="0.06"/>
      <stop offset="100%" stop-color="#6366F1" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="og-halo-mint" cx="84%" cy="54%" r="34%">
      <stop offset="0%" stop-color="#00FF94" stop-opacity="0.16"/>
      <stop offset="100%" stop-color="#00FF94" stop-opacity="0"/>
    </radialGradient>
    <clipPath id="${prefix}-clip">
      <rect width="1024" height="1024" rx="232"/>
    </clipPath>
    <linearGradient id="${prefix}-icon-bg" x1="0.1" y1="0" x2="0.6" y2="1">
      <stop offset="0%" stop-color="${palette.bgTop}"/>
      <stop offset="52%" stop-color="${palette.bgMid}"/>
      <stop offset="100%" stop-color="${palette.bgBot}"/>
    </linearGradient>
    <radialGradient id="${prefix}-icon-glow" cx="62%" cy="54%" r="46%">
      <stop offset="0%" stop-color="${palette.glow}" stop-opacity="0.42"/>
      <stop offset="100%" stop-color="${palette.glow}" stop-opacity="0"/>
    </radialGradient>
    ${monolithCoreDefs(prefix, palette)}
    <filter id="og-icon-shadow" x="-25%" y="-25%" width="150%" height="150%">
      <feDropShadow dx="0" dy="26" stdDeviation="30" flood-color="#000000" flood-opacity="0.72"/>
    </filter>
  </defs>

  <rect width="1200" height="630" fill="url(#og-canvas)"/>
  <rect width="1200" height="630" fill="url(#og-halo-indigo)"/>
  <rect width="1200" height="630" fill="url(#og-halo-mint)"/>

  <!-- Subtle architectural grid -->
  <g stroke="#FFFFFF" stroke-opacity="0.045" stroke-width="1">
    <line x1="0" y1="158" x2="1200" y2="158"/>
    <line x1="0" y1="315" x2="1200" y2="315"/>
    <line x1="0" y1="472" x2="1200" y2="472"/>
    <line x1="300" y1="0" x2="300" y2="630"/>
    <line x1="600" y1="0" x2="600" y2="630"/>
    <line x1="900" y1="0" x2="900" y2="630"/>
  </g>

  <!-- Status kicker pill -->
  <rect x="86" y="132" width="296" height="36" rx="18" fill="#6366F1" fill-opacity="0.16" stroke="#818CF8" stroke-opacity="0.38" stroke-width="1.2"/>
  <circle cx="108" cy="150" r="5" fill="#00FF94"/>
  <text x="124" y="155" fill="#C7D2FE" font-family="'SF Mono', 'JetBrains Mono', ui-monospace, monospace" font-size="14" font-weight="600" letter-spacing="1.4">FARMSLOT.IO · FLEET OS</text>

  <!-- Main typography -->
  <text x="84" y="274" fill="#F8FAFC" font-family="Inter, -apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Segoe UI', sans-serif" font-size="96" font-weight="800" letter-spacing="-3.2">Farmslot</text>
  <text x="88" y="344" fill="#CBD5E1" font-family="Inter, -apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Segoe UI', sans-serif" font-size="34" font-weight="500" letter-spacing="-0.4">Supervised agentic engineering</text>
  <text x="88" y="394" fill="#8B92AD" font-family="Inter, -apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Segoe UI', sans-serif" font-size="24" font-weight="400">Dispatch, watch, steer, and prove autonomous agents across slots.</text>

  <!-- Pipeline badges -->
  <g font-family="'SF Mono', 'JetBrains Mono', ui-monospace, monospace" font-size="16" font-weight="600">
    <rect x="88" y="454" width="124" height="40" rx="10" fill="#FFFFFF" fill-opacity="0.05" stroke="#FFFFFF" stroke-opacity="0.14"/>
    <text x="150" y="480" text-anchor="middle" fill="#E2E8F0">Gateway</text>

    <text x="232" y="480" text-anchor="middle" fill="#6366F1">→</text>

    <rect x="252" y="454" width="102" height="40" rx="10" fill="#FFFFFF" fill-opacity="0.05" stroke="#FFFFFF" stroke-opacity="0.14"/>
    <text x="303" y="480" text-anchor="middle" fill="#E2E8F0">Slots</text>

    <text x="374" y="480" text-anchor="middle" fill="#6366F1">→</text>

    <rect x="394" y="454" width="136" height="40" rx="10" fill="#FFFFFF" fill-opacity="0.05" stroke="#FFFFFF" stroke-opacity="0.14"/>
    <text x="462" y="480" text-anchor="middle" fill="#E2E8F0">Recipes</text>

    <text x="550" y="480" text-anchor="middle" fill="#00FF94">→</text>

    <rect x="570" y="454" width="132" height="40" rx="10" fill="#00FF94" fill-opacity="0.10" stroke="#00FF94" stroke-opacity="0.34"/>
    <text x="636" y="480" text-anchor="middle" fill="#6EE7B7">Proof</text>
  </g>

  <!-- Elevated Monolith F squircle mark -->
  <g filter="url(#og-icon-shadow)">
    ${embeddedIconMark(prefix, 816, 165, 300)}
  </g>
</svg>
`;
}

export function playFeatureGraphicSvg() {
  const palette = BRAND_VARIANTS.production;
  const prefix = 'pg';
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="500" viewBox="0 0 1024 500" role="img" aria-label="Farmslot Companion">
  <defs>
    <linearGradient id="pg-canvas" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#141625"/>
      <stop offset="55%" stop-color="#0B0C14"/>
      <stop offset="100%" stop-color="#06070B"/>
    </linearGradient>
    <radialGradient id="pg-halo" cx="22%" cy="50%" r="44%">
      <stop offset="0%" stop-color="#6366F1" stop-opacity="0.36"/>
      <stop offset="65%" stop-color="#6366F1" stop-opacity="0.05"/>
      <stop offset="100%" stop-color="#6366F1" stop-opacity="0"/>
    </radialGradient>
    <clipPath id="${prefix}-clip">
      <rect width="1024" height="1024" rx="232"/>
    </clipPath>
    <linearGradient id="${prefix}-icon-bg" x1="0.1" y1="0" x2="0.6" y2="1">
      <stop offset="0%" stop-color="${palette.bgTop}"/>
      <stop offset="52%" stop-color="${palette.bgMid}"/>
      <stop offset="100%" stop-color="${palette.bgBot}"/>
    </linearGradient>
    <radialGradient id="${prefix}-icon-glow" cx="62%" cy="54%" r="46%">
      <stop offset="0%" stop-color="${palette.glow}" stop-opacity="0.42"/>
      <stop offset="100%" stop-color="${palette.glow}" stop-opacity="0"/>
    </radialGradient>
    ${monolithCoreDefs(prefix, palette)}
    <filter id="pg-shadow" x="-25%" y="-25%" width="150%" height="150%">
      <feDropShadow dx="0" dy="22" stdDeviation="26" flood-color="#000000" flood-opacity="0.72"/>
    </filter>
  </defs>

  <rect width="1024" height="500" fill="url(#pg-canvas)"/>
  <rect width="1024" height="500" fill="url(#pg-halo)"/>

  <g filter="url(#pg-shadow)">
    ${embeddedIconMark(prefix, 88, 122, 256)}
  </g>

  <rect x="400" y="130" width="232" height="32" rx="16" fill="#6366F1" fill-opacity="0.16" stroke="#818CF8" stroke-opacity="0.36"/>
  <circle cx="420" cy="146" r="4.5" fill="#00FF94"/>
  <text x="434" y="151" fill="#C7D2FE" font-family="'SF Mono', ui-monospace, monospace" font-size="13" font-weight="600" letter-spacing="1.2">MOBILE COMPANION</text>

  <text x="398" y="246" fill="#F8FAFC" font-family="Inter, -apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Segoe UI', sans-serif" font-size="82" font-weight="800" letter-spacing="-2.6">Farmslot</text>
  <text x="402" y="298" fill="#CBD5E1" font-family="Inter, -apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Segoe UI', sans-serif" font-size="27" font-weight="500">Supervise your autonomous agent fleet anywhere.</text>

  <g font-family="'SF Mono', ui-monospace, monospace" font-size="14" font-weight="600">
    <rect x="402" y="336" width="128" height="36" rx="9" fill="#FFFFFF" fill-opacity="0.06" stroke="#FFFFFF" stroke-opacity="0.14"/>
    <text x="466" y="359" text-anchor="middle" fill="#E2E8F0">Live Slots</text>
    <rect x="544" y="336" width="132" height="36" rx="9" fill="#FFFFFF" fill-opacity="0.06" stroke="#FFFFFF" stroke-opacity="0.14"/>
    <text x="610" y="359" text-anchor="middle" fill="#E2E8F0">Approvals</text>
    <rect x="690" y="336" width="154" height="36" rx="9" fill="#00FF94" fill-opacity="0.10" stroke="#00FF94" stroke-opacity="0.32"/>
    <text x="767" y="359" text-anchor="middle" fill="#6EE7B7">Proof Artifacts</text>
  </g>
</svg>
`;
}

export function readmeBannerSvg(mode = 'dark') {
  const isDark = mode === 'dark';
  const palette = BRAND_VARIANTS.production;
  const prefix = `rb-${mode}`;
  const bgStart = isDark ? '#131522' : '#F8FAFC';
  const bgEnd = isDark ? '#090A10' : '#EEF2FF';
  const borderColor = isDark ? '#FFFFFF' : '#0F172A';
  const borderOpacity = isDark ? '0.10' : '0.10';
  const titleColor = isDark ? '#F8FAFC' : '#0F172A';
  const subColor = isDark ? '#94A3B8' : '#475569';
  const pillBg = isDark ? '#6366F1' : '#4F46E5';
  const pillBgOp = isDark ? '0.16' : '0.10';
  const pillText = isDark ? '#C7D2FE' : '#3730A3';

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="240" viewBox="0 0 1200 240" role="img" aria-label="Farmslot — Supervised agentic engineering">
  <defs>
    <linearGradient id="${prefix}-canvas" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${bgStart}"/>
      <stop offset="100%" stop-color="${bgEnd}"/>
    </linearGradient>
    <radialGradient id="${prefix}-glow" cx="14%" cy="50%" r="36%">
      <stop offset="0%" stop-color="#6366F1" stop-opacity="${isDark ? '0.28' : '0.14'}"/>
      <stop offset="100%" stop-color="#6366F1" stop-opacity="0"/>
    </radialGradient>
    <clipPath id="${prefix}-clip">
      <rect width="1024" height="1024" rx="232"/>
    </clipPath>
    <linearGradient id="${prefix}-icon-bg" x1="0.1" y1="0" x2="0.6" y2="1">
      <stop offset="0%" stop-color="${palette.bgTop}"/>
      <stop offset="52%" stop-color="${palette.bgMid}"/>
      <stop offset="100%" stop-color="${palette.bgBot}"/>
    </linearGradient>
    <radialGradient id="${prefix}-icon-glow" cx="62%" cy="54%" r="46%">
      <stop offset="0%" stop-color="${palette.glow}" stop-opacity="0.40"/>
      <stop offset="100%" stop-color="${palette.glow}" stop-opacity="0"/>
    </radialGradient>
    ${monolithCoreDefs(prefix, palette)}
    <filter id="${prefix}-icon-shadow" x="-25%" y="-25%" width="150%" height="150%">
      <feDropShadow dx="0" dy="10" stdDeviation="14" flood-color="#000000" flood-opacity="${isDark ? '0.6' : '0.22'}"/>
    </filter>
  </defs>

  <rect x="2" y="2" width="1196" height="236" rx="24" fill="url(#${prefix}-canvas)" stroke="${borderColor}" stroke-opacity="${borderOpacity}" stroke-width="1.5"/>
  <rect x="2" y="2" width="1196" height="236" rx="24" fill="url(#${prefix}-glow)"/>

  <g filter="url(#${prefix}-icon-shadow)">
    ${embeddedIconMark(prefix, 64, 48, 144)}
  </g>

  <text x="248" y="114" fill="${titleColor}" font-family="Inter, -apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Segoe UI', sans-serif" font-size="64" font-weight="800" letter-spacing="-2.2">Farmslot</text>
  <text x="250" y="156" fill="${subColor}" font-family="Inter, -apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Segoe UI', sans-serif" font-size="23" font-weight="500">Project-agnostic orchestration for autonomous coding agent fleets</text>

  <rect x="250" y="176" width="328" height="30" rx="15" fill="${pillBg}" fill-opacity="${pillBgOp}"/>
  <circle cx="268" cy="191" r="4" fill="#00FF94"/>
  <text x="282" y="196" fill="${pillText}" font-family="'SF Mono', ui-monospace, monospace" font-size="13" font-weight="600" letter-spacing="0.6">gateway → slots → recipes → proof</text>
</svg>
`;
}
