import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';

import app from '../../src/app.js';
import { db } from '../../src/config/db.js';
import { env } from '../../src/config/env.js';
import type { Role } from '../../src/lib/roles.js';
import { projects, users } from '../../src/schema/index.js';

/**
 * Phase 14 integration suite — `GET /projects` query surface (§11.2).
 *
 * Covers the Phase 14 delta: `?studentId` narrowing an administrator to one
 * student's rows — the fan-out that powers §16.3's User details "Thesis
 * Assignments" rail. The student self-scope must keep winning over a foreign
 * `studentId`, and a malformed id must land on the field-mapped 400.
 *
 * Fixtures mint access tokens directly (same payload `signAccessToken`
 * produces), matching the other integration suites.
 */

interface TestUser {
  id: string;
  email: string;
  role: Role;
  token: string;
}

type ErrorBody = { code: string; message: string; details?: { path: string; message: string }[] };

const d = (res: request.Response): any => res.body.data;
const e = (res: request.Response): ErrorBody => res.body.error;

function tokenFor(user: { id: string; email: string; role: string }): string {
  return jwt.sign(
    { sub: user.id, email: user.email, role: user.role, type: 'access' },
    env.JWT_ACCESS_SECRET,
    { algorithm: 'HS256', expiresIn: '1h' },
  );
}

async function createUser(role: Role): Promise<TestUser> {
  const stamp = randomUUID();
  const [row] = await db
    .insert(users)
    .values({
      email: `${role}-${stamp.slice(0, 8)}@integration.test`,
      firstName: 'Integration',
      lastName: stamp.slice(0, 8),
      role,
      isActive: true,
    })
    .returning();
  return { id: row.id, email: row.email, role, token: tokenFor(row) };
}

async function createProject(student: TestUser, title: string): Promise<string> {
  const [row] = await db
    .insert(projects)
    .values({
      studentId: student.id,
      title,
      description: 'Phase 14 studentId-filter fixture',
      status: 'active',
    })
    .returning();
  return row.id;
}

const auth = (user: TestUser): { Authorization: string } => ({
  Authorization: `Bearer ${user.token}`,
});

let admin: TestUser;
let stA: TestUser;
let stB: TestUser;
let projectA: string;
let projectB: string;

beforeAll(async () => {
  admin = await createUser('administrator');
  stA = await createUser('student');
  stB = await createUser('student');
  projectA = await createProject(stA, 'Phase 14 filter: student A');
  projectB = await createProject(stB, 'Phase 14 filter: student B');
});

afterAll(async () => {
  await db.$client.end();
});

describe('GET /projects ?studentId (§16.3 User details fan-out)', () => {
  it('administrator narrows to one student’s projects', async () => {
    const res = await request(app)
      .get(`/api/v1/projects?studentId=${stA.id}&limit=50`)
      .set(auth(admin));

    expect(res.status).toBe(200);
    const ids = d(res).projects.map((project: { id: string }) => project.id);
    expect(ids).toEqual([projectA]);
    expect(ids).not.toContain(projectB);
  });

  it('a student’s self-scope wins over a foreign studentId', async () => {
    const res = await request(app)
      .get(`/api/v1/projects?studentId=${stA.id}&limit=50`)
      .set(auth(stB));

    expect(res.status).toBe(200);
    const ids = d(res).projects.map((project: { id: string }) => project.id);
    expect(ids).toEqual([projectB]);
    expect(ids).not.toContain(projectA);
  });

  it('rejects a non-uuid studentId with a field-mapped 400', async () => {
    const res = await request(app)
      .get('/api/v1/projects?studentId=nope')
      .set(auth(admin));

    expect(res.status).toBe(400);
    expect(e(res).details?.[0]?.path).toBe('studentId');
  });
});

describe('GET /projects filters and pagination', () => {
  it('filters by status and search query q with pagination metadata', async () => {
    const res = await request(app)
      .get('/api/v1/projects?status=active&q=student%20A&page=1&limit=10')
      .set(auth(admin));

    expect(res.status).toBe(200);
    expect(d(res).projects.map((p: { id: string }) => p.id)).toContain(projectA);
    expect(d(res).projects.map((p: { id: string }) => p.id)).not.toContain(projectB);
    expect(d(res).pagination).toMatchObject({ page: 1, limit: 10 });
  });
});

