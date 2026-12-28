import assert from 'node:assert/strict';
import { test } from 'node:test';
import { captureDecision } from './capture.js';

const entry = { id: 'e1', name: 'Portal', url: 'https://portal.test' };

test('an empty list offers to save', () => {
  assert.deepEqual(captureDecision({ matches: [], kinds: [], truncated: false, typedPassword: 'x' }), {
    action: 'save',
  });
});

test('an incomplete list is not "no entry"', () => {
  assert.deepEqual(
    captureDecision({ matches: [], kinds: [], truncated: true, typedPassword: 'x' }),
    { action: 'skip', reason: 'incomplete' },
  );
});

test('a unique exact match offers to update when the password differs', () => {
  const res = captureDecision({
    matches: [entry],
    kinds: ['exact'],
    truncated: false,
    storedPassword: 'old',
    typedPassword: 'new',
  });
  assert.equal(res.action, 'update');
  assert.equal(res.entry, entry);
});

test('a unique exact match stays quiet when the password is unchanged', () => {
  assert.deepEqual(
    captureDecision({
      matches: [entry],
      kinds: ['exact'],
      truncated: false,
      storedPassword: 'same',
      typedPassword: 'same',
    }),
    { action: 'skip', reason: 'unchanged' },
  );
});

test('a unique exact match without a comparison still offers to update', () => {
  const res = captureDecision({
    matches: [entry],
    kinds: ['exact'],
    truncated: false,
    typedPassword: 'new',
  });
  assert.equal(res.action, 'update');
});

test('several matches, or a subdomain match, stay quiet', () => {
  assert.deepEqual(
    captureDecision({
      matches: [entry, { ...entry, id: 'e2' }],
      kinds: ['exact', 'exact'],
      truncated: false,
      typedPassword: 'x',
    }),
    { action: 'skip', reason: 'ambiguous' },
  );
  assert.deepEqual(
    captureDecision({
      matches: [entry],
      kinds: ['subdomain'],
      truncated: false,
      typedPassword: 'x',
    }),
    { action: 'skip', reason: 'ambiguous' },
  );
});