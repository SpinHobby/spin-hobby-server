import { Module } from '@nestjs/common';
import { GleamshelfSignupsController } from './gleamshelf-signups.controller.js';
import { GleamshelfUpdatesController } from './gleamshelf-updates.controller.js';
import { GleamshelfUpdatesService } from './gleamshelf-updates.service.js';
import { GleamshelfUsageService } from './gleamshelf-usage.service.js';
import { ReleaseFiles } from './release-files.js';
import { PublishKeyGuard, UpdateKeyGuard } from './update-guards.js';

/**
 * Updates for the Gleamshelf app on shops' computers: private releases, a key per shop. Also the weekly counts a shop may choose to
 * share, and gleamshelf.com's sign-up form.
 */
@Module({
  controllers: [GleamshelfUpdatesController, GleamshelfSignupsController],
  providers: [
    GleamshelfUpdatesService,
    GleamshelfUsageService,
    ReleaseFiles,
    UpdateKeyGuard,
    PublishKeyGuard,
  ],
})
export class GleamshelfUpdatesModule {}
