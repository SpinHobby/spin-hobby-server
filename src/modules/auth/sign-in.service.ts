import { Injectable, Logger } from '@nestjs/common';
import { AppError, notFound } from '../../common/errors.js';
import { RateLimiter } from '../../common/guards/rate-limit.guard.js';
import { SupabaseAuthClient } from '../../integrations/supabase/supabase-auth.client.js';
import { DevLogin } from './dev-login.service.js';
import { EmailCheckService } from './email-check.service.js';
import { PasswordTries } from './password-tries.js';
import type { SignupDto } from './dto/signup.dto.js';
import { SessionService, type Session } from './session.service.js';
import { StagingAdminLogin } from './staging-admin-login.service.js';
import {
  STAGING_ADMIN_DOMAIN,
  deviceKey,
  deviceKeyValid,
  isStagingAdminLogin,
  stagingAdmin,
  type QuickRole,
} from './staging-admin.js';

/** Sign-ups per IP address per hour; keeps bots from mass-creating accounts. */
const signupLimiter = new RateLimiter();
const allowSignup = (ip: string) => signupLimiter.hit(ip, 5, 60 * 60 * 1000).allowed;
/** Clears the sign-up counters (used by tests). */
export function resetSignupLimits() {
  signupLimiter.reset();
}

/**
 * How people sign in, sign up and manage their password. Supabase does the real work (see
 * SupabaseAuthClient); this class decides which path applies: a local dev login, the staging
 * admin login, or a normal Supabase account.
 */
@Injectable()
export class SignInService {
  private readonly logger = new Logger(SignInService.name);
  /** Wrong passwords per account, from any address (login only). */
  readonly passwordTries = new PasswordTries();

  constructor(
    private readonly supabase: SupabaseAuthClient,
    private readonly sessions: SessionService,
    private readonly devLogin: DevLogin,
    private readonly stagingAdminLogin: StagingAdminLogin,
    private readonly emailCheck: EmailCheckService,
  ) {}

  /** Which sign-in methods to show. `username: true` means the email field also accepts the staging admin username. */
  async providers() {
    if (this.devLogin.enabled())
      return {
        success: true,
        password: true,
        signup: true,
        google: false,
        discord: false,
        dev: true,
      };
    const admin = stagingAdmin();
    if (!this.supabase.config())
      return { success: true, password: false, signup: false, google: false, discord: false };
    const settings = await this.supabase.providerSettings();
    const password = Boolean(settings.external?.email);
    return {
      success: true,
      password: password || Boolean(admin),
      signup: password && Boolean(this.supabase.serviceKey()),
      google: Boolean(settings.external?.google),
      discord: Boolean(settings.external?.discord),
      // `quick`: a browser holding a device key may sign in with one click (POST /auth/staging/quick)
      ...(admin && { username: true, quick: true }),
    };
  }

  /** Email + password, or (staging only) the admin username + password. Too many wrong passwords for one account have to wait. */
  login(email: string, password: string, ip: string): Promise<Session> {
    if (this.devLogin.enabled())
      return this.passwordTries.run(email, ip, () => this.devLogin.login(email, password));
    const admin = stagingAdmin();
    // the username and the account's own address are one account
    if (isStagingAdminLogin(admin, email))
      return this.passwordTries.run(admin.email, ip, () =>
        this.stagingAdminLogin.login(admin, password),
      );
    return this.passwordTries.run(email, ip, () => this.signInWithPassword(email, password));
  }

  /**
   * Staging only: a device key for the browser of someone signed in as the staging admin, so it can sign in with one click from now
   * on. Not found anywhere else, and for any other account.
   */
  stagingDeviceKey(email: string) {
    const admin = stagingAdmin();
    if (!admin || email !== admin.email) throw notFound('Page');
    return { success: true as const, ...deviceKey(admin) };
  }

  /** Staging only: one-click sign-in from a remembered device, as the owner or the staff account. */
  stagingQuickLogin(key: string, role: QuickRole): Promise<Session> {
    const admin = stagingAdmin();
    if (!admin) throw notFound('Page');
    if (!deviceKeyValid(admin, key))
      throw new AppError(
        'This device is no longer remembered. Sign in with the password once.',
        401,
      );
    return this.stagingAdminLogin.quick(admin, role);
  }

