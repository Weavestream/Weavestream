import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { Logger } from 'nestjs-pino';
import { redactSetupTokenPath, redactSetupTokenText } from './redact-setup-token.js';

/**
 * RFC 7807 Problem Details body.
 *
 * `detail` is always a short human-readable string so simple consumers
 * (`problem?.detail ?? problem?.title ?? 'fallback'`) keep working.
 * Structured payloads thrown by services (e.g. `{ error:
 * 'ValidationError', issues: [...] }`) are spread onto the response as
 * RFC 7807 extension members so callers that care about details can
 * branch on them — see asset-form.tsx / layout-builder.tsx
 * `handleApiError`.
 */
export interface ProblemDetail {
  type: string;
  title: string;
  status: number;
  detail?: string;
  instance?: string;
  // Extension members (RFC 7807 §3.2): `error`, `issues`, `slug`,
  // `affectedAssetCount`, `conflictingAssetId`, etc.
  [extension: string]: unknown;
}

const STATUS_TITLES: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  409: 'Conflict',
  422: 'Unprocessable Entity',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
};

/** String members (`title`, `hint`, ...) of the extension payload, redacted. */
function redactExtensions(ext: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(ext)) {
    out[k] = typeof v === 'string' ? redactSetupTokenText(v) : v;
  }
  return out;
}

@Catch()
export class ProblemExceptionFilter implements ExceptionFilter {
  constructor(private readonly logger: Logger) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<Request>();
    // Never log or echo a setup token that travelled in the path.
    const safePath = redactSetupTokenPath(req.originalUrl);

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let detail: string | undefined;
    let extensions: Record<string, unknown> = {};

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const payload = exception.getResponse();
      if (typeof payload === 'string') {
        detail = payload;
      } else if (payload && typeof payload === 'object') {
        // Strip Nest's internal `statusCode` (it's duplicated in
        // `status` on the Problem body) and pull `message` out as the
        // human-readable `detail` string.
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const { statusCode: _drop, message, ...rest } = payload as Record<string, unknown>;
        if (typeof message === 'string') {
          detail = message;
        } else if (Array.isArray(message)) {
          detail = message.filter((m) => typeof m === 'string').join('; ');
        } else if (typeof rest['error'] === 'string') {
          // Structured payload with no `message` (e.g.
          // `{ error: 'ValidationError', issues: [...] }`). Surface a
          // stable short code as the detail so simple consumers still
          // have something to display.
          detail = String(rest['error']);
        }
        extensions = rest;
      }
    }

    // Nest's own 404 for an unmatched route reads "Cannot GET <path>", and a
    // service may quote a path in a message: run every free-text member
    // through the same redaction as `instance`, so a setup token in a path
    // cannot come back in the body or the log.
    detail = redactSetupTokenText(detail);
    extensions = redactExtensions(extensions);

    // For client-sensitive statuses, avoid leaking server internals.
    if (status === 500) {
      detail = undefined;
      extensions = {};
      this.logger.error(
        { err: exception, path: safePath, method: req.method, requestId: req.id },
        'Unhandled exception',
      );
    } else if (status >= 400) {
      this.logger.warn(
        {
          status,
          path: safePath,
          method: req.method,
          requestId: req.id,
          detail,
          extensions,
        },
        'Handled exception',
      );
    }

    const body: ProblemDetail = {
      type: `https://weavestream.app/problems/${status}`,
      title: STATUS_TITLES[status] ?? 'Error',
      status,
      ...(detail ? { detail } : {}),
      instance: safePath,
      ...extensions,
    };

    res.status(status);
    res.setHeader('Content-Type', 'application/problem+json');
    res.json(body);
  }
}
