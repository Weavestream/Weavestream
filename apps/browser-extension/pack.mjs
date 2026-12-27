// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Builds the ZIP file for the Chrome Web Store: `pnpm run zip`. Only files that
 * Git knows, in the list below, go in: a backup or a test file never does.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PARTS = [
  'manifest.json', 'background.js', 'content.js', 'fonts', 'icons', 'lib', 'options', 'popup', 'ui',
];

const root = import.meta.dirname;
const { version } = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
const target = join(root, 'dist', `weavestream-autofill-${version}.zip`);
const temp = mkdtempSync(join(tmpdir(), 'weavestream-autofill-'));

try {
  const files = execFileSync('git', ['ls-files', '--', ...PARTS], { cwd: root, encoding: 'utf8' })
    .split('\n')
    .filter((file) => file && !file.endsWith('.test.js'));
  for (const file of files) cpSync(join(root, file), join(temp, 'files', file));
  // The AGPL requires a copy of the license with the program.
  cpSync(join(root, '../../LICENSE'), join(temp, 'files', 'LICENSE'));
  // `-y` keeps a symbolic link as a link, so that no file from outside gets in.
  execFileSync('zip', ['-q', '-r', '-X', '-y', join(temp, 'new.zip'), '.'], { cwd: join(temp, 'files') });
  cpSync(join(temp, 'new.zip'), target);
  console.log(target);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
