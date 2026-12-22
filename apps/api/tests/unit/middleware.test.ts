import express from 'express';
import { MulterError } from 'multer';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { BusinessRuleError } from '../../src/errors/index.js';
import { signAccessToken } from '../../src/lib/jwt.js';
import { authenticate } from '../../src/middleware/auth.js';
import { errorHandler } from '../../src/middleware/error.js';
import { notFoundHandler } from '../../src/middleware/not-found.js';
import { security } from '../../src/middleware/security.js';
import { validate } from '../../src/middleware/validate.js';

describe('authenticate middleware', () => {
  const app = express();
  app.use(authenticate);
  app.get('/api/v1/health', (_req, res) => res.json({ public: true }));
  app.get('/api/v1/auth/invitation/:token', (_req, res) => res.json({ public: true }));
  app.get('/api/v1/protected', (req, res) => res.json({ user: req.user }));
  app.use(errorHandler);

  it('allows public paths and public prefixes without a token', async () => {
    expect((await request(app).get('/api/v1/health')).status).toBe(200);
    expect((await request(app).get('/api/v1/auth/invitation/abc123')).status).toBe(200);
  });

  it('rejects missing, malformed, and invalid Bearer headers with 401', async () => {
    expect((await request(app).get('/api/v1/protected')).status).toBe(401);
    expect(
      (await request(app).get('/api/v1/protected').set('Authorization', 'Basic xyz')).status,
    ).toBe(401);
    expect(
      (await request(app).get('/api/v1/protected').set('Authorization', 'Bearer bad-token')).status,
    ).toBe(401);
  });

  it('attaches req.user for a valid access token', async () => {
    const token = signAccessToken({
      id: '22222222-2222-4222-8222-222222222222',
      email: 'alice@example.com',
      role: 'supervisor',
    });

    const res = await request(app)
      .get('/api/v1/protected')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.user).toEqual({
      id: '22222222-2222-4222-8222-222222222222',
      email: 'alice@example.com',
      role: 'supervisor',
    });
  });
});

describe('validate middleware', () => {
  const app = express();
  app.use(express.json());
  app.post(
    '/items/:id',
    validate(z.object({ id: z.string().uuid() }), 'params'),
    validate(z.object({ limit: z.coerce.number().int().min(1).default(10) }), 'query'),
    validate(z.object({ name: z.string().trim().min(2) }), 'body'),
    (req, res) => res.json({ params: req.params, query: req.query, body: req.body }),
  );
  app.use(errorHandler);

  it('coerces and attaches validated params, query, and body', async () => {
    const id = '33333333-3333-4333-8333-333333333333';
    const res = await request(app)
      .post(`/items/${id}?limit=5`)
      .send({ name: '  Widget  ' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      params: { id },
      query: { limit: 5 },
      body: { name: 'Widget' },
    });
  });

  it('maps Zod failures to field-mapped 400 responses', async () => {
    const res = await request(app).post('/items/not-a-uuid').send({ name: 'Widget' });
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.details[0].path).toBe('id');
  });
});

describe('errorHandler and notFoundHandler middleware', () => {
  const app = express();
  app.use(express.json({ limit: '1kb' }));
  app.post('/echo', (req, res) => res.json(req.body));
  app.get('/app-error', (_req, _res, next) => next(new BusinessRuleError('Rule broken')));
  app.get('/multer-size', (_req, _res, next) => next(new MulterError('LIMIT_FILE_SIZE')));
  app.get('/multer-other', (_req, _res, next) => next(new MulterError('LIMIT_UNEXPECTED_FILE', 'x')));
  app.get('/boom', (_req, _res, next) => next(new Error('secret db string')));
  app.use(notFoundHandler);
  app.use(errorHandler);

  it('serializes AppError directly', async () => {
    const res = await request(app).get('/app-error');
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('BUSINESS_RULE_VIOLATION');
    expect(res.body.error.message).toBe('Rule broken');
  });

  it('maps malformed JSON and oversized JSON bodies to 400', async () => {
    const badJson = await request(app)
      .post('/echo')
      .set('Content-Type', 'application/json')
      .send('{"broken":');
    expect(badJson.status).toBe(400);
    expect(badJson.body.error.message).toBe('Request body is not valid JSON');

    const tooLarge = await request(app)
      .post('/echo')
      .send({ data: 'a'.repeat(2048) });
    expect(tooLarge.status).toBe(400);
    expect(tooLarge.body.error.message).toBe('Request body is too large');
  });

  it('maps MulterError LIMIT_FILE_SIZE to 422 and other multer errors to 400', async () => {
    const size = await request(app).get('/multer-size');
    expect(size.status).toBe(422);
    expect(size.body.error.details[0].path).toBe('file');

    const other = await request(app).get('/multer-other');
    expect(other.status).toBe(400);
    expect(other.body.error.details[0].path).toBe('file');
  });

  it('hides unexpected internal error details behind 500', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await request(app).get('/boom');
    spy.mockRestore();

    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      success: false,
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'An unexpected error occurred',
      },
    });
  });

  it('formats unmatched routes as 404 in the standard envelope', async () => {
    const res = await request(app).get('/no-such-route');
    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('RESOURCE_NOT_FOUND');
  });
});

describe('security middleware', () => {
  const app = express();
  app.use(security);
  app.get('/ping', (_req, res) => res.json({ ok: true }));

  it('sets helmet headers and rejects unknown CORS origins', async () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const denied = await request(app).get('/ping').set('Origin', 'https://evil.example');
    spy.mockRestore();

    expect(denied.headers['x-content-type-options']).toBe('nosniff');
    expect(denied.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('allows requests without an Origin header', async () => {
    const res = await request(app).get('/ping');
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
  });
});
