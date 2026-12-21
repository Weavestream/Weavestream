import { randomBytes } from 'node:crypto';
import { detachedLabel } from './rack-label.js';

describe('detachedLabel', () => {
  it('retains a safe custom label or a trimmed name within the UTF-8 byte budget', () => {
    expect(detachedLabel(' On shelf ', 'Network device')).toBe('On shelf');
    expect(detachedLabel(null, '  Network device  ')).toBe('Network device');
    expect(detachedLabel(null, 'é'.repeat(256))).toBe('é'.repeat(256));
  });

  it('uses a neutral label for absent, oversized, redacted and sensitive values', () => {
    for (const name of ['', 'é'.repeat(257), '[REDACTED]', '[withheld]', 'Bearer ' + randomBytes(12).toString('hex')]) {
      expect(detachedLabel(null, name)).toBe('Unlinked equipment');
    }
  });

  it('detects a sensitive value assembled by joining the retained label and notes', () => {
    expect(detachedLabel(null, 'Bearer', randomBytes(12).toString('hex'))).toBe('Unlinked equipment');
  });
});
