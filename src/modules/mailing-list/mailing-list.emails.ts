import { escapeHtml as escape } from '../../common/html.js';
import { storefrontUrl } from '../../config/app.config.js';
import { api, senderLine } from '../../integrations/email/email.service.js';
import { emailButton } from '../../integrations/email/layout.js';

const site = () => storefrontUrl().replace(/\/$/, '');
/** The confirmation email's button: the website's page, which confirms when pressed. */
export const confirmUrl = (token: string) =>
  `${site()}/email/confirm?token=${encodeURIComponent(token)}`;
/** Every list email's unsubscribe link (on the API: see listFooter). */
export const stopUrl = (stopToken: string) => `${api()}/mailing-list/stop?token=${stopToken}`;

/**
 * Every email to the list ends with this: why they get it, a one-click unsubscribe link and who sent it (Canada's anti-spam law). The
 * link is on the API (`/mailing-list/stop`), so the mail app's own Unsubscribe button works too (`unsubscribeHeaders`); opened in a
 * browser it goes on to the website's page, which asks before unsubscribing. A later broadcast email must end with this too.
 */
export const listFooter = (stopToken: string, why: string) =>
  `<p style="font-size:12px">${why} <a href="${escape(stopUrl(stopToken))}">Unsubscribe</a>. ${senderLine()}</p>`;

/** The double opt-in email: nothing is sent to the list until its button is used. */
export function confirmEmail(
  firstName: string | null,
  confirmToken: string,
  stopToken: string,
  days: number,
) {
  return {
    subject: 'Confirm your Spin Hobby email sign-up',
    html:
      `<p>${firstName ? `Hi ${escape(firstName)},` : 'Hi,'}</p>` +
      `<p>Someone, hopefully you, asked for emails about new arrivals, restocks and sales from Spin Hobby at this address.</p>` +
      `<p>Please confirm. You won't get any of these emails until you do.</p>` +
      emailButton(confirmUrl(confirmToken), 'Yes, sign me up') +
      `<p style="font-size:14px">The button works for ${days} days. If you didn't ask, ignore this email and you won't hear from us again.</p>` +
      listFooter(
        stopToken,
        "You're getting this one email because this address was entered in Spin Hobby's sign-up form.",
      ),
  };
}

/** Sent once, after confirming: what to expect, and the unsubscribe link from the start. */
export function welcomeEmail(firstName: string | null, stopToken: string) {
  return {
    subject: "You're on the Spin Hobby list",
    html:
      `<p>${firstName ? `Thanks, ${escape(firstName)}!` : 'Thanks!'} You're on the list.</p>` +
      `<p>We'll email you about new arrivals, restocks and sales. Most of what we sell is one of a kind, so the list hears first.</p>` +
      emailButton(`${site()}/new-arrivals`, 'See what just came in') +
      listFooter(stopToken, "You're getting this because you joined Spin Hobby's email list."),
  };
}
