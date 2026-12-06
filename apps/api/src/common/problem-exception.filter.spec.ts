import { HttpException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import {
  CURRENT_PASSWORD_INVALID_CODE,
  isCurrentPasswordInvalidProblem,
} from '@weavestream/shared';
import { ProblemExceptionFilter } from './problem-exception.filter.js';

/**
 * The wire contract for the change-password 401 discriminator.
 *
 * `POST /me/change-password` 401s for two unrelated reasons — the supplied
 * current password was wrong (`MeService.changePassword`) or the session is
 * gone (`AuthGuard`, a bare `UnauthorizedException` raised after
 * `silentRefresh` already failed). A client that cannot tell them apart
 * either sends a signed-out technician back to retype a correct password
 * forever, or signs them out over a single typo.
 *
 * The service-level payload is pinned in `me.service.spec.ts`; these cases
 * pin what actually reaches the client, because the distinction only holds
 * if this filter both (a) spreads `code` onto the body as an RFC-7807
 * extension member and (b) leaves the guard's bare 401 without one. Asserted
 * through the shared narrowing helper — the same predicate both clients
 * branch on — rather than by reading `body.code` directly.
 */

function captureBody(
  exception: unknown,
  originalUrl = '/api/v1/me/change-password',
  logger: { error: jest.Mock; warn: jest.Mock } = { error: jest.fn(), warn: jest.fn() },
): Record<string, unknown> {
  let body: Record<string, unknown> | undefined;
  const res = {
    status: jest.fn(),
    setHeader: jest.fn(),
    json: (payload: Record<string, unknown>) => {
      body = payload;
    },
  };
  const req = { originalUrl, method: 'POST', id: 'req-1' };
  const host = {
    switchToHttp: () => ({ getResponse: () => res, getRequest: () => req }),
  } as never;
  new ProblemExceptionFilter(logger as never).catch(exception, host);
  if (!body) throw new Error('filter did not write a body');
  return body;
}

describe('ProblemExceptionFilter — change-password 401 discriminator', () => {
  it('spreads the code onto the body and keeps detail human-readable', () => {
    const body = captureBody(
      new UnauthorizedException({
        message: 'Current password is incorrect',
        code: CURRENT_PASSWORD_INVALID_CODE,
      }),
    );

    expect(body.status).toBe(401);
    expect(body.code).toBe(CURRENT_PASSWORD_INVALID_CODE);
    // `detail` is what pre-existing consumers render; adding the code must
    // not have changed it.
    expect(body.detail).toBe('Current password is incorrect');
    expect(isCurrentPasswordInvalidProblem(body)).toBe(true);
  });

  it('leaves the guard-style bare 401 without a code', () => {
    const body = captureBody(new UnauthorizedException());

    expect(body.status).toBe(401);
    expect(body.code).toBeUndefined();
    // The negative half of the contract: a dead session must NOT read as a
    // rejected password, or a client would keep the user on the form.
    expect(isCurrentPasswordInvalidProblem(body)).toBe(false);
  });
});

describe('ProblemExceptionFilter: a setup token never reaches a log or the body', () => {
  // Obviously fictional token-shaped text; do not "fix" it into a real one.
  const FAKE_TOKEN = 'FAKE-TOKEN-do-not-use-0123456789abcdefghijklmnopq';

  function run(exception: unknown, originalUrl: string) {
    let body: Record<string, unknown> | undefined;
    const res = {
      status: jest.fn(),
      setHeader: jest.fn(),
      json: (payload: Record<string, unknown>) => {
        body = payload;
      },
    };
    const req = { originalUrl, method: 'GET', id: 'req-2' };
    const host = {
      switchToHttp: () => ({ getResponse: () => res, getRequest: () => req }),
    } as never;
    const logger = { error: jest.fn(), warn: jest.fn() };
    new ProblemExceptionFilter(logger as never).catch(exception, host);
    return {
      body: body as Record<string, unknown>,
      logs: JSON.stringify([logger.error.mock.calls, logger.warn.mock.calls]),
    };
  }

  it.each([404, 500])('redacts the path in the %i log line and in `instance`', (status) => {
    const exception = status === 404 ? new NotFoundException() : new Error('boom');
    const { body, logs } = run(exception, `/api/v1/auth/invite/${FAKE_TOKEN}?x=${FAKE_TOKEN}`);
    expect(JSON.stringify(body)).not.toContain(FAKE_TOKEN);
    expect(logs).not.toContain(FAKE_TOKEN);
    expect(body.instance).toBe('/api/v1/auth/invite/[redacted]');
  });

  it("redacts Nest's unmatched-method message in the body and the log", () => {
    const url = `/api/v1/auth/invite/${FAKE_TOKEN}`;
    // A wrong method on the invite route: Nest echoes the whole URL.
    const { body, logs } = run(new NotFoundException(`Cannot POST ${url}`), url);
    expect(JSON.stringify(body)).not.toContain(FAKE_TOKEN);
    expect(logs).not.toContain(FAKE_TOKEN);
    expect(body.detail).toBe('Cannot POST /api/v1/auth/invite/[redacted]');
  });

  it('redacts an array-valued message, a quoted path and string extension members', () => {
    const url = `/api/v1/auth/invite/${FAKE_TOKEN}`;
    const { body, logs } = run(
      new NotFoundException({
        message: [`Cannot POST ${url}`, `see "${url}".`],
        title: `bad ${url}`,
        hint: url,
      }),
      url,
    );
    expect(JSON.stringify(body)).not.toContain(FAKE_TOKEN);
    expect(logs).not.toContain(FAKE_TOKEN);
  });

  it('leaves unrelated messages and paths untouched', () => {
    const { body } = run(
      new NotFoundException('Cannot GET /api/v1/companies/abc'),
      '/api/v1/companies/abc?limit=5',
    );
    expect(body.detail).toBe('Cannot GET /api/v1/companies/abc');
    // The query string is dropped for every path (see the suite below).
    expect(body.instance).toBe('/api/v1/companies/abc');
  });
});

describe('ProblemExceptionFilter — query strings', () => {
  it('keeps the query string (an SSO code and state) out of the body and the log', () => {
    const logger = { error: jest.fn(), warn: jest.fn() };
    const body = captureBody(
      new HttpException('Too Many Requests', 429),
      '/api/v1/auth/sso/callback?code=secret-code&state=secret-state',
      logger,
    );
    expect(body.instance).toBe('/api/v1/auth/sso/callback');
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('secret-');
  });

  it("keeps it out of Nest's unmatched-route 404, which quotes the whole URL", () => {
    const logger = { error: jest.fn(), warn: jest.fn() };
    const url = '/api/v1/auth/sso/callbak?code=secret-code&state=secret-state';
    // What Nest throws for a route nothing matches (RoutesResolver).
    const body = captureBody(new NotFoundException(`Cannot POST ${url}`), url, logger);
    expect(body.detail).toBe('Cannot POST /api/v1/auth/sso/callbak');
    expect(body.instance).toBe('/api/v1/auth/sso/callbak');
    expect(JSON.stringify(body)).not.toContain('secret-');
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('secret-');
  });

  it('keeps it out of string extension members too', () => {
    const url = '/api/v1/x?token=secret-value';
    const body = captureBody(new NotFoundException({ message: 'nope', hint: `see ${url}` }), url);
    expect(body.hint).toBe('see /api/v1/x');
  });
});
