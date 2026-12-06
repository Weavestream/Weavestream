import type { IncomingMessage, ServerResponse } from 'node:http';
import { httpSerializers } from './http-log-serializers.js';

describe('httpSerializers', () => {
  // Obviously fictional token-shaped text; do not "fix" it into a real one.
  const FAKE_TOKEN = 'FAKE-TOKEN-do-not-use-0123456789abcdefghijklmnopq';

  it('logs method, id and path only, never the query string', () => {
    const req = { id: 'r1', method: 'GET', url: '/api/v1/health?x=secret' } as unknown as IncomingMessage;
    expect(httpSerializers.req(req)).toEqual({ id: 'r1', method: 'GET', url: '/api/v1/health' });
  });

  it('keeps a setup token out of the access-log URL', () => {
    const req = {
      id: 'r2',
      method: 'GET',
      url: `/api/v1/auth/invite/${FAKE_TOKEN}?x=${FAKE_TOKEN}`,
    } as unknown as IncomingMessage;
    expect(httpSerializers.req(req)).toEqual({
      id: 'r2',
      method: 'GET',
      url: '/api/v1/auth/invite/[redacted]',
    });
  });

  it('logs only the status code of a response', () => {
    expect(httpSerializers.res({ statusCode: 404 } as ServerResponse)).toEqual({ statusCode: 404 });
  });
});
