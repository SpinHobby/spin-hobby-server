import { Module } from '@nestjs/common';
import { GleamshelfUpdatesController } from './gleamshelf-updates.controller.js';
import { GleamshelfUpdatesService } from './gleamshelf-updates.service.js';
import { ReleaseFiles } from './release-files.js';
import { PublishKeyGuard, UpdateKeyGuard } from './update-guards.js';

/** Updates for the Gleamshelf app on shops' computers: private releases, a key per shop. */
@Module({
  controllers: [GleamshelfUpdatesController],
  providers: [GleamshelfUpdatesService, ReleaseFiles, UpdateKeyGuard, PublishKeyGuard],
})
export class GleamshelfUpdatesModule {}
