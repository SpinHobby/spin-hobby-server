import { HttpException, Logger, type ArgumentsHost } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '../errors.js';
import { JsonErrorFilter } from './json-error.filter.js';

function run(exception: unknown, requestId?: string) {
  const json = vi.fn();
  const res = {
    locals: requestId ? { requestId } : {},
    status: vi.fn((_code: number) => ({ json })),
  };
  new JsonErrorFilter().catch(exception, {
    switchToHttp: () => ({ getResponse: () => res }),
  } as unknown as ArgumentsHost);
  return { status: res.status.mock.calls[0][0], body: json.mock.calls[0][0] };
}

describe('JsonErrorFilter', () => {
  beforeEach(() => {
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  it('keeps the storefront error shape for expected errors', () => {
    expect(run(new AppError('Nope.', 409, 'CODE'))).toEqual({
      status: 409,
      body: { success: false, error: 'Nope.', code: 'CODE' },
    });
    expect(run(new HttpException('x', 404))).toEqual({
      status: 404,
      body: { success: false, error: 'Route not found.' },
    });
  });

  it('hides internals from 500s but gives the caller a request id to quote, and logs it', () => {
    const { status, body } = run(new Error('relation "secret" does not exist'), 'req-123456');
    expect(status).toBe(500);
    expect(body).toEqual({
      success: false,
      error: 'An unexpected server error occurred.',
      requestId: 'req-123456',
    });
    expect(JSON.stringify(body)).not.toContain('secret');
    expect(vi.mocked(Logger.prototype.error).mock.calls[0][0]).toContain('[req-123456]');
  });

  it('answers a body the parser refused with its 4xx status, without logging it as a server error', () => {
    const tooLarge = Object.assign(new Error('request entity too large'), {
      status: 413,
      statusCode: 413,
      expose: true,
      type: 'entity.too.large',
    });
    expect(run(tooLarge)).toEqual({
      status: 413,
      body: { success: false, error: 'The request is too large.' },
    });
    const broken = Object.assign(new SyntaxError('Unexpected token } in JSON'), {
      status: 400,
      expose: true,
      type: 'entity.parse.failed',
    });
    expect(run(broken)).toEqual({
      status: 400,
      body: { success: false, error: 'The request could not be read.' },
    });
    expect(Logger.prototype.error).not.toHaveBeenCalled();
  });

  it('treats an error with a status but not meant for the client as a server error', () => {
    const hidden = Object.assign(new Error('secret'), { status: 400, expose: false });
    expect(run(hidden).status).toBe(500);
    expect(run(Object.assign(new Error('x'), { status: 503, expose: true })).status).toBe(500);
  });

  it('still answers 500s when there is no request id', () => {
    expect(run(new Error('boom')).body).toEqual({
      success: false,
      error: 'An unexpected server error occurred.',
    });
  });
});
