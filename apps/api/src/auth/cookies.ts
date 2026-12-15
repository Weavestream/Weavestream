import type { CookieOptions, Response } from 'express';
import { encodeUiCookie, type UiTheme, type UiAccent } from '@weavestream/shared';
import type { EnvService } from '../config/env.service.js';

export interface CookieNames {
  session: string;
  access: string;
  csrf: string;
  ui: string;
}

export function cookieNames(env: EnvService): CookieNames {
  return {
    session: env.values.SESSION_COOKIE_NAME,
    access: `${env.values.SESSION_COOKIE_NAME}_access`,
    csrf: 'ws_csrf',
    // Phase 9b.1: UI preferences. NOT security-relevant; read by the
    // Next.js root layout before React hydrates so we can paint the
    // right theme + accent on the very first byte.
    ui: 'ws_ui',
  };
}

/**
 * Whether auth/CSRF/UI cookies carry the `Secure` attribute. Derived from
 * the canonical public `APP_URL` scheme — NOT `NODE_ENV` — so a public HTTPS
 * deployment fails closed even if `NODE_ENV` is left at its default or
 * misconfigured (WS-008). Local dev on `http://localhost` stays usable over
 * plain HTTP because its `APP_URL` is HTTP. Mirrors how `apps/web/src/proxy.ts`
 * already derives the `ws_last_company` cookie's `secure` from the request
 * scheme rather than the environment name.
 */
export function cookiesSecure(env: EnvService): boolean {
  try {
    return new URL(env.values.APP_URL).protocol === 'https:';
  } catch {
    // APP_URL is URL-validated by the env schema, so this is unreachable in
    // practice. Be defensive anyway and fail closed (Secure on) rather than
    // silently dropping the flag on an unparseable value.
    return true;
  }
}

export function secureCookieOptions(env: EnvService): CookieOptions {
  return {
    httpOnly: true,
    secure: cookiesSecure(env),
    // `lax` is the modern recommendation: cross-site POSTs still don't
    // carry the cookie (preserving CSRF protection), but same-site XHR
    // and top-level navigations do. `strict` breaks Safari on
    // `http://localhost` — WebKit silently drops Strict cookies served
    // over non-TLS, which would make login impossible in local dev.
    sameSite: 'lax',
    signed: true,
    path: '/',
  };
}

export function setSessionCookie(
  res: Response,
  env: EnvService,
  refreshToken: string,
): void {
  res.cookie(cookieNames(env).session, refreshToken, {
    ...secureCookieOptions(env),
    maxAge: env.values.SESSION_MAX_AGE_DAYS * 24 * 60 * 60 * 1000,
  });
}

export function setAccessCookie(res: Response, env: EnvService, jwt: string): void {
  res.cookie(cookieNames(env).access, jwt, {
    ...secureCookieOptions(env),
    maxAge: env.values.ACCESS_TOKEN_TTL_MIN * 60 * 1000,
  });
}

export function setCsrfCookie(res: Response, env: EnvService, token: string): void {
  // CSRF cookie must be readable by JS (double-submit pattern). Signed is fine
  // because cookie-parser signs with the same key we verify with; httpOnly=false.
  // See `secureCookieOptions` for why sameSite is 'lax' rather than 'strict'.
  res.cookie(cookieNames(env).csrf, token, {
    httpOnly: false,
    secure: cookiesSecure(env),
    sameSite: 'lax',
    signed: false,
    path: '/',
  });
}

export function clearAuthCookies(res: Response, env: EnvService): void {
  const names = cookieNames(env);
  const opts = secureCookieOptions(env);
  res.clearCookie(names.session, opts);
  res.clearCookie(names.access, opts);
  res.clearCookie(names.csrf, { ...opts, httpOnly: false, signed: false });
  // Clear the UI cookie on logout so a shared workstation doesn't
  // carry the previous user's accent into the next login screen.
  res.clearCookie(names.ui, {
    httpOnly: false,
    secure: cookiesSecure(env),
    sameSite: 'lax',
    signed: false,
    path: '/',
  });
}

export function setUiCookie(
  res: Response,
  env: EnvService,
  theme: UiTheme,
  accent: UiAccent,
): void {
  // Wire format (`t=<theme>;a=<accent>`) lives in `@weavestream/shared`
  // so this writer, the accent-preserving reader in `ui.controller.ts`,
  // the web app's SSR paint, and the mobile shell all agree on it.
  res.cookie(cookieNames(env).ui, encodeUiCookie({ uiTheme: theme, uiAccent: accent }), {
    // Readable from the server *and* from the client so a same-page
    // accent preview can update the cookie without a round-trip.
    httpOnly: false,
    secure: cookiesSecure(env),
    sameSite: 'lax',
    signed: false,
    path: '/',
    // One year. The cookie is cosmetic; even if it survives too long
    // the worst case is a stale theme on a freshly-cleared session.
    maxAge: 365 * 24 * 60 * 60 * 1000,
  });
}

/**
 * Single sign-on flow cookie: one signed, httpOnly, SameSite=Lax cookie that
 * carries `state`, `nonce` and the PKCE verifier from `GET /auth/sso/login`
 * to the callback. `SsoService` encrypts the value before it gets here. Lax (not Strict) is required: the identity provider
 * returns the browser by a cross-site top-level GET, which Lax sends and
 * Strict would drop. It lives ten minutes and is cleared on the callback.
 */
export const SSO_FLOW_MAX_AGE_MS = 10 * 60 * 1000;

/**
 * `__Host-` prefix when the cookie is Secure: the browser then refuses it
 * unless it is Secure, Path=/ and has no Domain, so a sibling subdomain cannot
 * plant or overwrite it. Browsers drop `__Host-` cookies over plain http, so
 * the plain name is used only when `APP_URL` is http (local development).
 */
export function ssoFlowCookieName(env: EnvService): string {
  return cookiesSecure(env) ? '__Host-ws_sso_flow' : 'ws_sso_flow';
}

export function setSsoFlowCookie(res: Response, env: EnvService, value: string): void {
  res.cookie(ssoFlowCookieName(env), value, {
    ...secureCookieOptions(env),
    maxAge: SSO_FLOW_MAX_AGE_MS,
  });
}

export function clearSsoFlowCookie(res: Response, env: EnvService): void {
  res.clearCookie(ssoFlowCookieName(env), secureCookieOptions(env));
}
