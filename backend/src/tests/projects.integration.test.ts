import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import { fakeSupabase } from './helpers/fakeSupabase.js';
import { createPersonas, seedBaseTables } from './helpers/testHarness.js';

vi.mock('../config/supabase.js', async () => {
  const { fakeSupabase } = await import('./helpers/fakeSupabase.js');
  return { supabase: fakeSupabase };
});

const prismaTransactionMock = vi.fn();
vi.mock('../config/prisma.js', () => ({
  prisma: {
    $transaction: (...args: any[]) => prismaTransactionMock(...args),
    $queryRaw: vi.fn((...args: any[]) => args),
  },
}));

const { app } = await import('../app.js');

describe('Projects, Users & Analytics HTTP Integration Suite (#365)', () => {
  const personas = createPersonas();

  beforeEach(() => {
    vi.clearAllMocks();
    seedBaseTables(personas);
  });

  it('enforces 401/403 on wallet connect and notification preferences endpoints', async () => {
    // Unauthenticated connect blocked
    const noAuth = await request(app)
      .post('/api/users/connect')
      .send({ stellar_address: personas.client.address });
    expect(noAuth.status).toBe(401);

    // Spoofed address blocked with 403
    const spoofed = await request(app)
      .post('/api/users/connect')
      .set('Authorization', personas.outsider.auth)
      .send({ stellar_address: personas.client.address });
    expect(spoofed.status).toBe(403);

    // Legitimate connect succeeds
    const ok = await request(app)
      .post('/api/users/connect')
      .set('Authorization', personas.client.auth)
      .send({ stellar_address: personas.client.address });
    expect(ok.status).toBe(200);
    expect(ok.body.user.stellar_address).toBe(personas.client.address);

    // Notification preferences require auth
    expect((await request(app).get('/api/users/me/notification-preferences')).status).toBe(401);
    expect((await request(app).put('/api/users/me/notification-preferences').send({})).status).toBe(401);

    // Update & read preferences round-trip
    const saved = await request(app)
      .put('/api/users/me/notification-preferences')
      .set('Authorization', personas.client.auth)
      .send({
        intervals: { '2h': true, '3d': false },
        channels: { in_app: true, telegram: true },
        telegramChatId: '123456789',
      });
    expect(saved.status).toBe(200);
    expect(saved.body.preferences.intervals['2h']).toBe(true);
    expect(saved.body.preferences.intervals['3d']).toBe(false);
    expect(saved.body.preferences.telegramChatId).toBe('123456789');

    const fetched = await request(app)
      .get('/api/users/me/notification-preferences')
      .set('Authorization', personas.client.auth);
    expect(fetched.status).toBe(200);
    expect(fetched.body.preferences.channels.telegram).toBe(true);
  });

  it('runs full project creation, private visibility enforcement, and lifecycle transitions', async () => {
    // Unauthenticated create -> 401
    expect(
      (
        await request(app)
          .post('/api/projects')
          .send({ title: 'No Auth', category: 'Development', budget: 100 })
      ).status
    ).toBe(401);

    // Client creates private project with valid milestones summing to budget
    const created = await request(app)
      .post('/api/projects')
      .set('Authorization', personas.client.auth)
      .send({
        title: 'Private Soroban Audit',
        description: 'End-to-end escrow audit',
        category: 'Security',
        budget: 1000,
        visibility: 'private',
        milestones: [
          { title: 'Threat Model', amount: 400, depends_on: [] },
          { title: 'Final Audit', amount: 600, depends_on: [0] },
        ],
      });

    expect(created.status).toBe(201);
    const projectId = created.body.project.id;
    expect(created.body.project.milestones).toHaveLength(2);

    // Outsider cannot view private project (hidden as 404)
    const outsiderView = await request(app)
      .get(`/api/projects/${projectId}`)
      .set('Authorization', personas.outsider.auth);
    expect(outsiderView.status).toBe(404);

    // Client can view their own private project
    const clientView = await request(app)
      .get(`/api/projects/${projectId}`)
      .set('Authorization', personas.client.auth);
    expect(clientView.status).toBe(200);
    expect(clientView.body.project.id).toBe(projectId);

    // Outsider cannot PATCH project -> 403
    const outsiderPatch = await request(app)
      .patch(`/api/projects/${projectId}`)
      .set('Authorization', personas.outsider.auth)
      .send({ status: 'open' });
    expect(outsiderPatch.status).toBe(403);

    // Client opens project & binds freelancer + on-chain ID
    const opened = await request(app)
      .patch(`/api/projects/${projectId}`)
      .set('Authorization', personas.client.auth)
      .send({
        status: 'in_progress',
        freelancer_address: personas.freelancer.address,
        project_id_onchain: 42,
      });
    expect(opened.status).toBe(200);
    expect(opened.body.project.status).toBe('in_progress');

    // Attempt to re-bind on-chain ID -> 409 Conflict
    const rebind = await request(app)
      .patch(`/api/projects/${projectId}`)
      .set('Authorization', personas.client.auth)
      .send({ project_id_onchain: 99 });
    expect(rebind.status).toBe(409);

    // Complete project
    const completed = await request(app)
      .patch(`/api/projects/${projectId}`)
      .set('Authorization', personas.client.auth)
      .send({ status: 'completed' });
    expect(completed.status).toBe(200);

    // Terminal state cannot transition back -> 409
    const illegal = await request(app)
      .patch(`/api/projects/${projectId}`)
      .set('Authorization', personas.client.auth)
      .send({ status: 'in_progress' });
    expect(illegal.status).toBe(409);
  });

  it('aggregates escrow analytics from /api/analytics and handles DB failures cleanly', async () => {
    prismaTransactionMock.mockResolvedValueOnce([
      [{ token: 'USDC', locked: 2500, contracts: 3 }],
      [{ date: '2026-12-01', token: 'USDC', volume: 1200, transactions: 2, averageBudget: 600 }],
    ]);

    const res = await request(app).get('/api/analytics');
    expect(res.status).toBe(200);
    expect(res.body.capital).toEqual([{ token: 'USDC', locked: 2500, contracts: 3 }]);
    expect(res.body.settlements).toHaveLength(1);

    prismaTransactionMock.mockRejectedValueOnce(new Error('db unavailable'));
    const failed = await request(app).get('/api/analytics');
    expect(failed.status).toBe(500);
    expect(failed.body.error).toBe('Could not load escrow analytics.');
  });
});
