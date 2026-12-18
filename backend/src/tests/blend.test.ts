import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { app } from '../app.js';
import { redisCache } from '../config/redis.js';
import {
  clearBlendPoolsCache,
  parseBlendReserveData,
  setBlendReserveFetcher,
  SupportedBlendAsset,
} from '../modules/blend/blend.service.js';

describe('GET /api/blend/pools — Blend Protocol Pool APY & Reserve Oracle (#357)', () => {
  beforeEach(() => {
    clearBlendPoolsCache();
    setBlendReserveFetcher(null);
    vi.restoreAllMocks();
  });

  afterEach(() => {
    clearBlendPoolsCache();
    setBlendReserveFetcher(null);
  });

  it('returns HTTP 200 with schema compatible with frontend useBlendYield.ts', async () => {
    const res = await request(app).get('/api/blend/pools');

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toContain('max-age=300');
    expect(res.headers['x-cache']).toBe('MISS');

    expect(res.body).toHaveProperty('pools');
    expect(Array.isArray(res.body.pools)).toBe(true);
    expect(res.body).toHaveProperty('updatedAt');
    expect(res.body.source).toBe('fallback');
    expect(res.body.cached).toBe(false);

    const assets = res.body.pools.map((p: any) => p.asset);
    expect(assets).toEqual(expect.arrayContaining(['USDC', 'EURC', 'XLM', 'PYUSD']));

    for (const pool of res.body.pools) {
      expect(typeof pool.asset).toBe('string');
      expect(typeof pool.symbol).toBe('string');
      expect(typeof pool.apy).toBe('number');
      expect(pool.apy).toBeGreaterThanOrEqual(0);
      expect(pool.apy).toBeLessThanOrEqual(1);
      expect(typeof pool.utilization).toBe('number');
      expect(pool.utilization).toBeGreaterThanOrEqual(0);
      expect(pool.utilization).toBeLessThanOrEqual(1);
      expect(typeof pool.poolAddress).toBe('string');
      expect(pool.poolAddress.startsWith('C')).toBe(true);
      expect(typeof pool.tokenAddress).toBe('string');
      expect(typeof pool.decimals).toBe('number');
    }
  });

  it('queries Soroban reserve simulator and caches results for 300s (X-Cache: HIT)', async () => {
    const fetcher = vi.fn(
      async (_pool: string, _token: string, asset: SupportedBlendAsset) => {
        const rates: Record<SupportedBlendAsset, { apy: number; utilization: number }> = {
          USDC: { apy: 0.061, utilization: 0.85 },
          EURC: { apy: 0.041, utilization: 0.72 },
          XLM: { apy: 0.039, utilization: 0.66 },
          PYUSD: { apy: 0.055, utilization: 0.79 },
        };
        return rates[asset];
      }
    );
    setBlendReserveFetcher(fetcher);

    const first = await request(app).get('/api/blend/pools');
    expect(first.status).toBe(200);
    expect(first.headers['x-cache']).toBe('MISS');
    expect(first.body.source).toBe('live');
    expect(first.body.cached).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(4);

    const usdc = first.body.pools.find((p: any) => p.asset === 'USDC');
    expect(usdc).toMatchObject({ apy: 0.061, utilization: 0.85, source: 'live' });

    // Second request within TTL must be served from cache without calling Soroban RPC again
    const second = await request(app).get('/api/blend/pools');
    expect(second.status).toBe(200);
    expect(second.headers['x-cache']).toBe('HIT');
    expect(second.body.cached).toBe(true);
    expect(second.body.source).toBe('live');
    expect(second.body.updatedAt).toBe(first.body.updatedAt);
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it('reads and writes Redis cache when Redis is ready', async () => {
    const store = new Map<string, string>();
    vi.spyOn(redisCache, 'isReady').mockReturnValue(true);
    vi.spyOn(redisCache, 'get').mockImplementation(async (k) => store.get(k) ?? null);
    const setSpy = vi.spyOn(redisCache, 'set').mockImplementation(async (k, v) => {
      store.set(k, v);
    });

    const fetcher = vi.fn(async () => ({ apy: 0.05, utilization: 0.75 }));
    setBlendReserveFetcher(fetcher);

    const first = await request(app).get('/api/blend/pools');
    expect(first.status).toBe(200);
    expect(first.headers['x-cache']).toBe('MISS');
    expect(setSpy).toHaveBeenCalledWith('blend:pools:v1', expect.any(String), 300);

    // Clear in-memory cache to prove the second request hits Redis
    clearBlendPoolsCache();

    const second = await request(app).get('/api/blend/pools');
    expect(second.status).toBe(200);
    expect(second.headers['x-cache']).toBe('HIT');
    expect(second.body.cached).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it('degrades gracefully with source: "fallback" and HTTP 200 when RPC is unreachable', async () => {
    const failingFetcher = vi.fn(async () => {
      throw new Error('Soroban RPC connection refused');
    });
    setBlendReserveFetcher(failingFetcher);

    const res = await request(app).get('/api/blend/pools');
    expect(res.status).toBe(200);
    expect(res.body.source).toBe('fallback');
    expect(res.body.pools.length).toBe(4);
    expect(res.body.pools.every((p: any) => p.source === 'fallback')).toBe(true);
    expect(failingFetcher).toHaveBeenCalledTimes(4);
  });

  it('parses Blend Protocol ReserveData structs into normalized APY and utilization', () => {
    const parsed = parseBlendReserveData({
      data: {
        d_supply: 800_000_000n,
        b_supply: 1_000_000_000n,
        d_rate: 1_000_000_000n,
        b_rate: 1_000_000_000n,
        ir_mod: 10_000_000n,
      },
      config: {
        r_base: 100_000n,
        r_one: 400_000n,
        util: 7_500_000n,
      },
    });

    expect(parsed).not.toBeNull();
    expect(parsed!.utilization).toBeCloseTo(0.8, 4);
    expect(parsed!.apy).toBeGreaterThan(0);
    expect(parsed!.apy).toBeLessThan(1);
  });
});
