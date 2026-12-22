import { Request, Response, NextFunction } from "express";
import { logger } from "../utils/logger";
import { captureException } from "../config/sentry";
import { ApiResponse } from "../utils/response";
import { env } from "../config/env";

/**
 * AppError - Custom error class for operational errors
 *
 * Purpose:
 * - Distinguish operational errors (expected) from programmer errors (unexpected)
 * - Provide status codes for HTTP responses
 * - Enable structured error handling
 *
 * Operational Errors (expected):
 * - 400 Bad Request (validation failures)
 * - 401 Unauthorized (authentication required)
 * - 403 Forbidden (insufficient permissions)
 * - 404 Not Found (resource doesn't exist)
 * - 409 Conflict (duplicate key, constraint violation)
 * - 429 Too Many Requests (rate limit exceeded)
 *
 * Programmer Errors (unexpected):
 * - Syntax errors, type errors
 * - Unhandled promise rejections
 * - Memory leaks, segfaults
 * - Should be caught in development/testing
 *
 * @example
 * if (!user) {
 *   throw new AppError(404, 'User not found');
 * }
 *
 * if (slug exists) {
 *   throw new AppError(409, 'Slug already taken');
 * }
 */
export class AppError extends Error {
  /**
   * Create a new operational error
   *
   * @param statusCode - HTTP status code (400, 401, 404, etc.)
   * @param message - Human-readable error message
   * @param isOperational - True for expected errors (default), false for programmer errors
   */
  constructor(
    public statusCode: number,
    public message: string,
    public isOperational: boolean = true,
  ) {
    super(message);
    Object.setPrototypeOf(this, AppError.prototype);
    Error.captureStackTrace(this, this.constructor);
  }
}

/**
 * Global error handler middleware
 *
 * Purpose:
 * - Catch all errors from route handlers and middleware
 * - Log errors for monitoring and debugging
 * - Send errors to Sentry for tracking
 * - Return consistent error responses
 * - Handle framework-specific errors (Prisma, JWT, etc.)
 *
 * Error Handling Strategy:
 * 1. Log all errors locally
 * 2. Send unexpected/server errors to Sentry
 * 3. Convert framework errors to standard responses
 * 4. Return appropriate HTTP status codes
 *
 * Sentry Integration:
 * - Operational 400-level errors: Not sent (expected)
 * - 500-level errors: Sent (unexpected)
 * - Programmer errors: Always sent
 *
 * Framework Errors Handled:
 * - Prisma: P2002 (unique constraint), P2025 (not found)
 * - JWT: JsonWebTokenError, TokenExpiredError
 * - Validation: express-validator errors
 *
 * @example
 * // In app.ts
 * app.use(errorHandler);
 *
 * // Errors are caught automatically
 * router.get('/users/:id', async (req, res) => {
 *   const user = await userService.getById(req.params.id);
 *   // If error thrown, errorHandler catches it
 * });
 */
export const errorHandler = (
  err: Error | AppError,
  req: Request,
  res: Response,
  _next: NextFunction,
): void => {
  const url = req.originalUrl.split("?", 1)[0];
  const requestMeta = {
    url,
    method: req.method,
    requestId: (req as any).requestId,
  };

  const includeStack = env.NODE_ENV !== "production" && env.NODE_ENV !== "test";

  const asErrorLike = (e: any) =>
    includeStack
      ? e
      : {
          name: e?.name,
          message: e?.message,
          code: e?.code,
        };

  // Log errors (keep test output clean; avoid error-level logs for expected 4xx)
  if (err instanceof AppError) {
    const isServerSide = err.statusCode >= 500 || !err.isOperational;
    if (isServerSide) {
      logger.error("Request failed", asErrorLike(err), {
        ...requestMeta,
        statusCode: err.statusCode,
        isOperational: err.isOperational,
      });
    } else {
      logger.warn("Request rejected", {
        ...requestMeta,
        statusCode: err.statusCode,
        err: {
          name: err.name,
          message: err.message,
        },
      });
    }
  } else if (err.name === "PrismaClientKnownRequestError") {
    const prismaError = err as any;
    const code = prismaError.code;
    const isExpected = code === "P2002" || code === "P2025";

    if (isExpected) {
      logger.warn("Database request rejected", {
        ...requestMeta,
        err: {
          name: prismaError.name,
          code,
          target: prismaError.meta?.target,
        },
      });
    } else {
      logger.error("Database request failed", asErrorLike(prismaError), {
        ...requestMeta,
        prismaCode: code,
      });
    }
  } else {
    logger.error("Unhandled error", asErrorLike(err), requestMeta);
  }

  // Send to Sentry (non-operational errors only)
  if (err instanceof AppError) {
    // Operational errors (400-level) are expected, don't send to Sentry
    if (!err.isOperational || err.statusCode >= 500) {
      captureException(err, {
        url,
        method: req.method,
        statusCode: err.statusCode,
      });
    }
  } else {
    // Unexpected errors always go to Sentry
    captureException(err, {
      url,
      method: req.method,
    });
  }

  // Handle AppError
  if (err instanceof AppError) {
    const hideDetails = env.NODE_ENV === "production" &&
      (err.statusCode >= 500 || !err.isOperational);
    ApiResponse.error(res, hideDetails ? "Internal server error" : err.message, err.statusCode);
    return;
  }

  // Handle Prisma errors
  if (err.name === "PrismaClientKnownRequestError") {
    const prismaError = err as any;

    if (prismaError.code === "P2002") {
      ApiResponse.conflict(res, "A record with this value already exists");
      return;
    }

    if (prismaError.code === "P2025") {
      ApiResponse.notFound(res, "Record not found");
      return;
    }
  }

  // Handle validation errors
  if (err.name === "ValidationError") {
    ApiResponse.badRequest(res, "Validation failed", err.message);
    return;
  }

  // Handle JWT errors
  if (err.name === "JsonWebTokenError") {
    ApiResponse.unauthorized(res, "Invalid token");
    return;
  }

  if (err.name === "TokenExpiredError") {
    ApiResponse.unauthorized(res, "Token expired");
    return;
  }

  // Default error
  const statusCode = 500;
  const message =
    env.NODE_ENV === "production"
      ? "Internal server error"
      : err.message;

  ApiResponse.error(res, message, statusCode);
};

// Not found handler
export const notFoundHandler = (
  _req: Request,
  res: Response,
  _next: NextFunction,
): void => {
  ApiResponse.notFound(res, "Route not found");
};

// Async handler wrapper
export const asyncHandler = (
  fn: (req: Request, res: Response, next: NextFunction) => Promise<any>,
) => {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
};
