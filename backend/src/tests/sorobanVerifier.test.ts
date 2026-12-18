import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { fakeSupabase } from './helpers/fakeSupabase.js';
import { ARBITER, CLIENT, FREELANCER, OUTSIDER, USERS, bearer } from './helpers/actors.js';
import {
  clearSorobanVerificationCache,
  OnChainProject,
  setSorobanProjectFetcher,
  setSorobanVerifierBypass,
  SorobanRpcVerificationError,
  toStroops,
  verifyOnChainMilestoneState,
  verifyOnChainProjectBinding,
} from '../services/sorobanVerifier.service.js';

vi.mock('../config/supabase.js', async () => {
  const { fakeSupabase } = await import('./helpers/fakeSupabase.js');
  return { supabase: fakeSupabase };
});

const { app } = await import('../app.js');
const { clearProjectIdempotencyStore } = await import('../modules/projects/project.controller.js');

const CONTRACT_ID = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';

function makeOnChainProject(overrides: Partial<OnChainProject> = {}): OnChainProject {
  return {
    client: CLIENT,
    freelancer: FREELANCER,
    arbiter: ARBITER,
    token: 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA',
    total_amount: toStroops(500),
    remaining_amount: toStroops(500),
    milestones: [
      {
        amount: toStroops(500),
        state: 'Submitted',
        submitted_at: 1_700_000_000n,
        deliverable_hash: 'hash-abc',
        revisions_remaining: 2,
      },
    ],
    state: 'Active',
    yield_enabled: false,
    ...overrides,
  };
}

