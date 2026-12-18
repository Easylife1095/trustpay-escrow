import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockPrisma = vi.hoisted(() => ({
  $transaction: vi.fn(),
  $queryRaw: vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => ({
    sql: strings.join('?'),
    values,
  })),
}));

vi.mock('../config/prisma.js', () => ({
  prisma: mockPrisma,
}));

const { default: analyticsRouter } = await import('../modules/analytics/analytics.routes.js');

describe('GET /api/analytics (#384)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('guards jsonb_typeof array extraction, includes dispute settlements, and supports ?days=', async () => {
    mockPrisma.$transaction.mockResolvedValueOnce([
      [{ token: 'USDC', locked: 5000, contracts: 2 }],
      [{ date: '2026-06-01', token: 'USDC', volume: 1200, transactions: 2, averageBudget: 1200 }],
    ]);

    const testApp = express();
    testApp.use('/api/analytics', analyticsRouter);

    const res = await request(testApp).get('/api/analytics?days=30');
    expect(res.status).toBe(200);
    expect(res.body.capital).toHaveLength(1);
    expect(res.body.settlements).toHaveLength(1);

    const txArgs = mockPrisma.$transaction.mock.calls[0][0] as Array<{ sql: string }>;
    const settlementSql = txArgs[1].sql;
    expect(settlementSql).toContain("jsonb_typeof(e.data_json::jsonb) = 'array'");
    expect(settlementSql).toContain("'project.resolved', 'dispute.timeout'");

    const badDays = await request(testApp).get('/api/analytics?days=7');
    expect(badDays.status).toBe(400);
  });
});
