import { ArgumentsHost, Catch, ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import type { Response } from 'express';
import { AppError } from '../errors.js';
import { reportError } from '../../integrations/sentry/sentry.js';

/** Every error leaves as { success: false, error, code? } - the shape the storefront and admin expect. */
@Catch()
export class JsonErrorFilter implements ExceptionFilter {
  private readonly logger = new Logger('Errors');

  catch(exception: unknown, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse<Response>();
    if (exception instanceof AppError) {
      const wait = exception.extra?.retryAfterSeconds;
      if (exception.status === 429 && typeof wait === 'number')
        res.setHeader('Retry-After', String(wait));
      res.status(exception.status).json({
        success: false,
        error: exception.message,
        ...(exception.code ? { code: exception.code } : {}),
        ...exception.extra,
      });
      return;
    }
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const body = exception.getResponse();
      const message =
        status === 404
          ? 'Route not found.'
          : typeof body === 'string'
            ? body
            : ((body as { message?: string } | null)?.message ?? exception.message);
      res.status(status).json({
        success: false,
        error: Array.isArray(message) ? message.join(' ') : String(message),
      });
      return;
    }
    // A request the body parser refused (too large, broken JSON, unknown charset): the client's mistake, not the server's. Such errors
    // carry a 4xx status and expose: true (http-errors); answer with that status, without an error log or a Sentry event.
    const clientError = exception as {
      status?: unknown;
      expose?: unknown;
      message?: unknown;
    } | null;
    if (
      clientError &&
      typeof clientError === 'object' &&
      clientError.expose === true &&
      typeof clientError.status === 'number' &&
      clientError.status >= 400 &&
      clientError.status < 500
    ) {
      res.status(clientError.status).json({
        success: false,
        error:
          clientError.status === 413
            ? 'The request is too large.'
            : 'The request could not be read.',
      });
      return;
    }
    // Postgres constraint messages are useful to staff but not safe to echo verbatim; log them instead.
    const requestId = res.locals?.requestId as string | undefined;
    this.logger.error(
      `${requestId ? `[${requestId}] ` : ''}${exception instanceof Error ? (exception.stack ?? exception.message) : String(exception)}`,
    );
    reportError(exception, requestId);
    res.status(500).json({
      success: false,
      error: 'An unexpected server error occurred.',
      ...(requestId ? { requestId } : {}),
    });
  }
}
