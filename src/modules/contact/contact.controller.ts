import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { RateLimit } from '../../common/guards/rate-limit.guard.js';
import { Access } from '../auth/access.js';
import { ContactService } from './contact.service.js';
import { ContactDto } from './dto/contact.dto.js';

/** The contact form on the website's help page. */
@ApiTags('Contact')
@Controller('contact')
export class ContactController {
  constructor(private readonly contact: ContactService) {}

  /**
   * One message to the shop, as one email to its support address. 200 only once the email is sent or safely waiting in the queue; the
   * same answer whether or not the order number belongs to an order. 404 `CONTACT_FORM_OFF` while the CONTACT_FORM setting is off.
   */
  @Post()
  @HttpCode(200)
  @Access('public')
  @RateLimit({ limit: 10, windowMs: 3_600_000 })
  async send(@Body() dto: ContactDto) {
    await this.contact.send(dto);
    return { success: true };
  }
}