  /**
   * Creates a customer account, signs it in and emails a 6-digit code to confirm the address. The account can shop at once (Supabase
   * marks it confirmed so it can sign in); the shop's own `email_verified_at` waits for the code.
   */
  async signup(dto: SignupDto, ip: string): Promise<Session & { emailCodeQueued: boolean }> {
    const local = this.devLogin.enabled();
    if (!local && (!this.supabase.config() || !this.supabase.serviceKey()))
      throw new AppError('Creating accounts is not available right now.', 503);
    // The staging admin's reserved address can't be claimed through sign-up.
    if (stagingAdmin() && dto.email.endsWith(`@${STAGING_ADMIN_DOMAIN}`))
      throw new AppError(
        'An account with this email already exists. Sign in instead.',
        409,
        'email_exists',
      );
    if (!allowSignup(ip || 'unknown'))
      throw new AppError('Too many sign-ups from this network. Try again later.', 429);
    let session: Session;
    if (local) session = await this.devLogin.signup(dto);
    else {
      await this.supabase.createCustomer(dto);
      session = await this.signInWithPassword(dto.email, dto.password);
    }
    this.passwordTries.remember(dto.email, ip);
    // The first code goes out now; if the mailer is down the customer can ask again from the welcome step. Over the shop's
    // email limit it waits in the queue, and the website tells the customer it will arrive later.
    const code = await this.emailCheck
      .send(session.user)
      .catch((e: unknown) =>
        this.logger.warn(`First email code for a new account was not sent: ${String(e)}`),
      );
    return { ...session, emailCodeQueued: Boolean(code && code.queued) };
  }

  /**
   * Emails a password-reset link. Always answers OK for a well-formed address, so addresses can't be probed.
   * `redirectTo` is already checked against our allowed sites (see ResetDto).
   */
  async requestPasswordReset(email: string, redirectTo: string) {
    if (this.devLogin.enabled())
      throw new AppError('Password reset is not available right now.', 503);
    await this.supabase.sendPasswordReset(email, redirectTo);
    return { success: true };
  }

  /**
   * Sets a new password for the signed-in account. A reset link signs the person in first, then lands here; their address then counts
   * as the account's own, so the new password works at once even while other addresses have to wait.
   */
  async changePassword(accessToken: string, password: string, email: string, ip: string) {
    if (this.devLogin.enabled())
      throw new AppError('Changing passwords is not available right now.', 503);
    await this.supabase.changeOwnPassword(accessToken, password);
    this.passwordTries.remember(email, ip);
    return { success: true };
  }

  /** Trades a refresh token for a fresh session. The address then counts as the account's own (see PasswordTries). */
  async refresh(refreshToken: string, ip: string): Promise<Session> {
    const session = await this.refreshed(refreshToken);
    this.recognise(session.user.email, ip);
    return session;
  }

  /** An accepted session at this address: other people's wrong passwords don't stop a password sign-in from it. */
  recognise(email: string, ip: string) {
    this.passwordTries.recognise(email, ip);
  }

  private refreshed(refreshToken: string): Promise<Session> {
    if (this.devLogin.enabled() && refreshToken.startsWith('dev:')) {
      const email = refreshToken.slice('dev:'.length);
      return this.devLogin.login(email, this.devLogin.passwordFor(email));
    }
    return this.refreshWithSupabase(refreshToken);
  }

  /** Where to send the browser to sign in with Google or Discord. */
  oauthUrl(provider: string, redirectTo: string) {
    return { success: true, url: this.supabase.authorizeUrl(provider, redirectTo) };
  }

  private async signInWithPassword(email: string, password: string) {
    return this.sessions.fromTokens(await this.supabase.grant('password', { email, password }));
  }

  private async refreshWithSupabase(refreshToken: string) {
    return this.sessions.fromTokens(
      await this.supabase.grant('refresh_token', { refresh_token: refreshToken }),
    );
  }
}
