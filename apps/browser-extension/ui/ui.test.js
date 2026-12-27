import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8');

test('the color tokens are the ones of the web app', async () => {
  // Run: cp packages/shared/styles/color-tokens.css apps/browser-extension/ui/
  assert.equal(
    await read('./color-tokens.css'),
    await read('../../../packages/shared/styles/color-tokens.css'),
  );
});

test('a company has the same color as in the web app', async () => {
  await import('./parts.js');
  const source = await read('../../web/src/lib/company-format.ts');
  const list = source.match(/accentColors = \[([^\]]+)\]/)[1];
  const colors = Array.from(list.matchAll(/'([^']+)'/g), (m) => m[1]);
  // The ids 'a', 'b', ... hash to their character codes.
  for (let code = 97; code < 97 + colors.length; code++) {
    const id = String.fromCharCode(code);
    assert.equal(globalThis.WsParts.companyColor(id), colors[code % colors.length]);
  }
  assert.match(source, /h \* 31 \+ id\.charCodeAt\(i\)\) >>> 0/);
});

test('the controls in a page have nothing that makes Chrome report them as hidden', async () => {
  const source = await read('../content.js');
  const styles = source.match(/const STYLES = `([^`]+)`/)[1];
  assert.doesNotMatch(styles, /(^|[\s;{])(opacity|filter|backdrop-filter|transform|animation|transition|clip-path|mask|mix-blend-mode)\s*:/);
  assert.match(source, /attachShadow\(\{ mode: 'closed' \}\)/);
  assert.match(source, /trackVisibility: true/);
});

test('the settings page does not try to give back access to a server', async () => {
  // Chrome always refuses this while the content script runs on every site, and
  // the error then hides that the connection was changed or removed.
  const { content_scripts } = JSON.parse(await read('../manifest.json'));
  assert.ok(content_scripts[0].matches.includes('https://*/*'));
  assert.doesNotMatch(await read('../options/options.js'), /permissions\.remove/);
});
