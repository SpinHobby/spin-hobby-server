/** What Resend answered: 200 = accepted, 0 = no answer. `name` and `message` are its own words when it refuses. */
export interface ResendAnswer {
  status: number;
  name?: string;
  message?: string;
}

/** For the queue's last_error: "Resend 422 validation_error: Invalid `to` field." */
export const describeAnswer = (a: ResendAnswer) =>
  `Resend ${a.status}${a.name ? ` ${a.name}` : ''}${a.message ? `: ${a.message}` : ''}`;

/**
 * Whose fault a refusal is, for an email in the queue (resend.com/docs/api-reference/errors):
 * - `wait`: a limit (429); every email waits.
 * - `account`: the key, the sending domain or the From address; every email would be refused, so they all wait.
 * - `email`: this one email, such as an address Resend does not accept; trying again cannot help.
 * - `later`: anything else (Resend is down, no answer, the same key still being handled); this email is tried again later.
 */
export function refusalOf({ status, name = '', message = '' }: ResendAnswer) {
  if (status === 429) return 'wait';
  if (status === 401 || status === 404 || status === 405) return 'account';
  const aboutTo = /`to`/.test(message);
  // a 403 is about the key or the sending domain, unless it names the address
  if (status === 403) return aboutTo ? 'email' : 'account';
  if (status === 400 || status === 422) {
    const aboutSender =
      name === 'invalid_from_address' || /`from`|not verified|api key/i.test(message);
    return aboutSender && !aboutTo ? 'account' : 'email';
  }
  return 'later';
}