describe('Soroban On-Chain State Verifier — Unit Tests (#360)', () => {
  beforeEach(() => {
    clearSorobanVerificationCache();
    setSorobanVerifierBypass(false);
    setSorobanProjectFetcher(null);
  });

  afterEach(() => {
    clearSorobanVerificationCache();
    setSorobanProjectFetcher(null);
    setSorobanVerifierBypass(null);
  });

  it('verifies a valid on-chain escrow and briefly caches read-only RPC lookups', async () => {
    const fetcher = vi.fn(async () => makeOnChainProject());
    setSorobanProjectFetcher(fetcher);

    const first = await verifyOnChainProjectBinding({
      contractId: CONTRACT_ID,
      projectIdOnchain: 10,
      expectedClientAddress: CLIENT,
      expectedBudget: 500,
    });
    expect(first.ok).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(1);

    // Second lookup for the same (contractId, projectIdOnchain) hits the brief cache
    const second = await verifyOnChainProjectBinding({
      contractId: CONTRACT_ID,
      projectIdOnchain: 10,
      expectedClientAddress: CLIENT,
      expectedBudget: 500,
    });
    expect(second.ok).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('returns 403 when on-chain Project.client does not match the authenticated wallet', async () => {
    setSorobanProjectFetcher(async () => makeOnChainProject({ client: OUTSIDER }));

    const result = await verifyOnChainProjectBinding({
      contractId: CONTRACT_ID,
      projectIdOnchain: 11,
      expectedClientAddress: CLIENT,
      expectedBudget: 500,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(403);
      expect(result.error).toContain('client');
    }
  });

  it('returns 400 when project_id_onchain does not exist on-chain', async () => {
    setSorobanProjectFetcher(async () => null);

    const result = await verifyOnChainProjectBinding({
      contractId: CONTRACT_ID,
      projectIdOnchain: 999,
      expectedClientAddress: CLIENT,
      expectedBudget: 500,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(400);
      expect(result.error).toContain('does not exist');
    }
  });

  it('returns 400 when on-chain total_amount does not match project budget', async () => {
    setSorobanProjectFetcher(async () => makeOnChainProject({ total_amount: toStroops(10) }));

    const result = await verifyOnChainProjectBinding({
      contractId: CONTRACT_ID,
      projectIdOnchain: 12,
      expectedClientAddress: CLIENT,
      expectedBudget: 50_000,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(400);
      expect(result.error).toContain('total_amount');
    }
  });

  it('handles Soroban RPC simulation errors cleanly with 502', async () => {
    setSorobanProjectFetcher(async () => {
      throw new SorobanRpcVerificationError('Soroban RPC unreachable');
    });

    const result = await verifyOnChainProjectBinding({
      contractId: CONTRACT_ID,
      projectIdOnchain: 13,
      expectedClientAddress: CLIENT,
      expectedBudget: 500,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(502);
    }
  });

  it('verifies on-chain Milestone.state before accepting approved status', async () => {
    setSorobanProjectFetcher(async () => makeOnChainProject());

    const mismatch = await verifyOnChainMilestoneState({
      contractId: CONTRACT_ID,
      projectIdOnchain: 14,
      milestoneIndex: 0,
      expectedStates: ['Approved'],
    });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) expect(mismatch.status).toBe(409);

    clearSorobanVerificationCache();
    setSorobanProjectFetcher(async () =>
      makeOnChainProject({
        milestones: [
          {
            amount: toStroops(500),
            state: 'Approved',
            submitted_at: 1_700_000_000n,
            deliverable_hash: 'hash-abc',
            revisions_remaining: 2,
          },
        ],
      })
    );

    const matched = await verifyOnChainMilestoneState({
      contractId: CONTRACT_ID,
      projectIdOnchain: 14,
      milestoneIndex: 0,
      expectedStates: ['Approved'],
    });
    expect(matched.ok).toBe(true);
  });
});

describe('HTTP Integration — On-Chain Verification on Projects & Milestones (#360)', () => {
  beforeEach(() => {
    clearSorobanVerificationCache();
    clearProjectIdempotencyStore();
    setSorobanVerifierBypass(false);
    setSorobanProjectFetcher(null);
    fakeSupabase.reset({
      users: USERS,
      projects: [],
      milestones: [],
      project_files: [],
    });
  });

  afterEach(() => {
    clearSorobanVerificationCache();
    setSorobanProjectFetcher(null);
    setSorobanVerifierBypass(null);
  });

  it('POST /api/projects accepts valid on-chain escrow and rejects mismatched client (403) or missing ID (400)', async () => {
    setSorobanProjectFetcher(async (_c, id) => {
      if (id === 101n) return makeOnChainProject({ client: CLIENT, total_amount: toStroops(500) });
      if (id === 102n) return makeOnChainProject({ client: OUTSIDER, total_amount: toStroops(500) });
      return null;
    });

    const base = {
      title: 'Verified Escrow',
      description: 'On-chain verified',
      category: 'Development',
      budget: 500,
      contract_id: CONTRACT_ID,
    };

    const okRes = await request(app)
      .post('/api/projects')
      .set('Authorization', bearer(CLIENT))
      .send({ ...base, project_id_onchain: 101 });
    expect(okRes.status).toBe(201);

    const wrongClientRes = await request(app)
      .post('/api/projects')
      .set('Authorization', bearer(CLIENT))
      .send({ ...base, project_id_onchain: 102 });
    expect(wrongClientRes.status).toBe(403);

    const missingRes = await request(app)
      .post('/api/projects')
      .set('Authorization', bearer(CLIENT))
      .send({ ...base, project_id_onchain: 999 });
    expect(missingRes.status).toBe(400);

    expect(fakeSupabase.table('projects')).toHaveLength(1);
  });

  it('rejects binding a (contract_id, project_id_onchain) already claimed by another project with 409', async () => {
    fakeSupabase.reset({
      users: USERS,
      projects: [
        {
          id: 'proj-existing',
          title: 'Existing',
          client_id: 'user-outsider',
          budget: 500,
          status: 'in_progress',
          contract_id: CONTRACT_ID,
          project_id_onchain: 55,
        },
        {
          id: 'proj-new',
          title: 'New draft',
          client_id: 'user-client',
          budget: 500,
          status: 'draft',
          contract_id: null,
          project_id_onchain: null,
        },
      ],
    });
    setSorobanProjectFetcher(async () => makeOnChainProject({ client: CLIENT, total_amount: toStroops(500) }));

    // POST /api/projects by another user claiming the same on-chain ID -> 409
    const postRes = await request(app)
      .post('/api/projects')
      .set('Authorization', bearer(CLIENT))
      .send({
        title: 'Hijack attempt',
        description: 'Claiming existing on-chain ID',
        category: 'Development',
        budget: 500,
        contract_id: CONTRACT_ID,
        project_id_onchain: 55,
      });
    expect(postRes.status).toBe(409);

    // PATCH /api/projects/:id claiming the same on-chain ID -> 409
    const patchRes = await request(app)
      .patch('/api/projects/proj-new')
      .set('Authorization', bearer(CLIENT))
      .send({ contract_id: CONTRACT_ID, project_id_onchain: 55 });
    expect(patchRes.status).toBe(409);
  });

  it('PATCH /api/milestones/:id/status blocks direct off-chain approval if on-chain state is not Approved', async () => {
    fakeSupabase.reset({
      users: USERS,
      projects: [
        {
          id: 'proj-funded',
          title: 'Funded Escrow',
          client_id: 'user-client',
          freelancer_id: 'user-freelancer',
          arbiter_id: 'user-arbiter',
          status: 'in_progress',
          budget: 500,
          contract_id: CONTRACT_ID,
          project_id_onchain: 88,
        },
      ],
      milestones: [
        {
          id: 'ms-funded',
          project_id: 'proj-funded',
          milestone_index: 0,
          title: 'Milestone 1',
          amount: 500,
          status: 'submitted',
          revision_limit: 2,
        },
      ],
    });

    // On-chain is still 'Submitted', not 'Approved' -> 409
    setSorobanProjectFetcher(async () => makeOnChainProject());
    const rejected = await request(app)
      .patch('/api/milestones/ms-funded/status')
      .set('Authorization', bearer(CLIENT))
      .send({ status: 'approved' });
    expect(rejected.status).toBe(409);
    expect(fakeSupabase.row('milestones', 'ms-funded')?.status).toBe('submitted');

    // Once on-chain transitions to 'Approved' -> 200
    clearSorobanVerificationCache();
    setSorobanProjectFetcher(async () =>
      makeOnChainProject({
        milestones: [
          {
            amount: toStroops(500),
            state: 'Approved',
            submitted_at: 1_700_000_000n,
            deliverable_hash: 'hash-abc',
            revisions_remaining: 2,
          },
        ],
      })
    );
    const approved = await request(app)
      .patch('/api/milestones/ms-funded/status')
      .set('Authorization', bearer(CLIENT))
      .send({ status: 'approved' });
    expect(approved.status).toBe(200);
    expect(fakeSupabase.row('milestones', 'ms-funded')?.status).toBe('approved');
  });
});
