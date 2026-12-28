// SPDX-License-Identifier: AGPL-3.0-or-later
/** ESLint 9 flat config. Plain JavaScript with no build step, so no parser setup. */
const globals = (names) => Object.fromEntries(names.map((n) => [n, 'readonly']));

const shared = globals([
  'chrome', 'crypto', 'indexedDB', 'btoa', 'atob', 'TextEncoder', 'TextDecoder', 'fetch', 'URL', 'AbortSignal', 'setTimeout', 'clearTimeout', 'console',
]);
const dom = globals([
  'document', 'window', 'navigator', 'Node', 'Event', 'KeyboardEvent', 'HTMLInputElement', 'HTMLFormElement',
  'sessionStorage', 'location',
  'IntersectionObserver', 'MutationObserver', 'requestAnimationFrame', 'Response', 'CSSStyleSheet',
]);

export default [
  {
    files: ['**/*.js'],
    languageOptions: { ecmaVersion: 2023, sourceType: 'module', globals: { ...shared, ...dom } },
    rules: {
      'no-undef': 'error',
      'no-unused-vars': 'error',
      'no-eval': 'error',
      'no-implied-eval': 'error',
      'no-new-func': 'error',
      eqeqeq: 'error',
    },
  },
  { files: ['content.js', 'ui/parts.js'], languageOptions: { sourceType: 'script' } },
];
