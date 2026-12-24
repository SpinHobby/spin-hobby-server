import { Injectable, Logger } from '@nestjs/common';
import { easypostApiKey } from '../../config/shipping.config.js';
import type { ParcelSize, Rate } from '../../modules/shipping/shipping-math.js';

/** Where a parcel goes or leaves from: enough for a rate (a postal code and the province or state; the city when known). */
export interface RateAddress {
  country: 'CA' | 'US';
  postalCode: string;
  province: string;
  city?: string | null;
}

/** An address a label can be printed for: the whole of it, with who is there. */
export interface LabelAddress extends RateAddress {
  city: string;
  name: string;
  street: string;
  street2?: string | null;
  phone?: string | null;
}

/** A courier's price that can be bought: a rate with EasyPost's id for it. */
export interface LabelRate extends Rate {
  id: string;
}

/** What EasyPost says was bought. The label or tracking number is null when its answer has none, though the postage is paid for. */
export interface BoughtLabel {
  cents: number | null;
  trackingNumber: string | null;
  labelUrl: string | null;
}

/** EasyPost answered with a refusal. Any other error (no answer in time, no connection) leaves the outcome of a call unknown. */
export class EasyPostRefusal extends Error {
  constructor(
    readonly status: number,
    /** EasyPost's own words, for the owner ("Insufficient funds..."). */
    readonly reason: string | null,
  ) {
    super(`EasyPost answered ${status}.`);
  }
}

/** EasyPost's shipment, as far as the shop reads it. */
interface Shipment {
  id?: string;
  rates?: ShipmentRate[];
  selected_rate?: ShipmentRate | null;
  tracking_code?: string | null;
  postage_label?: { label_url?: string | null } | null;
}
interface ShipmentRate {
  id?: string;
  carrier?: string;
  service?: string;
  rate?: string;
  currency?: string;
  delivery_days?: number | null;
  est_delivery_days?: number | null;
}

/** EasyPost's carrier names as shoppers know them. */
const CARRIERS: Record<string, string> = {
  CanadaPost: 'Canada Post',
  UPS: 'UPS',
  UPSDAP: 'UPS',
  Purolator: 'Purolator',
  FedEx: 'FedEx',
  FedExDefault: 'FedEx',
  Canpar: 'Canpar',
  DHLExpress: 'DHL Express',
  USPS: 'USPS',
  Loomis: 'Loomis',
};

/** "ExpeditedParcel" → "Expedited Parcel", "UPSStandard" → "Standard" (the carrier is shown beside it). */
export function serviceLabel(carrier: string, service: string) {
  const plain = service
    .replace(new RegExp(`^${carrier}`, 'i'), '')
    .replace(/^UPS|^FedEx|^Purolator/i, '');
  return (plain || service)
    .replace(/([a-z])([A-Z0-9])/g, '$1 $2')
    .replace(/_/g, ' ')
    .trim();
}

const OZ_PER_G = 0.035274;
const IN_PER_CM = 0.393701;
const round1 = (n: number) => Math.max(0.1, Math.round(n * 10) / 10);

const rateAddress = (a: RateAddress) => ({
  zip: a.postalCode,
  state: a.province,
  country: a.country,
  ...(a.city ? { city: a.city } : {}),
});
const labelAddress = (a: LabelAddress) => ({
  ...rateAddress(a),
  name: a.name,
  street1: a.street,
  ...(a.street2 ? { street2: a.street2 } : {}),
  ...(a.phone ? { phone: a.phone } : {}),
});
const parcelBody = (parcel: ParcelSize) => ({
  weight: round1(parcel.weightG * OZ_PER_G),
  length: round1(parcel.lengthCm * IN_PER_CM),
  width: round1(parcel.widthCm * IN_PER_CM),
  height: round1(parcel.heightCm * IN_PER_CM),
});

/** The shipment's rates in Canadian dollars, as the shop shows them. */
const cadRates = (rates: ShipmentRate[] | undefined) =>
  (rates ?? [])
    .filter((r) => r.carrier && r.service && r.rate && (r.currency ?? 'CAD') === 'CAD')
    .map((r) => ({
      id: r.id,
      carrier: CARRIERS[r.carrier!] ?? r.carrier!,
      service: serviceLabel(r.carrier!, r.service!),
      cents: Math.round(Number(r.rate) * 100),
      days: r.delivery_days ?? r.est_delivery_days ?? null,
    }))
    .filter((r) => Number.isFinite(r.cents));

