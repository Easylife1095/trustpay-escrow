import { Keypair } from '@stellar/stellar-sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const queryCalls: Array<{ method: string; args: unknown[] }> = [];

function makeChain(result: { data: unknown; count?: number; error: unknown }) {
  const chain: any = {};
  for (const method of ['select', 'or', 'eq', 'gte', 'lte', 'order', 'range', 'in', 'single', 'maybeSingle']) {
    chain[method] = vi.fn((...args: unknown[]) => {
      queryCalls.push({ method, args });
      if (method === 'range' || method === 'single' || method === 'maybeSingle') {
        return Promise.resolve(result);
      }
      return chain;
    });
  }
  return chain;
}

const mockSupabase = {
  from: vi.fn((table: string) => {
    if (table === 'users') {
      return makeChain({ data: { id: 'user-freelancer-1' }, error: null });
    }
    if (table === 'projects') {
      return makeChain({
        data: [{ id: 'proj-1', title: 'Rust Escrow', budget: 1500, status: 'open' }],
        count: 1,
        error: null,
      });
    }
    return makeChain({ data: [], error: null });
  }),
};

vi.mock('../config/supabase.js', () => ({
  supabase: mockSupabase,
}));

const { getProjects, sanitizeIlikeTerm } = await import(
  '../modules/projects/project.controller.js'
);

function mockRes() {
  const res: any = { statusCode: 200, body: undefined };
  res.status = vi.fn((code: number) => {
    res.statusCode = code;
    return res;
  });
  res.json = vi.fn((payload: unknown) => {
    res.body = payload;
    return res;
  });
  return res;
}

describe('GET /api/projects server-side filtering (#383)', () => {
  beforeEach(() => {
    queryCalls.length = 0;
    vi.clearAllMocks();
  });

  it('escapes ILIKE wildcards in q', () => {
    expect(sanitizeIlikeTerm(' 100%_rust\\test ')).toBe('100\\%\\_rust\\\\test');
  });

  it('applies q, category, status, token, freelancer_address, budget, and sort before pagination', async () => {
    const freelancer = Keypair.random().publicKey().toLowerCase();
    const res = mockRes();

    await getProjects(
      {
        query: {
          q: '100%_Rust',
          category: 'Smart Contracts',
          status: 'open',
          token: 'usdc',
          freelancer_address: freelancer,
          min_budget: '500',
          max_budget: '5000',
          sort: 'budget_desc',
          page: '1',
          limit: '10',
        },
      } as any,
      res,
    );

    expect(res.statusCode).toBe(200);
    expect(res.body.pagination.totalProjects).toBe(1);
    expect(queryCalls).toContainEqual({ method: 'eq', args: ['category', 'Smart Contracts'] });
    expect(queryCalls).toContainEqual({ method: 'eq', args: ['status', 'open'] });
    expect(queryCalls).toContainEqual({ method: 'eq', args: ['token', 'USDC'] });
    expect(queryCalls).toContainEqual({ method: 'eq', args: ['freelancer_id', 'user-freelancer-1'] });
    expect(queryCalls).toContainEqual({ method: 'gte', args: ['budget', 500] });
    expect(queryCalls).toContainEqual({ method: 'lte', args: ['budget', 5000] });
    expect(queryCalls).toContainEqual({
      method: 'or',
      args: ['title.ilike.%100\\%\\_Rust%,description.ilike.%100\\%\\_Rust%'],
    });
    expect(queryCalls).toContainEqual({
      method: 'order',
      args: ['budget', { ascending: false }],
    });
  });

  it('rejects invalid freelancer_address or sort with 400', async () => {
    const res = mockRes();
    await getProjects({ query: { freelancer_address: 'bad' } } as any, res);
    expect(res.statusCode).toBe(400);
  });
});
