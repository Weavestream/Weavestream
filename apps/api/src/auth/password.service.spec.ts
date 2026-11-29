import { PasswordService } from './password.service.js';

function makeService() {
  // Small (but argon2-valid) params so tests stay fast; production values come from env.
  const env = {
    values: { ARGON2_MEMORY_KB: 16384, ARGON2_ITERATIONS: 2, ARGON2_PARALLELISM: 1 },
  };
  return new PasswordService(env as never);
}

describe('PasswordService.hash / verify', () => {
  // Made by argon2@0.45.1, which wrote the PHC parameters as m,p,t (fixed in
  // 0.45.2). Hashes stored before that upgrade must keep verifying.
  const LEGACY_ORDER_HASH =
    '$argon2id$v=19$m=16384,p=1,t=2$NxiklL7oBxGwjaoXjPfITg$/WNONDpmV/w06j/bNABNC/Q8JxKF5WKCwHy9uXk1bBY';

  it('writes argon2id with the PHC parameter order m,t,p', async () => {
    const hash = await makeService().hash('order-check');

    expect(hash).toMatch(/^\$argon2id\$v=19\$m=16384,t=2,p=1\$/);
  });

  it('round-trips a new hash and rejects a wrong password', async () => {
    const svc = makeService();
    const hash = await svc.hash('round-trip');

    await expect(svc.verify(hash, 'round-trip')).resolves.toBe(true);
    await expect(svc.verify(hash, 'round-trip!')).resolves.toBe(false);
  });

  it('still verifies a hash stored with the legacy m,p,t parameter order', async () => {
    const svc = makeService();

    await expect(svc.verify(LEGACY_ORDER_HASH, 'legacy-order-fixture')).resolves.toBe(true);
    await expect(svc.verify(LEGACY_ORDER_HASH, 'wrong-guess')).resolves.toBe(false);
  });
});

describe('PasswordService.dummyHash (WS-025)', () => {
  it('memoizes: repeated calls return the same promise and hash only once', async () => {
    const svc = makeService();
    const hashSpy = jest.spyOn(svc, 'hash');

    const first = svc.dummyHash();
    const second = svc.dummyHash();

    expect(second).toBe(first);
    await first;
    expect(hashSpy).toHaveBeenCalledTimes(1);
  });

  it('produces a hash that verifies only against its own random input (never a guess)', async () => {
    const svc = makeService();
    const dummy = await svc.dummyHash();

    await expect(svc.verify(dummy, 'any-attacker-guess')).resolves.toBe(false);
  });

  it('does not memoize a rejection: a failed computation is retried on the next call', async () => {
    const svc = makeService();
    const hashSpy = jest
      .spyOn(svc, 'hash')
      .mockRejectedValueOnce(new Error('argon2 unavailable'));

    await expect(svc.dummyHash()).rejects.toThrow('argon2 unavailable');

    // The rejected promise was reset; the next call re-runs hash and succeeds.
    const dummy = await svc.dummyHash();
    expect(dummy).toMatch(/^\$argon2id\$/);
    expect(hashSpy).toHaveBeenCalledTimes(2);
  });

  it('onModuleInit awaits the warmup so boot fails if hashing fails', async () => {
    const svc = makeService();
    jest.spyOn(svc, 'hash').mockRejectedValue(new Error('argon2 unavailable'));

    await expect(svc.onModuleInit()).rejects.toThrow('argon2 unavailable');
  });
});
