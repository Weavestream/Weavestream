const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/**
 * Decodes a base32 TOTP secret to the bytes that are the HMAC key.
 *
 * It decodes as otplib 12 did (the `thirty-two` package), so every stored
 * secret keeps its key and its codes: case is ignored, decoding stops at the
 * first `=`, and bits left over after the last full byte are dropped.
 * otplib 13's own decoder is strict RFC 4648 and rejects lengths that the
 * vault schema accepts (for example 9 characters), so it is not used.
 *
 * Throws on a character outside the base32 alphabet.
 */
export function decodeTotpSecret(secret: string): Uint8Array {
  const end = secret.indexOf('=');
  const chars = (end === -1 ? secret : secret.slice(0, end)).toUpperCase();
  const bytes = new Uint8Array(Math.floor((chars.length * 5) / 8));
  let buffer = 0;
  let bits = 0;
  let pos = 0;
  for (const char of chars) {
    const value = BASE32_ALPHABET.indexOf(char);
    if (value === -1) throw new Error('TOTP secret is not base32');
    buffer = (buffer << 5) | value;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes[pos++] = (buffer >>> bits) & 0xff;
      buffer &= (1 << bits) - 1;
    }
  }
  return bytes;
}
