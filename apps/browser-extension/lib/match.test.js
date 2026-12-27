import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isPrivateHost, matchUrl, searchTextForPage } from './match.js';

const ON = { subdomains: true };

test('matches the same site, with or without www', () => {
  assert.equal(matchUrl('https://example.com/login', 'https://example.com/a?b=c'), 'exact');
  assert.equal(matchUrl('https://www.example.com', 'https://example.com'), 'exact');
  assert.equal(matchUrl('example.com', 'https://example.com'), 'exact');
});

test('never matches a different port', () => {
  assert.equal(matchUrl('https://192.168.1.1:8443', 'https://192.168.1.1/'), null);
  assert.equal(matchUrl('https://example.com', 'https://example.com:8443'), null);
  assert.equal(matchUrl('https://example.com:443', 'https://example.com'), 'exact');
});

test('allows an upgrade to https and refuses a downgrade', () => {
  assert.equal(matchUrl('http://example.com', 'https://example.com'), 'exact');
  assert.equal(matchUrl('https://example.com', 'http://example.com'), null);
  assert.equal(matchUrl('example.com', 'http://example.com'), null);
  assert.equal(matchUrl('https://localhost', 'http://localhost'), null);
});

test('matches subdomains only when asked, and only downward', () => {
  assert.equal(matchUrl('https://example.com', 'https://login.example.com'), null);
  assert.equal(matchUrl('https://example.com', 'https://login.example.com', ON), 'subdomain');
  assert.equal(matchUrl('https://app.example.com', 'https://example.com', ON), null);
  assert.equal(matchUrl('https://www.example.com', 'https://evil.example.com', ON), null);
});

test('refuses lookalike hosts, shared suffixes, and unusable values', () => {
  for (const [saved, page] of [
    ['https://example.com', 'https://example.com.evil.test'],
    ['https://example.com', 'https://notexample.com'],
    ['https://example.com', 'https://example.com@evil.test'],
    ['https://github.io', 'https://evil.github.io'],
    ['https://github.io.', 'https://evil.github.io.'],
    ['https://co.uk', 'https://evil.co.uk'],
    ['https://www.com', 'https://evil.com'],
    ['https://com', 'https://evil.com'],
    ['javascript:alert(1)', 'https://example.com'],
    ['', 'https://example.com'],
    [null, 'https://example.com'],
    ['https://example.com', 'about:blank'],
  ]) {
    assert.equal(matchUrl(saved, page, ON), null, `${saved} -> ${page}`);
  }
});

test('knows the addresses that different networks reuse', () => {
  for (const url of [
    'http://10.0.0.1', 'http://172.16.0.1', 'http://192.168.1.1', 'http://127.0.0.1',
    'http://169.254.1.1', 'http://100.64.0.1', 'http://nas', 'http://nas.local',
    'http://nas.local.', 'http://localhost.',
    'http://[::1]', 'http://[fd00::1]', 'http://[fe80::1]', 'http://[::ffff:192.168.1.1]',
  ]) {
    assert.equal(isPrivateHost(new URL(url)), true, url);
  }
  for (const url of ['https://example.com', 'https://8.8.8.8', 'https://172.32.0.1', 'https://[2606:4700::1]']) {
    assert.equal(isPrivateHost(new URL(url)), false, url);
  }
});

test('the server search text is part of every URL that can match', () => {
  assert.equal(searchTextForPage('https://www.example.com/x'), 'example.com');
  assert.equal(searchTextForPage('https://a.b.example.com'), 'a.b.example.com');
  assert.equal(searchTextForPage('https://a.b.example.com', ON), 'example.com');
  assert.equal(searchTextForPage('http://192.168.1.1:8080', ON), '192.168.1.1');
  assert.equal(searchTextForPage('https://münchen.example'), '.example');
  assert.equal(searchTextForPage('https://пример.рф'), '.');
  assert.equal(searchTextForPage('https://[2606:4700::1]'), '[');
});
