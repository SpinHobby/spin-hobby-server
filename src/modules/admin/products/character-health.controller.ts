import { Controller, Get } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Access } from '../../auth/access.js';
import { CharacterHealthService } from './character-health.service.js';

@ApiTags('Admin: products')
@Controller('admin')
@Access('staff')
export class CharacterHealthController {
  constructor(private readonly health: CharacterHealthService) {}

  /** How well products have characters, faces and added dates (read only): see character-health.ts for the shape. */
  @Get('character-health')
  async characterHealth() {
    return { success: true, ...(await this.health.report()) };
  }
}
