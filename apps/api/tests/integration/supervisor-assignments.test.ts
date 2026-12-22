import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';

import app from '../../src/app.js';
import { db } from '../../src/config/db.js';
import { env } from '../../src/config/env.js';
import type { Role } from '../../src/lib/roles.js';
import {
  notifications,
  projects,
  supervisorAssignments,
  users,
} from '../../src/schema/index.js';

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
const createdProjectIds: string[] = [];

function tokenFor(user: { id: string; email: string; role: string }): string {
  return jwt.sign(
    { sub: user.id, email: user.email, role: user.role, type: 'access' },
    env.JWT_ACCESS_SECRET,
    { algorithm: 'HS256', expiresIn: '1h' },
  );
}

async function createUser(role: Role, isActive = true): Promise<TestUser> {
  const id = randomUUID().slice(0, 8);
  const [row] = await db
    .insert(users)
    .values({
      email: `assign-${role}-${id}-${stamp}@integration.test`,
      firstName: role,
      lastName: id,
      role,
      isActive,
    })
    .returning();
  createdUserIds.push(row.id);
  return { id: row.id, email: row.email, role, token: tokenFor(row) };
}

async function createProject(
  student: TestUser,
  status: 'active' | 'completed' | 'archived' = 'active',
): Promise<string> {
  const [row] = await db
    .insert(projects)
    .values({
      studentId: student.id,
      title: `Assignment project ${stamp}`,
      description: 'Integration test fixture',
      status,
    })
    .returning();
  createdProjectIds.push(row.id);
  return row.id;
}

let admin: TestUser;
let st1: TestUser;
let st2: TestUser;
let stNoProject: TestUser;
let sup1: TestUser;
let sup2: TestUser;
let supInactive: TestUser;
let project1: string;
let projectCompleted: string;

beforeAll(async () => {
  admin = await createUser('administrator');
  st1 = await createUser('student');
  st2 = await createUser('student');
  stNoProject = await createUser('student');
  sup1 = await createUser('supervisor');
  sup2 = await createUser('supervisor');
  supInactive = await createUser('supervisor', false);
  project1 = await createProject(st1, 'active');
  projectCompleted = await createProject(st2, 'completed');
});

afterAll(async () => {
  if (createdUserIds.length > 0) {
    await db.delete(notifications).where(inArray(notifications.userId, createdUserIds));
    await db
      .delete(supervisorAssignments)
      .where(inArray(supervisorAssignments.studentId, createdUserIds));
  }
  if (createdProjectIds.length > 0) {
    await db.delete(projects).where(inArray(projects.id, createdProjectIds));
  }
  if (createdUserIds.length > 0) {
    await db.delete(users).where(inArray(users.id, createdUserIds));
  }
  await db.$client.end();
});

