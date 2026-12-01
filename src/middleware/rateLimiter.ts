import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import type { Request } from 'express';

/**
 * Rate limiters:
 * - Login: 15/min
 * - OTP: 5/min
 * - API: 300/min for mutating API calls
 * - Signed URL: 30/min
 */

export const authLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: {
      code: 'RATE_LIMITED',
      message: 'Too many login attempts. Please try again in 1 minute.',
    },
  },
});

/** Register page "email already registered" check: enough for typing, too low for bulk lookups. */
export const emailCheckLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: {
      code: 'RATE_LIMITED',
      message: 'Too many email checks. Please wait 1 minute.',
    },
  },
});

export const GCASH_REFERENCE_CHECKS_PER_MINUTE = 30;

/**
 * Budget key for the live GCash reference check: the signed-in customer, NOT the IP address.
 * Customers on the same Wi-Fi/NAT share one IP, so an IP key let one customer use up everyone's
 * checks (QA 2026-12-01). The route authenticates before this limiter runs; the IP fallback is
 * only a safety net. (Every POST also still counts toward the global per-IP apiLimiter.)
 */
export function gcashReferenceCheckKey(req: Request) {
  return req.userId ? `customer:${req.userId}` : `ip:${ipKeyGenerator(req.ip ?? '')}`;
}

/** Live GCash reference "already used?" check: enough for typing and OCR, too low for bulk lookups. */
export const gcashReferenceCheckLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: GCASH_REFERENCE_CHECKS_PER_MINUTE,
  keyGenerator: gcashReferenceCheckKey,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: {
      code: 'RATE_LIMITED',
      message: 'Too many reference checks. Please wait 1 minute.',
    },
  },
});

export const otpLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: {
      code: 'RATE_LIMITED',
      message: 'Too many OTP requests. Please wait 1 minute.',
    },
  },
});

export const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 300,
  skip: (req) => ['GET', 'HEAD', 'OPTIONS'].includes(req.method),
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: {
      code: 'RATE_LIMITED',
      message: 'Too many requests. Please slow down.',
    },
  },
});

export const signedUrlLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: {
      code: 'RATE_LIMITED',
      message: 'Too many upload requests. Please try again shortly.',
    },
  },
});
