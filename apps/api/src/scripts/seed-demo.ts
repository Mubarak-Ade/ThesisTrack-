import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

import { and, asc, eq, inArray, isNull, like, or, sql, type SQL } from 'drizzle-orm';

import { db } from '../config/db.js';
import { env } from '../config/env.js';
import { hashPassword } from '../modules/auth/service.js';
import { extensionForMime, resolveStorageKey, UPLOADS_ROOT } from '../lib/storage.js';
import { generateToken, hashToken } from '../lib/tokens.js';
import {
  accountTokens,
  departments,
  feedback,
  idempotencyKeys,
  milestoneTemplates,
  milestones,
  notifications,
  projectStages,
  projects,
  proposalAttachments,
  proposals,
  reviews,
  sessions,
  submissionVersions,
  submissions,
  supervisorAssignments,
  users,
  workflowStages,
  workflows,
} from '../schema/index.js';

/**
 * Comprehensive, idempotent demo data for exercising every ThesisTrack flow.
 *
 *   pnpm --filter @thesistrack/api seed:demo
 *
 * What it covers:
 *   - every role (administrator, coordinators, supervisors, students) and
 *     every account state (ACTIVE, INVITED with a live activation token,
 *     DEACTIVATED);
 *   - departments (including the archived department state), default +
 *     department workflows (including an archived definition), and all three
 *     milestone templates;
 *   - every proposal status and review decision, including revision history
 *     and frozen attachment versions;
 *   - active/completed/archived projects, frozen stage snapshots in every
 *     stage state, and milestone states (pending, in_progress, submitted,
 *     approved, computed overdue, deadline within 72h);
 *   - every submission status with body/file version histories, append-only
 *     reviews, feedback threads and the derived activity feed;
 *   - assignment history (active + ended) and notifications for all eight
 *     notification types (read + unread).
 *
 * Safety / idempotence:
 *   - Every created user uses the `@demo.thesistrack.local` domain and fixed
 *     deterministic UUIDs (`thesistrack-demo:<key>`). Re-running deletes and
 *     recreates ONLY those demo-owned users and their dependent rows/files.
 *   - Existing departments/workflows/templates are reused rather than
 *     overwritten. If a resolved workflow has zero stages, the standard stage
 *     definition is added; custom stage sets are left untouched.
 *   - Files are written under `UPLOADS_ROOT` so attachment/version download
 *     flows return real bytes.
 *
 * Output:
 *   Prints a JSON summary with credentials, IDs, counts and the raw activation
 *   token for the invited account. Set `DEMO_SEED_OUT=/path/file.json` to also
 *   write the summary to a file.
 */

const DEMO_DOMAIN = 'demo.thesistrack.local';
const DEMO_EMAIL_PATTERN = `%@${DEMO_DOMAIN}`;
const PASSWORD = process.env.DEMO_PASSWORD ?? 'DemoPass123!';
const SEED_PREFIX = 'thesistrack-demo:';

const DAY = 86_400_000;
const HOUR = 3_600_000;

const now = new Date();
const ago = (days: number) => new Date(now.getTime() - days * DAY);
const ahead = (days: number) => new Date(now.getTime() + days * DAY);
const hoursAgo = (hours: number) => new Date(now.getTime() - hours * HOUR);
const hoursAhead = (hours: number) => new Date(now.getTime() + hours * HOUR);

/* ------------------------------------------------------------------ ids */

/** UUID-v5-shaped deterministic id derived from a human-readable key. */
function demoId(key: string): string {
  const bytes = createHash('sha1').update(`${SEED_PREFIX}${key}`).digest();
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

const userId = (key: string) => demoId(`user:${key}`);
const projectId = (key: string) => demoId(`project:${key}`);
const proposalId = (key: string) => demoId(`proposal:${key}`);
const submissionId = (key: string) => demoId(`submission:${key}`);
const milestoneId = (key: string, index: number) => demoId(`milestone:${key}:${index}`);
const assignmentId = (key: string) => demoId(`assignment:${key}`);
const feedbackId = (key: string) => demoId(`feedback:${key}`);
const notificationId = (key: string) => demoId(`notification:${key}`);

const U = {
  admin: userId('admin'),
  coordSwe: userId('coord.swe'),
  coordZoo: userId('coord.zoo'),
  supAlpha: userId('supervisor.alpha'),
  supBeta: userId('supervisor.beta'),
  supIdle: userId('supervisor.idle'),
  supGamma: userId('supervisor.gamma'),
  supInactive: userId('supervisor.inactive'),
  stuUnassigned: userId('student.unassigned'),
  stuDraft: userId('student.draft'),
  stuSubmitted: userId('student.submitted'),
  stuUnderReview: userId('student.under-review'),
  stuRevision: userId('student.revision'),
  stuRejected: userId('student.rejected'),
  stuActive: userId('student.active'),
  stuCompleted: userId('student.completed'),
  stuArchived: userId('student.archived'),
  stuInvited: userId('student.invited'),
  stuDeactivated: userId('student.deactivated'),
  stuZooProposal: userId('student.zoo-proposal'),
  stuZooProject: userId('student.zoo-project'),
  stuDefault: userId('student.default'),
} as const;

const ALL_USER_KEYS = [
  'admin',
  'coord.swe',
  'coord.zoo',
  'supervisor.alpha',
  'supervisor.beta',
  'supervisor.idle',
  'supervisor.gamma',
  'supervisor.inactive',
  'student.unassigned',
  'student.draft',
  'student.submitted',
  'student.under-review',
  'student.revision',
  'student.rejected',
  'student.active',
  'student.completed',
  'student.archived',
  'student.invited',
  'student.deactivated',
  'student.zoo-proposal',
  'student.zoo-project',
  'student.default',
] as const;

/* ----------------------------------------------------------- file helpers */

function pdfEscape(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)')
    .replace(/[^\x20-\x7e]/g, '?');
}

