import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';

import app from '../../src/app.js';
import { db } from '../../src/config/db.js';
import { env } from '../../src/config/env.js';
import { REFRESH_COOKIE_NAME } from '../../src/lib/cookies.js';
import type { Role } from '../../src/lib/roles.js';
import { hashPassword } from '../../src/modules/auth/service.js';
import { accountTokens, sessions, users } from '../../src/schema/index.js';

interface TestUser {
  id: string;
  email: string;
  role: Role;
  token: string;
}

const stamp = randomUUID().slice(0, 8);
const d = (res: request.Response): any => res.body.data;
const auth = (user: TestUser): { Authorization: string } => ({
  Authorization: `Bearer ${user.token}`,
});

const createdUserIds: string[] = [];

function tokenFor(user: { id: string; email: string; role: string }): string {
  return jwt.sign(
    { sub: user.id, email: user.email, role: user.role, type: 'access' },
    env.JWT_ACCESS_SECRET,
    { algorithm: 'HS256', expiresIn: '1h' },
  );
}

async function createUser(
  role: Role,
  options: { isActive?: boolean; password?: string | null; firstName?: string } = {},
): Promise<TestUser> {
  const id = randomUUID().slice(0, 8);
  const passwordHash =
    options.password === null ? null : await hashPassword(options.password ?? 'Password123!');
  const [row] = await db
    .insert(users)
    .values({
      email: `ulife-${role}-${id}-${stamp}@integration.test`,
      firstName: options.firstName ?? 'Life',
      lastName: id,
      role,
      isActive: options.isActive ?? true,
      passwordHash,
    })
    .returning();
  createdUserIds.push(row.id);
  return { id: row.id, email: row.email, role, token: tokenFor(row) };
}

let admin: TestUser;
let student: TestUser;
let supervisor: TestUser;

beforeAll(async () => {
  admin = await createUser('administrator', { firstName: `AdminSearch${stamp}` });
  student = await createUser('student');
  supervisor = await createUser('supervisor');
});

afterAll(async () => {
  if (createdUserIds.length > 0) {
    await db.delete(sessions).where(inArray(sessions.userId, createdUserIds));
    await db.delete(accountTokens).where(inArray(accountTokens.userId, createdUserIds));
    await db.delete(users).where(inArray(users.id, createdUserIds));
  }
  await db.$client.end();
});

describe('users RBAC', () => {
  it('forbids students and supervisors on every /users endpoint (403)', async () => {
    for (const caller of [student, supervisor]) {
      expect((await request(app).get('/api/v1/users').set(auth(caller))).status).toBe(403);
      expect((await request(app).get(`/api/v1/users/${student.id}`).set(auth(caller))).status).toBe(
        403,
      );
      expect(
        (
          await request(app)
            .post('/api/v1/users')
            .set(auth(caller))
            .send({ firstName: 'A', lastName: 'B', email: `x-${stamp}@test.local`, role: 'supervisor' })
        ).status,
      ).toBe(403);
      expect(
        (
          await request(app)
            .patch(`/api/v1/users/${student.id}`)
            .set(auth(caller))
            .send({ firstName: 'Nope' })
        ).status,
      ).toBe(403);
      expect(
        (await request(app).post(`/api/v1/users/${student.id}/invite`).set(auth(caller))).status,
      ).toBe(403);
      expect(
        (await request(app).post('/api/v1/users/import').set(auth(caller)).send({ users: [] }))
          .status,
      ).toBe(403);
    }
  });
});

describe('GET /users and GET /users/:userId', () => {
  it('filters by q, role, and isActive, paginates, and omits passwordHash', async () => {
    const res = await request(app)
      .get(`/api/v1/users?q=AdminSearch${stamp}&role=administrator&isActive=true&page=1&limit=10`)
      .set(auth(admin));

    expect(res.status).toBe(200);
    expect(d(res).users.map((u: any) => u.id)).toEqual([admin.id]);
    expect(d(res).users[0]).not.toHaveProperty('passwordHash');
    expect(d(res).pagination.total).toBe(1);
  });

  it('returns 404 for unknown userId and 400 for malformed userId', async () => {
    expect((await request(app).get(`/api/v1/users/${randomUUID()}`).set(auth(admin))).status).toBe(
      404,
    );
    expect((await request(app).get('/api/v1/users/not-a-uuid').set(auth(admin))).status).toBe(400);
  });
});

describe('POST /users and POST /users/:userId/invite', () => {
  it('rejects duplicate active email with 409', async () => {
    const res = await request(app)
      .post('/api/v1/users')
      .set(auth(admin))
      .send({
        firstName: 'Dup',
        lastName: 'Active',
        email: student.email,
        role: 'supervisor',
      });
    expect(res.status).toBe(409);
  });

  it('re-invites an existing INVITED account with latest-wins token rotation', async () => {
    const email = `reinvite-${stamp}@integration.test`;
    const first = await request(app)
      .post('/api/v1/users')
      .set(auth(admin))
      .send({ firstName: 'Inv', lastName: 'User', email, role: 'supervisor' });
    expect(first.status).toBe(201);
    const userId = d(first).user.id as string;
    const token1 = d(first).activationToken as string;
    createdUserIds.push(userId);

    const resend = await request(app)
      .post(`/api/v1/users/${userId}/invite`)
      .set(auth(admin));
    expect(resend.status).toBe(200);
    const token2 = d(resend).activationToken as string;
    expect(token2).not.toBe(token1);

    const previewOld = await request(app).get(`/api/v1/auth/invitation/${token1}`);
    expect(d(previewOld).status).toBe('invalid');

    const previewNew = await request(app).get(`/api/v1/auth/invitation/${token2}`);
    expect(d(previewNew).status).toBe('valid');
  });

  it('rejects inviting an active account (409) and unknown id (404)', async () => {
    expect(
      (await request(app).post(`/api/v1/users/${student.id}/invite`).set(auth(admin))).status,
    ).toBe(409);
    expect(
      (await request(app).post(`/api/v1/users/${randomUUID()}/invite`).set(auth(admin))).status,
    ).toBe(404);
  });
});

