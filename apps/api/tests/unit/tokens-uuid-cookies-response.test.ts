import type { Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';

import { ValidationError } from '../../src/errors/index.js';
import {
  clearRefreshCookie,
  getRefreshCookie,
  REFRESH_COOKIE_NAME,
  setRefreshCookie,
} from '../../src/lib/cookies.js';
import { respond, respondError } from '../../src/lib/response.js';
import { generateToken, hashToken } from '../../src/lib/tokens.js';
import { isValidUuid } from '../../src/lib/uuid.js';

describe('tokens helpers', () => {
  it('generates URL-safe unique tokens of expected entropy', () => {
    const a = generateToken();
    const b = generateToken();
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(a.length).toBeGreaterThanOrEqual(42);
    expect(generateToken(48).length).toBe(64);
  });

  it('hashes tokens deterministically with SHA-256 hex', () => {
    const token = 'sample-token';
    expect(hashToken(token)).toBe(hashToken(token));
    expect(hashToken(token)).not.toBe(hashToken('other-token'));
    expect(hashToken(token)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('isValidUuid', () => {
  it('accepts valid UUIDs (case-insensitive) and rejects malformed values', () => {
    expect(isValidUuid('550e8400-e29b-41d4-a716-446655440000')).toBe(true);
    expect(isValidUuid('550E8400-E29B-41D4-A716-446655440000')).toBe(true);
    expect(isValidUuid('not-a-uuid')).toBe(false);
    expect(isValidUuid('')).toBe(false);
    expect(isValidUuid('550e8400e29b41d4a716446655440000')).toBe(false);
  });
});

describe('response helpers', () => {
  function mockRes() {
    const json = vi.fn();
    const status = vi.fn().mockReturnValue({ json });
    return { res: { status } as unknown as Response, status, json };
  }

  it('writes the standard success envelope', () => {
    const { res, status, json } = mockRes();
    respond(res, 201, { ok: true });
    expect(status).toHaveBeenCalledWith(201);
    expect(json).toHaveBeenCalledWith({ success: true, data: { ok: true } });
  });

  it('writes error envelope omitting details when empty and including when present', () => {
    const first = mockRes();
    respondError(first.res, new ValidationError('Bad input'));
    expect(first.status).toHaveBeenCalledWith(400);
    expect(first.json).toHaveBeenCalledWith({
      success: false,
      error: { code: 'VALIDATION_ERROR', message: 'Bad input' },
    });

    const second = mockRes();
    respondError(
      second.res,
      new ValidationError('Bad input', [{ path: 'email', message: 'Invalid email' }]),
    );
    expect(second.json).toHaveBeenCalledWith({
      success: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Bad input',
        details: [{ path: 'email', message: 'Invalid email' }],
      },
    });
  });
});

describe('cookie helpers', () => {
  it('sets and clears HTTP-only path-scoped refresh cookie', () => {
    const expires = new Date('2030-01-01T00:00:00.000Z');
    const cookie = vi.fn();
    const clearCookie = vi.fn();
    const res = { cookie, clearCookie } as unknown as Response;

    setRefreshCookie(res, 'raw-refresh', expires);
    expect(cookie).toHaveBeenCalledWith(
      REFRESH_COOKIE_NAME,
      'raw-refresh',
      expect.objectContaining({
        httpOnly: true,
        path: '/api/v1/auth',
        expires,
      }),
    );

    clearRefreshCookie(res);
    expect(clearCookie).toHaveBeenCalledWith(
      REFRESH_COOKIE_NAME,
      expect.objectContaining({
        httpOnly: true,
        path: '/api/v1/auth',
      }),
    );
  });

  it('reads only non-empty string refresh cookies', () => {
    expect(getRefreshCookie({ cookies: { [REFRESH_COOKIE_NAME]: 'abc' } } as Request)).toBe('abc');
    expect(getRefreshCookie({ cookies: { [REFRESH_COOKIE_NAME]: '' } } as Request)).toBeUndefined();
    expect(getRefreshCookie({ cookies: {} } as Request)).toBeUndefined();
    expect(getRefreshCookie({} as Request)).toBeUndefined();
  });
});
