import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import { fakeSupabase } from './helpers/fakeSupabase.js';
import { CLIENT, FREELANCER, USERS, bearer } from './helpers/actors.js';
import {
  toStroops,
  sumStroops,
  fromStroops,
  validateMilestoneBudgetSum,
  validateMilestoneDependencies,
} from '../shared/utils/validators.js';

vi.mock('../config/supabase.js', async () => {
  const { fakeSupabase } = await import('./helpers/fakeSupabase.js');
  return { supabase: fakeSupabase };
});

const { app } = await import('../app.js');

describe('Milestone Budget Sum & DAG Invariant Helpers (#366)', () => {
  it('handles exact 7-decimal stroop arithmetic and classic floating-point edge cases (0.1 + 0.2 = 0.3)', () => {
    expect(toStroops(0.1)).toBe(1_000_000n);
    expect(toStroops(0.2)).toBe(2_000_000n);
    expect(toStroops(0.3)).toBe(3_000_000n);
    expect(sumStroops([{ amount: 0.1 }, { amount: 0.2 }])).toBe(toStroops(0.3));
    expect(fromStroops(3_000_000n)).toBe(0.3);

    const check = validateMilestoneBudgetSum(0.3, [{ amount: 0.1 }, { amount: 0.2 }]);
    expect(check.valid).toBe(true);
  });

  it('rejects a 1-stroop (0.0000001) discrepancy between budget and milestone sum', () => {
    const check = validateMilestoneBudgetSum(100, [
      { amount: 50 },
      { amount: 49.9999999 },
    ]);
    expect(check.valid).toBe(false);
    expect(check.error).toContain('does not match project budget');
  });

  it('accepts valid 7-decimal stroop splits totaling budget exactly', () => {
    const check = validateMilestoneBudgetSum(100, [
      { amount: 33.3333333 },
      { amount: 33.3333333 },
      { amount: 33.3333334 },
    ]);
    expect(check.valid).toBe(true);
  });

  it('detects direct 2-node cycles (0 -> 1 -> 0), 3-node cycles, and self-dependencies', () => {
    const twoCycle = validateMilestoneDependencies([
      { milestone_index: 0, depends_on: [1] },
      { milestone_index: 1, depends_on: [0] },
    ]);
    expect(twoCycle.valid).toBe(false);
    expect(twoCycle.error).toContain('Cyclic');

    const threeCycle = validateMilestoneDependencies([
      { milestone_index: 0, depends_on: [2] },
      { milestone_index: 1, depends_on: [0] },
      { milestone_index: 2, depends_on: [1] },
    ]);
    expect(threeCycle.valid).toBe(false);
    expect(threeCycle.error).toContain('Cyclic');

    const selfLoop = validateMilestoneDependencies([
      { milestone_index: 0, depends_on: [0] },
    ]);
    expect(selfLoop.valid).toBe(false);
    expect(selfLoop.error).toContain('Cyclic');
  });

  it('detects out-of-bounds dependency indices', () => {
    const oobHigh = validateMilestoneDependencies([
      { milestone_index: 0, depends_on: [] },
      { milestone_index: 1, depends_on: [5] },
    ]);
    expect(oobHigh.valid).toBe(false);
    expect(oobHigh.error).toContain('out-of-bounds');

    const oobNeg = validateMilestoneDependencies([
      { milestone_index: 0, depends_on: [-1] },
    ]);
    expect(oobNeg.valid).toBe(false);
    expect(oobNeg.error).toContain('out-of-bounds');
  });

  it('accepts valid acyclic DAGs including diamond dependencies', () => {
    const diamond = validateMilestoneDependencies([
      { milestone_index: 0, depends_on: [] },
      { milestone_index: 1, depends_on: [0] },
      { milestone_index: 2, depends_on: [0] },
      { milestone_index: 3, depends_on: [1, 2] },
    ]);
    expect(diamond.valid).toBe(true);
  });
});

