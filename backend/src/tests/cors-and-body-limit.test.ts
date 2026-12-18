import cors from 'cors';
import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { env, parseCorsOrigins } from '../config/env.js';

function buildTestApp() {
  const testApp = express();
  testApp.use(
    cors({
      origin: (origin, callback) => {
        if (!origin || env.corsOrigins.includes(origin)) {
          callback(null, true);
        } else {
          callback(null, false);
        }
      },
      credentials: true,
    }),
  );
  testApp.use(express.json({ limit: env.maxJsonBodySize }));
  testApp.get('/health', (_req, res) => res.json({ status: 'ok' }));
  testApp.post('/api/auth/challenge', (_req, res) => res.json({ ok: true }));
  testApp.use(
    (
      err: any,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      const statusCode = err.status || err.statusCode || 500;
      if (err.type === 'entity.too.large' || statusCode === 413) {
        return res.status(413).json({ error: 'Payload too large' });
      }
      return res.status(statusCode).json({ error: 'Internal server error' });
    },
  );
  return testApp;
}

describe('CORS_ORIGINS (#387) and 1mb body limit (#388)', () => {
  it('parses CORS_ORIGINS and rejects wildcard when credentials are enabled', () => {
    expect(parseCorsOrigins('https://app.trustpay.xyz, https://staging.trustpay.xyz')).toEqual([
      'https://app.trustpay.xyz',
      'https://staging.trustpay.xyz',
    ]);
    expect(() => parseCorsOrigins('*')).toThrow(/wildcard/);
  });

  it('allows configured localhost origin on CORS preflight and denies unlisted origin', async () => {
    const testApp = buildTestApp();
    const allowed = await request(testApp)
      .options('/health')
      .set('Origin', 'http://localhost:3000')
      .set('Access-Control-Request-Method', 'GET');
    expect(allowed.headers['access-control-allow-origin']).toBe('http://localhost:3000');

    const denied = await request(testApp)
      .options('/health')
      .set('Origin', 'https://evil.example.com')
      .set('Access-Control-Request-Method', 'GET');
    expect(denied.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('returns 413 Payload too large for JSON bodies exceeding 1mb', async () => {
    const testApp = buildTestApp();
    const oversized = { data: 'x'.repeat(1024 * 1024 + 1024) };
    const res = await request(testApp)
      .post('/api/auth/challenge')
      .send(oversized);
    expect(res.status).toBe(413);
    expect(res.body).toMatchObject({ error: 'Payload too large' });
  });
});
