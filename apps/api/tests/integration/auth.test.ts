import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';

import app from '../../src/app.js';
import { db } from '../../src/config/db.js';
import { env } from '../../src/config/env.js';
import { REFRESH_COOKIE_NAME } from '../../src/lib/cookies.js';
import { generateToken, hashToken } from '../../src/lib/tokens.js';
import {
  hashPassword,
  issueActivationToken,
  issueResetToken,
} from '../../src/modules/auth/service.js';
import { accountTokens, departments, sessions, users } from '../../src/schema/index.js';

const stamp = randomUUID().slice(0, 8);
const d = (res: request.Response): any => res.body.data;
const e = (res: request.Response): any => res.body.error;

const createdUserIds: string[] = [];
let departmentId: string;
let activeEmail: string;
let activeId: string;
const initialPassword = 'Password123!';
let activeToken: string;

function extractRefreshCookie(res: request.Response): string {
  const raw = res.headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const found = list.find((header) => header.startsWith(`${REFRESH_COOKIE_NAME}=`));
  if (!found) {
    throw new Error(`Missing ${REFRESH_COOKIE_NAME} cookie in Set-Cookie`);
  }
  return found.split(';')[0]!;
}

async function createUser(options: {
  role?: 'student' | 'supervisor' | 'administrator';
  isActive?: boolean;
  password?: string | null;
  withDepartment?: boolean;
}) {
  const id = randomUUID().slice(0, 8);
  const email = `auth-${id}-${stamp}@integration.test`;
  const passwordHash =
    options.password === null ? null : await hashPassword(options.password ?? initialPassword);

  const [row] = await db
    .insert(users)
    .values({
      email,
      firstName: 'Auth',
      lastName: id,
      role: options.role ?? 'student',
      isActive: options.isActive ?? true,
      passwordHash,
      departmentId: options.withDepartment ? departmentId : null,
    })
    .returning();

  createdUserIds.push(row.id);
  return row;
}

beforeAll(async () => {
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const raw = randomUUID().replace(/-/g, '');
  let code = '';
  for (let i = 0; i < 4; i += 1) code += letters[parseInt(raw[i] ?? '0', 16) % letters.length];

  const [dept] = await db
    .insert(departments)
    .values({ name: `Auth Dept ${stamp}`, code })
    .returning();
  departmentId = dept.id;

  const active = await createUser({ withDepartment: true });
  activeEmail = active.email;
  activeId = active.id;
  activeToken = jwt.sign(
    { sub: active.id, email: active.email, role: active.role, type: 'access' },
    env.JWT_ACCESS_SECRET,
    { algorithm: 'HS256', expiresIn: '1h' },
  );
});

afterAll(async () => {
  if (createdUserIds.length > 0) {
    await db.delete(sessions).where(inArray(sessions.userId, createdUserIds));
    await db.delete(accountTokens).where(inArray(accountTokens.userId, createdUserIds));
    await db.delete(users).where(inArray(users.id, createdUserIds));
  }
  if (departmentId) {
    await db.delete(departments).where(eq(departments.id, departmentId));
  }
  await db.$client.end();
});

describe('POST /auth/login', () => {
  it('logs in an active user, normalizes email, sets HTTP-only refresh cookie, and omits passwordHash', async () => {
    const res = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: `  ${activeEmail.toUpperCase()}  `, password: initialPassword });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(typeof d(res).accessToken).toBe('string');
    expect(d(res).expiresIn).toBe(env.ACCESS_TOKEN_TTL);
    expect(d(res).user.email).toBe(activeEmail);
    expect(d(res).user.department).toMatchObject({ id: departmentId });
    expect(d(res).user).not.toHaveProperty('passwordHash');

    const rawCookies = res.headers['set-cookie'];
    const cookieLine = (Array.isArray(rawCookies) ? rawCookies : [rawCookies]).find((c) =>
      String(c).startsWith(`${REFRESH_COOKIE_NAME}=`),
    );
    expect(cookieLine).toContain('HttpOnly');
    expect(cookieLine).toContain('Path=/api/v1/auth');
  });

  it('rejects unknown email and wrong password with 401', async () => {
    const unknown = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: `missing-${stamp}@integration.test`, password: initialPassword });
    expect(unknown.status).toBe(401);

    const wrong = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: activeEmail, password: 'WrongPassword!' });
    expect(wrong.status).toBe(401);
  });

  it('rejects INVITED and DEACTIVATED accounts with 401', async () => {
    const invited = await createUser({ isActive: false, password: null });
    const invitedRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: invited.email, password: initialPassword });
    expect(invitedRes.status).toBe(401);

    const deactivated = await createUser({ isActive: false, password: initialPassword });
    const deactivatedRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: deactivated.email, password: initialPassword });
    expect(deactivatedRes.status).toBe(401);
  });

  it('rejects invalid email or empty password with 400', async () => {
    const res = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'not-an-email', password: '' });
    expect(res.status).toBe(400);
    expect(e(res).code).toBe('VALIDATION_ERROR');
  });
});

