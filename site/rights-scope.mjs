import { AccountAddress } from '@concordium/web-sdk';
import { MAX_LICENSEE_BYTES } from './limits.mjs';

export class VerificationError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = 'VerificationError';
    this.code = code;
  }
}

export function ensure(condition, code, message) {
  if (!condition) throw new VerificationError(code, message);
}

export function plainObject(value) {
  return value !== null && typeof value === 'object' &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

const encoder = new TextEncoder();

function field(value, name, limit) {
  const text = typeof value === 'string' ? value.trim().normalize('NFC') : '';
  ensure(text && encoder.encode(text).length <= limit && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(text),
    'INVALID_INPUT', `Enter ${name} as a single line of up to ${limit} UTF-8 bytes.`);
  return text;
}

function account(value) {
  try {
    return AccountAddress.toBase58(AccountAddress.fromBase58(value.trim()));
  } catch (error) {
    throw new VerificationError('INVALID_INPUT', 'Enter the creator’s valid Concordium account address.', { cause: error });
  }
}

function date(value, name) {
  const text = typeof value === 'string' ? value.trim() : '';
  const parsed = new Date(`${text}T00:00:00.000Z`);
  ensure(/^\d{4}-\d{2}-\d{2}$/.test(text) && Number.isFinite(+parsed) &&
    parsed.toISOString().slice(0, 10) === text && +parsed >= 0, 'INVALID_INPUT', `Enter a valid ${name}.`);
  return text;
}

export function normalizeRightsScope(input, { requireAgreement = false } = {}) {
  const start = date(input?.start, 'start date');
  const endExclusive = date(input?.endExclusive, 'exclusive end date');
  ensure(start < endExclusive, 'INVALID_INPUT', 'The exclusive end date must come after the start.');
  return {
    creator: account(input.creator),
    licensee: field(input.licensee, 'the licensee name', MAX_LICENSEE_BYTES),
    channel: field(input.channel, 'the channel', 32),
    territory: field(input.territory, 'the territory', 32),
    start,
    endExclusive,
    ...(requireAgreement ? { agreementRef: field(input.agreementRef, 'the agreement reference', 180) } : {}),
  };
}

export const utcDay = (value) => BigInt(Date.parse(`${value}T00:00:00.000Z`));

export function checkReleaseWindow(end, { mode = 'release', now = Date.now(), chainTimeMs = 0 } = {}) {
  ensure(mode === 'release' || mode === 'historical', 'INVALID_INPUT', 'Choose a current release or historical grant check.');
  ensure(Number.isSafeInteger(now) && now >= 0 && Number.isSafeInteger(chainTimeMs) && chainTimeMs >= 0,
    'INVALID_INPUT', 'The verification clock is unavailable.');
  ensure(mode === 'historical' || BigInt(Math.max(now, chainTimeMs)) < end, 'EXPIRED',
    'The requested campaign window has ended. It cannot be cleared for release.');
}
