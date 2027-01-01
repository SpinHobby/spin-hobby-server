/**
 * A line (`oi`) of a paid pre-order (`o`) that has not shipped. For a hand-entered product nobody else counts these units: paying a
 * pre-order takes nothing off the shop's own count, so they are held back (QuoteService.held) until the order ships, when they come off it
 * (AdminOrdersService.ship). Square's own count takes care of its products.
 */
export const RESERVED_PREORDER = `(oi.is_preorder and o.status = 'preorder_reserved')`;
