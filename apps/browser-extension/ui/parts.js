/**
 * Weavestream Autofill — small drawing helpers for the popup, the settings page
 * and the content script. A classic script, because a content script cannot
 * import modules: everything hangs on `globalThis.WsParts`. In a web page this
 * is the isolated world, which the page cannot reach.
 *
 * Every value goes in as text or as an attribute, never as HTML.
 */

(() => {
  const SVG = 'http://www.w3.org/2000/svg';

  /** The same shapes as `apps/web/src/components/ui/icon.tsx`. */
  const ICONS = {
    building: [
      'M3 2h10a.5.5 0 0 1 .5.5v11a.5.5 0 0 1-.5.5H3a.5.5 0 0 1-.5-.5v-11A.5.5 0 0 1 3 2z',
      'M5 5h1M5 8h1M5 11h1M10 5h1M10 8h1M10 11h1',
    ],
    check: ['M3 8l3 3 7-7'],
    chevronD: ['M3 5.5l5 4 5-4'],
    copy: [
      'M6 5h7a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z',
      'M11 5V3a1 1 0 0 0-1-1H3a1 1 0 0 0-1 1v7a1 1 0 0 0 1 1h2',
    ],
    clock: ['M14 8A6 6 0 1 1 2 8a6 6 0 0 1 12 0z', 'M8 4v4l2.5 1.5'],
    dots: ['M3 8h.01M8 8h.01M13 8h.01'],
    external: ['M9 2.5h4.5V7M13.5 2.5L7.5 8.5M11.5 9.5V13a.5.5 0 0 1-.5.5H3a.5.5 0 0 1-.5-.5V5a.5.5 0 0 1 .5-.5h3.5'],
    eye: ['M1 8s2.5-4.5 7-4.5S15 8 15 8s-2.5 4.5-7 4.5S1 8 1 8z', 'M10 8a2 2 0 1 1-4 0 2 2 0 0 1 4 0z'],
    eyeOff: ['M3 3l10 10M1 8s2.5-4.5 7-4.5c1.4 0 2.6.4 3.6 1M15 8s-2.5 4.5-7 4.5c-1.4 0-2.6-.4-3.6-1'],
    gear: [
      'M10 8a2 2 0 1 1-4 0 2 2 0 0 1 4 0z',
      'M12.7 8a4.7 4.7 0 1 1-9.4 0 4.7 4.7 0 0 1 9.4 0z',
      'M8 3.5V1M8 12.5v2.5M3.5 8H1M12.5 8h2.5M4.8 4.8L3 3M11.2 11.2L13 13M4.8 11.2L3 13M11.2 4.8L13 3',
    ],
    info: ['M14 8A6 6 0 1 1 2 8a6 6 0 0 1 12 0z', 'M8 7v4M8 4.5v.5'],
    search: ['M11.5 7a4.5 4.5 0 1 1-9 0 4.5 4.5 0 0 1 9 0z', 'M13.5 13.5l-3-3'],
    user: ['M10.5 5.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0z', 'M3 14c0-2.8 2.2-4.5 5-4.5s5 1.7 5 4.5'],
    key: ['M7.5 11a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0z', 'M7 9l6-6M11 5l2 2'],
    warn: ['M8 1.5L14.5 13h-13L8 1.5z', 'M8 6v3M8 11v.5'],
    x: ['M3.5 3.5l9 9M12.5 3.5l-9 9'],
  };

  function svg(viewBox, size, strokeWidth, paths) {
    const el = document.createElementNS(SVG, 'svg');
    const attrs = {
      viewBox, width: size, height: size, fill: 'none', stroke: 'currentColor',
      'stroke-width': strokeWidth, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    };
    for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value);
    for (const d of paths) {
      const path = document.createElementNS(SVG, 'path');
      path.setAttribute('d', d);
      el.append(path);
    }
    return el;
  }

  const icon = (name, size = 14) => svg('0 0 16 16', size, name === 'dots' ? 2 : 1.5, ICONS[name]);

  /** The Weavestream mark: `apps/web/public/brand/logo-mark-*.svg`. */
  const brandMark = (size) =>
    svg('0 0 512 529', size, 72, [
      'M54 177C152 233 207 321 209 415C270 330 264 228 211 120C333 196 407 323 409 473C473 337 474 190 410 56',
    ]);

  /** The colors and the hash of `companyAccent` in `apps/web/src/lib/company-format.ts`. */
  const COMPANY_COLORS = [
    'var(--info)', 'var(--ok)', 'var(--warn)', 'var(--accent)',
    'oklch(0.74 0.17 270)', 'oklch(0.74 0.18 25)',
  ];

  function companyColor(id) {
    let h = 0;
    for (const c of String(id)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    return COMPANY_COLORS[h % COMPANY_COLORS.length];
  }

  /** Initials tile, like `CompanyMark` in the web app. The style is `.ws-company`. */
  function companyMark(id, name) {
    const el = document.createElement('span');
    el.className = 'ws-company';
    el.setAttribute('aria-hidden', 'true');
    el.style.setProperty('--company', companyColor(id));
    el.textContent = String(name || '')
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((word) => Array.from(word)[0])
      .join('')
      .toUpperCase();
    return el;
  }

  globalThis.WsParts = { icon, brandMark, companyMark, companyColor };
})();
