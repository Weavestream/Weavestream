import { decodeTotpSecret } from './totp-secret.js';

const text = (secret: string) => Buffer.from(decodeTotpSecret(secret)).toString('latin1');

describe('decodeTotpSecret', () => {
  it.each([
    ['', ''],
    ['MY======', 'f'],
    ['MZXQ====', 'fo'],
    ['MZXW6===', 'foo'],
    ['MZXW6YQ=', 'foob'],
    ['MZXW6YTB', 'fooba'],
    ['MZXW6YTBOI======', 'foobar'],
  ])('decodes the RFC 4648 test vector %j', (secret, expected) => {
    expect(text(secret)).toBe(expected);
  });

  it('needs no padding and ignores case', () => {
    expect(text('MZXW6YTBOI')).toBe('foobar');
    expect(text('mzxw6ytboi')).toBe('foobar');
  });

  // The rules below are how otplib 12 (`thirty-two`) decoded, so stored
  // secrets keep the key they had.
  it('stops at the first `=`', () => {
    expect(text('MZXW6===YTBOI')).toBe('foo');
  });

  it('drops bits that do not fill a byte', () => {
    // 11 characters are 55 bits: 6 bytes, and the last 7 bits are dropped.
    expect(text('MZXW6YTBOIZ')).toBe('foobar');
  });

  it.each(['MZXW1', 'MZXW0', 'MZXW8', 'MZX W6'])('rejects %j (not base32)', (secret) => {
    expect(() => decodeTotpSecret(secret)).toThrow('TOTP secret is not base32');
  });
});
