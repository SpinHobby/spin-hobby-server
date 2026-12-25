import { Rule } from '../../../common/validation/decorators.js';
import { positiveInteger } from '../../../common/validation/rules.js';

/** `GET /admin/analytics/tests?days=30`. */
export class TestReportQuery {
  /** How many days back, today included: 1 to 365 (default 30). */
  @Rule((v) => (v === undefined || v === '' ? 30 : positiveInteger(v, 'days', 365)))
  days: number = 30;
}
