import type { IncomingMessage, ServerResponse } from 'node:http';
import { redactSetupTokenPath } from './redact-setup-token.js';
import { pathOnly } from './redact-url.js';

/** Compact access logs: avoid logging full req/res headers on every line. */
export const httpSerializers = {
  req: (req: IncomingMessage) => {
    const id = (req as IncomingMessage & { id?: string }).id;
    // Never the query string: /oauth/callback carries the code and state in it.
    // And never a setup token: /auth/invite/:token carries it in the path.
    return { id, method: req.method, url: redactSetupTokenPath(pathOnly(req.url)) };
  },
  res: (res: ServerResponse) => ({ statusCode: res.statusCode }),
};
