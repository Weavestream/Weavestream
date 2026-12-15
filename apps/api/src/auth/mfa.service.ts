import { Injectable } from '@nestjs/common';
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { generateSecret as generateTotpSecret, generateURI, verify as verifyTotp } from 'otplib';
import QRCode from 'qrcode';
import { decodeTotpSecret } from '../common/totp-secret.js';
import { EnvService } from '../config/env.service.js';
import { RedisService } from '../redis/redis.service.js';

const ALGO = 'aes-256-gcm';
/**
 * How long an accepted TOTP step stays marked as used. A code is accepted
 * for the step it belongs to plus one step either side (`TOTP_WINDOW`,
 * 30 s steps), so it can be presented for at most 90 s; 120 s covers it
 * with margin.
 */
const TOTP_USED_TTL_SEC = 120;
const TOTP_STEP_SEC = 30;
const TOTP_WINDOW = 1;
/** Bytes of a new MFA secret (256 bits; every enrolled secret has this size). */
const TOTP_SECRET_BYTES = 32;

/** Outcome of `MfaService.verify`. A replay is a real code, not a guess. */
export type TotpVerifyResult = 'ok' | 'invalid' | 'replayed';

/** Shown to the user when a valid code is presented a second time. */
export const TOTP_ALREADY_USED_MESSAGE = 'That code was already used. Wait for the next one.';

@Injectable()
export class MfaService {
  constructor(
    private readonly env: EnvService,
    private readonly redis: RedisService,
  ) {}

  generateSecret(): string {
    return generateTotpSecret({ length: TOTP_SECRET_BYTES });
  }

  /**
   * otplib 13 leaves out `period`, `digits` and `algorithm` when they are
   * the defaults (30, 6, SHA1), which every authenticator app assumes.
   */
  otpauthUrl(email: string, secret: string): string {
    return generateURI({ issuer: 'Weavestream', label: email, secret, period: TOTP_STEP_SEC });
  }

  /**
   * The enrolment QR as an SVG `path` in module units — deliberately not a
   * `data:` PNG.
   *
   * The desktop CSP grants `img-src 'self'` and nothing else, so
   * `<img src="data:image/png;base64,...">` is refused by the browser with a
   * console violation and no other symptom. That is exactly how the setup
   * page shipped: an empty QR frame and a working manual-entry fallback
   * nobody looks at. The alternative to widening `img-src` for one image is
   * an inline `<svg><path d="..."/></svg>`, which is not an image fetch and so
   * is governed by no directive at all.
   *
   * The honest cost: this path runs ~6 KB against the ~3.7 KB base64 PNG it
   * replaces, on a route each account hits once. In exchange the CSP keeps a
   * directive it would otherwise have spent app-wide, and the symbol is
   * resolution-independent instead of a fixed 256 px raster.
   *
   * `size` counts modules *including* the quiet-zone margin, so the caller
   * renders it straight into `viewBox="0 0 size size"`. Error correction and
   * margin match the PNG this replaces, so the symbol itself is unchanged.
   */
  qrMatrix(otpauthUrl: string): { size: number; path: string } {
    const margin = 1;
    const { modules } = QRCode.create(otpauthUrl, { errorCorrectionLevel: 'M' });
    const { size, data } = modules;

    // One filled subpath per horizontal run of dark modules. Runs never
    // overlap, so the default nonzero fill rule needs no thought, and the
    // integer coordinates keep every module edge on a device pixel.
    let path = '';
    for (let row = 0; row < size; row++) {
      let col = 0;
      while (col < size) {
        if (!data[row * size + col]) {
          col++;
          continue;
        }
        const start = col;
        while (col < size && data[row * size + col]) col++;
        const run = col - start;
        path += `M${start + margin} ${row + margin}h${run}v1h-${run}z`;
      }
    }

    return { size: size + margin * 2, path };
  }

  /**
   * Check a TOTP code and consume its time step: a code is usable ONCE.
   *
   * The matched step (otplib's `verify` returns its offset as `delta`) is
   * recorded with `SET NX`, which is atomic, so
   * of two simultaneous uses exactly one wins. The step is recorded only
   * after the code matched, so wrong guesses consume nothing. The key is
   * per user and includes a short HMAC fingerprint of the secret, so a
   * freshly enrolled secret is not blocked by a step the previous secret
   * used, and the key holds nothing reversible to the secret.
   *
   * The current step is checked first, then the window. Two adjacent steps
   * can give the same code; the fresh one must win, or a used previous step
   * would turn a fresh code into a replay. (otplib 13 checks the window
   * oldest first, so the current step gets its own call.)
   *
   * The clock is read ONCE. The matching window and the step number both
   * come from that one reading (passed as `epoch` to otplib's `verify`), so
   * a step boundary between two reads can never record a different step
   * than the one that matched.
   *
   * Returns `'ok'`, `'invalid'` (no match: nothing is consumed) or
   * `'replayed'` (a match whose step was already used). Callers decide how
   * to treat a replay; it must never be counted as a guess. A Redis failure
   * THROWS: a code that cannot be marked as used must not be accepted.
   * Backup codes are separate (`MfaBackupCodeService`) and unchanged.
   */
  async verify(userId: string, token: string, plaintextSecret: string): Promise<TotpVerifyResult> {
    const epoch = Math.floor(Date.now() / 1000);
    let step: number;
    try {
      const options = {
        secret: decodeTotpSecret(plaintextSecret),
        token,
        epoch,
        period: TOTP_STEP_SEC,
      };
      let result = await verifyTotp(options);
      if (!result.valid) {
        result = await verifyTotp({ ...options, epochTolerance: TOTP_WINDOW * TOTP_STEP_SEC });
      }
      if (!result.valid) return 'invalid';
      step = Math.floor(epoch / TOTP_STEP_SEC) + result.delta;
    } catch {
      // otplib throws on a token that is not `digits` digits long; that is
      // a wrong code, the same as a mismatch.
      return 'invalid';
    }
    const fingerprint = createHmac('sha256', Buffer.from(this.env.values.MFA_ENCRYPTION_KEY, 'base64'))
      .update(`totp-replay-fingerprint:${plaintextSecret}`)
      .digest('hex')
      .slice(0, 16);
    const claimed = await this.redis.client.set(
      `mfa:totp:used:${userId}:${fingerprint}:${step}`,
      '1',
      'EX',
      TOTP_USED_TTL_SEC,
      'NX',
    );
    return claimed === 'OK' ? 'ok' : 'replayed';
  }

  encryptSecret(secret: string): string {
    const key = Buffer.from(this.env.values.MFA_ENCRYPTION_KEY, 'base64');
    const iv = randomBytes(12);
    const cipher = createCipheriv(ALGO, key, iv);
    const enc = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([iv, tag, enc]).toString('base64');
  }

  decryptSecret(payload: string): string {
    const key = Buffer.from(this.env.values.MFA_ENCRYPTION_KEY, 'base64');
    const buf = Buffer.from(payload, 'base64');
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const enc = buf.subarray(28);
    const decipher = createDecipheriv(ALGO, key, iv);
    decipher.setAuthTag(tag);
    const dec = Buffer.concat([decipher.update(enc), decipher.final()]);
    return dec.toString('utf8');
  }
}
