import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import { AppError, unauthorized } from '../../common/errors.js';
import { gleamshelfPublishKey } from '../../config/storage.config.js';
import { GleamshelfUpdatesService } from './gleamshelf-updates.service.js';

export const PUBLISH_HEADER = 'x-gleamshelf-publish-key';

const bearer = (req: Request) => {
  const header = req.headers.authorization ?? '';
  return header.startsWith('Bearer ') ? header.slice(7).trim() : '';
};

/** A shop's Gleamshelf app asking for an update, with the key its disk image carries. */
@Injectable()
export class UpdateKeyGuard implements CanActivate {
  constructor(private readonly updates: GleamshelfUpdatesService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const key = bearer(context.switchToHttp().getRequest<Request>());
    if (!key || !(await this.updates.authenticate(key))) throw unauthorized();
    return true;
  }
}

/** Publishing and keys: only with GLEAMSHELF_PUBLISH_KEY, which is never in an app. */
@Injectable()
export class PublishKeyGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const want = gleamshelfPublishKey();
    if (!want || want.length < 24)
      throw new AppError(
        'Publishing is not set up here: set GLEAMSHELF_PUBLISH_KEY (24 characters or more).',
        503,
      );
    const got = context.switchToHttp().getRequest<Request>().headers[PUBLISH_HEADER];
    const a = Buffer.from(typeof got === 'string' ? got : '');
    const b = Buffer.from(want);
    if (a.length !== b.length || !timingSafeEqual(a, b)) throw unauthorized();
    return true;
  }
}