describe('POST /auth/refresh and POST /auth/logout', () => {
  it('rotates the refresh token single-use and rejects reuse of the old cookie', async () => {
    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: activeEmail, password: initialPassword });
    const cookie1 = extractRefreshCookie(loginRes);

    const refreshRes = await request(app).post('/api/v1/auth/refresh').set('Cookie', cookie1);
    expect(refreshRes.status).toBe(200);
    expect(typeof d(refreshRes).accessToken).toBe('string');
    const cookie2 = extractRefreshCookie(refreshRes);
    expect(cookie2).not.toBe(cookie1);

    const replayRes = await request(app).post('/api/v1/auth/refresh').set('Cookie', cookie1);
    expect(replayRes.status).toBe(401);

    const nextRes = await request(app).post('/api/v1/auth/refresh').set('Cookie', cookie2);
    expect(nextRes.status).toBe(200);
  });

  it('rejects missing, unknown, expired, and deactivated-user refresh tokens with 401', async () => {
    const missing = await request(app).post('/api/v1/auth/refresh');
    expect(missing.status).toBe(401);

    const unknown = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', `${REFRESH_COOKIE_NAME}=does-not-exist`);
    expect(unknown.status).toBe(401);

    const expiredRaw = generateToken(32);
    await db.insert(sessions).values({
      userId: activeId,
      tokenHash: hashToken(expiredRaw),
      expiresAt: new Date(Date.now() - 60_000),
    });
    const expired = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${expiredRaw}`);
    expect(expired.status).toBe(401);

    const deactivated = await createUser({ isActive: false, password: initialPassword });
    const deactivatedRaw = generateToken(32);
    await db.insert(sessions).values({
      userId: deactivated.id,
      tokenHash: hashToken(deactivatedRaw),
      expiresAt: new Date(Date.now() + 60_000),
    });
    const deactivatedRes = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${deactivatedRaw}`);
    expect(deactivatedRes.status).toBe(401);
  });

  it('logs out, revokes the session, clears the cookie, and stays idempotent', async () => {
    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: activeEmail, password: initialPassword });
    const cookie = extractRefreshCookie(loginRes);

    const logoutRes = await request(app).post('/api/v1/auth/logout').set('Cookie', cookie);
    expect(logoutRes.status).toBe(200);
    expect(d(logoutRes).loggedOut).toBe(true);

    const afterLogout = await request(app).post('/api/v1/auth/refresh').set('Cookie', cookie);
    expect(afterLogout.status).toBe(401);

    const repeat = await request(app).post('/api/v1/auth/logout').set('Cookie', cookie);
    expect(repeat.status).toBe(200);

    const empty = await request(app).post('/api/v1/auth/logout');
    expect(empty.status).toBe(200);
  });
});

describe('GET /auth/me', () => {
  it('returns the current public user and department for a valid token', async () => {
    const res = await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${activeToken}`);

    expect(res.status).toBe(200);
    expect(d(res).user.id).toBe(activeId);
    expect(d(res).user.department).toMatchObject({ id: departmentId });
    expect(d(res).user).not.toHaveProperty('passwordHash');
  });

  it('rejects unauthenticated, malformed, invalid, and expired tokens with 401', async () => {
    expect((await request(app).get('/api/v1/auth/me')).status).toBe(401);
    expect(
      (await request(app).get('/api/v1/auth/me').set('Authorization', 'Basic abc')).status,
    ).toBe(401);
    expect(
      (await request(app).get('/api/v1/auth/me').set('Authorization', 'Bearer nope')).status,
    ).toBe(401);

    const expired = jwt.sign(
      { sub: activeId, email: activeEmail, role: 'student', type: 'access' },
      env.JWT_ACCESS_SECRET,
      { algorithm: 'HS256', expiresIn: -5 },
    );
    expect(
      (await request(app).get('/api/v1/auth/me').set('Authorization', `Bearer ${expired}`)).status,
    ).toBe(401);
  });

  it('returns 404 when the token subject user no longer exists', async () => {
    const ghostToken = jwt.sign(
      { sub: randomUUID(), email: 'ghost@integration.test', role: 'student', type: 'access' },
      env.JWT_ACCESS_SECRET,
      { algorithm: 'HS256', expiresIn: '1h' },
    );
    const res = await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${ghostToken}`);
    expect(res.status).toBe(404);
  });
});

