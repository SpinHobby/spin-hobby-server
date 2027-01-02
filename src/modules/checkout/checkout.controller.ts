import { Body, Controller, Get, HttpCode, Ip, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { RateLimit } from '../../common/guards/rate-limit.guard.js';
import { CurrentUser } from '../auth/access.js';
import type { AppUser } from '../auth/auth.service.js';
import { QuoteService } from '../orders/quote.service.js';
import { PaymentsService } from '../payments/payments.service.js';
import { CheckoutConfigService } from './checkout-config.service.js';
import { CheckoutIntentDto } from './dto/checkout-intent.dto.js';
import { KeptItemsDto } from './dto/kept-items.dto.js';
import { PayPalCaptureDto } from './dto/paypal-capture.dto.js';
import { QuoteRequestDto } from './dto/quote-request.dto.js';
import { SquarePaymentDto } from './dto/square-payment.dto.js';
import { TestPaymentDto } from './dto/test-payment.dto.js';

/** The shopper's checkout, in order: read the config, price the cart, create the order, then pay. */
@ApiTags('Checkout')
@Controller()
export class CheckoutController {
  constructor(
    private readonly config: CheckoutConfigService,
    private readonly quotes: QuoteService,
    private readonly payments: PaymentsService,
  ) {}

  /** Public, non-secret values the checkout page needs to render the active payment method. */
  @Get('checkout/config')
  publicConfig() {
    return this.config.publicConfig();
  }

  /** Prices a cart on the server (never trust browser prices): stock, limits, shipping and tax. */
  @RateLimit({ limit: 60, windowMs: 60_000 })
  @Post('cart/quote')
  @HttpCode(200)
  async quote(
    @Body() dto: QuoteRequestDto,
    @CurrentUser() user: AppUser | null,
    @Ip() address: string,
  ) {
    const { holdToken, aboutOrder, ...cart } = dto;
    const userId = user?.id ?? null;
    const owner = { userId, holdToken };
    // who is buying matters for products only some customers can buy (Admin > product > Rewards points), and the buyer's own
    // unfinished checkout (by account or by the tab's token) doesn't hold stock against them
    const quote = await this.quotes.quote({ ...cart, userId, address }, undefined, { owner });
    if (!aboutOrder) return { success: true, ...quote };
    return { success: true, ...quote, aboutOrder: await this.quotes.ownPayment(owner, aboutOrder) };
  }

  /**
   * The items kept for whoever has these links' tokens (orders/item-holds.ts): until when, and whether one can still be bought. A POST,
   * so the tokens stay out of addresses and logs. Always empty while the server's ITEM_HOLDS is off.
   */
  @RateLimit({ limit: 60, windowMs: 60_000 })
  @Post('cart/kept')
  @HttpCode(200)
  async kept(@Body() dto: KeptItemsDto) {
    return { success: true, items: await this.quotes.keptFor(dto.tokens) };
  }

  /**
   * Creates the order and holds its stock. Answers 409 `CART_CHANGED` with a fresh quote when prices or
   * stock moved since the shopper last saw them.
   */
  @RateLimit({ limit: 10, windowMs: 60_000 })
  @Post('checkout/intent')
  @HttpCode(200)
  async intent(
    @CurrentUser() user: AppUser | null,
    @Body() dto: CheckoutIntentDto,
    @Ip() address: string,
  ) {
    const started = await this.payments.start(
      { ...dto.quote, address, itemHolds: dto.itemHolds },
      {
        email: dto.email,
        billing: dto.billing,
        shipping: dto.shipping,
        gift: { message: dto.giftMessage, hidePrices: dto.giftHidePrices },
      },
      user,
      dto.source,
      dto.holdToken,
    );
    return { success: true, ...started };
  }

  /** Completes a PayPal payment for an order created by `checkout/intent`. */
  @RateLimit({ limit: 20, windowMs: 60_000 })
  @Post('paypal/capture')
  @HttpCode(200)
  async capturePayPal(@Body() dto: PayPalCaptureDto) {
    return { success: true, ...(await this.payments.capturePayPal(dto.paypalOrderId)) };
  }

  /** Completes an order with a test payment, on a local copy of the shop with no payment keys only (404 anywhere else). */
  @RateLimit({ limit: 20, windowMs: 60_000 })
  @Post('checkout/test-payment')
  @HttpCode(200)
  async captureTest(@Body() dto: TestPaymentDto) {
    return { success: true, ...(await this.payments.captureTest(dto.orderId, dto.email)) };
  }

  /** Charges a card through Square for an order created by `checkout/intent`. */
  @RateLimit({ limit: 10, windowMs: 60_000 })
  @Post('square/payments')
  @HttpCode(200)
  async captureSquare(@Body() dto: SquarePaymentDto) {
    return {
      success: true,
      ...(await this.payments.captureSquare(
        dto.orderId,
        dto.email,
        dto.sourceId,
        dto.verificationToken,
      )),
    };
  }
}
