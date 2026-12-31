import { AppError } from '../../../../common/errors.js';
import { NonNegativeInt, PositiveInt, Rule } from '../../../../common/validation/decorators.js';
import { JOB_KINDS, type JobKind } from '../job-news.js';

const jobKind = (value: unknown): JobKind => {
  const kind = JOB_KINDS.find((k) => k === value);
  if (!kind) throw new AppError(`kind must be one of: ${JOB_KINDS.join(', ')}.`);
  return kind;
};

/** `GET /admin/job-news` options. */
export class JobNewsQuery {
  /** Whose news: `photos`, `descriptions` or `listings`. */
  @Rule(jobKind)
  kind!: JobKind;

  /** The version the screen has shown. Left out: the answer comes at once. */
  @NonNegativeInt('since')
  since: number | null = null;

  /** The longest wait in seconds, 1 to 200 (default 200). */
  @PositiveInt('seconds', 200)
  seconds = 200;

  /** For this many seconds only a finished or failed job is news; progress is held back until then (default: not at all). */
  @NonNegativeInt('quiet')
  quiet: number | null = null;
}