describe('POST /projects, GET/PATCH /projects/:projectId, and DELETE absence', () => {
  it('forbids students and supervisors from creating or patching projects (403)', async () => {
    const sup = await createUser('supervisor');
    for (const caller of [stA, sup]) {
      expect(
        (
          await request(app)
            .post('/api/v1/projects')
            .set(auth(caller))
            .send({ studentId: stA.id, title: 'No', description: 'No' })
        ).status,
      ).toBe(403);
      expect(
        (
          await request(app)
            .patch(`/api/v1/projects/${projectA}`)
            .set(auth(caller))
            .send({ title: 'No' })
        ).status,
      ).toBe(403);
    }
  });

  it('validates create payload and rejects duplicate active project (409)', async () => {
    const sup = await createUser('supervisor');

    expect(
      (
        await request(app)
          .post('/api/v1/projects')
          .set(auth(admin))
          .send({ studentId: stA.id, title: '', description: 'desc' })
      ).status,
    ).toBe(400);

    expect(
      (
        await request(app)
          .post('/api/v1/projects')
          .set(auth(admin))
          .send({ studentId: sup.id, title: 'Invalid', description: 'Not a student' })
      ).status,
    ).toBe(400);

    expect(
      (
        await request(app)
          .post('/api/v1/projects')
          .set(auth(admin))
          .send({ studentId: stA.id, title: 'Dup', description: 'Already active' })
      ).status,
    ).toBe(409);
  });

  it('creates a project and backfills an existing pre-project supervisor assignment', async () => {
    const stC = await createUser('student');
    const sup = await createUser('supervisor');
    const { supervisorAssignments } = await import('../../src/schema/index.js');
    await db.insert(supervisorAssignments).values({
      studentId: stC.id,
      projectId: null,
      supervisorId: sup.id,
      isPrimary: true,
      assignedBy: admin.id,
    });

    const created = await request(app)
      .post('/api/v1/projects')
      .set(auth(admin))
      .send({ studentId: stC.id, title: 'Backfill Project', description: 'Linked on create' });
    expect(created.status).toBe(201);
    const projectId = d(created).project.id as string;

    const overview = await request(app)
      .get(`/api/v1/projects/${projectId}/supervisor`)
      .set(auth(sup));
    expect(overview.status).toBe(200);
    expect(d(overview).active.projectId).toBe(projectId);
  });

  it('enforces GET /projects/:projectId access matrix and id errors', async () => {
    const unassignedSup = await createUser('supervisor');
    expect((await request(app).get(`/api/v1/projects/${projectA}`).set(auth(stA))).status).toBe(200);
    expect((await request(app).get(`/api/v1/projects/${projectA}`).set(auth(admin))).status).toBe(200);
    expect((await request(app).get(`/api/v1/projects/${projectA}`).set(auth(stB))).status).toBe(403);
    expect(
      (await request(app).get(`/api/v1/projects/${projectA}`).set(auth(unassignedSup))).status,
    ).toBe(403);
    expect((await request(app).get(`/api/v1/projects/${randomUUID()}`).set(auth(admin))).status).toBe(
      404,
    );
    expect((await request(app).get('/api/v1/projects/bad-id').set(auth(admin))).status).toBe(400);
  });

  it('patches metadata/status, rejects empty body (400), and has no DELETE route (404)', async () => {
    const empty = await request(app)
      .patch(`/api/v1/projects/${projectA}`)
      .set(auth(admin))
      .send({});
    expect(empty.status).toBe(400);

    const updated = await request(app)
      .patch(`/api/v1/projects/${projectA}`)
      .set(auth(admin))
      .send({ title: 'Updated Title', description: 'Updated Description' });
    expect(updated.status).toBe(200);
    expect(d(updated).project.title).toBe('Updated Title');
    expect(d(updated).project.description).toBe('Updated Description');

    const del = await request(app).delete(`/api/v1/projects/${projectA}`).set(auth(admin));
    expect(del.status).toBe(404);
  });
});

describe('GET /projects/:projectId/activity', () => {
  it('returns merged newest-first events with actor names and enforces project access', async () => {
    const stAct = await createUser('student');
    const supAct = await createUser('supervisor');
    const projRes = await request(app)
      .post('/api/v1/projects')
      .set(auth(admin))
      .send({ studentId: stAct.id, title: 'Activity Project', description: 'Feed test' });
    const projId = d(projRes).project.id as string;

    await request(app)
      .post(`/api/v1/projects/${projId}/supervisor`)
      .set(auth(admin))
      .send({ supervisorId: supAct.id });

    await request(app)
      .post(`/api/v1/projects/${projId}/feedback`)
      .set(auth(supAct))
      .send({ body: 'First feedback note' });

    const feedRes = await request(app)
      .get(`/api/v1/projects/${projId}/activity`)
      .set(auth(stAct));
    expect(feedRes.status).toBe(200);
    const items = d(feedRes).activity as Array<{ kind: string; at: string; actor: { name: string } | null }>;
    expect(items.some((i) => i.kind === 'assignment.changed')).toBe(true);
    expect(items.some((i) => i.kind === 'feedback.created')).toBe(true);
    // Chronologically sorted newest first
    for (let i = 1; i < items.length; i += 1) {
      expect(Date.parse(items[i - 1]!.at)).toBeGreaterThanOrEqual(Date.parse(items[i]!.at));
    }

    // Outsider cannot read activity
    expect(
      (await request(app).get(`/api/v1/projects/${projId}/activity`).set(auth(stB))).status,
    ).toBe(403);
  });
});
