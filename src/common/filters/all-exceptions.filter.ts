import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Error as MongooseError } from 'mongoose';
import { isDuplicateKeyError } from '../utils/mongo-errors';

export interface ErrorResponseBody {
  success: false;
  statusCode: number;
  error: string;
  message: string | string[];
  /** Machine-readable reason, when the thrown exception provides one. */
  code?: string;
  /** The record as it is now, on a 409 VERSION_CONFLICT (offline sync). */
  current?: unknown;
  path: string;
  timestamp: string;
}

/**
 * Single place that shapes every error response. Keeps the
 * `statusCode / message / error` fields clients already rely on, and never
 * leaks internal/database error details for unexpected failures.
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const request = ctx.getRequest();
    const response = ctx.getResponse();

    const { statusCode, message, code, current } = this.resolve(exception);

    if (statusCode >= HttpStatus.INTERNAL_SERVER_ERROR) {
      this.logger.error(
        `${request.method} ${request.url}`,
        exception instanceof Error ? exception.stack : String(exception),
      );
    }

    const body: ErrorResponseBody = {
      success: false,
      statusCode,
      error: HttpStatus[statusCode]?.replace(/_/g, ' ') ?? 'Error',
      message,
      ...(code ? { code } : {}),
      ...(current !== undefined ? { current } : {}),
      path: request.url,
      timestamp: new Date().toISOString(),
    };
    response.status(statusCode).json(body);
  }

  private resolve(exception: unknown): {
    statusCode: number;
    message: string | string[];
    code?: string;
    current?: unknown;
  } {
    if (exception instanceof HttpException) {
      const res = exception.getResponse();
      const message =
        typeof res === 'string'
          ? res
          : (res as { message?: string | string[] }).message ??
            exception.message;
      const code =
        typeof res === 'object' &&
        typeof (res as { code?: unknown }).code === 'string'
          ? (res as { code: string }).code
          : undefined;
      const current =
        typeof res === 'object' && res !== null && 'current' in res
          ? (res as { current: unknown }).current
          : undefined;
      return { statusCode: exception.getStatus(), message, code, current };
    }
    if (isDuplicateKeyError(exception)) {
      return {
        statusCode: HttpStatus.CONFLICT,
        message: 'Resource already exists',
      };
    }
    if (exception instanceof MongooseError.CastError) {
      return {
        statusCode: HttpStatus.BAD_REQUEST,
        message: `Invalid value for ${exception.path}`,
      };
    }
    if (exception instanceof MongooseError.ValidationError) {
      return {
        statusCode: HttpStatus.BAD_REQUEST,
        message: Object.values(exception.errors).map((e) => e.message),
      };
    }
    return {
      statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
      message: 'Internal server error',
    };
  }
}