/** A slow courier must not hold up checkout: the flat prices are used instead. */
const RATES_TIMEOUT_MS = 8_000;
/** Buying asks the courier for the label itself, which takes longer. */
const BUY_TIMEOUT_MS = 30_000;

/**
 * Courier rates and labels through EasyPost (one API for Canada Post, UPS, Purolator, FedEx and the rest set up on the account). Asking
 * for rates makes a shipment record but buys nothing; only `buy` spends money. Off without EASYPOST_API_KEY.
 */
@Injectable()
export class EasyPostClient {
  private readonly logger = new Logger(EasyPostClient.name);

  get configured() {
    return !!easypostApiKey();
  }

  /** Every rate the account's couriers give for this parcel, in cents (CAD rates only). Throws when EasyPost can't be reached or refuses. */
  async rates(from: RateAddress, to: RateAddress, parcel: ParcelSize): Promise<Rate[]> {
    const shipment = await this.call('/shipments', RATES_TIMEOUT_MS, {
      shipment: {
        from_address: rateAddress(from),
        to_address: rateAddress(to),
        parcel: parcelBody(parcel),
      },
    });
    return cadRates(shipment.rates).map(({ carrier, service, cents, days }) => ({
      carrier,
      service,
      cents,
      days,
    }));
  }

  /** A shipment between two full addresses with the rates it can be bought at (CAD only). Buys nothing. */
  async labelRates(from: LabelAddress, to: LabelAddress, parcel: ParcelSize) {
    const shipment = await this.call('/shipments', RATES_TIMEOUT_MS, {
      shipment: {
        from_address: labelAddress(from),
        to_address: labelAddress(to),
        parcel: parcelBody(parcel),
      },
    });
    if (!shipment.id) throw new Error('EasyPost sent no shipment.');
    return {
      shipmentId: shipment.id,
      rates: cadRates(shipment.rates).filter((r): r is LabelRate => !!r.id),
    };
  }

  /**
   * Buys the shipment's label at one of its rates: this spends money. EasyPost sells a shipment's label once, so asking again for the
   * same shipment never buys a second one. Null when its answer shows no purchase.
   */
  async buy(shipmentId: string, rateId: string): Promise<BoughtLabel | null> {
    return this.boughtLabel(
      await this.call(`/shipments/${encodeURIComponent(shipmentId)}/buy`, BUY_TIMEOUT_MS, {
        rate: { id: rateId },
      }),
    );
  }

  /** What was bought for the shipment, or null while nothing was. Buys nothing. */
  async bought(shipmentId: string): Promise<BoughtLabel | null> {
    return this.boughtLabel(
      await this.call(`/shipments/${encodeURIComponent(shipmentId)}`, RATES_TIMEOUT_MS),
    );
  }

  /** Any sign of a purchase counts as one: taking a paid shipment for an unpaid one could buy a second label. */
  private boughtLabel(shipment: Shipment): BoughtLabel | null {
    const { selected_rate: rate, tracking_code: tracking, postage_label: label } = shipment;
    if (!rate && !tracking && !label) return null;
    const cents = Math.round(Number(rate?.rate) * 100);
    const url = label?.label_url;
    return {
      cents: Number.isFinite(cents) ? cents : null,
      trackingNumber: tracking || null,
      labelUrl: url?.startsWith('https://') ? url : null,
    };
  }

  /** Posts `body`, or reads when there is none. Throws EasyPostRefusal for an answer that isn't a success. */
  private async call(path: string, timeoutMs: number, body?: object): Promise<Shipment> {
    const key = easypostApiKey();
    if (!key) throw new Error('EasyPost is not set up (EASYPOST_API_KEY).');
    const res = await fetch(`https://api.easypost.com/v2${path}`, {
      method: body ? 'POST' : 'GET',
      headers: {
        Authorization: `Basic ${Buffer.from(`${key}:`).toString('base64')}`,
        'Content-Type': 'application/json',
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      this.logger.warn(`EasyPost refused a request: ${res.status}`);
      const answer = (await res.json().catch(() => null)) as {
        error?: { message?: unknown };
      } | null;
      const message = answer?.error?.message;
      throw new EasyPostRefusal(
        res.status,
        typeof message === 'string' ? message.slice(0, 300) : null,
      );
    }
    return (await res.json()) as Shipment;
  }
}
