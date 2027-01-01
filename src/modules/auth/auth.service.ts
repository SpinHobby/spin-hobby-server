import { shopDay } from '../../common/shop-day.js';
import { randomBytes } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { AppError } from '../../common/errors.js';
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';
import { Db } from '../../database/db.service.js';
import { SupabaseAuthClient } from '../../integrations/supabase/supabase-auth.client.js';
import { ownerEmails, staffEmails } from '../../config/auth.config.js';
import { supabaseJwtSecret, supabaseUrl } from '../../config/supabase.config.js';
import { devLoginFlag } from '../../config/auth.config.js';

import { atLeast, higherRole, isRole, mayAudit, type AppRole } from './roles.js';

export type { AppRole } from './roles.js';

/** Why an account can't be used right now: suspended until a date, or banned for good. */
export type Restriction =
  | {
      kind: 'suspended';
      /** When it ends (midnight after the last day, Calgary time). */
      until: string;
      /** The last day it's in force (YYYY-MM-DD, Calgary time): what people are told. */
      lastDay: string;
      reason: string | null;
    }
  | { kind: 'banned'; since: string; reason: string | null };

export interface AppUser {
  id: string;
  email: string;
  role: AppRole;
  firstName: string | null;
  lastName: string | null;
  /** May open Audit (documents, sales records, receipts): owners, accountants, and staff the owner has allowed. */
  canAudit: boolean;
  /** Set when the owner suspended or banned the account; the access guard and sign-in refuse it then. */
  restriction: Restriction | null;
  /**
   * The customer proved they own the email (a code, or Google/Discord). Unconfirmed accounts can still shop; points, app links and
   * limited items wait for it. Staff and owners always count as confirmed.
   */
  emailVerified: boolean;
  /** Saw (or skipped) the welcome step after signing up. */
  welcomed: boolean;
  phone: string | null;
}

/** The suspension or ban in force on a profile, if any (a suspension that has run out is none). */
export function restrictionOf(p: {
  suspended_until: string | Date | null;
  banned_at: string | Date | null;
  restriction_reason: string | null;
}): Restriction | null {
  const iso = (v: string | Date) => new Date(v).toISOString();
  if (p.banned_at) return { kind: 'banned', since: iso(p.banned_at), reason: p.restriction_reason };
  if (p.suspended_until && new Date(p.suspended_until).getTime() > Date.now())
    return {
      kind: 'suspended',
      until: iso(p.suspended_until),
      lastDay: shopDay(new Date(new Date(p.suspended_until).getTime() - 1)),
      reason: p.restriction_reason,
    };
  return null;
}

/** What a suspended or banned person is told when they try to sign in or use the account. */
export function restrictionError(r: Restriction) {
  const why = r.reason ? ` Reason: ${r.reason}` : '';
  if (r.kind === 'banned')
    return new AppError(`This account has been closed by Spin Hobby.${why}`, 403, 'account_banned');
  const last = new Date(`${r.lastDay}T12:00:00Z`).toLocaleDateString('en-CA', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  });
  return new AppError(
    `This account is suspended until the end of ${last}.${why}`,
    403,
    'account_suspended',
  );
}

interface ProfileRow {
  id: string;
  email: string;
  role: AppRole;
  first_name: string | null;
  last_name: string | null;
  can_audit: boolean;
  suspended_until: string | null;
  banned_at: string | null;
  restriction_reason: string | null;
  phone: string | null;
  email_verified_at: string | null;
  welcomed_at: string | null;
  sessions_valid_from: string | null;
}

/**
 * Verifies Supabase Auth access tokens (the same tokens the storefront already sends)
 * and loads the matching profile. Supports the older shared JWT secret (HS256) or the
 * project's published signing keys (JWKS).
 */