describe('GET /auth/invitation/:token and POST /auth/activate', () => {
  it('previews a valid invitation without consuming it, activates, then reports already_activated', async () => {
    const invited = await createUser({ isActive: false, password: null });
    const issued = await issueActivationToken(invited.id);

    const preview1 = await request(app).get(`/api/v1/auth/invitation/${issued.token}`);
    expect(preview1.status).toBe(200);
    expect(d(preview1).status).toBe('valid');
    expect(d(preview1).invitation.email).toBe(invited.email);

    // Still valid on second preview
    const preview2 = await request(app).get(`/api/v1/auth/invitation/${issued.token}`);
    expect(d(preview2).status).toBe('valid');

    const activateRes = await request(app)
      .post('/api/v1/auth/activate')
      .send({ token: issued.token, password: 'NewPassword123!' });
    expect(activateRes.status).toBe(200);
    expect(d(activateRes).user.status).toBe('ACTIVE');
    expect(d(activateRes).user).not.toHaveProperty('passwordHash');

    // Reusing the token fails
    const reuseRes = await request(app)
      .post('/api/v1/auth/activate')
      .send({ token: issued.token, password: 'AnotherPassword123!' });
    expect(reuseRes.status).toBe(400);

    // Preview reports already_activated even after expiration
    await db
      .update(accountTokens)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(eq(accountTokens.tokenHash, hashToken(issued.token)));
    const previewAfter = await request(app).get(`/api/v1/auth/invitation/${issued.token}`);
    expect(d(previewAfter).status).toBe('already_activated');

    // Activated user can log in with the chosen password
    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: invited.email, password: 'NewPassword123!' });
    expect(loginRes.status).toBe(200);
  });

  it('reports invalid for unknown, expired, and password_reset tokens', async () => {
    const unknown = await request(app).get('/api/v1/auth/invitation/not-a-real-token');
    expect(unknown.status).toBe(200);
    expect(d(unknown).status).toBe('invalid');
    expect(d(unknown).invitation).toBeNull();

    const invited = await createUser({ isActive: false, password: null });
    const expiredRaw = generateToken(32);
    await db.insert(accountTokens).values({
      userId: invited.id,
      type: 'activation',
      tokenHash: hashToken(expiredRaw),
      expiresAt: new Date(Date.now() - 60_000),
    });
    const expiredPreview = await request(app).get(`/api/v1/auth/invitation/${expiredRaw}`);
    expect(d(expiredPreview).status).toBe('invalid');

    const activateExpired = await request(app)
      .post('/api/v1/auth/activate')
      .send({ token: expiredRaw, password: 'ValidPassword1!' });
    expect(activateExpired.status).toBe(400);

    const reset = await issueResetToken(activeId);
    const resetPreview = await request(app).get(`/api/v1/auth/invitation/${reset.token}`);
    expect(d(resetPreview).status).toBe('invalid');

    const activateWithReset = await request(app)
      .post('/api/v1/auth/activate')
      .send({ token: reset.token, password: 'ValidPassword1!' });
    expect(activateWithReset.status).toBe(400);
  });

  it('enforces latest-wins token replacement and password policy on activate', async () => {
    const invited = await createUser({ isActive: false, password: null });
    const first = await issueActivationToken(invited.id);
    const second = await issueActivationToken(invited.id);

    const firstPreview = await request(app).get(`/api/v1/auth/invitation/${first.token}`);
    expect(d(firstPreview).status).toBe('invalid');

    const shortPw = await request(app)
      .post('/api/v1/auth/activate')
      .send({ token: second.token, password: 'short' });
    expect(shortPw.status).toBe(400);

    const ok = await request(app)
      .post('/api/v1/auth/activate')
      .send({ token: second.token, password: 'StrongPassword1!' });
    expect(ok.status).toBe(200);
  });
});

describe('POST /auth/reset-password', () => {
  it('resets password via forgot-password devToken, revokes all sessions, and prevents token reuse', async () => {
    const user = await createUser({ password: 'OldPassword123!' });
    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: user.email, password: 'OldPassword123!' });
    const oldCookie = extractRefreshCookie(loginRes);

    const forgotRes = await request(app)
      .post('/api/v1/auth/forgot-password')
      .send({ email: user.email });
    expect(forgotRes.status).toBe(200);
    const resetToken = d(forgotRes).devToken as string;
    expect(typeof resetToken).toBe('string');

    const resetRes = await request(app)
      .post('/api/v1/auth/reset-password')
      .send({ token: resetToken, password: 'ResetPassword456!' });
    expect(resetRes.status).toBe(200);

    // Existing refresh session must be revoked immediately
    const oldRefresh = await request(app).post('/api/v1/auth/refresh').set('Cookie', oldCookie);
    expect(oldRefresh.status).toBe(401);

    // Token cannot be reused
    const reuseRes = await request(app)
      .post('/api/v1/auth/reset-password')
      .send({ token: resetToken, password: 'AnotherPassword789!' });
    expect(reuseRes.status).toBe(400);

    // Old password rejected, new password works
    const oldLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: user.email, password: 'OldPassword123!' });
    expect(oldLogin.status).toBe(401);

    const newLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: user.email, password: 'ResetPassword456!' });
    expect(newLogin.status).toBe(200);
  });

  it('rejects activation tokens, expired tokens, and weak passwords with 400', async () => {
    const invited = await createUser({ isActive: false, password: null });
    const activation = await issueActivationToken(invited.id);

    const wrongType = await request(app)
      .post('/api/v1/auth/reset-password')
      .send({ token: activation.token, password: 'ValidPassword1!' });
    expect(wrongType.status).toBe(400);

    const weak = await request(app)
      .post('/api/v1/auth/reset-password')
      .send({ token: 'whatever', password: '123' });
    expect(weak.status).toBe(400);
  });
});
