'use strict';

const rateLimit = require('express-rate-limit');

function limiter(windowMinutes, max, message) {
  return rateLimit({
    windowMs: windowMinutes * 60 * 1000,
    max: max,
    standardHeaders: true,
    legacyHeaders: false,
    message: { message: message }
  });
}

/* General API: generous enough for normal dashboards but bounded. */
const apiLimiter = limiter(15, 1500, 'Too many requests. Please slow down and try again shortly.');
/* Auth endpoints: 120 requests per 15 minutes per IP. */
const authLimiter = limiter(15, 120, 'Too many authentication attempts. Please wait a few minutes and try again.');
/* Login specifically: 60 attempts per 15 minutes per IP. */
const loginLimiter = limiter(15, 60, 'Too many sign-in attempts. Please wait a few minutes and try again.');
const paymentLimiter = limiter(15, 300, 'Too many payment requests. Please wait a few minutes and try again.');
const chatLimiter = limiter(10, 120, 'Too many chat requests. Please slow down and try again.');
const quizLimiter = limiter(10, 300, 'Too many quiz requests. Please slow down and try again.');
const writeLimiter = limiter(15, 300, 'Too many changes were submitted. Please slow down and try again.');
/* OTP / SMS verification: 30 requests per 15 minutes per IP to protect SMS credit
 * while allowing a forgot-password + phone verification flow. Per-account
 * resend cooldowns and 5-attempt code limits apply on top. */
const otpLimiter = limiter(15, 30, 'Too many verification code requests. Please wait a few minutes and try again.');
/* Public careers / partnership / legal acknowledgement forms: 45 submissions per 15 minutes per IP. */
const publicFormLimiter = limiter(15, 45, 'Too many form submissions. Please wait a few minutes and try again.');

module.exports = {
  apiLimiter,
  authLimiter,
  loginLimiter,
  paymentLimiter,
  chatLimiter,
  quizLimiter,
  writeLimiter,
  otpLimiter,
  publicFormLimiter
};
