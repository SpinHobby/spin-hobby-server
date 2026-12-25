import { ValidationPipe, type ArgumentMetadata, type ValidationError } from '@nestjs/common';
import { AppError } from '../errors.js';

interface Problem {
  message: string;
  /** What the website reads instead of the words, for a field whose rule names one (withCode in decorators.ts). */
  code?: string;
}

/** The first human-readable problem in a (possibly nested) validation error tree. */
function firstProblem(errors: ValidationError[]): Problem | null {
  for (const error of errors) {
    const [own] = Object.entries(error.constraints ?? {});
    if (own) {
      const [rule, message] = own;
      const context = error.contexts?.[rule] as { code?: string } | undefined;
      return { message, code: context?.code };
    }
    const nested = firstProblem(error.children ?? []);
    if (nested) return nested;
  }
  return null;
}

/**
 * Validates request bodies and queries against their DTO class.
 *
 *  - Fields the DTO doesn't declare are dropped, never rejected (the API has always ignored extras).
 *  - The first problem is reported as an AppError (HTTP 400, `{ success: false, error }`), the same
 *    shape every other error in the API uses, with a `code` when the field's rule names one.
 *  - A body that isn't a JSON object is refused outright (unless the DTO sets `allowEmptyBody`).
 */
export class AppValidationPipe extends ValidationPipe {
  constructor() {
    super({
      whitelist: true,
      transform: true,
      stopAtFirstError: true,
      exceptionFactory: (errors) => {
        const problem = firstProblem(errors);
        return new AppError(problem?.message ?? 'Invalid request.', 400, problem?.code);
      },
    });
  }

  override async transform(value: unknown, metadata: ArgumentMetadata) {
    const hasDto = metadata.type === 'body' && metadata.metatype && metadata.metatype !== Object;
    // A DTO can say "no body is fine" with `static readonly allowEmptyBody = true` (see RefundOrderDto).
    const allowsEmpty = (metadata.metatype as { allowEmptyBody?: boolean } | undefined)
      ?.allowEmptyBody;
    if (hasDto && allowsEmpty && (value === undefined || value === null)) value = {};
    if (hasDto && (!value || typeof value !== 'object' || Array.isArray(value))) {
      throw new AppError('Expected a JSON object.');
    }
    return super.transform(value, metadata);
  }
}
