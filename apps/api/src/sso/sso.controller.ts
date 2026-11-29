import {
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Header,
  Logger,
  NotFoundException,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { nextQuery, stripTrailingSlashes, type SsoConfig, type SsoErrorCode } from '@weavestream/shared';
import { Public } from '../common/public.decorator.js';
import { AuthedOnly } from '../rbac/require-permission.decorator.js';
import { CurrentUser, type AuthedUser } from '../common/current-user.decorator.js';
import { InteractiveOnly } from '../auth/interactive-only.decorator.js';
import { RequireStepUp } from '../auth/step-up/require-step-up.decorator.js';
import { EnvService } from '../config/env.service.js';
import { CsrfService } from '../auth/csrf.service.js';
import {
  clearSsoFlowCookie,
  cookieNames,
  setAccessCookie,
  setCsrfCookie,
  setSessionCookie,
  setSsoFlowCookie,
  setUiCookie,
  ssoFlowCookieName,
} from '../auth/cookies.js';
import { requestMetaOf } from '../common/request-meta.js';
import { SsoService, STEP_UP_RETURN_PATHS } from './sso.service.js';

/**
 * Per-IP limit for the public sign-in routes. Not the password-login
 * limiter: these GETs carry no email, so that one collapses to a single
 * 5-per-minute bucket per IP, which a whole office behind one egress
 * address exhausts on a Monday morning. Nothing here is guessable (the
 * callback needs a signed flow cookie and its state), so the cap only
 * bounds load.
 */
export const SSO_PUBLIC_THROTTLE = { limit: 60, ttl: 60_000 };

/**
 * Single sign-on (OIDC) endpoints. After the callback the browser is only
 * ever sent to `APP_URL` + a fixed path (`/`, `/m` after a mobile step-up,
 * the MFA pages, `/me`), `/login?sso_error=<code>` with a code from a fixed
 * set, or the one `next` path `safeNextPath` allows (the MCP consent page).
 * No other redirect target is ever taken from the request.
 */
@Controller({ path: 'auth/sso', version: '1' })
export class SsoController {
  private readonly logger = new Logger(SsoController.name);

  constructor(
    private readonly sso: SsoService,
    private readonly env: EnvService,
    private readonly csrf: CsrfService,
  ) {}

  /** Public and secret-free: lets the login page decide what to render. */
  @Public()
  @Get('config')
  @Header('Cache-Control', 'no-store')
  async config(): Promise<SsoConfig> {
    return this.sso.config();
  }

  /** Start sign-in: set the flow cookie and send the browser to the IdP. */
  @Public()
  @Throttle({ global: SSO_PUBLIC_THROTTLE })
  @Get('login')
  @Header('Cache-Control', 'no-store')
  async login(@Query('next') next: unknown, @Res() res: Response): Promise<void> {
    if (!(await this.sso.isEnabled())) return this.redirectError(res, 'failed');
    try {
      // `next` is validated by the service (safeNextPath) and dropped if unsafe.
      const { url, flowCookie } = await this.sso.begin(undefined, next);
      setSsoFlowCookie(res, this.env, flowCookie);
      res.redirect(302, url);
    } catch (err) {
      // Discovery failed (IdP down or misconfigured). Name only: no body.
      this.logger.warn(`SSO login could not start (${err instanceof Error ? err.name : 'unknown'})`);
      this.redirectError(res, 'failed');
    }
  }

  /**
   * Re-authenticate an SSO session at the IdP to open the step-up window.
   * Authenticated, interactive sessions only; the user and session bound into
   * the flow come from the server-side principal, not from the request.
   */
  @AuthedOnly()
  @InteractiveOnly()
  @Throttle({ global: { limit: 10, ttl: 60_000 } })
  @Get('step-up')
  @Header('Cache-Control', 'no-store')
  async stepUp(
    @CurrentUser() user: AuthedUser,
    @Query('return') returnTo: unknown,
    @Res() res: Response,
  ): Promise<void> {
    if (user.authMethod !== 'sso') {
      throw new ForbiddenException('This session was not started with single sign-on');
    }
    if (!(await this.sso.isEnabled())) return this.redirectError(res, 'failed');
    if (!(await this.sso.ssoStepUpAllowed(user.id))) {
      throw new ForbiddenException('Confirm with your authentication code instead');
    }
    try {
      const { url, flowCookie } = await this.sso.begin(
        { userId: user.id, sessionId: user.sessionId },
        // A fixed choice, never a path from the request.
        returnTo === 'mobile' ? STEP_UP_RETURN_PATHS.mobile : STEP_UP_RETURN_PATHS.web,
      );
      setSsoFlowCookie(res, this.env, flowCookie);
      res.redirect(302, url);
    } catch (err) {
      this.logger.warn(`SSO step-up could not start (${err instanceof Error ? err.name : 'unknown'})`);
      this.redirectError(res, 'failed');
    }
  }

  /**
   * Self-service linking: a signed-in, step-up-confirmed, MFA-complete user
   * binds a provider account to their own user. Interactive sessions only.
   * The answer to "link my identity" for accounts that auto-link refuses
   * (SUPER_ADMIN, platform admins).
   */
  @AuthedOnly()
  @InteractiveOnly()
  @RequireStepUp()
  @Throttle({ global: { limit: 10, ttl: 60_000 } })
  @Get('link')
  @Header('Cache-Control', 'no-store')
  async link(
    @CurrentUser() user: AuthedUser,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    if (!(await this.sso.isEnabled())) return this.redirectMe(res, 'failed');
    // Starting a link is a navigation that a hostile page could trigger.
    // Browsers label such a request; refuse the cross-site ones.
    if (req.headers['sec-fetch-site'] === 'cross-site') {
      throw new ForbiddenException('Start linking from Weavestream');
    }
    try {
      const { url, flowCookie } = await this.sso.beginLink({
        userId: user.id,
        sessionId: user.sessionId,
      });
      setSsoFlowCookie(res, this.env, flowCookie);
      res.redirect(302, url);
    } catch (err) {
      this.logger.warn(`SSO link could not start (${err instanceof Error ? err.name : 'unknown'})`);
      this.redirectMe(res, 'failed');
    }
  }

  @AuthedOnly()
  @InteractiveOnly()
  @RequireStepUp()
  @Throttle({ global: { limit: 10, ttl: 60_000 } })
  @Delete('link')
  @Header('Cache-Control', 'no-store')
  async unlink(@CurrentUser() user: AuthedUser, @Req() req: Request): Promise<{ ok: true }> {
    if (!(await this.sso.isEnabled())) throw new NotFoundException();
    return this.sso.unlink(user.id, requestMetaOf(req));
  }

  @AuthedOnly()
  @InteractiveOnly()
  @Get('link/status')
  @Header('Cache-Control', 'no-store')
  async linkStatus(
    @CurrentUser() user: AuthedUser,
  ): Promise<{ enabled: boolean; linked: boolean; providerName: string }> {
    return this.sso.linkStatus(user.id);
  }

  /** The IdP returns here (login and step-up share one registered URI). */
  @Public()
  @Throttle({ global: SSO_PUBLIC_THROTTLE })
  @Get('callback')
  @Header('Cache-Control', 'no-store')
  async callback(
    @Query('code') code: unknown,
    @Query('state') state: unknown,
    @Query('error') idpError: unknown,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    if (!(await this.sso.isEnabled())) {
      clearSsoFlowCookie(res, this.env);
      return this.redirectError(res, 'failed');
    }

    const outcome = await this.sso.complete({
      // Only the signed read is trusted; `req.cookies` would accept a forged
      // unsigned cookie of the same name (CWE-807).
      flowCookie: req.signedCookies?.[ssoFlowCookieName(this.env)],
      // Signed read only, as above. Link and step-up compare it with the
      // session that started the flow.
      browserSession: req.signedCookies?.[cookieNames(this.env).session],
      code,
      state,
      idpError,
      meta: requestMetaOf(req),
      requestId: typeof req.id === 'string' ? req.id : undefined,
    });
    // Single use: the flow this callback answers is spent whatever the
    // outcome. A callback for another flow (an older tab) leaves the cookie
    // to the newer flow that owns it.
    if (outcome.ok || !outcome.keepFlow) clearSsoFlowCookie(res, this.env);

    if (!outcome.ok) {
      return outcome.purpose === 'link'
        ? res.redirect(302, this.landing(`/me?sso=${outcome.code}`))
        : this.redirectError(res, outcome.code, outcome.returnTo);
    }
    if (outcome.kind === 'link') {
      // A link creates no session and changes none: back to My account.
      return res.redirect(302, this.landing('/me?sso=linked'));
    }

    if (outcome.kind === 'login') {
      const { login } = outcome;
      setSessionCookie(res, this.env, login.refreshToken);
      setAccessCookie(res, this.env, login.accessToken);
      setCsrfCookie(res, this.env, this.csrf.issue());
      setUiCookie(res, this.env, login.preferences.uiTheme, login.preferences.uiAccent);
      // The same pages the password login sends the browser to (setup wins
      // over challenge, as in login-form.tsx). Fixed paths only: landing on
      // `/` with a pending MFA state would 403 every API call.
      // `returnTo` is already validated (safeNextPath) and rides along to the
      // MFA page the same way the password login passes it.
      const next = nextQuery(outcome.returnTo);
      if (outcome.mfaSetupRequired) return res.redirect(302, this.landing(`/mfa/setup${next}`));
      if (outcome.mfaChallengeRequired) {
        return res.redirect(302, this.landing(`/mfa/challenge${next}`));
      }
    }
    res.redirect(302, this.landing(outcome.returnTo ?? '/'));
  }

  private redirectMe(res: Response, code: SsoErrorCode): void {
    res.redirect(302, this.landing(`/me?sso=${code}`));
  }

  /** `next` is an already-validated path (safeNextPath), or nothing. */
  private redirectError(res: Response, code: SsoErrorCode, next?: string): void {
    const keep = nextQuery(next).replace(/^\?/, '&');
    res.redirect(302, this.landing(`/login?sso_error=${code}${keep}`));
  }

  /** `APP_URL` + a fixed path. Never derived from the request. */
  private landing(path: string): string {
    return `${stripTrailingSlashes(this.env.values.APP_URL)}${path}`;
  }
}
