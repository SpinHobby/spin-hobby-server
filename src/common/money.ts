const AMOUNT = new Intl.NumberFormat('en-CA', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

/**
 * An amount in cents as people read it: "$1,234.50", "-$5.00". Only for text (emails, messages). Never for an amount another service or a
 * file takes (PayPal, eBay, Square, the exports): the comma is not part of a number there.
 */
export function moneyText(cents: unknown): string {
  const value = Number(cents);
  return `${value < 0 ? '-' : ''}$${AMOUNT.format(Math.abs(value) / 100)}`;
}

/** The same, without the cents when there are none: "$1,234", "$1,234.50". */
export function shortMoneyText(cents: unknown): string {
  return moneyText(cents).replace(/\.00$/, '');
}