/** Minimal valid single-page PDF, enough for download/preview flows. */
function makePdf(title: string, lines: string[]): Buffer {
  const contentLines = [title, '', ...lines];
  const stream = [
    'BT',
    '/F1 12 Tf',
    '72 740 Td',
    '18 TL',
    ...contentLines.map((line) => `(${pdfEscape(line)}) Tj T*`),
    'ET',
  ].join('\n');

  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (let index = 0; index < objects.length; index += 1) {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += `${index + 1} 0 obj\n${objects[index]}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let index = 1; index <= objects.length; index += 1) {
    pdf += `${String(offsets[index] ?? 0).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

let filesWritten = 0;

function writeUpload(storageKey: string, content: Buffer): number {
  const absolute = resolveStorageKey(storageKey);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, content);
  filesWritten += 1;
  return content.byteLength;
}

/* -------------------------------------------------------------- cleanup */

async function cleanupDemoData(): Promise<{
  deletedUsers: number;
  deletedProjects: number;
  deletedProposals: number;
}> {
  const demoUsers = await db
    .select({ id: users.id })
    .from(users)
    .where(
      or(
        like(users.email, DEMO_EMAIL_PATTERN),
        inArray(
          users.id,
          ALL_USER_KEYS.map((key) => userId(key)),
        ),
      ),
    );

  if (demoUsers.length === 0) {
    return { deletedUsers: 0, deletedProjects: 0, deletedProposals: 0 };
  }

  const userIds = demoUsers.map((row) => row.id);

  const demoProjects = await db
    .select({ id: projects.id })
    .from(projects)
    .where(inArray(projects.studentId, userIds));
  const projectIds = demoProjects.map((row) => row.id);

  const proposalConditions: SQL[] = [inArray(proposals.studentId, userIds)];
  if (projectIds.length > 0) proposalConditions.push(inArray(proposals.projectId, projectIds));
  const demoProposals = await db
    .select({ id: proposals.id })
    .from(proposals)
    .where(or(...proposalConditions));
  const proposalIds = demoProposals.map((row) => row.id);

  const submissionConditions: SQL[] = [inArray(submissions.submittedBy, userIds)];
  if (projectIds.length > 0) submissionConditions.push(inArray(submissions.projectId, projectIds));
  const demoSubmissions = await db
    .select({ id: submissions.id })
    .from(submissions)
    .where(or(...submissionConditions));
  const submissionIds = demoSubmissions.map((row) => row.id);

  const demoMilestones =
    projectIds.length > 0
      ? await db
          .select({ id: milestones.id })
          .from(milestones)
          .where(inArray(milestones.projectId, projectIds))
      : [];
  const milestoneIds = demoMilestones.map((row) => row.id);

  const assignmentConditions: SQL[] = [
    inArray(supervisorAssignments.studentId, userIds),
    inArray(supervisorAssignments.supervisorId, userIds),
  ];
  if (projectIds.length > 0) {
    assignmentConditions.push(inArray(supervisorAssignments.projectId, projectIds));
  }
  const demoAssignments = await db
    .select({ id: supervisorAssignments.id })
    .from(supervisorAssignments)
    .where(or(...assignmentConditions));
  const assignmentIds = demoAssignments.map((row) => row.id);

  // 1. Feedback (references project, submission and author).
  const feedbackConditions: SQL[] = [inArray(feedback.authorId, userIds)];
  if (projectIds.length > 0) feedbackConditions.push(inArray(feedback.projectId, projectIds));
  if (submissionIds.length > 0) {
    feedbackConditions.push(inArray(feedback.submissionId, submissionIds));
  }
  await db.delete(feedback).where(or(...feedbackConditions));

  // 2. Reviews (references proposal, submission and reviewer).
  const reviewConditions: SQL[] = [inArray(reviews.reviewerId, userIds)];
  if (proposalIds.length > 0) reviewConditions.push(inArray(reviews.proposalId, proposalIds));
  if (submissionIds.length > 0) reviewConditions.push(inArray(reviews.submissionId, submissionIds));
  await db.delete(reviews).where(or(...reviewConditions));

  // 3. Notifications (own rows plus rows generated about demo resources).
  const notificationConditions: SQL[] = [inArray(notifications.userId, userIds)];
  if (projectIds.length > 0) {
    notificationConditions.push(
      and(eq(notifications.resourceType, 'project'), inArray(notifications.resourceId, projectIds))!,
    );
  }
  if (proposalIds.length > 0) {
    notificationConditions.push(
      and(
        eq(notifications.resourceType, 'proposal'),
        inArray(notifications.resourceId, proposalIds),
      )!,
    );
  }
  if (submissionIds.length > 0) {
    notificationConditions.push(
      and(
        eq(notifications.resourceType, 'submission'),
        inArray(notifications.resourceId, submissionIds),
      )!,
    );
  }
  if (milestoneIds.length > 0) {
    notificationConditions.push(
      and(
        eq(notifications.resourceType, 'milestone'),
        inArray(notifications.resourceId, milestoneIds),
      )!,
    );
  }
  if (assignmentIds.length > 0) {
    notificationConditions.push(
      and(
        eq(notifications.resourceType, 'assignment'),
        inArray(notifications.resourceId, assignmentIds),
      )!,
    );
  }
  await db.delete(notifications).where(or(...notificationConditions));

  // 4. Submission versions and submissions.
  const versionConditions: SQL[] = [inArray(submissionVersions.uploadedBy, userIds)];
  if (submissionIds.length > 0) {
    versionConditions.push(inArray(submissionVersions.submissionId, submissionIds));
  }
  await db.delete(submissionVersions).where(or(...versionConditions));

  const deleteSubmissionConditions: SQL[] = [inArray(submissions.submittedBy, userIds)];
  if (projectIds.length > 0) {
    deleteSubmissionConditions.push(inArray(submissions.projectId, projectIds));
  }
  await db.delete(submissions).where(or(...deleteSubmissionConditions));

  // 5. Milestones.
  if (projectIds.length > 0) {
    await db.delete(milestones).where(inArray(milestones.projectId, projectIds));
  }

  // 6. Proposal attachments and proposals.
  const attachmentConditions: SQL[] = [inArray(proposalAttachments.uploadedBy, userIds)];
  if (proposalIds.length > 0) {
    attachmentConditions.push(inArray(proposalAttachments.proposalId, proposalIds));
  }
  await db.delete(proposalAttachments).where(or(...attachmentConditions));

  const deleteProposalConditions: SQL[] = [inArray(proposals.studentId, userIds)];
  if (projectIds.length > 0) deleteProposalConditions.push(inArray(proposals.projectId, projectIds));
  await db.delete(proposals).where(or(...deleteProposalConditions));

  // 7. Assignments, stages, projects.
  await db.delete(supervisorAssignments).where(or(...assignmentConditions));
  if (projectIds.length > 0) {
    await db.delete(projectStages).where(inArray(projectStages.projectId, projectIds));
  }
  await db.delete(projects).where(inArray(projects.studentId, userIds));

  // 8. Auth/support rows, then the users themselves.
  await db.delete(sessions).where(inArray(sessions.userId, userIds));
  await db.delete(accountTokens).where(inArray(accountTokens.userId, userIds));
  await db.delete(idempotencyKeys).where(inArray(idempotencyKeys.userId, userIds));
  await db.delete(users).where(inArray(users.id, userIds));

  // Remove demo-owned upload directories only (ids are deterministic).
  for (const id of proposalIds) {
    fs.rmSync(path.join(UPLOADS_ROOT, 'proposals', id), { recursive: true, force: true });
  }
  for (const id of projectIds) {
    fs.rmSync(path.join(UPLOADS_ROOT, id), { recursive: true, force: true });
  }

  return {
    deletedUsers: userIds.length,
    deletedProjects: projectIds.length,
    deletedProposals: proposalIds.length,
  };
}

/* ---------------------------------------------------- baseline reference */

type DepartmentSeed = { key: string; name: string; code: string };

const DEPARTMENT_SEEDS: DepartmentSeed[] = [
  { key: 'inf', name: 'Informatics', code: 'INF' },
  { key: 'cyb', name: 'Cyber Security', code: 'CYB' },
  { key: 'iaf', name: 'Institutional Affairs', code: 'IAF' },
  { key: 'arc', name: 'Architecture', code: 'ARC' },
  { key: 'dat', name: 'Data Science', code: 'DAT' },
  { key: 'eee', name: 'Electrical Engineering', code: 'EEE' },
  { key: 'swe', name: 'Software Engineering', code: 'SWE' },
  { key: 'zoo', name: 'Zoology / Field Sciences', code: 'ZOO' },
];

type DepartmentValue = { id: string; name: string; code: string | null };

async function ensureDepartment(seed: DepartmentSeed, adminId: string): Promise<DepartmentValue> {
  let existing = await db.query.departments.findFirst({
    where: sql`${departments.code} is not null and upper(${departments.code}) = upper(${seed.code}) and ${departments.archivedAt} is null`,
    orderBy: [asc(departments.createdAt), asc(departments.id)],
  });

  if (!existing) {
    existing = await db.query.departments.findFirst({
      where: sql`lower(${departments.name}) = lower(${seed.name}) and ${departments.archivedAt} is null`,
      orderBy: [asc(departments.createdAt), asc(departments.id)],
    });
  }

  if (existing) {
    if (!existing.code) {
      const [updated] = await db
        .update(departments)
        .set({ code: seed.code, updatedAt: now })
        .where(eq(departments.id, existing.id))
        .returning();
      existing = updated ?? existing;
    }
    return { id: existing.id, name: existing.name, code: existing.code };
  }

  const [created] = await db
    .insert(departments)
    .values({
      id: demoId(`department:${seed.key}`),
      name: seed.name,
      code: seed.code,
      createdBy: adminId,
      createdAt: ago(180),
      updatedAt: now,
    })
    .returning();
  return { id: created!.id, name: created!.name, code: created!.code };
}

async function ensureArchivedDepartment(adminId: string): Promise<string> {
  const id = demoId('department:legacy-archived');
  const existing = await db.query.departments.findFirst({ where: eq(departments.id, id) });
  if (existing) return existing.id;

  await db.insert(departments).values({
    id,
    name: 'Legacy Systems (Demo Archive)',
    code: 'LEG',
    archivedAt: ago(200),
    createdBy: adminId,
    createdAt: ago(360),
    updatedAt: ago(200),
  });
  return id;
}

type StageSeed = {
  name: string;
  description: string | null;
  dueOffsetDays: number | null;
  deliverable: string | null;
  responsibleRole: 'student' | 'supervisor' | 'administrator';
  requiresSubmission: boolean;
  requiresReview: boolean;
  requiresApproval: boolean;
};

const stage = (name: string, overrides: Partial<StageSeed> = {}): StageSeed => ({
  name,
  description: null,
  dueOffsetDays: null,
  deliverable: null,
  responsibleRole: 'student',
  requiresSubmission: false,
  requiresReview: false,
  requiresApproval: false,
  ...overrides,
});

const approvalStage = (dueOffsetDays: number): StageSeed =>
  stage('Approval', {
    dueOffsetDays,
    responsibleRole: 'supervisor',
    requiresApproval: true,
    deliverable: 'Approved proposal',
  });

const progressReviewStage = (dueOffsetDays: number): StageSeed =>
  stage('Progress Review', {
    dueOffsetDays,
    responsibleRole: 'supervisor',
    requiresSubmission: true,
    requiresReview: true,
  });

const finalSubmissionStage = (dueOffsetDays: number): StageSeed =>
  stage('Final Submission', {
    dueOffsetDays,
    requiresSubmission: true,
    requiresReview: true,
    deliverable: 'Completed thesis',
  });

const DEFAULT_WORKFLOW_STAGES: StageSeed[] = [
  stage('Topic', { dueOffsetDays: 7 }),
  stage('Proposal', { dueOffsetDays: 14 }),
  approvalStage(21),
  stage('Development', { dueOffsetDays: 60 }),
  progressReviewStage(90),
  finalSubmissionStage(120),
];

const SWE_WORKFLOW_STAGES: StageSeed[] = [
  stage('Proposal', { dueOffsetDays: 14 }),
  approvalStage(21),
  stage('Development', { dueOffsetDays: 60 }),
  progressReviewStage(90),
  finalSubmissionStage(120),
];

const ZOO_WORKFLOW_STAGES: StageSeed[] = [
  stage('Proposal', { dueOffsetDays: 14 }),
  approvalStage(21),
  stage('Field Work', { dueOffsetDays: 45 }),
  stage('Laboratory Work', { dueOffsetDays: 70 }),
  stage('Analysis', { dueOffsetDays: 90 }),
  stage('Report', { dueOffsetDays: 110, responsibleRole: 'supervisor' }),
  finalSubmissionStage(125),
];

async function ensureWorkflowStages(
  workflowId: string,
  desired: StageSeed[],
): Promise<{ stages: Array<typeof workflowStages.$inferSelect>; inserted: boolean }> {
  const existing = await db.query.workflowStages.findMany({
    where: eq(workflowStages.workflowId, workflowId),
    orderBy: [asc(workflowStages.position), asc(workflowStages.id)],
  });
  if (existing.length > 0) return { stages: existing, inserted: false };

  const inserted = await db
    .insert(workflowStages)
    .values(
      desired.map((item, index) => ({
        id: demoId(`workflow-stage:${workflowId}:${index + 1}`),
        workflowId,
        position: index + 1,
        name: item.name,
        description: item.description,
        dueOffsetDays: item.dueOffsetDays,
        deliverable: item.deliverable,
        responsibleRole: item.responsibleRole,
        requiresSubmission: item.requiresSubmission,
        requiresReview: item.requiresReview,
        requiresApproval: item.requiresApproval,
      })),
    )
    .returning();

  inserted.sort((left, right) => left.position - right.position);
  return { stages: inserted, inserted: true };
}

type WorkflowBundle = {
  workflow: typeof workflows.$inferSelect;
  stages: Array<typeof workflowStages.$inferSelect>;
};

async function ensureDefaultWorkflow(adminId: string): Promise<WorkflowBundle> {
  let workflow = await db.query.workflows.findFirst({
    where: and(eq(workflows.isDefault, true), isNull(workflows.archivedAt)),
    orderBy: [asc(workflows.createdAt), asc(workflows.id)],
  });

  if (!workflow) {
    const byName = await db.query.workflows.findFirst({
      where: and(eq(workflows.name, 'Default'), isNull(workflows.archivedAt)),
      orderBy: [asc(workflows.createdAt), asc(workflows.id)],
    });
    if (byName) {
      const [updated] = await db
        .update(workflows)
        .set({ isDefault: true, updatedAt: now })
        .where(eq(workflows.id, byName.id))
        .returning();
      workflow = updated ?? byName;
    } else {
      const [created] = await db
        .insert(workflows)
        .values({
          id: demoId('workflow:default'),
          name: 'Default',
          departmentId: null,
          academicSession: null,
          description:
            'Discipline-neutral process (spec §8.10) — fallback when no program matches.',
          isDefault: true,
          createdBy: adminId,
        })
        .returning();
      workflow = created!;
    }
  }

  const { stages } = await ensureWorkflowStages(workflow.id, DEFAULT_WORKFLOW_STAGES);
  return { workflow, stages };
}

async function ensureDepartmentWorkflow(
  input: {
    key: string;
    name: string;
    description: string;
    stages: StageSeed[];
  },
  departmentId: string,
  adminId: string,
): Promise<WorkflowBundle> {
  let workflow = await db.query.workflows.findFirst({
    where: and(eq(workflows.departmentId, departmentId), isNull(workflows.archivedAt)),
    orderBy: [asc(workflows.createdAt), asc(workflows.id)],
  });

  if (!workflow) {
    const [created] = await db
      .insert(workflows)
      .values({
        id: demoId(`workflow:${input.key}`),
        name: input.name,
        departmentId,
        academicSession: null,
        description: input.description,
        isDefault: false,
        createdBy: adminId,
      })
      .returning();
    workflow = created!;
  }

  const { stages } = await ensureWorkflowStages(workflow.id, input.stages);
  return { workflow, stages };
}

async function ensureArchivedWorkflow(
  adminId: string,
  sweDepartmentId: string,
): Promise<string> {
  const id = demoId('workflow:archived');
  const existing = await db.query.workflows.findFirst({ where: eq(workflows.id, id) });
  if (existing) return existing.id;

  await db.insert(workflows).values({
    id,
    name: 'Software Engineering — Legacy 2024',
    departmentId: sweDepartmentId,
    academicSession: '2024/2025',
    description: 'Archived workflow definition kept for history.',
    isDefault: false,
    archivedAt: ago(220),
    createdBy: adminId,
    createdAt: ago(400),
    updatedAt: ago(220),
  });

  await db.insert(workflowStages).values([
    {
      id: demoId(`workflow-stage:${id}:1`),
      workflowId: id,
      position: 1,
      name: 'Proposal',
      description: null,
      dueOffsetDays: 14,
      deliverable: 'Proposal document',
      responsibleRole: 'student',
      requiresSubmission: false,
      requiresReview: false,
      requiresApproval: false,
    },
    {
      id: demoId(`workflow-stage:${id}:2`),
      workflowId: id,
      position: 2,
      name: 'Final Submission',
      description: null,
      dueOffsetDays: 120,
      deliverable: 'Final report',
      responsibleRole: 'student',
      requiresSubmission: true,
      requiresReview: true,
      requiresApproval: false,
    },
  ]);

  return id;
}

type TemplateSeed = {
  key: string;
  name: string;
  description: string;
  items: Array<{ title: string; description: string | null; dueOffsetDays: number }>;
};

const TEMPLATE_SEEDS: TemplateSeed[] = [
  {
    key: 'default',
    name: 'Default',
    description: 'Discipline-neutral fallback used when no other template applies.',
    items: [
      { title: 'Proposal', description: 'Approved proposal on record.', dueOffsetDays: 14 },
      { title: 'Documentation', description: 'Interim technical documentation.', dueOffsetDays: 60 },
      {
        title: 'Final Submission',
        description: 'Complete thesis submitted for review.',
        dueOffsetDays: 120,
      },
    ],
  },
  {
    key: 'swe',
    name: 'Software Engineering',
    description:
      'Build-and-evaluate projects: implementation and testing are separate deliverables.',
    items: [
      { title: 'Proposal', description: 'Approved proposal on record.', dueOffsetDays: 14 },
      { title: 'Development', description: 'Working implementation.', dueOffsetDays: 45 },
      { title: 'Testing', description: 'Test plan and results.', dueOffsetDays: 75 },
      { title: 'Documentation', description: 'Technical documentation.', dueOffsetDays: 100 },
      {
        title: 'Final Submission',
        description: 'Complete thesis submitted for review.',
        dueOffsetDays: 120,
      },
    ],
  },
  {
    key: 'zoo',
    name: 'Zoology / Field Sciences',
    description: 'Field and laboratory work with an analysis stage before write-up.',
    items: [
      { title: 'Proposal', description: 'Approved proposal on record.', dueOffsetDays: 14 },
      { title: 'Field Work', description: 'Field data collected.', dueOffsetDays: 45 },
      { title: 'Laboratory Work', description: 'Samples analysed.', dueOffsetDays: 70 },
      { title: 'Analysis', description: 'Results analysed.', dueOffsetDays: 90 },
      {
        title: 'Documentation',
        description: 'Written account of methods and findings.',
        dueOffsetDays: 110,
      },
      { title: 'Defense', description: 'Viva / defense completed.', dueOffsetDays: 125 },
    ],
  },
];

async function ensureMilestoneTemplate(seed: TemplateSeed, adminId: string): Promise<string> {
  const existing = await db.query.milestoneTemplates.findFirst({
    where: eq(milestoneTemplates.name, seed.name),
  });
  if (existing) {
    if (existing.items.length === 0) {
      await db
        .update(milestoneTemplates)
        .set({ description: seed.description, items: seed.items, updatedAt: now })
        .where(eq(milestoneTemplates.id, existing.id));
    }
    return existing.id;
  }

  const [created] = await db
    .insert(milestoneTemplates)
    .values({
      id: demoId(`template:${seed.key}`),
      name: seed.name,
      description: seed.description,
      items: seed.items,
      createdBy: adminId,
    })
    .returning();
  return created!.id;
}

/* ------------------------------------------------------------ users seed */

type DemoUserSeed = {
  key: string;
  email: string;
  firstName: string;
  lastName: string;
  role: 'student' | 'supervisor' | 'administrator' | 'coordinator';
  department: 'swe' | 'zoo' | null;
  registrationNumber: string | null;
  state: 'ACTIVE' | 'INVITED' | 'DEACTIVATED';
};

const USER_SEEDS: DemoUserSeed[] = [
  {
    key: 'admin',
    email: `admin@${DEMO_DOMAIN}`,
    firstName: 'Demo',
    lastName: 'Administrator',
    role: 'administrator',
    department: null,
    registrationNumber: null,
    state: 'ACTIVE',
  },
  {
    key: 'coord.swe',
    email: `coordinator.swe@${DEMO_DOMAIN}`,
    firstName: 'Carla',
    lastName: 'Coordinator',
    role: 'coordinator',
    department: 'swe',
    registrationNumber: null,
    state: 'ACTIVE',
  },
  {
    key: 'coord.zoo',
    email: `coordinator.zoo@${DEMO_DOMAIN}`,
    firstName: 'Zara',
    lastName: 'Coordinator',
    role: 'coordinator',
    department: 'zoo',
    registrationNumber: null,
    state: 'ACTIVE',
  },
  {
    key: 'supervisor.alpha',
    email: `supervisor.alpha@${DEMO_DOMAIN}`,
    firstName: 'Ada',
    lastName: 'Alpha',
    role: 'supervisor',
    department: 'swe',
    registrationNumber: null,
    state: 'ACTIVE',
  },
  {
    key: 'supervisor.beta',
    email: `supervisor.beta@${DEMO_DOMAIN}`,
    firstName: 'Ben',
    lastName: 'Beta',
    role: 'supervisor',
    department: 'swe',
    registrationNumber: null,
    state: 'ACTIVE',
  },
  {
    key: 'supervisor.idle',
    email: `supervisor.idle@${DEMO_DOMAIN}`,
    firstName: 'Iris',
    lastName: 'Idle',
    role: 'supervisor',
    department: 'swe',
    registrationNumber: null,
    state: 'ACTIVE',
  },
  {
    key: 'supervisor.gamma',
    email: `supervisor.gamma@${DEMO_DOMAIN}`,
    firstName: 'Grace',
    lastName: 'Gamma',
    role: 'supervisor',
    department: 'zoo',
    registrationNumber: null,
    state: 'ACTIVE',
  },
  {
    key: 'supervisor.inactive',
    email: `supervisor.inactive@${DEMO_DOMAIN}`,
    firstName: 'Ian',
    lastName: 'Inactive',
    role: 'supervisor',
    department: 'swe',
    registrationNumber: null,
    state: 'DEACTIVATED',
  },
  {
    key: 'student.unassigned',
    email: `student.unassigned@${DEMO_DOMAIN}`,
    firstName: 'Uma',
    lastName: 'Unassigned',
    role: 'student',
    department: 'swe',
    registrationNumber: 'DEMO/26/SWE/00901',
    state: 'ACTIVE',
  },
  {
    key: 'student.draft',
    email: `student.draft@${DEMO_DOMAIN}`,
    firstName: 'Dora',
    lastName: 'Draft',
    role: 'student',
    department: 'swe',
    registrationNumber: 'DEMO/26/SWE/00902',
    state: 'ACTIVE',
  },
  {
    key: 'student.submitted',
    email: `student.submitted@${DEMO_DOMAIN}`,
    firstName: 'Sami',
    lastName: 'Submitted',
    role: 'student',
    department: 'swe',
    registrationNumber: 'DEMO/26/SWE/00903',
    state: 'ACTIVE',
  },
  {
    key: 'student.under-review',
    email: `student.under-review@${DEMO_DOMAIN}`,
    firstName: 'Ursula',
    lastName: 'UnderReview',
    role: 'student',
    department: 'swe',
    registrationNumber: 'DEMO/26/SWE/00904',
    state: 'ACTIVE',
  },
  {
    key: 'student.revision',
    email: `student.revision@${DEMO_DOMAIN}`,
    firstName: 'Rita',
    lastName: 'Revision',
    role: 'student',
    department: 'swe',
    registrationNumber: 'DEMO/26/SWE/00905',
    state: 'ACTIVE',
  },
  {
    key: 'student.rejected',
    email: `student.rejected@${DEMO_DOMAIN}`,
    firstName: 'Rex',
    lastName: 'Rejected',
    role: 'student',
    department: 'swe',
    registrationNumber: 'DEMO/26/SWE/00906',
    state: 'ACTIVE',
  },
  {
    key: 'student.active',
    email: `student.active@${DEMO_DOMAIN}`,
    firstName: 'Amina',
    lastName: 'Active',
    role: 'student',
    department: 'swe',
    registrationNumber: 'DEMO/26/SWE/00907',
    state: 'ACTIVE',
  },
  {
    key: 'student.completed',
    email: `student.completed@${DEMO_DOMAIN}`,
    firstName: 'Caleb',
    lastName: 'Completed',
    role: 'student',
    department: 'swe',
    registrationNumber: 'DEMO/26/SWE/00908',
    state: 'ACTIVE',
  },
  {
    key: 'student.archived',
    email: `student.archived@${DEMO_DOMAIN}`,
    firstName: 'Archie',
    lastName: 'Archived',
    role: 'student',
    department: 'swe',
    registrationNumber: 'DEMO/26/SWE/00909',
    state: 'ACTIVE',
  },
  {
    key: 'student.invited',
    email: `student.invited@${DEMO_DOMAIN}`,
    firstName: 'Ivy',
    lastName: 'Invited',
    role: 'student',
    department: 'swe',
    registrationNumber: 'DEMO/26/SWE/00910',
    state: 'INVITED',
  },
  {
    key: 'student.deactivated',
    email: `student.deactivated@${DEMO_DOMAIN}`,
    firstName: 'Derek',
    lastName: 'Deactivated',
    role: 'student',
    department: 'swe',
    registrationNumber: 'DEMO/26/SWE/00911',
    state: 'DEACTIVATED',
  },
  {
    key: 'student.zoo-proposal',
    email: `student.zoo-proposal@${DEMO_DOMAIN}`,
    firstName: 'Zoe',
    lastName: 'Zoology',
    role: 'student',
    department: 'zoo',
    registrationNumber: 'DEMO/26/ZOO/00921',
    state: 'ACTIVE',
  },
  {
    key: 'student.zoo-project',
    email: `student.zoo-project@${DEMO_DOMAIN}`,
    firstName: 'Zane',
    lastName: 'ZooProject',
    role: 'student',
    department: 'zoo',
    registrationNumber: 'DEMO/26/ZOO/00922',
    state: 'ACTIVE',
  },
  {
    key: 'student.default',
    email: `student.default@${DEMO_DOMAIN}`,
    firstName: 'Dana',
    lastName: 'DefaultFlow',
    role: 'student',
    department: null,
    registrationNumber: 'DEMO/26/GEN/00931',
    state: 'ACTIVE',
  },
];

/* --------------------------------------------------- project/stage helpers */

type StageTiming = {
  status: 'pending' | 'active' | 'completed';
  startedAt: Date | null;
  completedAt: Date | null;
};

function activeStageTimings(
  count: number,
  currentIndex: number,
  projectCreatedAt: Date,
  currentStartedAt: Date,
): StageTiming[] {
  if (count === 0) return [];
  const safeIndex = Math.max(0, Math.min(currentIndex, count - 1));
  const startMs = projectCreatedAt.getTime();
  const currentMs = Math.max(currentStartedAt.getTime(), startMs + 60_000);
  const span = currentMs - startMs;
  const timings: StageTiming[] = [];

  for (let index = 0; index < count; index += 1) {
    if (index < safeIndex) {
      const segmentStart = startMs + Math.round((span * index) / safeIndex);
      const segmentEnd = startMs + Math.round((span * (index + 1)) / safeIndex);
      timings.push({
        status: 'completed',
        startedAt: new Date(segmentStart),
        completedAt: new Date(Math.max(segmentEnd, segmentStart + 60_000)),
      });
    } else if (index === safeIndex) {
      timings.push({
        status: 'active',
        startedAt: new Date(currentMs),
        completedAt: null,
      });
    } else {
      timings.push({ status: 'pending', startedAt: null, completedAt: null });
    }
  }

  return timings;
}

function completedStageTimings(
  count: number,
  projectCreatedAt: Date,
  finalCompletedAt: Date,
): StageTiming[] {
  if (count === 0) return [];
  const startMs = projectCreatedAt.getTime();
  const endMs = Math.max(finalCompletedAt.getTime(), startMs + count * 60_000);
  const span = endMs - startMs;
  const timings: StageTiming[] = [];

  for (let index = 0; index < count; index += 1) {
    const segmentStart = startMs + Math.round((span * index) / count);
    const segmentEnd = startMs + Math.round((span * (index + 1)) / count);
    timings.push({
      status: 'completed',
      startedAt: new Date(segmentStart),
      completedAt: new Date(Math.max(segmentEnd, segmentStart + 60_000)),
    });
  }
  return timings;
}

type ProjectSeed = {
  key: string;
  studentId: string;
  title: string;
  description: string;
  status: 'active' | 'completed' | 'archived';
  workflow: WorkflowBundle;
  createdAt: Date;
  updatedAt: Date;
  timings: StageTiming[];
};

async function insertProject(seed: ProjectSeed, actorId: string): Promise<string> {
  const id = projectId(seed.key);
  await db.insert(projects).values({
    id,
    studentId: seed.studentId,
    title: seed.title,
    description: seed.description,
    status: seed.status,
    workflowId: seed.workflow.workflow.id,
    createdAt: seed.createdAt,
    updatedAt: seed.updatedAt,
  });

  if (seed.workflow.stages.length > 0) {
    const stageRows = seed.workflow.stages.map((definition, index) => {
      const timing = seed.timings[index] ?? {
        status: 'pending' as const,
        startedAt: null,
        completedAt: null,
      };
      return {
        id: demoId(`project-stage:${seed.key}:${index + 1}`),
        projectId: id,
        workflowStageId: definition.id,
        position: definition.position,
        status: timing.status,
        name: definition.name,
        description: definition.description,
        dueOffsetDays: definition.dueOffsetDays,
        deliverable: definition.deliverable,
        responsibleRole: definition.responsibleRole,
        requiresSubmission: definition.requiresSubmission,
        requiresReview: definition.requiresReview,
        requiresApproval: definition.requiresApproval,
        startedAt: timing.startedAt,
        startedBy: timing.startedAt ? actorId : null,
        completedAt: timing.completedAt,
        completedBy: timing.completedAt ? actorId : null,
        createdAt: seed.createdAt,
      };
    });
    await db.insert(projectStages).values(stageRows);
  }

  return id;
}

type MilestoneSeed = {
  title: string;
  description: string | null;
  dueAt: Date;
  status: 'pending' | 'in_progress' | 'submitted' | 'approved';
  completedAt: Date | null;
};

async function insertMilestones(
  projectKey: string,
  project: string,
  projectCreatedAt: Date,
  items: MilestoneSeed[],
): Promise<void> {
  if (items.length === 0) return;
  await db.insert(milestones).values(
    items.map((item, index) => ({
      id: milestoneId(projectKey, index + 1),
      projectId: project,
      title: item.title,
      description: item.description,
      position: index,
      dueAt: item.dueAt,
      status: item.status,
      completedAt: item.completedAt,
      createdAt: projectCreatedAt,
      updatedAt: item.completedAt ?? now,
    })),
  );
}

/* ------------------------------------------------------ proposals/reviews */

type ProposalDef = {
  key: string;
  studentId: string;
  projectId: string | null;
  version: number;
  title: string;
  abstract: string;
  body: string;
  status: 'draft' | 'submitted' | 'under_review' | 'revision_required' | 'approved' | 'rejected';
  submittedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  attachments: Array<{
    proposalVersion: number;
    originalFilename: string;
    mimeType: string;
    content: Buffer;
    uploadedBy: string;
    createdAt: Date;
  }>;
  reviews: Array<{
    decision: 'approved' | 'revision_required' | 'rejected';
    comment: string | null;
    reviewerId: string;
    createdAt: Date;
  }>;
};

async function insertProposal(seed: ProposalDef): Promise<void> {
  const id = proposalId(seed.key);
  await db.insert(proposals).values({
    id,
    studentId: seed.studentId,
    projectId: seed.projectId,
    version: seed.version,
    title: seed.title,
    abstract: seed.abstract,
    body: seed.body,
    status: seed.status,
    submittedAt: seed.submittedAt,
    createdAt: seed.createdAt,
    updatedAt: seed.updatedAt,
  });

  for (const [index, attachment] of seed.attachments.entries()) {
    const extension = extensionForMime(attachment.mimeType);
    const storageKey = path.join(
      'proposals',
      id,
      `v${attachment.proposalVersion}-${demoId(`proposal-file:${seed.key}:${index + 1}`)}${extension}`,
    );
    const sizeBytes = writeUpload(storageKey, attachment.content);
    await db.insert(proposalAttachments).values({
      id: demoId(`proposal-attachment:${seed.key}:${index + 1}`),
      proposalId: id,
      proposalVersion: attachment.proposalVersion,
      storageKey,
      originalFilename: attachment.originalFilename,
      mimeType: attachment.mimeType,
      sizeBytes,
      uploadedBy: attachment.uploadedBy,
      createdAt: attachment.createdAt,
    });
  }

  if (seed.reviews.length > 0) {
    await db.insert(reviews).values(
      seed.reviews.map((review, index) => ({
        id: demoId(`review:proposal:${seed.key}:${index + 1}`),
        proposalId: id,
        submissionId: null,
        reviewerId: review.reviewerId,
        decision: review.decision,
        comment: review.comment,
        createdAt: review.createdAt,
      })),
    );
  }
}

type SubmissionDef = {
  key: string;
  projectKey: string;
  projectId: string;
  milestoneId: string | null;
  submittedBy: string;
  title: string;
  status: 'draft' | 'submitted' | 'under_review' | 'revision_required' | 'approved' | 'rejected';
  createdAt: Date;
  submittedAt: Date | null;
  updatedAt: Date;
  versions: Array<
    | {
        versionNumber: number;
        body: string;
        uploadedBy: string;
        createdAt: Date;
      }
    | {
        versionNumber: number;
        filename: string;
        mimeType: string;
        content: Buffer;
        uploadedBy: string;
        createdAt: Date;
      }
  >;
  reviews: Array<{
    decision: 'approved' | 'revision_required' | 'rejected';
    comment: string | null;
    reviewerId: string;
    createdAt: Date;
  }>;
};

async function insertSubmission(seed: SubmissionDef): Promise<void> {
  const id = submissionId(seed.key);
  await db.insert(submissions).values({
    id,
    projectId: seed.projectId,
    milestoneId: seed.milestoneId,
    submittedBy: seed.submittedBy,
    title: seed.title,
    status: seed.status,
    submittedAt: seed.submittedAt,
    createdAt: seed.createdAt,
    updatedAt: seed.updatedAt,
  });

  for (const version of seed.versions) {
    const versionId = demoId(`submission-version:${seed.key}:${version.versionNumber}`);
    if ('body' in version) {
      await db.insert(submissionVersions).values({
        id: versionId,
        submissionId: id,
        versionNumber: version.versionNumber,
        body: version.body,
        storageKey: null,
        originalFilename: null,
        mimeType: null,
        sizeBytes: null,
        uploadedBy: version.uploadedBy,
        createdAt: version.createdAt,
      });
    } else {
      const extension = extensionForMime(version.mimeType);
      const storageKey = path.join(
        seed.projectId,
        id,
        `v${version.versionNumber}-${demoId(`submission-file:${seed.key}:${version.versionNumber}`)}${extension}`,
      );
      const sizeBytes = writeUpload(storageKey, version.content);
      await db.insert(submissionVersions).values({
        id: versionId,
        submissionId: id,
        versionNumber: version.versionNumber,
        body: null,
        storageKey,
        originalFilename: version.filename,
        mimeType: version.mimeType,
        sizeBytes,
        uploadedBy: version.uploadedBy,
        createdAt: version.createdAt,
      });
    }
  }

  if (seed.reviews.length > 0) {
    await db.insert(reviews).values(
      seed.reviews.map((review, index) => ({
        id: demoId(`review:submission:${seed.key}:${index + 1}`),
        submissionId: id,
        proposalId: null,
        reviewerId: review.reviewerId,
        decision: review.decision,
        comment: review.comment,
        createdAt: review.createdAt,
      })),
    );
  }
}

/* ------------------------------------------------------------------ main */

async function main(): Promise<void> {
  const cleaned = await cleanupDemoData();
  const notes: string[] = [];
  const passwordHash = await hashPassword(PASSWORD);

  // 1. Admin first — departments, workflows and templates store created_by.
  const adminSeed = USER_SEEDS.find((seed) => seed.key === 'admin')!;
  await db.insert(users).values({
    id: U.admin,
    email: adminSeed.email,
    firstName: adminSeed.firstName,
    lastName: adminSeed.lastName,
    role: 'administrator',
    passwordHash,
    registrationNumber: null,
    departmentId: null,
    isActive: true,
    createdAt: ago(180),
    updatedAt: now,
  });

  // 2. Departments: reuse active code/name holders, create missing ones.
  const departmentMap = new Map<string, DepartmentValue>();
  for (const seed of DEPARTMENT_SEEDS) {
    departmentMap.set(seed.key, await ensureDepartment(seed, U.admin));
  }
  const archivedDepartmentId = await ensureArchivedDepartment(U.admin);
  const sweDepartment = departmentMap.get('swe')!;
  const zooDepartment = departmentMap.get('zoo')!;
  if (sweDepartment.name.toLowerCase() !== 'software engineering') {
    notes.push(
      `Reused existing SWE department "${sweDepartment.name}" (code ${sweDepartment.code ?? 'none'}).`,
    );
  }

  // 3. Workflows: default + department workflows (reuse existing slots).
  const defaultWorkflow = await ensureDefaultWorkflow(U.admin);
  if (defaultWorkflow.workflow.name !== 'Default') {
    notes.push(
      `Reused existing default workflow "${defaultWorkflow.workflow.name}" with ${defaultWorkflow.stages.length} stage(s).`,
    );
  }
  const sweWorkflow = await ensureDepartmentWorkflow(
    {
      key: 'swe',
      name: 'Software Engineering',
      description: 'Software Engineering project process (spec §3.3).',
      stages: SWE_WORKFLOW_STAGES,
    },
    sweDepartment.id,
    U.admin,
  );
  if (sweWorkflow.workflow.name !== 'Software Engineering') {
    notes.push(
      `Reused existing SWE workflow "${sweWorkflow.workflow.name}" with ${sweWorkflow.stages.length} stage(s).`,
    );
  }
  const zooWorkflow = await ensureDepartmentWorkflow(
    {
      key: 'zoo',
      name: 'Zoology / Field Sciences',
      description: 'Field and laboratory sciences process (spec §3.3).',
      stages: ZOO_WORKFLOW_STAGES,
    },
    zooDepartment.id,
    U.admin,
  );
  const archivedWorkflowId = await ensureArchivedWorkflow(U.admin, sweDepartment.id);

  // 4. Milestone templates.
  const templateIds: Record<string, string> = {};
  for (const template of TEMPLATE_SEEDS) {
    templateIds[template.key] = await ensureMilestoneTemplate(template, U.admin);
  }

  // 5. Remaining users.
  const userRows = USER_SEEDS.filter((seed) => seed.key !== 'admin').map((seed) => {
    const departmentId =
      seed.department === 'swe'
        ? sweDepartment.id
        : seed.department === 'zoo'
          ? zooDepartment.id
          : null;
    return {
      id: userId(seed.key),
      email: seed.email,
      firstName: seed.firstName,
      lastName: seed.lastName,
      role: seed.role,
      passwordHash: seed.state === 'INVITED' ? null : passwordHash,
      registrationNumber: seed.registrationNumber,
      departmentId,
      isActive: seed.state === 'ACTIVE',
      createdAt: ago(120),
      updatedAt: now,
    };
  });
  await db.insert(users).values(userRows);

  const activationRawToken = generateToken(32);
  const activationExpiresAt = new Date(now.getTime() + env.ACTIVATION_TOKEN_TTL * 1000);
  await db.insert(accountTokens).values({
    id: demoId('account-token:activation:student.invited'),
    userId: U.stuInvited,
    type: 'activation',
    tokenHash: hashToken(activationRawToken),
    expiresAt: activationExpiresAt,
    usedAt: null,
    createdAt: now,
  });

  // 6. Projects with frozen stage snapshots.
  const activeProjectCreatedAt = ago(80);
  const activeStages = sweWorkflow.stages;
  const activeStageIndex = Math.max(0, Math.min(2, activeStages.length - 1));
  const activeStageDefinition = activeStages[activeStageIndex];
  const activeStageOffset = activeStageDefinition?.dueOffsetDays ?? 60;
  const activeStageStartedAt = new Date(
    Math.min(now.getTime(), now.getTime() - activeStageOffset * DAY + 36 * HOUR),
  );

  const zooProjectCreatedAt = ago(120);
  const zooStages = zooWorkflow.stages;
  const zooStageIndex = Math.max(0, Math.min(4, zooStages.length - 1));
  const zooStageDefinition = zooStages[zooStageIndex];
  const zooStageOffset = zooStageDefinition?.dueOffsetDays ?? 90;
  const zooStageStartedAt = new Date(
    Math.min(now.getTime(), now.getTime() - zooStageOffset * DAY + 48 * HOUR),
  );

  const defaultProjectCreatedAt = ago(40);
  const defaultStages = defaultWorkflow.stages;
  const defaultStageIndex = Math.max(0, Math.min(2, defaultStages.length - 1));

  const completedProjectCreatedAt = ago(240);
  const archivedProjectCreatedAt = ago(360);

  const projectRows: ProjectSeed[] = [
    {
      key: 'active',
      studentId: U.stuActive,
      title: 'Smart Attendance System Using QR and Geofencing',
      description:
        'A mobile-first attendance platform combining rotating QR codes with geofencing to reduce proxy attendance across large lecture halls.',
      status: 'active',
      workflow: sweWorkflow,
      createdAt: activeProjectCreatedAt,
      updatedAt: ago(8),
      timings: activeStageTimings(
        activeStages.length,
        activeStageIndex,
        activeProjectCreatedAt,
        activeStageStartedAt,
      ),
    },
    {
      key: 'zoo',
      studentId: U.stuZooProject,
      title: 'Ecology of Urban Wetland Birds in Kigali',
      description:
        'A field and laboratory study of bird species richness, water quality and seasonal movement across three urban wetlands.',
      status: 'active',
      workflow: zooWorkflow,
      createdAt: zooProjectCreatedAt,
      updatedAt: ago(3),
      timings: activeStageTimings(
        zooStages.length,
        zooStageIndex,
        zooProjectCreatedAt,
        zooStageStartedAt,
      ),
    },
    {
      key: 'default',
      studentId: U.stuDefault,
      title: 'Blockchain-Based Academic Credential Verification',
      description:
        'An unaffiliated student project using the default workflow to explore verifiable academic credentials and employer validation.',
      status: 'active',
      workflow: defaultWorkflow,
      createdAt: defaultProjectCreatedAt,
      updatedAt: ago(9),
      timings: activeStageTimings(
        defaultStages.length,
        defaultStageIndex,
        defaultProjectCreatedAt,
        ago(28),
      ),
    },
    {
      key: 'completed',
      studentId: U.stuCompleted,
      title: 'Predictive Maintenance for Campus Water Pumps',
      description:
        'An IoT and machine-learning system that predicts pump failures from vibration and current signatures.',
      status: 'completed',
      workflow: sweWorkflow,
      createdAt: completedProjectCreatedAt,
      updatedAt: ago(150),
      timings: completedStageTimings(
        sweWorkflow.stages.length,
        completedProjectCreatedAt,
        ago(150),
      ),
    },
    {
      key: 'archived',
      studentId: U.stuArchived,
      title: 'Legacy Library Management System Modernisation',
      description:
        'Modernisation of a legacy cataloguing system, archived after project closure to preserve its frozen history.',
      status: 'archived',
      workflow: sweWorkflow,
      createdAt: archivedProjectCreatedAt,
      updatedAt: ago(200),
      timings: completedStageTimings(
        sweWorkflow.stages.length,
        archivedProjectCreatedAt,
        ago(260),
      ),
    },
  ];

  for (const project of projectRows) {
    await insertProject(project, U.supAlpha);
  }

  const P = {
    active: projectId('active'),
    zoo: projectId('zoo'),
    default: projectId('default'),
    completed: projectId('completed'),
    archived: projectId('archived'),
  } as const;

  // 7. Milestones (all stored states + computed overdue + 72h deadline).
  await insertMilestones('active', P.active, activeProjectCreatedAt, [
    {
      title: 'Proposal',
      description: 'Approved proposal on record.',
      dueAt: ago(66),
      status: 'approved',
      completedAt: ago(79),
    },
    {
      title: 'Development',
      description: 'Working implementation and progress update.',
      dueAt: hoursAhead(36),
      status: 'in_progress',
      completedAt: null,
    },
    {
      title: 'Testing',
      description: 'Test plan and results.',
      dueAt: ago(4),
      status: 'submitted',
      completedAt: null,
    },
    {
      title: 'Documentation',
      description: 'Technical documentation.',
      dueAt: ahead(20),
      status: 'pending',
      completedAt: null,
    },
    {
      title: 'Final Submission',
      description: 'Complete thesis submitted for review.',
      dueAt: ahead(40),
      status: 'pending',
      completedAt: null,
    },
  ]);

  await insertMilestones('zoo', P.zoo, zooProjectCreatedAt, [
    {
      title: 'Proposal',
      description: 'Approved proposal on record.',
      dueAt: ago(106),
      status: 'approved',
      completedAt: ago(119),
    },
    {
      title: 'Field Work',
      description: 'Field data collected.',
      dueAt: ago(75),
      status: 'approved',
      completedAt: ago(97),
    },
    {
      title: 'Laboratory Work',
      description: 'Samples analysed.',
      dueAt: ago(44),
      status: 'submitted',
      completedAt: null,
    },
    {
      title: 'Analysis',
      description: 'Results analysed.',
      dueAt: hoursAhead(48),
      status: 'in_progress',
      completedAt: null,
    },
    {
      title: 'Documentation',
      description: 'Written account of methods and findings.',
      dueAt: ahead(25),
      status: 'pending',
      completedAt: null,
    },
    {
      title: 'Defense',
      description: 'Viva / defense completed.',
      dueAt: ahead(40),
      status: 'pending',
      completedAt: null,
    },
  ]);

  await insertMilestones('default', P.default, defaultProjectCreatedAt, [
    {
      title: 'Proposal',
      description: 'Approved proposal on record.',
      dueAt: ago(26),
      status: 'approved',
      completedAt: ago(39),
    },
    {
      title: 'Documentation',
      description: 'Interim technical documentation.',
      dueAt: ahead(5),
      status: 'in_progress',
      completedAt: null,
    },
    {
      title: 'Final Submission',
      description: 'Complete thesis submitted for review.',
      dueAt: ahead(60),
      status: 'pending',
      completedAt: null,
    },
  ]);

  await insertMilestones('completed', P.completed, completedProjectCreatedAt, [
    {
      title: 'Proposal',
      description: 'Approved proposal on record.',
      dueAt: ago(226),
      status: 'approved',
      completedAt: ago(225),
    },
    {
      title: 'Development',
      description: 'Working implementation.',
      dueAt: ago(195),
      status: 'approved',
      completedAt: ago(194),
    },
    {
      title: 'Testing',
      description: 'Test plan and results.',
      dueAt: ago(165),
      status: 'approved',
      completedAt: ago(164),
    },
    {
      title: 'Documentation',
      description: 'Technical documentation.',
      dueAt: ago(140),
      status: 'approved',
      completedAt: ago(139),
    },
    {
      title: 'Final Submission',
      description: 'Complete thesis submitted for review.',
      dueAt: ago(120),
      status: 'approved',
      completedAt: ago(130),
    },
  ]);

  await insertMilestones('archived', P.archived, archivedProjectCreatedAt, [
    {
      title: 'Proposal',
      description: 'Approved proposal on record.',
      dueAt: ago(346),
      status: 'approved',
      completedAt: ago(348),
    },
    {
      title: 'Development',
      description: 'Working implementation.',
      dueAt: ago(315),
      status: 'approved',
      completedAt: ago(317),
    },
    {
      title: 'Testing',
      description: 'Test plan and results.',
      dueAt: ago(285),
      status: 'approved',
      completedAt: ago(287),
    },
    {
      title: 'Documentation',
      description: 'Technical documentation.',
      dueAt: ago(260),
      status: 'approved',
      completedAt: ago(262),
    },
    {
      title: 'Final Submission',
      description: 'Complete thesis submitted for review.',
      dueAt: ago(240),
      status: 'approved',
      completedAt: ago(245),
    },
  ]);

  const M = {
    activeProposal: milestoneId('active', 1),
    activeDevelopment: milestoneId('active', 2),
    activeTesting: milestoneId('active', 3),
    activeDocumentation: milestoneId('active', 4),
    activeFinal: milestoneId('active', 5),
    zooProposal: milestoneId('zoo', 1),
    zooFieldWork: milestoneId('zoo', 2),
    zooLab: milestoneId('zoo', 3),
    zooAnalysis: milestoneId('zoo', 4),
    zooDocumentation: milestoneId('zoo', 5),
    zooDefense: milestoneId('zoo', 6),
    defaultProposal: milestoneId('default', 1),
    defaultDocumentation: milestoneId('default', 2),
    defaultFinal: milestoneId('default', 3),
    completedProposal: milestoneId('completed', 1),
    completedDevelopment: milestoneId('completed', 2),
    completedTesting: milestoneId('completed', 3),
    completedDocumentation: milestoneId('completed', 4),
    completedFinal: milestoneId('completed', 5),
    archivedFinal: milestoneId('archived', 5),
  } as const;

  // 8. Proposals (all six statuses) with attachments + review history.
  const proposalDefs: ProposalDef[] = [
    {
      key: 'draft',
      studentId: U.stuDraft,
      projectId: null,
      version: 1,
      title: 'Adaptive Campus Navigation for Visually Impaired Students',
      abstract:
        'A low-cost indoor navigation assistant combining Bluetooth beacons with voice guidance for students with visual impairments.',
      body: '<p>This proposal outlines an adaptive campus navigation system using Bluetooth beacons and a mobile application with spoken directions.</p><p>Initial pilot routes will cover the main library and lecture theatre complex.</p>',
      status: 'draft',
      submittedAt: null,
      createdAt: ago(3),
      updatedAt: ago(1),
      attachments: [
        {
          proposalVersion: 1,
          originalFilename: 'navigation-proposal-draft.pdf',
          mimeType: 'application/pdf',
          content: makePdf('Adaptive Campus Navigation — Draft', [
            'Student: Dora Draft',
            'Status: draft proposal attached for supervisor review.',
            'The pilot will cover two campus buildings and evaluate route accuracy.',
          ]),
          uploadedBy: U.stuDraft,
          createdAt: ago(2.5),
        },
      ],
      reviews: [],
    },
    {
      key: 'submitted',
      studentId: U.stuSubmitted,
      projectId: null,
      version: 2,
      title: 'Secure Exam Paper Distribution Portal',
      abstract:
        'A role-based portal for scheduling, encrypting and auditing examination paper distribution across departments.',
      body: '<p>This proposal describes a secure workflow for examination paper preparation, approval, encrypted delivery and access auditing.</p>',
      status: 'submitted',
      submittedAt: ago(2),
      createdAt: ago(5),
      updatedAt: ago(2),
      attachments: [
        {
          proposalVersion: 1,
          originalFilename: 'exam-portal-proposal.pdf',
          mimeType: 'application/pdf',
          content: makePdf('Secure Exam Paper Distribution Portal', [
            'Student: Sami Submitted',
            'Submitted proposal document awaiting supervisor review.',
          ]),
          uploadedBy: U.stuSubmitted,
          createdAt: ago(4.5),
        },
      ],
      reviews: [],
    },
    {
      key: 'under-review',
      studentId: U.stuUnderReview,
      projectId: null,
      version: 2,
      title: 'Federated Learning for Student Privacy',
      abstract:
        'An investigation into privacy-preserving model training across campus devices without centralising student data.',
      body: '<p>This proposal explores federated learning on edge devices and evaluates privacy/accuracy trade-offs on a small campus dataset.</p>',
      status: 'under_review',
      submittedAt: ago(3),
      createdAt: ago(6),
      updatedAt: ago(2.5),
      attachments: [
        {
          proposalVersion: 1,
          originalFilename: 'federated-learning-proposal.pdf',
          mimeType: 'application/pdf',
          content: makePdf('Federated Learning for Student Privacy', [
            'Student: Ursula UnderReview',
            'Proposal currently under supervisor review.',
          ]),
          uploadedBy: U.stuUnderReview,
          createdAt: ago(5.5),
        },
      ],
      reviews: [],
    },
    {
      key: 'revision',
      studentId: U.stuRevision,
      projectId: null,
      version: 3,
      title: 'IoT-Based Smart Irrigation Controller',
      abstract:
        'A soil-moisture driven irrigation controller with solar power and SMS alerts for smallholder farms.',
      body: '<p>Revised proposal: the controller now includes a solar power budget, calibration plan and a field trial protocol with twenty plots.</p>',
      status: 'revision_required',
      submittedAt: ago(6),
      createdAt: ago(14),
      updatedAt: ago(1.5),
      attachments: [
        {
          proposalVersion: 1,
          originalFilename: 'irrigation-proposal-v1.pdf',
          mimeType: 'application/pdf',
          content: makePdf('Smart Irrigation Controller — Proposal v1', [
            'Student: Rita Revision',
            'Original proposal version.',
          ]),
          uploadedBy: U.stuRevision,
          createdAt: ago(13),
        },
        {
          proposalVersion: 2,
          originalFilename: 'irrigation-proposal-v2.pdf',
          mimeType: 'application/pdf',
          content: makePdf('Smart Irrigation Controller — Proposal v2', [
            'Student: Rita Revision',
            'Adds power budget and calibration details after first review.',
          ]),
          uploadedBy: U.stuRevision,
          createdAt: ago(7),
        },
        {
          proposalVersion: 3,
          originalFilename: 'irrigation-field-protocol-v3.txt',
          mimeType: 'text/plain',
          content: Buffer.from(
            'Smart Irrigation Controller — Field Protocol v3\n\nTwenty plots, four moisture thresholds, weekly calibration checks.\n',
            'utf8',
          ),
          uploadedBy: U.stuRevision,
          createdAt: ago(1.5),
        },
      ],
      reviews: [
        {
          decision: 'revision_required',
          comment:
            'Strengthen the methodology section, add a realistic power budget and define how the field trial will be evaluated.',
          reviewerId: U.supAlpha,
          createdAt: ago(8),
        },
        {
          decision: 'revision_required',
          comment:
            'The field protocol is improved, but still add a risk plan for sensor calibration and offline SMS delivery.',
          reviewerId: U.supAlpha,
          createdAt: ago(4),
        },
      ],
    },
    {
      key: 'rejected',
      studentId: U.stuRejected,
      projectId: null,
      version: 2,
      title: 'Self-Driving Campus Shuttle Prototype',
      abstract:
        'A prototype autonomous shuttle for campus roads, focusing on perception and low-speed navigation.',
      body: '<p>The proposal describes a small autonomous shuttle prototype and outlines sensor selection and route testing.</p>',
      status: 'rejected',
      submittedAt: ago(12),
      createdAt: ago(20),
      updatedAt: ago(11),
      attachments: [
        {
          proposalVersion: 1,
          originalFilename: 'shuttle-proposal.pdf',
          mimeType: 'application/pdf',
          content: makePdf('Self-Driving Campus Shuttle Prototype', [
            'Student: Rex Rejected',
            'Rejected proposal retained for history.',
          ]),
          uploadedBy: U.stuRejected,
          createdAt: ago(19),
        },
      ],
      reviews: [
        {
          decision: 'rejected',
          comment:
            'The scope is not feasible within a single thesis cycle and the safety analysis is insufficient for campus deployment.',
          reviewerId: U.supBeta,
          createdAt: ago(11),
        },
      ],
    },
    {
      key: 'active',
      studentId: U.stuActive,
      projectId: P.active,
      version: 2,
      title: 'Smart Attendance System Using QR and Geofencing',
      abstract:
        'A mobile-first attendance platform combining rotating QR codes with geofencing to reduce proxy attendance across large lecture halls.',
      body: '<p>This approved proposal specifies a rotating QR-code attendance flow, geofenced check-in windows and an instructor analytics dashboard.</p>',
      status: 'approved',
      submittedAt: ago(82),
      createdAt: ago(85),
      updatedAt: ago(80),
      attachments: [
        {
          proposalVersion: 1,
          originalFilename: 'smart-attendance-proposal.pdf',
          mimeType: 'application/pdf',
          content: makePdf('Smart Attendance System — Approved Proposal', [
            'Student: Amina Active',
            'Approved proposal on record.',
          ]),
          uploadedBy: U.stuActive,
          createdAt: ago(84),
        },
      ],
      reviews: [
        {
          decision: 'approved',
          comment:
            'Clear scope, measurable evaluation metrics and a realistic implementation plan. Approved.',
          reviewerId: U.supAlpha,
          createdAt: ago(80),
        },
      ],
    },
    {
      key: 'zoo-project',
      studentId: U.stuZooProject,
      projectId: P.zoo,
      version: 2,
      title: 'Ecology of Urban Wetland Birds in Kigali',
      abstract:
        'A field and laboratory study of bird species richness, water quality and seasonal movement across three urban wetlands.',
      body: '<p>This approved proposal combines repeated field transects with water-quality sampling to assess wetland bird ecology.</p>',
      status: 'approved',
      submittedAt: ago(122),
      createdAt: ago(126),
      updatedAt: ago(120),
      attachments: [
        {
          proposalVersion: 1,
          originalFilename: 'wetland-birds-proposal.pdf',
          mimeType: 'application/pdf',
          content: makePdf('Ecology of Urban Wetland Birds — Approved Proposal', [
            'Student: Zane ZooProject',
            'Approved proposal on record.',
          ]),
          uploadedBy: U.stuZooProject,
          createdAt: ago(125),
        },
      ],
      reviews: [
        {
          decision: 'approved',
          comment: 'Well-designed field protocol and appropriate sampling plan. Approved.',
          reviewerId: U.supGamma,
          createdAt: ago(120),
        },
      ],
    },
    {
      key: 'default',
      studentId: U.stuDefault,
      projectId: P.default,
      version: 2,
      title: 'Blockchain-Based Academic Credential Verification',
      abstract:
        'An unaffiliated student project using the default workflow to explore verifiable academic credentials and employer validation.',
      body: '<p>This proposal evaluates a permissioned ledger for issuing and verifying tamper-evident academic credentials.</p>',
      status: 'approved',
      submittedAt: ago(42),
      createdAt: ago(45),
      updatedAt: ago(40),
      attachments: [
        {
          proposalVersion: 1,
          originalFilename: 'credential-verification-proposal.pdf',
          mimeType: 'application/pdf',
          content: makePdf('Blockchain-Based Academic Credential Verification', [
            'Student: Dana DefaultFlow',
            'Approved proposal on record.',
          ]),
          uploadedBy: U.stuDefault,
          createdAt: ago(44),
        },
      ],
      reviews: [
        {
          decision: 'approved',
          comment: 'Approved with the standard department-neutral template.',
          reviewerId: U.supAlpha,
          createdAt: ago(40),
        },
      ],
    },
    {
      key: 'completed',
      studentId: U.stuCompleted,
      projectId: P.completed,
      version: 2,
      title: 'Predictive Maintenance for Campus Water Pumps',
      abstract:
        'An IoT and machine-learning system that predicts pump failures from vibration and current signatures.',
      body: '<p>This approved proposal defines the sensor setup, fault labels and evaluation strategy for predictive maintenance on campus water pumps.</p>',
      status: 'approved',
      submittedAt: ago(242),
      createdAt: ago(245),
      updatedAt: ago(240),
      attachments: [
        {
          proposalVersion: 1,
          originalFilename: 'pump-maintenance-proposal.pdf',
          mimeType: 'application/pdf',
          content: makePdf('Predictive Maintenance for Campus Water Pumps', [
            'Student: Caleb Completed',
            'Approved proposal on record.',
          ]),
          uploadedBy: U.stuCompleted,
          createdAt: ago(244),
        },
      ],
      reviews: [
        {
          decision: 'approved',
          comment: 'Strong dataset plan and clear evaluation criteria. Approved.',
          reviewerId: U.supAlpha,
          createdAt: ago(240),
        },
      ],
    },
    {
      key: 'archived',
      studentId: U.stuArchived,
      projectId: P.archived,
      version: 2,
      title: 'Legacy Library Management System Modernisation',
      abstract:
        'Modernisation of a legacy cataloguing system, archived after project closure to preserve its frozen history.',
      body: '<p>This approved proposal covers migrating the legacy catalogue, preserving circulation history and adding a modern search interface.</p>',
      status: 'approved',
      submittedAt: ago(362),
      createdAt: ago(365),
      updatedAt: ago(360),
      attachments: [
        {
          proposalVersion: 1,
          originalFilename: 'library-modernisation-proposal.pdf',
          mimeType: 'application/pdf',
          content: makePdf('Library Management System Modernisation', [
            'Student: Archie Archived',
            'Approved proposal on record.',
          ]),
          uploadedBy: U.stuArchived,
          createdAt: ago(364),
        },
      ],
      reviews: [
        {
          decision: 'approved',
          comment: 'Approved — migration plan and data-retention approach are sound.',
          reviewerId: U.supAlpha,
          createdAt: ago(360),
        },
      ],
    },
    {
      key: 'zoo-proposal',
      studentId: U.stuZooProposal,
      projectId: null,
      version: 2,
      title: 'Seasonal Migration Patterns of Rift Valley Amphibians',
      abstract:
        'A field survey of amphibian migration corridors and breeding-site fidelity across two Rift Valley wetland systems.',
      body: '<p>This proposal outlines a seasonal field survey using acoustic monitoring and transect counts across two wetland systems.</p>',
      status: 'under_review',
      submittedAt: ago(5),
      createdAt: ago(7),
      updatedAt: ago(4),
      attachments: [
        {
          proposalVersion: 1,
          originalFilename: 'amphibian-migration-proposal.pdf',
          mimeType: 'application/pdf',
          content: makePdf('Seasonal Migration Patterns of Rift Valley Amphibians', [
            'Student: Zoe Zoology',
            'Proposal under review by the Zoology supervisor.',
          ]),
          uploadedBy: U.stuZooProposal,
          createdAt: ago(6),
        },
      ],
      reviews: [],
    },
  ];

  for (const proposal of proposalDefs) {
    await insertProposal(proposal);
  }

  // 9. Supervisor assignments (active + ended history).
  const assignmentRows: Array<typeof supervisorAssignments.$inferInsert> = [
    {
      id: assignmentId('unassigned.ended'),
      studentId: U.stuUnassigned,
      projectId: null,
      supervisorId: U.supBeta,
      isPrimary: true,
      assignedAt: ago(35),
      endedAt: ago(20),
      assignedBy: U.admin,
      createdAt: ago(35),
    },
    {
      id: assignmentId('draft.active'),
      studentId: U.stuDraft,
      projectId: null,
      supervisorId: U.supAlpha,
      isPrimary: true,
      assignedAt: ago(15),
      endedAt: null,
      assignedBy: U.admin,
      createdAt: ago(15),
    },
    {
      id: assignmentId('submitted.active'),
      studentId: U.stuSubmitted,
      projectId: null,
      supervisorId: U.supAlpha,
      isPrimary: true,
      assignedAt: ago(20),
      endedAt: null,
      assignedBy: U.admin,
      createdAt: ago(20),
    },
    {
      id: assignmentId('under-review.active'),
      studentId: U.stuUnderReview,
      projectId: null,
      supervisorId: U.supAlpha,
      isPrimary: true,
      assignedAt: ago(20),
      endedAt: null,
      assignedBy: U.admin,
      createdAt: ago(20),
    },
    {
      id: assignmentId('revision.active'),
      studentId: U.stuRevision,
      projectId: null,
      supervisorId: U.supAlpha,
      isPrimary: true,
      assignedAt: ago(25),
      endedAt: null,
      assignedBy: U.admin,
      createdAt: ago(25),
    },
    {
      id: assignmentId('rejected.active'),
      studentId: U.stuRejected,
      projectId: null,
      supervisorId: U.supBeta,
      isPrimary: true,
      assignedAt: ago(30),
      endedAt: null,
      assignedBy: U.admin,
      createdAt: ago(30),
    },
    {
      id: assignmentId('active.ended'),
      studentId: U.stuActive,
      projectId: P.active,
      supervisorId: U.supBeta,
      isPrimary: true,
      assignedAt: ago(75),
      endedAt: ago(30),
      assignedBy: U.admin,
      createdAt: ago(75),
    },
    {
      id: assignmentId('active.current'),
      studentId: U.stuActive,
      projectId: P.active,
      supervisorId: U.supAlpha,
      isPrimary: true,
      assignedAt: ago(30),
      endedAt: null,
      assignedBy: U.admin,
      createdAt: ago(30),
    },
    {
      id: assignmentId('completed.active'),
      studentId: U.stuCompleted,
      projectId: P.completed,
      supervisorId: U.supAlpha,
      isPrimary: true,
      assignedAt: ago(235),
      endedAt: null,
      assignedBy: U.admin,
      createdAt: ago(235),
    },
    {
      id: assignmentId('archived.active'),
      studentId: U.stuArchived,
      projectId: P.archived,
      supervisorId: U.supAlpha,
      isPrimary: true,
      assignedAt: ago(355),
      endedAt: null,
      assignedBy: U.admin,
      createdAt: ago(355),
    },
    {
      id: assignmentId('default.active'),
      studentId: U.stuDefault,
      projectId: P.default,
      supervisorId: U.supAlpha,
      isPrimary: true,
      assignedAt: ago(70),
      endedAt: null,
      assignedBy: U.admin,
      createdAt: ago(70),
    },
    {
      id: assignmentId('zoo-proposal.active'),
      studentId: U.stuZooProposal,
      projectId: null,
      supervisorId: U.supGamma,
      isPrimary: true,
      assignedAt: ago(12),
      endedAt: null,
      assignedBy: U.admin,
      createdAt: ago(12),
    },
    {
      id: assignmentId('zoo-project.active'),
      studentId: U.stuZooProject,
      projectId: P.zoo,
      supervisorId: U.supGamma,
      isPrimary: true,
      assignedAt: ago(115),
      endedAt: null,
      assignedBy: U.admin,
      createdAt: ago(115),
    },
  ];
  await db.insert(supervisorAssignments).values(assignmentRows);

  // 10. Submissions with versions and reviews (all six statuses).
  const submissionDefs: SubmissionDef[] = [
    {
      key: 'active-proposal',
      projectKey: 'active',
      projectId: P.active,
      milestoneId: M.activeProposal,
      submittedBy: U.stuActive,
      title: 'Proposal document',
      status: 'approved',
      createdAt: ago(78),
      submittedAt: ago(74),
      updatedAt: ago(61),
      versions: [
        {
          versionNumber: 1,
          body: '<p>Initial proposal document for the smart attendance system.</p>',
          uploadedBy: U.stuActive,
          createdAt: ago(78),
        },
        {
          versionNumber: 2,
          filename: 'smart-attendance-proposal-v2.pdf',
          mimeType: 'application/pdf',
          content: makePdf('Smart Attendance System — Proposal v2', [
            'Revised proposal addressing supervisor feedback.',
            'Includes evaluation plan and privacy considerations.',
          ]),
          uploadedBy: U.stuActive,
          createdAt: ago(74),
        },
      ],
      reviews: [
        {
          decision: 'revision_required',
          comment:
            'Clarify the geofence accuracy target and add an evaluation plan for proxy-attendance reduction.',
          reviewerId: U.supAlpha,
          createdAt: ago(72),
        },
        {
          decision: 'approved',
          comment: 'Proposal document is complete and approved.',
          reviewerId: U.supAlpha,
          createdAt: ago(61),
        },
      ],
    },
    {
      key: 'active-development',
      projectKey: 'active',
      projectId: P.active,
      milestoneId: M.activeDevelopment,
      submittedBy: U.stuActive,
      title: 'Development progress update',
      status: 'revision_required',
      createdAt: ago(22),
      submittedAt: ago(18),
      updatedAt: ago(9),
      versions: [
        {
          versionNumber: 1,
          body: '<p>Progress update covering attendance session creation, rotating QR generation and geofence validation.</p>',
          uploadedBy: U.stuActive,
          createdAt: ago(22),
        },
        {
          versionNumber: 2,
          filename: 'development-update-v2.pdf',
          mimeType: 'application/pdf',
          content: makePdf('Development Progress Update v2', [
            'Adds automated tests for QR rotation and geofence validation.',
            'Deployment notes are pending.',
          ]),
          uploadedBy: U.stuActive,
          createdAt: ago(12),
        },
      ],
      reviews: [
        {
          decision: 'revision_required',
          comment:
            'Add test coverage for expired QR codes and document the failure behaviour when location permission is denied.',
          reviewerId: U.supAlpha,
          createdAt: ago(17),
        },
        {
          decision: 'revision_required',
          comment:
            'Tests improved; still add deployment notes and a rollback procedure for the attendance service.',
          reviewerId: U.supAlpha,
          createdAt: ago(9),
        },
      ],
    },
    {
      key: 'active-testing',
      projectKey: 'active',
      projectId: P.active,
      milestoneId: M.activeTesting,
      submittedBy: U.stuActive,
      title: 'Testing report',
      status: 'submitted',
      createdAt: ago(8),
      submittedAt: ago(6),
      updatedAt: ago(6),
      versions: [
        {
          versionNumber: 1,
          filename: 'testing-report.pdf',
          mimeType: 'application/pdf',
          content: makePdf('Testing Report', [
            'Test plan, coverage summary and device compatibility results.',
            'Awaiting supervisor review.',
          ]),
          uploadedBy: U.stuActive,
          createdAt: ago(8),
        },
      ],
      reviews: [],
    },
    {
      key: 'active-under-review',
      projectKey: 'active',
      projectId: P.active,
      milestoneId: null,
      submittedBy: U.stuActive,
      title: 'Literature analysis',
      status: 'under_review',
      createdAt: ago(5),
      submittedAt: ago(4),
      updatedAt: ago(3),
      versions: [
        {
          versionNumber: 1,
          body: '<p>A review of attendance technologies, privacy constraints and geofencing reliability in indoor environments.</p>',
          uploadedBy: U.stuActive,
          createdAt: ago(5),
        },
      ],
      reviews: [],
    },
    {
      key: 'active-rejected',
      projectKey: 'active',
      projectId: P.active,
      milestoneId: null,
      submittedBy: U.stuActive,
      title: 'Early literature review',
      status: 'rejected',
      createdAt: ago(35),
      submittedAt: ago(32),
      updatedAt: ago(30),
      versions: [
        {
          versionNumber: 1,
          body: '<p>An early review focused on general classroom technologies rather than attendance systems.</p>',
          uploadedBy: U.stuActive,
          createdAt: ago(35),
        },
      ],
      reviews: [
        {
          decision: 'rejected',
          comment:
            'Sources are off-topic for the approved scope. Resubmit using attendance-system literature and privacy studies.',
          reviewerId: U.supAlpha,
          createdAt: ago(30),
        },
      ],
    },
    {
      key: 'active-draft',
      projectKey: 'active',
      projectId: P.active,
      milestoneId: null,
      submittedBy: U.stuActive,
      title: 'Chapter 2 draft',
      status: 'draft',
      createdAt: ago(1),
      submittedAt: null,
      updatedAt: ago(1),
      versions: [
        {
          versionNumber: 1,
          body: '<p>Working draft of Chapter 2 covering background and related work.</p>',
          uploadedBy: U.stuActive,
          createdAt: ago(1),
        },
      ],
      reviews: [],
    },
    {
      key: 'zoo-field-work',
      projectKey: 'zoo',
      projectId: P.zoo,
      milestoneId: M.zooFieldWork,
      submittedBy: U.stuZooProject,
      title: 'Field work report',
      status: 'approved',
      createdAt: ago(108),
      submittedAt: ago(105),
      updatedAt: ago(96),
      versions: [
        {
          versionNumber: 1,
          filename: 'field-work-report-v1.pdf',
          mimeType: 'application/pdf',
          content: makePdf('Field Work Report v1', [
            'Transect counts and water-quality readings from three wetlands.',
          ]),
          uploadedBy: U.stuZooProject,
          createdAt: ago(108),
        },
        {
          versionNumber: 2,
          body: '<p>Revised field report including sampling limitations and updated species checklist.</p>',
          uploadedBy: U.stuZooProject,
          createdAt: ago(105),
        },
      ],
      reviews: [
        {
          decision: 'revision_required',
          comment: 'Include sampling effort and weather conditions for each visit.',
          reviewerId: U.supGamma,
          createdAt: ago(104),
        },
        {
          decision: 'approved',
          comment: 'Field work report is complete and approved.',
          reviewerId: U.supGamma,
          createdAt: ago(96),
        },
      ],
    },
    {
      key: 'zoo-lab-work',
      projectKey: 'zoo',
      projectId: P.zoo,
      milestoneId: M.zooLab,
      submittedBy: U.stuZooProject,
      title: 'Laboratory results',
      status: 'submitted',
      createdAt: ago(20),
      submittedAt: ago(18),
      updatedAt: ago(18),
      versions: [
        {
          versionNumber: 1,
          filename: 'laboratory-results.pdf',
          mimeType: 'application/pdf',
          content: makePdf('Laboratory Results', [
            'Water-quality measurements and sample analysis summary.',
            'Awaiting supervisor review.',
          ]),
          uploadedBy: U.stuZooProject,
          createdAt: ago(20),
        },
      ],
      reviews: [],
    },
    {
      key: 'zoo-draft',
      projectKey: 'zoo',
      projectId: P.zoo,
      milestoneId: M.zooAnalysis,
      submittedBy: U.stuZooProject,
      title: 'Analysis outline',
      status: 'draft',
      createdAt: ago(3),
      submittedAt: null,
      updatedAt: ago(3),
      versions: [
        {
          versionNumber: 1,
          body: '<p>Draft outline for the statistical analysis of bird counts and water-quality variables.</p>',
          uploadedBy: U.stuZooProject,
          createdAt: ago(3),
        },
      ],
      reviews: [],
    },
    {
      key: 'default-documentation',
      projectKey: 'default',
      projectId: P.default,
      milestoneId: M.defaultDocumentation,
      submittedBy: U.stuDefault,
      title: 'Credential architecture report',
      status: 'submitted',
      createdAt: ago(10),
      submittedAt: ago(9),
      updatedAt: ago(9),
      versions: [
        {
          versionNumber: 1,
          filename: 'credential-architecture-report.pdf',
          mimeType: 'application/pdf',
          content: makePdf('Credential Architecture Report', [
            'Architecture for issuing and verifying academic credentials.',
          ]),
          uploadedBy: U.stuDefault,
          createdAt: ago(10),
        },
      ],
      reviews: [],
    },
    {
      key: 'completed-progress',
      projectKey: 'completed',
      projectId: P.completed,
      milestoneId: M.completedTesting,
      submittedBy: U.stuCompleted,
      title: 'Progress review report',
      status: 'approved',
      createdAt: ago(178),
      submittedAt: ago(175),
      updatedAt: ago(163),
      versions: [
        {
          versionNumber: 1,
          body: '<p>Progress report covering sensor installation, labelled fault events and initial model results.</p>',
          uploadedBy: U.stuCompleted,
          createdAt: ago(178),
        },
      ],
      reviews: [
        {
          decision: 'approved',
          comment: 'Good progress and clear validation plan.',
          reviewerId: U.supAlpha,
          createdAt: ago(163),
        },
      ],
    },
    {
      key: 'completed-final',
      projectKey: 'completed',
      projectId: P.completed,
      milestoneId: M.completedFinal,
      submittedBy: U.stuCompleted,
      title: 'Final thesis',
      status: 'approved',
      createdAt: ago(145),
      submittedAt: ago(140),
      updatedAt: ago(130),
      versions: [
        {
          versionNumber: 1,
          body: '<p>First complete draft of the predictive maintenance thesis.</p>',
          uploadedBy: U.stuCompleted,
          createdAt: ago(145),
        },
        {
          versionNumber: 2,
          filename: 'predictive-maintenance-thesis-final.pdf',
          mimeType: 'application/pdf',
          content: makePdf('Predictive Maintenance for Campus Water Pumps — Final Thesis', [
            'Final amended thesis submitted for approval.',
            'Includes evaluation results and deployment recommendations.',
          ]),
          uploadedBy: U.stuCompleted,
          createdAt: ago(140),
        },
      ],
      reviews: [
        {
          decision: 'revision_required',
          comment: 'Tighten the discussion of false positives and add deployment cost estimates.',
          reviewerId: U.supAlpha,
          createdAt: ago(138),
        },
        {
          decision: 'approved',
          comment: 'Final thesis accepted and approved.',
          reviewerId: U.supAlpha,
          createdAt: ago(130),
        },
      ],
    },
    {
      key: 'archived-final',
      projectKey: 'archived',
      projectId: P.archived,
      milestoneId: M.archivedFinal,
      submittedBy: U.stuArchived,
      title: 'Final project report',
      status: 'approved',
      createdAt: ago(262),
      submittedAt: ago(258),
      updatedAt: ago(245),
      versions: [
        {
          versionNumber: 1,
          filename: 'library-modernisation-final-report.pdf',
          mimeType: 'application/pdf',
          content: makePdf('Library Modernisation — Final Report', [
            'Final report for the archived library modernisation project.',
          ]),
          uploadedBy: U.stuArchived,
          createdAt: ago(262),
        },
      ],
      reviews: [
        {
          decision: 'approved',
          comment: 'Final report approved before the project was archived.',
          reviewerId: U.supAlpha,
          createdAt: ago(245),
        },
      ],
    },
  ];

  for (const submission of submissionDefs) {
    await insertSubmission(submission);
  }

  // 11. Feedback threads (project-level and submission-level).
  await db.insert(feedback).values([
    {
      id: feedbackId('active.project.supervisor'),
      projectId: P.active,
      submissionId: null,
      authorId: U.supAlpha,
      body: '<p>Please keep the project repository link and weekly progress notes in the project discussion.</p>',
      createdAt: ago(12),
      updatedAt: ago(12),
    },
    {
      id: feedbackId('active.project.student'),
      projectId: P.active,
      submissionId: null,
      authorId: U.stuActive,
      body: '<p>Repository link and weekly notes are posted. I will update the progress tracker every Friday.</p>',
      createdAt: ago(11),
      updatedAt: ago(11),
    },
    {
      id: feedbackId('active.development.supervisor'),
      projectId: P.active,
      submissionId: submissionId('active-development'),
      authorId: U.supAlpha,
      body: '<p>The current draft lacks deployment notes; add the rollback procedure before resubmitting.</p>',
      createdAt: ago(8),
      updatedAt: ago(8),
    },
    {
      id: feedbackId('active.testing.admin'),
      projectId: P.active,
      submissionId: submissionId('active-testing'),
      authorId: U.admin,
      body: '<p>Administrative note: remember to attach the final test evidence before the Progress Review stage.</p>',
      createdAt: ago(5),
      updatedAt: ago(5),
    },
    {
      id: feedbackId('zoo.lab.supervisor'),
      projectId: P.zoo,
      submissionId: submissionId('zoo-lab-work'),
      authorId: U.supGamma,
      body: '<p>Please include the calibration table for the water-quality probes in the revised results.</p>',
      createdAt: ago(15),
      updatedAt: ago(15),
    },
    {
      id: feedbackId('default.project.supervisor'),
      projectId: P.default,
      submissionId: null,
      authorId: U.supAlpha,
      body: '<p>The default workflow is working as expected. Keep the architecture report linked to the Documentation milestone.</p>',
      createdAt: ago(7),
      updatedAt: ago(7),
    },
    {
      id: feedbackId('completed.final.supervisor'),
      projectId: P.completed,
      submissionId: submissionId('completed-final'),
      authorId: U.supAlpha,
      body: '<p>Excellent final revision. The evaluation section is clear and well supported by the data.</p>',
      createdAt: ago(131),
      updatedAt: ago(131),
    },
  ]);

  // 12. Notifications for every type, with read and unread rows.
  const notificationRows: Array<typeof notifications.$inferInsert> = [
    // student.active — all eight notification types.
    {
      id: notificationId('active.assignment'),
      userId: U.stuActive,
      type: 'assignment',
      title: 'Supervisor assigned',
      message: 'You have been assigned Ada Alpha as your supervisor.',
      resourceType: 'assignment',
      resourceId: assignmentId('active.current'),
      readAt: ago(29),
      createdAt: ago(30),
    },
    {
      id: notificationId('active.proposal.approved'),
      userId: U.stuActive,
      type: 'proposal',
      title: 'Proposal approved',
      message: 'Your proposal "Smart Attendance System Using QR and Geofencing" has been approved — your project is now active.',
      resourceType: 'project',
      resourceId: P.active,
      readAt: ago(79),
      createdAt: ago(80),
    },
    {
      id: notificationId('active.submission.created'),
      userId: U.stuActive,
      type: 'submission',
      title: 'Submission created',
      message: 'Your submission "Testing report" is ready for review.',
      resourceType: 'submission',
      resourceId: submissionId('active-testing'),
      readAt: null,
      createdAt: ago(8),
    },
    {
      id: notificationId('active.review'),
      userId: U.stuActive,
      type: 'review',
      title: 'Submission reviewed',
      message: 'Your submission "Development progress update" was reviewed: revision required.',
      resourceType: 'submission',
      resourceId: submissionId('active-development'),
      readAt: null,
      createdAt: ago(9),
    },
    {
      id: notificationId('active.feedback'),
      userId: U.stuActive,
      type: 'feedback',
      title: 'New feedback',
      message: 'New feedback was posted on "Smart Attendance System Using QR and Geofencing".',
      resourceType: 'project',
      resourceId: P.active,
      readAt: null,
      createdAt: ago(11),
    },
    {
      id: notificationId('active.milestone'),
      userId: U.stuActive,
      type: 'milestone',
      title: 'Milestone completed',
      message: 'Milestone "Proposal" has been completed.',
      resourceType: 'milestone',
      resourceId: M.activeProposal,
      readAt: ago(78),
      createdAt: ago(79),
    },
    {
      id: notificationId('active.general'),
      userId: U.stuActive,
      type: 'general',
      title: 'Welcome to ThesisTrack demo data',
      message: 'This account is seeded to exercise the full active-project flow.',
      resourceType: null,
      resourceId: null,
      readAt: ago(58),
      createdAt: ago(59),
    },
    {
      id: notificationId('active.deadline'),
      userId: U.stuActive,
      type: 'deadline',
      title: 'Deadline approaching',
      message: '"Development" (Smart Attendance System Using QR and Geofencing) is due in under 48 hours.',
      resourceType: 'milestone',
      resourceId: M.activeDevelopment,
      readAt: null,
      createdAt: hoursAgo(1),
    },

    // student.revision — unread revision request.
    {
      id: notificationId('revision.proposal'),
      userId: U.stuRevision,
      type: 'proposal',
      title: 'Revision requested',
      message: 'Your proposal "IoT-Based Smart Irrigation Controller" needs revisions — see the reviewer\'s comment.',
      resourceType: 'proposal',
      resourceId: proposalId('revision'),
      readAt: null,
      createdAt: ago(4),
    },
    // student.rejected — read rejection.
    {
      id: notificationId('rejected.proposal'),
      userId: U.stuRejected,
      type: 'proposal',
      title: 'Proposal rejected',
      message: 'Your proposal "Self-Driving Campus Shuttle Prototype" has been rejected.',
      resourceType: 'proposal',
      resourceId: proposalId('rejected'),
      readAt: ago(10),
      createdAt: ago(11),
    },
    // Supervisor alpha — pending review queue items (no deadline row on purpose:
    // fetching notifications should materialise the 72h deadline for m2).
    {
      id: notificationId('alpha.submitted.proposal'),
      userId: U.supAlpha,
      type: 'proposal',
      title: 'Proposal submitted',
      message: 'A proposal you supervise, "Secure Exam Paper Distribution Portal", has been submitted for review.',
      resourceType: 'proposal',
      resourceId: proposalId('submitted'),
      readAt: null,
      createdAt: ago(2),
    },
    {
      id: notificationId('alpha.under-review.proposal'),
      userId: U.supAlpha,
      type: 'proposal',
      title: 'Proposal submitted',
      message: 'A proposal you supervise, "Federated Learning for Student Privacy", has been submitted for review.',
      resourceType: 'proposal',
      resourceId: proposalId('under-review'),
      readAt: ago(2),
      createdAt: ago(3),
    },
    {
      id: notificationId('alpha.submission.created'),
      userId: U.supAlpha,
      type: 'submission',
      title: 'Submission created',
      message: 'A new submission "Testing report" has been created in a project you supervise.',
      resourceType: 'submission',
      resourceId: submissionId('active-testing'),
      readAt: null,
      createdAt: ago(8),
    },
    {
      id: notificationId('alpha.assignment'),
      userId: U.supAlpha,
      type: 'assignment',
      title: 'Supervisor assigned',
      message: 'A student has been assigned to you for supervision.',
      resourceType: 'assignment',
      resourceId: assignmentId('draft.active'),
      readAt: ago(14),
      createdAt: ago(15),
    },
    {
      id: notificationId('alpha.feedback'),
      userId: U.supAlpha,
      type: 'feedback',
      title: 'New feedback',
      message: 'New feedback was posted on "Smart Attendance System Using QR and Geofencing".',
      resourceType: 'project',
      resourceId: P.active,
      readAt: null,
      createdAt: ago(11),
    },
    // Supervisor beta — one read, one unread.
    {
      id: notificationId('beta.submitted.proposal'),
      userId: U.supBeta,
      type: 'proposal',
      title: 'Proposal submitted',
      message: 'A proposal you supervise has been submitted for review.',
      resourceType: 'proposal',
      resourceId: proposalId('rejected'),
      readAt: ago(12),
      createdAt: ago(20),
    },
    {
      id: notificationId('beta.general'),
      userId: U.supBeta,
      type: 'general',
      title: 'Demo supervisor account',
      message: 'You have one active student and one ended assignment in history.',
      resourceType: null,
      resourceId: null,
      readAt: null,
      createdAt: ago(1),
    },
    // Supervisor gamma — ZOO-scoped queue.
    {
      id: notificationId('gamma.submitted.proposal'),
      userId: U.supGamma,
      type: 'proposal',
      title: 'Proposal submitted',
      message: 'A proposal you supervise, "Seasonal Migration Patterns of Rift Valley Amphibians", has been submitted for review.',
      resourceType: 'proposal',
      resourceId: proposalId('zoo-proposal'),
      readAt: null,
      createdAt: ago(5),
    },
    {
      id: notificationId('gamma.submitted.submission'),
      userId: U.supGamma,
      type: 'submission',
      title: 'Submission created',
      message: 'A new submission "Laboratory results" has been created in a project you supervise.',
      resourceType: 'submission',
      resourceId: submissionId('zoo-lab-work'),
      readAt: null,
      createdAt: ago(18),
    },
    // Coordinators + admin — general notices.
    {
      id: notificationId('coord.swe.general'),
      userId: U.coordSwe,
      type: 'general',
      title: 'Department demo data ready',
      message: 'SWE department contains students across every proposal and project state.',
      resourceType: null,
      resourceId: null,
      readAt: null,
      createdAt: ago(1),
    },
    {
      id: notificationId('coord.zoo.general'),
      userId: U.coordZoo,
      type: 'general',
      title: 'Department demo data ready',
      message: 'Zoology department contains an in-review proposal and an active project.',
      resourceType: null,
      resourceId: null,
      readAt: null,
      createdAt: ago(1),
    },
    {
      id: notificationId('admin.general'),
      userId: U.admin,
      type: 'general',
      title: 'Demo seed complete',
      message: 'All system flows are seeded and ready for testing.',
      resourceType: null,
      resourceId: null,
      readAt: null,
      createdAt: now,
    },
  ];
  await db.insert(notifications).values(notificationRows);

  /* ------------------------------------------------------------- summary */

  const accounts = USER_SEEDS.map((seed) => ({
    key: seed.key,
    email: seed.email,
    role: seed.role,
    state: seed.state,
    department:
      seed.department === 'swe'
        ? sweDepartment.name
        : seed.department === 'zoo'
          ? zooDepartment.name
          : null,
    registrationNumber: seed.registrationNumber,
    password: seed.state === 'INVITED' ? null : PASSWORD,
  }));

  const summary = {
    demoSeed: true,
    password: PASSWORD,
    loginNote:
      'All ACTIVE accounts and the DEACTIVATED account share the password above. INVITED has no password until activation.',
    cleaned,
    accounts,
    ids: {
      users: U,
      departments: {
        swe: sweDepartment.id,
        zoo: zooDepartment.id,
        archived: archivedDepartmentId,
      },
      workflows: {
        default: defaultWorkflow.workflow.id,
        swe: sweWorkflow.workflow.id,
        zoo: zooWorkflow.workflow.id,
        archived: archivedWorkflowId,
      },
      templates: templateIds,
      projects: P,
      proposals: {
        draft: proposalId('draft'),
        submitted: proposalId('submitted'),
        underReview: proposalId('under-review'),
        revision: proposalId('revision'),
        rejected: proposalId('rejected'),
        active: proposalId('active'),
        zooProject: proposalId('zoo-project'),
        default: proposalId('default'),
        completed: proposalId('completed'),
        archived: proposalId('archived'),
        zooProposal: proposalId('zoo-proposal'),
      },
      milestones: M,
      submissions: Object.fromEntries(submissionDefs.map((seed) => [seed.key, submissionId(seed.key)])),
    },
    workflows: {
      default: {
        id: defaultWorkflow.workflow.id,
        name: defaultWorkflow.workflow.name,
        stages: defaultWorkflow.stages.map((s) => s.name),
      },
      swe: {
        id: sweWorkflow.workflow.id,
        name: sweWorkflow.workflow.name,
        stages: sweWorkflow.stages.map((s) => s.name),
      },
      zoo: {
        id: zooWorkflow.workflow.id,
        name: zooWorkflow.workflow.name,
        stages: zooWorkflow.stages.map((s) => s.name),
      },
      archived: archivedWorkflowId,
    },
    counts: {
      users: USER_SEEDS.length,
      departments: DEPARTMENT_SEEDS.length + 1,
      projects: projectRows.length,
      proposals: proposalDefs.length,
      submissions: submissionDefs.length,
      versions: submissionDefs.reduce((total, seed) => total + seed.versions.length, 0),
      submissionReviews: submissionDefs.reduce((total, seed) => total + seed.reviews.length, 0),
      proposalAttachments: proposalDefs.reduce((total, seed) => total + seed.attachments.length, 0),
      proposalReviews: proposalDefs.reduce((total, seed) => total + seed.reviews.length, 0),
      milestones: 5 + 6 + 3 + 5 + 5,
      assignments: assignmentRows.length,
      feedback: 7,
      notifications: notificationRows.length,
      filesWritten,
    },
    invitedAccount: {
      email: `student.invited@${DEMO_DOMAIN}`,
      activationToken: activationRawToken,
      expiresAt: activationExpiresAt.toISOString(),
      activationUrl: `${env.WEB_ORIGIN}/invite/activate?token=${encodeURIComponent(activationRawToken)}`,
    },
    deactivatedAccount: {
      email: `student.deactivated@${DEMO_DOMAIN}`,
      note: 'Password hash is set, isActive=false — login must be refused.',
    },
    uploadsRoot: UPLOADS_ROOT,
    notes,
  };

  const serialized = JSON.stringify(summary, null, 2);
  console.log(serialized);

  const outFile = process.env.DEMO_SEED_OUT;
  if (outFile) {
    fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
    fs.writeFileSync(path.resolve(outFile), `${serialized}\n`);
  }
}

main()
  .then(() => process.exit(0))
  .catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