describe('project-scoped assignment routes (/projects/:projectId/supervisor)', () => {
  it('forbids students and supervisors from writing assignments (403)', async () => {
    expect(
      (
        await request(app)
          .post(`/api/v1/projects/${project1}/supervisor`)
          .set(auth(st1))
          .send({ supervisorId: sup1.id })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .patch(`/api/v1/projects/${project1}/supervisor`)
          .set(auth(sup1))
          .send({ supervisorId: sup2.id })
      ).status,
    ).toBe(403);
    expect(
      (await request(app).delete(`/api/v1/projects/${project1}/supervisor`).set(auth(st1))).status,
    ).toBe(403);
  });

  it('validates target supervisor, project existence, and project status on POST', async () => {
    const badProject = await request(app)
      .post('/api/v1/projects/not-a-uuid/supervisor')
      .set(auth(admin))
      .send({ supervisorId: sup1.id });
    expect(badProject.status).toBe(400);

    const missingProject = await request(app)
      .post(`/api/v1/projects/${randomUUID()}/supervisor`)
      .set(auth(admin))
      .send({ supervisorId: sup1.id });
    expect(missingProject.status).toBe(404);

    const completed = await request(app)
      .post(`/api/v1/projects/${projectCompleted}/supervisor`)
      .set(auth(admin))
      .send({ supervisorId: sup1.id });
    expect(completed.status).toBe(422);

    const unknownSup = await request(app)
      .post(`/api/v1/projects/${project1}/supervisor`)
      .set(auth(admin))
      .send({ supervisorId: randomUUID() });
    expect(unknownSup.status).toBe(400);

    const notSup = await request(app)
      .post(`/api/v1/projects/${project1}/supervisor`)
      .set(auth(admin))
      .send({ supervisorId: st2.id });
    expect(notSup.status).toBe(422);

    const inactiveSup = await request(app)
      .post(`/api/v1/projects/${project1}/supervisor`)
      .set(auth(admin))
      .send({ supervisorId: supInactive.id });
    expect(inactiveSup.status).toBe(422);
  });

  it('assigns, prevents duplicates, enforces GET access matrix, changes, rehires, and ends', async () => {
    // Assign sup1
    const assigned = await request(app)
      .post(`/api/v1/projects/${project1}/supervisor`)
      .set(auth(admin))
      .send({ supervisorId: sup1.id });
    expect(assigned.status).toBe(201);
    expect(d(assigned).assignment.isPrimary).toBe(true);
    expect(d(assigned).assignment.supervisor.id).toBe(sup1.id);

    // Duplicate assign -> 409
    const dup = await request(app)
      .post(`/api/v1/projects/${project1}/supervisor`)
      .set(auth(admin))
      .send({ supervisorId: sup2.id });
    expect(dup.status).toBe(409);

    // Notifications created for both student and supervisor
    const stNotifs = await db
      .select()
      .from(notifications)
      .where(eq(notifications.userId, st1.id));
    const supNotifs = await db
      .select()
      .from(notifications)
      .where(eq(notifications.userId, sup1.id));
    expect(stNotifs.some((n) => n.type === 'assignment')).toBe(true);
    expect(supNotifs.some((n) => n.type === 'assignment')).toBe(true);

    // GET access matrix: owner, assigned supervisor, admin -> 200; others -> 403
    expect(
      (await request(app).get(`/api/v1/projects/${project1}/supervisor`).set(auth(st1))).status,
    ).toBe(200);
    expect(
      (await request(app).get(`/api/v1/projects/${project1}/supervisor`).set(auth(sup1))).status,
    ).toBe(200);
    expect(
      (await request(app).get(`/api/v1/projects/${project1}/supervisor`).set(auth(admin))).status,
    ).toBe(200);
    expect(
      (await request(app).get(`/api/v1/projects/${project1}/supervisor`).set(auth(st2))).status,
    ).toBe(403);
    expect(
      (await request(app).get(`/api/v1/projects/${project1}/supervisor`).set(auth(sup2))).status,
    ).toBe(403);

    // PATCH to same supervisor -> 409
    const same = await request(app)
      .patch(`/api/v1/projects/${project1}/supervisor`)
      .set(auth(admin))
      .send({ supervisorId: sup1.id });
    expect(same.status).toBe(409);

    // PATCH to sup2 -> ends sup1 into history, activates sup2
    const changed = await request(app)
      .patch(`/api/v1/projects/${project1}/supervisor`)
      .set(auth(admin))
      .send({ supervisorId: sup2.id });
    expect(changed.status).toBe(200);
    expect(d(changed).assignment.supervisor.id).toBe(sup2.id);

    // Outgoing supervisor loses access; incoming gains access
    expect(
      (await request(app).get(`/api/v1/projects/${project1}/supervisor`).set(auth(sup1))).status,
    ).toBe(403);
    const overview = await request(app)
      .get(`/api/v1/projects/${project1}/supervisor`)
      .set(auth(sup2));
    expect(overview.status).toBe(200);
    expect(d(overview).active.supervisor.id).toBe(sup2.id);
    expect(d(overview).history).toHaveLength(1);
    expect(d(overview).history[0].supervisor.id).toBe(sup1.id);

    // Rehiring past supervisor succeeds
    const rehired = await request(app)
      .patch(`/api/v1/projects/${project1}/supervisor`)
      .set(auth(admin))
      .send({ supervisorId: sup1.id });
    expect(rehired.status).toBe(200);

    // DELETE ends the active assignment
    const ended = await request(app)
      .delete(`/api/v1/projects/${project1}/supervisor`)
      .set(auth(admin));
    expect(ended.status).toBe(200);
    expect(d(ended).assignment.endedAt).not.toBeNull();

    // Ending or changing with no active assignment -> 409
    expect(
      (await request(app).delete(`/api/v1/projects/${project1}/supervisor`).set(auth(admin)))
        .status,
    ).toBe(409);
    expect(
      (
        await request(app)
          .patch(`/api/v1/projects/${project1}/supervisor`)
          .set(auth(admin))
          .send({ supervisorId: sup2.id })
      ).status,
    ).toBe(409);
  });
});

