import jwt from 'jsonwebtoken';
import { describe, expect, it } from 'vitest';

import { env } from '../../src/config/env.js';
import { AuthenticationError } from '../../src/errors/index.js';
import { signAccessToken, verifyAccessToken } from '../../src/lib/jwt.js';

describe('jwt helpers', () => {
  const user = {
    id: '11111111-1111-4111-8111-111111111111',
    email: 'user@example.com',
    role: 'student' as const,
  };

  it('signs and verifies a valid access token', () => {
    const token = signAccessToken(user);
    const payload = verifyAccessToken(token);

    expect(payload.sub).toBe(user.id);
    expect(payload.email).toBe(user.email);
    expect(payload.role).toBe(user.role);
    expect(payload.type).toBe('access');
  });

  it('throws AuthenticationError for an expired token', () => {
    const expired = jwt.sign(
      { sub: user.id, email: user.email, role: user.role, type: 'access' },
      env.JWT_ACCESS_SECRET,
      { algorithm: 'HS256', expiresIn: -10 },
    );

    expect(() => verifyAccessToken(expired)).toThrow(AuthenticationError);
    expect(() => verifyAccessToken(expired)).toThrow('Access token has expired');
  });

  it('throws AuthenticationError for wrong secret or malformed token', () => {
    const wrongSecret = jwt.sign(
      { sub: user.id, email: user.email, role: user.role, type: 'access' },
      'different-secret-value-at-least-32-chars',
      { algorithm: 'HS256', expiresIn: '1h' },
    );

    expect(() => verifyAccessToken(wrongSecret)).toThrow(AuthenticationError);
    expect(() => verifyAccessToken('not-a-jwt')).toThrow('Access token is invalid');
  });

  it('rejects tokens with missing claims, wrong type, or unknown role', () => {
    const wrongType = jwt.sign(
      { sub: user.id, email: user.email, role: user.role, type: 'refresh' },
      env.JWT_ACCESS_SECRET,
      { algorithm: 'HS256', expiresIn: '1h' },
    );
    const badRole = jwt.sign(
      { sub: user.id, email: user.email, role: 'superadmin', type: 'access' },
      env.JWT_ACCESS_SECRET,
      { algorithm: 'HS256', expiresIn: '1h' },
    );
    const missingEmail = jwt.sign(
      { sub: user.id, role: user.role, type: 'access' },
      env.JWT_ACCESS_SECRET,
      { algorithm: 'HS256', expiresIn: '1h' },
    );

    expect(() => verifyAccessToken(wrongType)).toThrow('Access token is invalid');
    expect(() => verifyAccessToken(badRole)).toThrow('Access token is invalid');
    expect(() => verifyAccessToken(missingEmail)).toThrow('Access token is invalid');
  });
});
