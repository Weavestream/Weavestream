// SPDX-License-Identifier: AGPL-3.0-or-later
/** ESLint 9 flat config. Plain JavaScript with no build step, so no parser setup. */
const names = [
  'crypto', 'document', 'location', 'navigator', 'Request', 'Response', 'URL', 'setTimeout',
];

export default [
  { ignores: ['.wrangler/'] },
  {
    files: ['**/*.js'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: Object.fromEntries(names.map((name) => [name, 'readonly'])),
    },
    rules: {
      'no-undef': 'error',
      'no-unused-vars': 'error',
      'no-eval': 'error',
      'no-implied-eval': 'error',
      'no-new-func': 'error',
      eqeqeq: 'error',
    },
  },
];
