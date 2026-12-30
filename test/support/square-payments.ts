/**
 * The payments a faked Square holds, for GET /v2/payments/{id} (`lookup`, a mockFetch handler for '/v2/payments/'). A test adds one with
 * `hold`, or lets `charge` keep the payment a faked POST /v2/payments answered with, for the order and amount it was asked for.
 */
export function squarePayments() {
  const held = new Map<string, Record<string, unknown>>();
  const hold = <T extends { id: string }>(payment: T): T => {
    held.set(payment.id, payment);
    return payment;
  };
  return {
    hold,
    forget: (id: string) => held.delete(id),
    lookup: (_init: RequestInit | undefined, url: string) => ({
      payment: held.get(url.split('/').at(-1)!),
    }),
    async charge(init: RequestInit | undefined, answer: unknown) {
      const result = (await answer) as { payment?: { id: string } };
      if (result.payment) {
        const { order_id, amount_money } = JSON.parse(String(init?.body));
        hold({ order_id, amount_money, ...result.payment });
      }
      return result;
    },
  };
}
