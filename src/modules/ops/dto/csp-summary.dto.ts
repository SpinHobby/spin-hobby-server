import { Rule } from '../../../common/validation/decorators.js';
import { positiveInteger } from '../../../common/validation/rules.js';
import { KEEP_DAYS } from '../../analytics/csp-summary.js';

/** `GET /admin/ops/csp?days=7`. */
export class CspSummaryQuery {
  /** How many days back, today included: 1 to 60, as long as the counts are kept (default 7). */
  @Rule((v) => (v === undefined || v === '' ? 7 : positiveInteger(v, 'days', KEEP_DAYS)))
  days: number = 7;
}
