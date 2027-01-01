import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Ip,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Access, CurrentUser } from '../auth/access.js';
import { AuthService, type AppUser } from '../auth/auth.service.js';
import { SignInService } from '../auth/sign-in.service.js';
import { notFound } from '../../common/errors.js';
import { AccountAddressesService } from './account-addresses.service.js';
import { AddressDto } from './dto/address.dto.js';
import { AddWishlistDto } from './dto/add-wishlist.dto.js';
import { CreateAlertDto } from './dto/create-alert.dto.js';
import { ProfileDto, SaveAddressDto } from './dto/profile.dto.js';
import { UpdateProfileDto } from './dto/update-profile.dto.js';
import { ProfileService } from './profile.service.js';
import { RateLimit } from '../../common/guards/rate-limit.guard.js';
import { ItemRequestDto } from './dto/item-request.dto.js';
import { ItemRequestService } from './item-request.service.js';
import { RestockAlertService } from './restock-alert.service.js';
import { WishlistService } from './wishlist.service.js';

/** An `:id` that isn't a UUID can't be anyone's: the same 404 as an unknown one (the database would refuse the text with a 500). */
const uuidOf = (what: string) => new ParseUUIDPipe({ exceptionFactory: () => notFound(what) });

/** A signed-in customer's own data: profile, saved addresses, wishlist and restock alerts (order history is in the orders module). */
@ApiTags('Account')
@Controller()
export class AccountController {
  constructor(
    private readonly auth: AuthService,
    private readonly signIn: SignInService,
    private readonly wishlist: WishlistService,
    private readonly alerts: RestockAlertService,
    private readonly requests: ItemRequestService,
    private readonly profiles: ProfileService,
    private readonly addresses: AccountAddressesService,
  ) {}

  /**
   * The signed-in person's profile and role. The website asks for it on a visit and right after Google or Discord sign-in, so this is
   * also where their address is recognised as the account's own.
   */
  @Get('auth/me')
  @Access('user')
  me(@CurrentUser() user: AppUser, @Ip() ip: string) {
    this.signIn.recognise(user.email, ip);
    return { success: true, user };
  }

  /** The customer's own name, phone and shipping address (the welcome step after signing up, and Account). */
  @Patch('account/profile')
  @Access('user')
  async profile(@CurrentUser() user: AppUser, @Body() dto: ProfileDto) {
    return { success: true, profile: await this.profiles.update(user.id, dto) };
  }

  /**
   * What checkout fills in: the saved shipping address (null when none), plus the customer's own name and phone for when there
   * is no saved address yet.
   */
  @Get('account/address')
  @Access('user')
  async address(@CurrentUser() user: AppUser) {
    return { success: true, ...(await this.profiles.checkoutDetails(user.id)) };
  }

  /** Checkout's "Save for next time": the recipient, phone and address become the default shipping address. */
  @Put('account/address')
  @Access('user')
  async saveAddress(@CurrentUser() user: AppUser, @Body() dto: SaveAddressDto) {
    return { success: true, address: await this.profiles.saveAddress(user.id, dto) };
  }

  /** The customer's saved addresses: the default first, then newest first. */
  @Get('account/addresses')
  @Access('user')
  async listAddresses(@CurrentUser() user: AppUser) {
    return { success: true, addresses: await this.addresses.list(user.id) };
  }

  /** Saves another address. The first one becomes the default. */
  @Post('account/addresses')
  @HttpCode(200)
  @Access('user')
  async addAddress(@CurrentUser() user: AppUser, @Body() dto: AddressDto) {
    return { success: true, address: await this.addresses.add(user.id, dto) };
  }

  /** Replaces one of the customer's addresses. The default stays the default. */
  @Put('account/addresses/:id')
  @Access('user')
  async replaceAddress(
    @CurrentUser() user: AppUser,
    @Param('id', uuidOf('Address')) id: string,
    @Body() dto: AddressDto,
  ) {
    return { success: true, address: await this.addresses.replace(user.id, id, dto) };
  }

  /** Deletes one of the customer's addresses. After the default, the newest one left becomes the default. */
  @Delete('account/addresses/:id')
  @Access('user')
  async removeAddress(@CurrentUser() user: AppUser, @Param('id', uuidOf('Address')) id: string) {
    await this.addresses.remove(user.id, id);
    return { success: true };
  }

  /** Makes one address the default, which checkout fills in. */
  @Put('account/addresses/:id/default')
  @Access('user')
  async makeDefaultAddress(
    @CurrentUser() user: AppUser,
    @Param('id', uuidOf('Address')) id: string,
  ) {
    return { success: true, address: await this.addresses.makeDefault(user.id, id) };
  }

  /** Changes the signed-in person's own name, and returns the user as `/auth/me` would. */
  @Put('account/profile')
  @Access('user')
  async updateProfile(
    @CurrentUser() user: AppUser,
    @Headers('authorization') authorization: string,
    @Body() dto: UpdateProfileDto,
  ) {
    await this.profiles.saveName(user.id, dto);
    // `user` was built before the update, so re-read it; `?? user` only guards the types.
    const fresh = (await this.auth.userFromAuthorization(authorization)) ?? user;
    return { success: true, user: fresh };
  }

  /** Signs the person out on every device. */
  @Post('auth/logout')
  @HttpCode(200)
  @Access('user')
  async logout(@Headers('authorization') authorization: string) {
    await this.auth.signOut(authorization);
    return { success: true };
  }

  @Get('wishlist')
  @Access('user')
  async list(@CurrentUser() user: AppUser) {
    return { success: true, items: await this.wishlist.list(user.id) };
  }

  @Post('wishlist')
  @HttpCode(200)
  @Access('user')
  async add(@CurrentUser() user: AppUser, @Body() dto: AddWishlistDto) {
    await this.wishlist.add(user.id, dto.squareItemId);
    return { success: true };
  }

  @Delete('wishlist/:itemId')
  @Access('user')
  async remove(@CurrentUser() user: AppUser, @Param('itemId') itemId: string) {
    await this.wishlist.remove(user.id, itemId);
    return { success: true };
  }

  /** "Email me when this is back in stock." Open to guests; signed-in customers are linked to the alert. */
  @Post('alerts')
  @HttpCode(200)
  @RateLimit({ limit: 20, windowMs: 60_000 })
  async createAlert(@CurrentUser() user: AppUser | null, @Body() dto: CreateAlertDto) {
    await this.alerts.subscribe(dto.email, dto.variationId, user?.id ?? null);
    return { success: true };
  }

  /** The customer's own restock alerts that have not been sent yet, newest first. */
  @Get('alerts/mine')
  @Access('user')
  async listAlerts(@CurrentUser() user: AppUser) {
    return { success: true, alerts: await this.alerts.waiting(user.id) };
  }

  /** Cancels one of the customer's own restock alerts. */
  @Delete('alerts/:id')
  @Access('user')
  async cancelAlert(@CurrentUser() user: AppUser, @Param('id', uuidOf('Alert')) id: string) {
    await this.alerts.cancel(user.id, id);
    return { success: true };
  }

  /** "Ask us to find one" on a sold item. Open to guests; signed-in customers are linked to the request. No payment, no promise. */
  @Post('requests')
  @RateLimit({ limit: 10, windowMs: 10 * 60_000 })
  @HttpCode(200)
  async askToFind(@CurrentUser() user: AppUser | null, @Body() dto: ItemRequestDto) {
    await this.requests.ask(dto.email, dto.productId, dto.note, user?.id ?? null);
    return { success: true };
  }
}