describe('HTTP Enforcement of Milestone Invariants & Sequential Dependencies (#366)', () => {
  beforeEach(() => {
    fakeSupabase.reset({ users: USERS, projects: [], milestones: [] });
  });

  it('rejects POST /api/projects with 400 when milestone sum != budget and creates no project', async () => {
    const res = await request(app)
      .post('/api/projects')
      .set('Authorization', bearer(CLIENT))
      .send({
        title: 'Mismatched Escrow',
        description: 'Milestones exceed budget',
        category: 'Development',
        budget: 1000,
        milestones: [
          { title: 'Phase 1', amount: 600 },
          { title: 'Phase 2', amount: 500 },
        ],
      });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain('does not match project budget');
    expect(fakeSupabase.table('projects')).toHaveLength(0);
  });

  it('rejects POST /api/projects with 400 when depends_on has a cycle (0 <-> 1)', async () => {
    const res = await request(app)
      .post('/api/projects')
      .set('Authorization', bearer(CLIENT))
      .send({
        title: 'Cyclic Escrow',
        description: 'Invalid dependency graph',
        category: 'Development',
        budget: 1000,
        milestones: [
          { title: 'Phase 1', amount: 500, depends_on: [1] },
          { title: 'Phase 2', amount: 500, depends_on: [0] },
        ],
      });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain('Cyclic');
    expect(fakeSupabase.table('projects')).toHaveLength(0);
  });

  it('accepts POST /api/projects when milestones equal budget (0.1 + 0.2 = 0.3) with valid DAG', async () => {
    const res = await request(app)
      .post('/api/projects')
      .set('Authorization', bearer(CLIENT))
      .send({
        title: 'Floating Point Safe Escrow',
        description: 'Exact stroop sum',
        category: 'Development',
        budget: 0.3,
        milestones: [
          { title: 'M1', amount: 0.1, depends_on: [] },
          { title: 'M2', amount: 0.2, depends_on: [0] },
        ],
      });

    expect(res.status).toBe(201);
    expect(fakeSupabase.table('milestones')).toHaveLength(2);
  });

  it('rejects POST /api/milestones when total milestone amounts do not match project.budget', async () => {
    fakeSupabase.reset({
      users: USERS,
      projects: [{ id: 'proj-budget', title: 'Budgeted', client_id: 'user-client', budget: 500, status: 'open' }],
      milestones: [{ id: 'ms-0', project_id: 'proj-budget', milestone_index: 0, title: 'M0', amount: 300, status: 'pending', depends_on: [] }],
    });

    const bad = await request(app)
      .post('/api/milestones')
      .set('Authorization', bearer(CLIENT))
      .send({ projectId: 'proj-budget', milestones: [{ title: 'M1', amount: 250 }] });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toContain('does not match project budget');

    const good = await request(app)
      .post('/api/milestones')
      .set('Authorization', bearer(CLIENT))
      .send({ projectId: 'proj-budget', milestones: [{ title: 'M1', amount: 200, depends_on: [0] }] });
    expect(good.status).toBe(201);
  });

  it('blocks submitting a dependent milestone until its prerequisite reaches approved', async () => {
    fakeSupabase.reset({
      users: USERS,
      projects: [
        {
          id: 'proj-seq',
          title: 'Sequential Project',
          client_id: 'user-client',
          freelancer_id: 'user-freelancer',
          budget: 1000,
          status: 'in_progress',
        },
      ],
      milestones: [
        { id: 'ms-0', project_id: 'proj-seq', milestone_index: 0, title: 'Spec', amount: 400, status: 'pending', depends_on: [] },
        { id: 'ms-1', project_id: 'proj-seq', milestone_index: 1, title: 'Impl', amount: 600, status: 'pending', depends_on: [0] },
      ],
    });

    // Attempting to submit M1 while M0 is still pending must be blocked
    const blocked = await request(app)
      .patch('/api/milestones/ms-1/status')
      .set('Authorization', bearer(FREELANCER))
      .send({ status: 'submitted', deliverable_hash: 'hash-m1' });

    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toContain('prerequisite milestone');
    expect(blocked.body.blocking_milestones).toEqual([0]);
    expect(fakeSupabase.row('milestones', 'ms-1')!.status).toBe('pending');

    // Submit M0 (no prerequisites) -> succeeds
    const submitM0 = await request(app)
      .patch('/api/milestones/ms-0/status')
      .set('Authorization', bearer(FREELANCER))
      .send({ status: 'submitted', deliverable_hash: 'hash-m0' });
    expect(submitM0.status).toBe(200);

    // M0 is submitted but NOT yet approved -> M1 still blocked
    const stillBlocked = await request(app)
      .patch('/api/milestones/ms-1/status')
      .set('Authorization', bearer(FREELANCER))
      .send({ status: 'submitted', deliverable_hash: 'hash-m1' });
    expect(stillBlocked.status).toBe(409);

    // Client approves M0
    const approveM0 = await request(app)
      .patch('/api/milestones/ms-0/status')
      .set('Authorization', bearer(CLIENT))
      .send({ status: 'approved' });
    expect(approveM0.status).toBe(200);

    // Now M1 can be submitted
    const submitM1 = await request(app)
      .patch('/api/milestones/ms-1/status')
      .set('Authorization', bearer(FREELANCER))
      .send({ status: 'submitted', deliverable_hash: 'hash-m1' });
    expect(submitM1.status).toBe(200);
    expect(fakeSupabase.row('milestones', 'ms-1')!.status).toBe('submitted');
  });
});
