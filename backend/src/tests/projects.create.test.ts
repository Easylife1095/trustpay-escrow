import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import { fakeSupabase } from './helpers/fakeSupabase.js';
import { CLIENT, FREELANCER, OUTSIDER, USERS, bearer } from './helpers/actors.js';

vi.mock('../config/supabase.js', async () => {
  const { fakeSupabase } = await import('./helpers/fakeSupabase.js');
  return { supabase: fakeSupabase };
});

const { app } = await import('../app.js');
const { clearProjectIdempotencyStore } = await import('../modules/projects/project.controller.js');

const baseBody = {
  title: 'Escrowed build',
  description: 'Build the thing',
  category: 'Development',
  budget: 500,
};

const create = (as: string | null, body: Record<string, any>) => {
  const req = request(app).post('/api/projects').send({ ...baseBody, ...body });
  return as ? req.set('Authorization', bearer(as)) : req;
};

const projects = () => fakeSupabase.table('projects');
const userIdFor = (address: string) =>
  fakeSupabase.table('users').find((u) => u.stellar_address === address)?.id;

describe('POST /api/projects — client binding (#342)', () => {
  beforeEach(() => fakeSupabase.reset({ users: USERS, projects: [] }));

  it('rejects unauthenticated callers with 401', async () => {
    const res = await create(null, { client_address: CLIENT });
    expect(res.status).toBe(401);
    expect(projects()).toHaveLength(0);
  });

  it('rejects a spoofed client_address with 403 and creates nothing', async () => {
    const res = await create(OUTSIDER, { client_address: CLIENT });

    expect(res.status).toBe(403);
    expect(projects()).toHaveLength(0);
  });

  it('binds the project to the authenticated wallet', async () => {
    const res = await create(CLIENT, { client_address: CLIENT });

    expect(res.status).toBe(201);
    expect(res.body.project.client_address).toBe(CLIENT);
    expect(projects()).toHaveLength(1);
    expect(projects()[0].client_id).toBe('user-client');
  });

  it('derives the client from the session when client_address is omitted', async () => {
    const res = await create(CLIENT, {});

    expect(res.status).toBe(201);
    expect(projects()[0].client_id).toBe('user-client');
  });

  it('accepts a lower-case client_address that matches the session', async () => {
    const res = await create(CLIENT, { client_address: CLIENT.toLowerCase() });

    expect(res.status).toBe(201);
    expect(projects()[0].client_id).toBe('user-client');
  });

  it('rejects malformed Stellar addresses with 400', async () => {
    expect((await create(CLIENT, { client_address: 'not-a-key' })).status).toBe(400);
    expect((await create(CLIENT, { freelancer_address: 'GABC' })).status).toBe(400);
    expect(projects()).toHaveLength(0);
  });

  it('rejects a self-escrow project where client and freelancer are the same wallet', async () => {
    const res = await create(CLIENT, { freelancer_address: CLIENT });

    expect(res.status).toBe(400);
    expect(projects()).toHaveLength(0);
  });

  it('upserts a new client user row for a first-time wallet without duplicating it', async () => {
    fakeSupabase.reset({ users: [], projects: [] });

    expect((await create(CLIENT, {})).status).toBe(201);
    expect((await create(CLIENT, {})).status).toBe(201);

    const clientRows = fakeSupabase.table('users').filter((u) => u.stellar_address === CLIENT);
    expect(clientRows).toHaveLength(1);
    expect(clientRows[0].role).toBe('client');
    expect(projects().every((p) => p.client_id === clientRows[0].id)).toBe(true);
  });

  it('upserts the freelancer user row and keeps existing roles intact', async () => {
    const res = await create(CLIENT, { freelancer_address: FREELANCER });

    expect(res.status).toBe(201);
    expect(projects()[0].freelancer_id).toBe('user-freelancer');
    expect(fakeSupabase.table('users').find((u) => u.id === 'user-freelancer')?.role).toBe('user');
  });
});

describe('POST /api/projects — no arbitrary-user fallback (#342)', () => {
  beforeEach(() =>
    fakeSupabase.reset({
      // An unrelated user that the old `.limit(1)` fallback would have picked.
      users: [{ id: 'user-unrelated', stellar_address: OUTSIDER, role: 'client' }],
      projects: [],
    })
  );

  it('returns an error instead of assigning ownership when the client upsert fails', async () => {
    fakeSupabase.failNext('users', 'upsert');

    const res = await create(CLIENT, {});

    expect(res.status).toBe(500);
    expect(projects()).toHaveLength(0);
    expect(fakeSupabase.log.some((l) => l.table === 'users' && l.op === 'limit')).toBe(false);
    expect(userIdFor(CLIENT)).toBeUndefined();
  });

  it('returns an error when the client row cannot be read back', async () => {
    fakeSupabase.failNext('users', 'select');

    const res = await create(CLIENT, {});

    expect(res.status).toBe(500);
    expect(projects()).toHaveLength(0);
  });

  it('returns an error when the freelancer upsert fails and creates no project', async () => {
    // First upsert (client) succeeds; queue the failure for the freelancer upsert.
    const original = fakeSupabase.takeFailure.bind(fakeSupabase);
    let upserts = 0;
    vi.spyOn(fakeSupabase, 'takeFailure').mockImplementation((table, op) => {
      if (table === 'users' && op === 'upsert' && ++upserts === 2) {
        return { code: '23505', message: 'simulated failure' };
      }
      return original(table, op);
    });

    const res = await create(CLIENT, { freelancer_address: FREELANCER });

    expect(res.status).toBe(500);
    expect(projects()).toHaveLength(0);
    vi.restoreAllMocks();
  });
});

