import { DuplicateVideoBusy } from '../lib/duplicates/leases';
import { apiError } from '../lib/api-error';
import { Context } from 'hono';
import { reportServerError, requestIdOf } from '@al-ummah/shared-types';
import { logger } from '../lib/logger';
import { markErrorLogged } from './logging';

/**
 * Detect if we're running in development mode
 *
 * Checks multiple indicators:
 * 1. Wrangler dev mode (localhost URLs)
 * 2. NODE_ENV environment variable
 * 3. Custom ENVIRONMENT variable
 */
export function isDevelopmentMode(c: Context): boolean {
	// Check 1: URL-based detection (wrangler dev runs on localhost)
	// The parsed hostname, compared exactly: a path or query naming localhost must not count
	let hostname = '';
	try {
		hostname = new URL(c.req.url).hostname;
	} catch {
		hostname = '';
	}
	if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]') {
		return true;
	}

	// Check 2: Environment variable
	const nodeEnv = c.env?.NODE_ENV;
	if (nodeEnv === 'development' || nodeEnv === 'dev') {
		return true;
	}

	// Check 3: Custom environment variable
	const environment = c.env?.ENVIRONMENT;
	if (environment === 'development' || environment === 'dev' || environment === 'preview') {
		return true;
	}

	// Default to production (safe mode)
	return false;
}

/**
 * Extract useful error information
 */
function getErrorDetails(error: any) {
	const details: any = {
		message: error?.message || 'Unknown error',
		name: error?.name || 'Error',
	};

	// Add stack trace if available
	if (error?.stack) {
		details.stack = error.stack.split('\n').map((line: string) => line.trim());
	}

	// Add cause if available (nested errors)
	if (error?.cause) {
		details.cause = getErrorDetails(error.cause);
	}

	// Add any custom properties
	if (error && typeof error === 'object') {
		Object.keys(error).forEach(key => {
			if (!['message', 'name', 'stack', 'cause'].includes(key)) {
				details[key] = error[key];
			}
		});
	}

	return details;
}

/**
 * Format error response based on environment
 */
export function formatErrorResponse(error: any, isDev: boolean) {
	const baseResponse = {
		success: false,
		error: error?.message || 'Internal server error',
	};

	// In development, add detailed debugging information
	if (isDev) {
		return {
			...baseResponse,
			debug: {
				...getErrorDetails(error),
				timestamp: new Date().toISOString(),
				environment: 'development',
			},
		};
	}

	// In production, return minimal safe error
	return baseResponse;
}

/**
 * Determine HTTP status code from error
 */
export function getErrorStatusCode(error: any): number {
	// Check for explicit status code
	if (error?.status && typeof error.status === 'number') {
		return error.status;
	}

	if (error?.statusCode && typeof error.statusCode === 'number') {
		return error.statusCode;
	}

	// Check error name/type
	if (error?.name === 'ValidationError' || error?.name === 'ZodError') {
		return 400;
	}

	if (error?.name === 'UnauthorizedError' || error?.message?.includes('Unauthorized')) {
		return 401;
	}

	if (error?.name === 'ForbiddenError' || error?.message?.includes('Forbidden')) {
		return 403;
	}

	if (error?.name === 'NotFoundError' || error?.message?.includes('not found')) {
		return 404;
	}

	if (error?.name === 'ConflictError' || error?.message?.includes('already exists')) {
		return 409;
	}

	// Default to 500 for unknown errors
	return 500;
}

/**
 * Global error handler middleware
 *
 * Catches all unhandled errors and returns formatted responses.
 * In development: Returns detailed error information with stack traces.
 * In production: Returns safe, minimal error messages.
 *
 * Usage: Add as the LAST middleware in the chain (after all other middleware)
 *
 * @example
 * import { errorHandler } from './middleware/error-handler';
 * app.onError(errorHandler);
 */
export function errorHandler(err: Error, c: Context) {
	if (err instanceof DuplicateVideoBusy) return apiError(c, 409, 'job_in_progress');
	const isDev = isDevelopmentMode(c);
	const statusCode = getErrorStatusCode(err);

	// 5xx: one error line with the stack (the request summary then stays quiet).
	// 4xx thrown as errors (not found, validation) are expected: debug only.
	const context = { error: err, statusCode, method: c.req.method, path: c.req.path, ray: c.req.header('cf-ray') || undefined };
	if (statusCode >= 500) {
		logger.error(`[ERROR HANDLER] ${err.name}: ${err.message}`, context);
		markErrorLogged(c);
	} else {
		logger.debug(`[ERROR HANDLER] ${err.name}: ${err.message}`, context);
	}

	// Transient errors (a lost write race, ConcurrentUpdateError) say when to retry
	const retryAfter = (err as { retryAfterSeconds?: unknown })?.retryAfterSeconds;
	if (typeof retryAfter === 'number' && retryAfter > 0) c.header('Retry-After', String(retryAfter));

	// Server errors go to the admin Errors page; the client gets only a reference (X-Error-Ref)
	let reference: string | undefined;
	if (statusCode >= 500) {
		let ctx: { waitUntil(p: Promise<unknown>): void } | undefined;
		try {
			ctx = c.executionCtx;
		} catch {
			ctx = undefined;
		}
		reference = reportServerError('api-videos', (c.env ?? {}) as never, ctx, err, {
			route: c.req.path,
			method: c.req.method,
			status: statusCode,
			requestId: requestIdOf(c.req.raw),
		});
		c.header('X-Error-Ref', reference);
	}

	// Format and return error response. A 5xx never carries the exception's text outside
	// development: the envelope gives the person a catalogue message and the reference.
	const formatted = formatErrorResponse(err, isDev);
	const response = statusCode >= 500 && !isDev ? { ...formatted, error: 'Internal server error' } : formatted;
	return c.json(reference ? { ...response, reference } : response, statusCode as any);
}