describe('student-scoped assignment routes (/students/:studentId/supervisor) and caseload', () => {
  it('returns 404 for unknown or non-student ids', async () => {
    expect(
      (await request(app).get(`/api/v1/students/${sup1.id}/supervisor`).set(auth(admin))).status,
    ).toBe(404);
    expect(
      (await request(app).get(`/api/v1/students/${randomUUID()}/supervisor`).set(auth(admin)))
        .status,
    ).toBe(404);
    expect(
      (
        await request(app)
          .post(`/api/v1/students/${sup1.id}/supervisor`)
          .set(auth(admin))
          .send({ supervisorId: sup2.id })
      ).status,
    ).toBe(404);
  });

  it('supports pre-project assignment, caseload visibility, access matrix, change, and end', async () => {
    // Initially empty caseload for sup2
    const emptyCaseload = await request(app).get('/api/v1/supervisors/me/students').set(auth(sup2));
    expect(emptyCaseload.status).toBe(200);
    expect(d(emptyCaseload).students).toEqual([]);

    // Non-supervisors cannot access caseload
    expect(
      (await request(app).get('/api/v1/supervisors/me/students').set(auth(stNoProject))).status,
    ).toBe(403);
    expect(
      (await request(app).get('/api/v1/supervisors/me/students').set(auth(admin))).status,
    ).toBe(403);

    // Assign sup2 before the student has a project
    const assigned = await request(app)
      .post(`/api/v1/students/${stNoProject.id}/supervisor`)
      .set(auth(admin))
      .send({ supervisorId: sup2.id });
    expect(assigned.status).toBe(201);
    expect(d(assigned).assignment.projectId).toBeNull();
    expect(d(assigned).assignment.supervisor.id).toBe(sup2.id);

    // Caseload now contains stNoProject
    const caseload = await request(app).get('/api/v1/supervisors/me/students').set(auth(sup2));
    expect(caseload.status).toBe(200);
    expect(d(caseload).students.map((s: any) => s.student.id)).toContain(stNoProject.id);

    // Student-scoped GET access matrix
    expect(
      (await request(app).get(`/api/v1/students/${stNoProject.id}/supervisor`).set(auth(stNoProject)))
        .status,
    ).toBe(200);
    expect(
      (await request(app).get(`/api/v1/students/${stNoProject.id}/supervisor`).set(auth(sup2)))
        .status,
    ).toBe(200);
    expect(
      (await request(app).get(`/api/v1/students/${stNoProject.id}/supervisor`).set(auth(st1)))
        .status,
    ).toBe(403);
    expect(
      (await request(app).get(`/api/v1/students/${stNoProject.id}/supervisor`).set(auth(sup1)))
        .status,
    ).toBe(403);

    // Change to sup1
    const changed = await request(app)
      .patch(`/api/v1/students/${stNoProject.id}/supervisor`)
      .set(auth(admin))
      .send({ supervisorId: sup1.id });
    expect(changed.status).toBe(200);
    expect(d(changed).assignment.supervisor.id).toBe(sup1.id);

    // End assignment
    const ended = await request(app)
      .delete(`/api/v1/students/${stNoProject.id}/supervisor`)
      .set(auth(admin));
    expect(ended.status).toBe(200);
    expect(d(ended).assignment.endedAt).not.toBeNull();

    // Ended assignment removed from caseload
    const afterEnd = await request(app).get('/api/v1/supervisors/me/students').set(auth(sup1));
    expect(d(afterEnd).students.map((s: any) => s.student.id)).not.toContain(stNoProject.id);

    // Repeat end -> 409
    expect(
      (await request(app).delete(`/api/v1/students/${stNoProject.id}/supervisor`).set(auth(admin)))
        .status,
    ).toBe(409);
  });

  it('binds existing projectId when assigning via /students/:studentId/supervisor', async () => {
    const res = await request(app)
      .post(`/api/v1/students/${st1.id}/supervisor`)
      .set(auth(admin))
      .send({ supervisorId: sup1.id });
    expect(res.status).toBe(201);
    expect(d(res).assignment.projectId).toBe(project1);
  });
});