describe('PATCH /users/:userId lifecycle guards', () => {
  it('blocks self-deactivation (403), empty body (400), and unknown user (404)', async () => {
    expect(
      (await request(app).patch(`/api/v1/users/${admin.id}`).set(auth(admin)).send({ isActive: false }))
        .status,
    ).toBe(403);
    expect(
      (await request(app).patch(`/api/v1/users/${student.id}`).set(auth(admin)).send({})).status,
    ).toBe(400);
    expect(
      (
        await request(app)
          .patch(`/api/v1/users/${randomUUID()}`)
          .set(auth(admin))
          .send({ firstName: 'Ghost' })
      ).status,
    ).toBe(404);
  });

  it('refuses activating a never-activated INVITED user (422)', async () => {
    const invited = await createUser('supervisor', { isActive: false, password: null });
    const res = await request(app)
      .patch(`/api/v1/users/${invited.id}`)
      .set(auth(admin))
      .send({ isActive: true });
    expect(res.status).toBe(422);
  });

  it('revokes sessions on deactivation and allows reactivating a deactivated user', async () => {
    const user = await createUser('supervisor', { password: 'Password123!' });
    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: user.email, password: 'Password123!' });
    const rawCookies = loginRes.headers['set-cookie'];
    const cookie = (Array.isArray(rawCookies) ? rawCookies : [rawCookies])
      .find((c) => String(c).startsWith(`${REFRESH_COOKIE_NAME}=`))!
      .split(';')[0]!;

    const deactivate = await request(app)
      .patch(`/api/v1/users/${user.id}`)
      .set(auth(admin))
      .send({ isActive: false });
    expect(deactivate.status).toBe(200);
    expect(d(deactivate).user.status).toBe('DEACTIVATED');

    const refreshAfter = await request(app).post('/api/v1/auth/refresh').set('Cookie', cookie);
    expect(refreshAfter.status).toBe(401);

    const reactivate = await request(app)
      .patch(`/api/v1/users/${user.id}`)
      .set(auth(admin))
      .send({ isActive: true });
    expect(reactivate.status).toBe(200);
    expect(d(reactivate).user.status).toBe('ACTIVE');
  });

  it('protects the last active administrator from demotion or deactivation', async () => {
    const otherAdmins = await db
      .select()
      .from(users)
      .where(eq(users.role, 'administrator'));
    const activeOthers = otherAdmins.filter((u) => u.isActive && u.id !== admin.id);

    // Temporarily deactivate other active admins so `admin` is the last one
    for (const other of activeOthers) {
      await db.update(users).set({ isActive: false }).where(eq(users.id, other.id));
    }
    try {
      const demoteLast = await request(app)
        .patch(`/api/v1/users/${admin.id}`)
        .set(auth(admin))
        .send({ role: 'supervisor' });
      expect(demoteLast.status).toBe(409);

      // Adding a second active admin allows demoting the second one
      const secondAdmin = await createUser('administrator');
      const demoteSecond = await request(app)
        .patch(`/api/v1/users/${secondAdmin.id}`)
        .set(auth(admin))
        .send({ role: 'supervisor' });
      expect(demoteSecond.status).toBe(200);
    } finally {
      for (const other of activeOthers) {
        await db.update(users).set({ isActive: true }).where(eq(users.id, other.id));
      }
    }
  });
});

describe('POST /users/import atomicity', () => {
  it('rejects empty batch (400)', async () => {
    const res = await request(app).post('/api/v1/users/import').set(auth(admin)).send({ users: [] });
    expect(res.status).toBe(400);
  });

  it('rejects batch duplicates and existing emails atomically (422) without inserting anything', async () => {
    const freshEmail = `atomic-fresh-${stamp}@integration.test`;
    const dupEmail = `atomic-dup-${stamp}@integration.test`;

    const res = await request(app)
      .post('/api/v1/users/import')
      .set(auth(admin))
      .send({
        users: [
          { firstName: 'Fresh', lastName: 'One', email: freshEmail, role: 'supervisor' },
          { firstName: 'Dup', lastName: 'One', email: dupEmail, role: 'supervisor' },
          { firstName: 'Dup', lastName: 'Two', email: dupEmail, role: 'supervisor' },
          { firstName: 'Exists', lastName: 'Now', email: student.email, role: 'supervisor' },
        ],
      });

    expect(res.status).toBe(422);
    const stored = await db.select().from(users).where(eq(users.email, freshEmail));
    expect(stored).toHaveLength(0);
  });
});
