import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockPrisma = vi.hoisted(() => ({
  $queryRaw: vi.fn(),
  $transaction: vi.fn(),
}));

vi.mock('../config/prisma.js', () => ({
  prisma: mockPrisma,
}));

const { app } = await import('../app.js');

describe('/health and /health/ready (#382)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('GET /health returns liveness metrics including indexer and realtime stats', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: 'ok',
      architecture: 'Modular Domain Architecture',
      realtime: expect.objectContaining({
        totalUserConnections: expect.any(Number),
        totalProjectConnections: expect.any(Number),
      }),
      indexer: expect.objectContaining({
        isRunning: expect.any(Boolean),
        lastLedgerProcessed: expect.any(Number),
      }),
    });
  });

  it('GET /health/ready returns 200 when DB is reachable and 503 when DB fails', async () => {
    mockPrisma.$queryRaw.mockResolvedValueOnce([{ '?column?': 1 }]);
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('{}', { status: 200 }));

    const okRes = await request(app).get('/health/ready');
    expect(okRes.status).toBe(200);
    expect(okRes.body.status).toBe('ready');
    expect(okRes.body.checks.database.status).toBe('up');
    expect(okRes.body.checks.sorobanRpc.status).toBe('up');

    mockPrisma.$queryRaw.mockRejectedValueOnce(new Error('postgres://secret:pass@host:5432/db down'));
    fetchSpy.mockRejectedValueOnce(new Error('rpc down'));

    const failRes = await request(app).get('/health/ready');
    expect(failRes.status).toBe(503);
    expect(failRes.body.status).toBe('degraded');
    expect(failRes.body.checks.database.status).toBe('down');
    expect(JSON.stringify(failRes.body)).not.toContain('postgres://');

    fetchSpy.mockRestore();
  });
});
