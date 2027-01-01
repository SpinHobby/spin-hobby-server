import { AppError } from '../../../../common/errors.js';
import {
  Flag,
  OptionalText,
  Provided,
  Rule,
  Text,
} from '../../../../common/validation/decorators.js';
import { optionalString } from '../../../../common/validation/rules.js';
import { SortOrder } from '../../dto/sort-order.js';
import { lineLink } from '../../settings/bar-line.js';

/** A date as `YYYY-MM-DD`, or null when blank. */
const isoDate = (value: unknown) => {
  const date = optionalString(value, 30);
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new AppError('Dates must be YYYY-MM-DD.');
  return date;
};

/** The event's own website: an https:// address, by the same rule as a banner ad's link but never a path on this site. */
const eventLink = (value: unknown) => {
  const text = typeof value === 'string' ? value.trim().replace(/ /g, '%20') : value;
  if (typeof text === 'string' && text && !/^https:\/\//i.test(text))
    throw new AppError('Invalid event link: the link must be an https:// address.');
  return lineLink('event link', text, 1000);
};

/** A convention or pop-up. Shoppers see it once it is confirmed and has a start date (GET /events). Used for create and for replace. */
export class EventDto {
  @Text('name', 160)
  name!: string;

  @OptionalText(120)
  city: string | null = null;

  @Rule(isoDate)
  startDate: string | null = null;

  /** Must not be before `startDate`. */
  @Rule(isoDate)
  endDate: string | null = null;

  @OptionalText(200)
  boothInfo: string | null = null;

  /** Visible unless explicitly `false`. */
  @Rule((v) => v !== false)
  isVisible = true;

  /** Where it is held. Left out (an older website): a saved event keeps what it had; null or blank clears it. */
  @Provided()
  @OptionalText(160)
  venue?: string | null;

  /** The event's own website, https only. Left out: as `venue`. */
  @Provided()
  @Rule(eventLink)
  link?: string | null;

  /** Shows the event to shoppers, and lets a banner ad tied to it show. Left out: a new event is not confirmed, and a saved one keeps its mark. */
  @Provided()
  @Flag('isConfirmed')
  isConfirmed?: boolean;

  @SortOrder()
  sortOrder = 0;
}