describe('POST /api/projects — atomic multi-table creation & idempotency (#359)', () => {
  beforeEach(() => {
    clearProjectIdempotencyStore();
    fakeSupabase.reset({ users: USERS, projects: [], milestones: [], project_files: [] });
  });

  it('rolls back the parent project row when milestone insertion fails', async () => {
    fakeSupabase.failNext('milestones', 'insert', { code: '23514', message: 'milestone constraint violation' });

    const res = await create(CLIENT, {
      milestones: [
        { title: 'Phase 1', amount: 250 },
        { title: 'Phase 2', amount: 250 },
      ],
    });

    expect(res.status).toBe(500);
    expect(res.body.error).toContain('Failed to create project milestones');
    expect(projects()).toHaveLength(0);
    expect(fakeSupabase.table('milestones')).toHaveLength(0);
  });

  it('rolls back parent project and milestones when attachment insertion fails', async () => {
    fakeSupabase.failNext('project_files', 'insert', { code: '42P01', message: 'attachment insert failed' });

    const res = await create(CLIENT, {
      milestones: [{ title: 'Deliverable 1', amount: 500 }],
      attachments: [{ name: 'spec.pdf', url: 'https://example.com/spec.pdf' }],
    });

    expect(res.status).toBe(500);
    expect(res.body.error).toContain('Failed to attach project files');
    expect(projects()).toHaveLength(0);
    expect(fakeSupabase.table('milestones')).toHaveLength(0);
    expect(fakeSupabase.table('project_files')).toHaveLength(0);
  });

  it('never silently strips contract_id, project_id_onchain, token, or token_address on column error', async () => {
    fakeSupabase.failNext('projects', 'insert', {
      code: 'PGRST204',
      message: "Could not find the 'retainer_config' column of 'projects' in the schema cache",
    });

    const res = await create(CLIENT, {
      contract_id: 'CESCROW_STRICT',
      project_id_onchain: 42,
      token: 'USDC',
      token_address: 'CTOKEN_USDC',
      retainer_config: { cadence: 'monthly' },
    });

    expect(res.status).toBe(500);
    // Must not have fallen back to a second stripped insert
    expect(projects()).toHaveLength(0);
    const projectInsertLogs = fakeSupabase.log.filter((l) => l.table === 'projects' && l.op === 'insert');
    expect(projectInsertLogs).toHaveLength(1);
    expect(projectInsertLogs[0].payload[0]).toMatchObject({
      contract_id: 'CESCROW_STRICT',
      project_id_onchain: 42,
      token: 'USDC',
      token_address: 'CTOKEN_USDC',
    });
  });

  it('handles duplicate POST /api/projects with the same (contract_id, project_id_onchain) idempotently', async () => {
    const payload = {
      contract_id: 'CESCROW_IDEMP',
      project_id_onchain: 77,
      milestones: [{ title: 'M1', amount: 500 }],
    };

    const first = await create(CLIENT, payload);
    expect(first.status).toBe(201);
    expect(projects()).toHaveLength(1);

    const retry = await create(CLIENT, payload);
    expect(retry.status).toBe(200);
    expect(retry.body.idempotent).toBe(true);
    expect(retry.body.project.id).toBe(first.body.project.id);
    expect(projects()).toHaveLength(1);
  });

  it('handles duplicate POST /api/projects with the same Idempotency-Key header safely', async () => {
    const first = await request(app)
      .post('/api/projects')
      .set('Authorization', bearer(CLIENT))
      .set('Idempotency-Key', 'req-key-001')
      .send(baseBody);

    expect(first.status).toBe(201);
    expect(projects()).toHaveLength(1);

    const retry = await request(app)
      .post('/api/projects')
      .set('Authorization', bearer(CLIENT))
      .set('Idempotency-Key', 'req-key-001')
      .send(baseBody);

    expect(retry.status).toBe(200);
    expect(retry.body.idempotent).toBe(true);
    expect(retry.body.project.id).toBe(first.body.project.id);
    expect(projects()).toHaveLength(1);
  });
});