@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private jwks?: ReturnType<typeof createRemoteJWKSet>;
  /** Accounts being confirmed through Google/Discord right now, so requests sent together share the work. */
  private readonly confirming = new Map<string, Promise<boolean>>();

  constructor(
    private readonly db: Db,
    private readonly supabase: SupabaseAuthClient,
  ) {}

  private async verify(token: string): Promise<JWTPayload | null> {
    const secret = supabaseJwtSecret();
    const projectUrl = supabaseUrl();
    const options = {
      audience: 'authenticated',
      ...(projectUrl ? { issuer: `${projectUrl}/auth/v1` } : {}),
    };
    try {
      if (secret)
        return (await jwtVerify(token, new TextEncoder().encode(secret), options)).payload;
      if (!projectUrl) {
        this.logger.error('Set SUPABASE_URL (JWKS) or SUPABASE_JWT_SECRET to verify sign-ins.');
        return null;
      }
      this.jwks ??= createRemoteJWKSet(new URL(`${projectUrl}/auth/v1/.well-known/jwks.json`));
      return (await jwtVerify(token, this.jwks, options)).payload;
    } catch {
      return null; // expired, forged or for another project
    }
  }

  async userFromAuthorization(header: string | undefined): Promise<AppUser | null> {
    if (!header?.startsWith('Bearer ')) return null;
    const token = header.slice('Bearer '.length);
    const payload = await this.verify(token);
    if (!payload?.sub) return null;
    const trusted = viaTrustedProvider(payload);
    let profile = await this.profile(payload.sub);
    // Google and Discord only hand over an address they have confirmed themselves.
    if (
      profile &&
      !profile.email_verified_at &&
      trusted &&
      (await this.confirmOwner(profile.id, token))
    )
      profile = await this.profile(payload.sub);
    if (!profile) return null;
    const earlier = startedBefore(payload, profile.sessions_valid_from);
    if (!trusted && earlier) return null;
    const verified = Boolean(profile.email_verified_at);
    // A listed address gives its role only once the person has shown it is theirs. A role already stored on the profile stands.
    const role = verified ? bootstrapRole(profile.email, profile.role) : profile.role;
    if (role !== profile.role) {
      await this.db.exec('update public.profiles set role = $2 where id = $1', [profile.id, role]);
      this.logger.log(`Promoted ${profile.email} to ${role} from OWNER_EMAILS/STAFF_EMAILS.`);
    }
    return {
      id: profile.id,
      email: profile.email,
      role,
      firstName: profile.first_name?.trim() || firstNameFrom(payload, !earlier),
      lastName: profile.last_name?.trim() || null,
      emailVerified: verified || atLeast(role, 'staff'),
      welcomed: Boolean(profile.welcomed_at) || atLeast(role, 'staff'),
      phone: profile.phone,
      canAudit: mayAudit(role, profile.can_audit === true),
      restriction: restrictionOf(profile),
    };
  }

  private profile(id: string) {
    return this.db.one<ProfileRow>(
      `select id, email, role, can_audit, suspended_until, banned_at, restriction_reason, first_name, last_name, phone,
              email_verified_at, welcomed_at, sessions_valid_from
         from public.profiles where id = $1`,
      [id],
    );
  }

  /**
   * The owner of the address signed in with Google/Discord, and the account's email was never confirmed. Whatever was set up before
   * (password, other sessions, saved details) was never shown to be theirs, so it goes before the account counts as confirmed.
   * False when Supabase could not do its part: the account stays unconfirmed and the next request tries again.
   */
  private confirmOwner(id: string, accessToken: string): Promise<boolean> {
    let running = this.confirming.get(id);
    if (!running) {
      running = this.startFresh(id, accessToken).finally(() => this.confirming.delete(id));
      this.confirming.set(id, running);
    }
    return running;
  }

  private async startFresh(id: string, accessToken: string): Promise<boolean> {
    try {
      // With the person's own token, which keeps the session they just started (setting it as the admin would end that one too).
      await this.supabase.replaceSignUpDetails(accessToken, randomBytes(32).toString('base64url'));
      await this.supabase.signOutOthers(accessToken);
    } catch (error) {
      this.logger.warn(
        `Account ${id}: not confirmed through Google/Discord yet, the old sign-in could not be ended: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
      return false;
    }
    await this.db.transaction(async (tx) => {
      const changed = await this.db.one(
        `update public.profiles
            set email_verified_at = now(), sessions_valid_from = now(), first_name = null, last_name = null, phone = null,
                birth_month = null, birth_day = null
          where id = $1 and email_verified_at is null
          returning id`,
        [id],
        tx,
      );
      if (changed)
        await this.db.exec('delete from public.customer_addresses where user_id = $1', [id], tx);
    });
    return true;
  }

  /**
   * Signs the person out everywhere. Local dev sign-in has no Supabase session to revoke, so there the
   * browser just drops its token.
   */
  async signOut(authorization: string) {
    if (devLoginFlag()) return;
    await this.supabase.signOutEverywhere(authorization);
  }
}

/**
 * First name for greetings: set at sign-up, or given by Google/Discord (Supabase copies it into the token).
 * `signUpName` is false for a token from before the account started fresh: the sign-up name it still carries has been cleared.
 */
export function firstNameFrom(payload: JWTPayload, signUpName = true): string | null {
  const meta = (payload.user_metadata ?? {}) as Record<string, unknown>;
  const typed = signUpName ? meta.first_name : null;
  const pick = [typed, meta.given_name, meta.full_name, meta.name].find(
    (v) => typeof v === 'string' && v.trim(),
  );
  return typeof pick === 'string' ? pick.trim().split(/\s+/)[0].slice(0, 80) : null;
}

/**
 * This session signed in through Google or Discord, which only share an email they have confirmed. `app_metadata` lists every way into
 * the account, so the session's own sign-in method (`amr`, which Supabase keeps across refreshes) has to say so too.
 */
export function viaTrustedProvider(payload: JWTPayload): boolean {
  const app = (payload.app_metadata ?? {}) as Record<string, unknown>;
  const providers = Array.isArray(app.providers) ? app.providers : [app.provider];
  const methods = (Array.isArray(payload.amr) ? payload.amr : []).map((m: unknown) =>
    typeof m === 'string' ? m : (m as { method?: unknown } | null)?.method,
  );
  return methods.includes('oauth') && providers.some((p) => p === 'google' || p === 'discord');
}

/** The token was given out before `validFrom` (a token that doesn't say when counts as before). */
function startedBefore(payload: JWTPayload, validFrom: string | null | undefined): boolean {
  return Boolean(validFrom) && (payload.iat ?? 0) * 1000 < new Date(validFrom!).getTime();
}

/** Env-listed emails get at least that role; only asked for a confirmed email. Never demotes a role set by hand. */
export function bootstrapRole(email: string, current: AppRole): AppRole {
  const listed = envRoleFor(email);
  if (!listed) return current;
  return isRole(current) ? higherRole(current, listed) : listed;
}

/** The role an address is given by OWNER_EMAILS / STAFF_EMAILS, if any (owner wins). */
export function envRoleFor(email: string): AppRole | null {
  const address = email.toLowerCase();
  const has = (list: string[]) => list.some((e) => e.toLowerCase() === address);
  if (has(ownerEmails())) return 'owner';
  if (has(staffEmails())) return 'staff';
  return null;
}
