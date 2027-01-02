import { Module } from '@nestjs/common';
import { EmailModule } from '../../integrations/email/email.module.js';
import { ContactController } from './contact.controller.js';
import { ContactService } from './contact.service.js';

/** The contact form on the website's help page: one email to the shop for each message. */
@Module({
  imports: [EmailModule],
  controllers: [ContactController],
  providers: [ContactService],
})
export class ContactModule {}
