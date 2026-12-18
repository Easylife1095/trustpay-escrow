import {
  Account,
  Address,
  Contract,
  StrKey,
  TransactionBuilder,
  rpc,
  scValToNative,
} from '@stellar/stellar-sdk';
import { env } from '../../config/env.js';
import { redisCache } from '../../config/redis.js';
import { logger } from '../../shared/utils/logger.js';

export type SupportedBlendAsset = 'USDC' | 'EURC' | 'XLM' | 'PYUSD';

export interface BlendPoolRateEntry {
  asset: SupportedBlendAsset;
  symbol: SupportedBlendAsset;
  name: string;
  apy: number;
  supplyApy: number;
  utilization: number;
  poolAddress: string;
  tokenAddress: string;
  decimals: number;
  source: 'live' | 'fallback';
  updatedAt: string;
}

export interface BlendPoolsPayload {
  pools: BlendPoolRateEntry[];
  updatedAt: string;
  source: 'live' | 'fallback';
  network: 'testnet' | 'mainnet';
}

export interface BlendPoolsResult {
  payload: BlendPoolsPayload;
  cached: boolean;
}

export interface BlendReserveRateSample {
  apy: number;
  utilization: number;
}

export type BlendReserveFetcher = (
  poolAddress: string,
  tokenAddress: string,
  asset: SupportedBlendAsset
) => Promise<BlendReserveRateSample | null>;

interface TokenSnapshotConfig {
  asset: SupportedBlendAsset;
  name: string;
  decimals: number;
  testnetTokenAddress: string;
  mainnetTokenAddress: string;
  testnetFallback: { apy: number; utilization: number };
  mainnetFallback: { apy: number; utilization: number };
}

const DUMMY_SOURCE_ACCOUNT = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
const DEFAULT_TESTNET_POOL_ADDRESS = 'CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44ALK';
const DEFAULT_MAINNET_POOL_ADDRESS = 'CAJJZSGMMM3PD7N33TAPHGBUGTB43OC73HVIK2L2G6BNGGGYOSSYBXBD';
const BLEND_CACHE_KEY = 'blend:pools:v1';

/**
 * Calibrated fallback snapshots matching frontend/src/lib/blend-yield.ts (USDC, XLM)
 * plus EURC and PYUSD escrow pools.
 */
const SUPPORTED_BLEND_TOKENS: TokenSnapshotConfig[] = [
  {
    asset: 'USDC',
    name: 'USD Coin',
    decimals: 7,
    testnetTokenAddress: 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA',
    mainnetTokenAddress: 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75',
    testnetFallback: { apy: 0.048, utilization: 0.82 },
    mainnetFallback: { apy: 0.052, utilization: 0.84 },
  },
  {
    asset: 'EURC',
    name: 'Euro Coin',
    decimals: 7,
    testnetTokenAddress: 'CDTKPWPLOURQA2SGTKTUQOWRCBZEORB4BWBOMJ3D3ZTQQSGE5F6WQL37',
    mainnetTokenAddress: 'CDTKPWPLOURQA2SGTKTUQOWRCBZEORB4BWBOMJ3D3ZTQQSGE5F6WQL37',
    testnetFallback: { apy: 0.036, utilization: 0.68 },
    mainnetFallback: { apy: 0.039, utilization: 0.71 },
  },
  {
    asset: 'XLM',
    name: 'Stellar Lumens',
    decimals: 7,
    testnetTokenAddress: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
    mainnetTokenAddress: 'CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA',
    testnetFallback: { apy: 0.032, utilization: 0.61 },
    mainnetFallback: { apy: 0.035, utilization: 0.64 },
  },
  {
    asset: 'PYUSD',
    name: 'PayPal USD',
    decimals: 7,
    testnetTokenAddress: 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA',
    mainnetTokenAddress: 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75',
    testnetFallback: { apy: 0.044, utilization: 0.74 },
    mainnetFallback: { apy: 0.047, utilization: 0.77 },
  },
];

let memoryCache: { payload: BlendPoolsPayload; expiresAt: number } | null = null;
let customReserveFetcher: BlendReserveFetcher | null = null;

export function setBlendReserveFetcher(fetcher: BlendReserveFetcher | null): void {
  customReserveFetcher = fetcher;
}

export function clearBlendPoolsCache(): void {
  memoryCache = null;
}

function isMainnet(): boolean {
  return env.stellarNetworkPassphrase.toLowerCase().includes('public global stellar network');
}

function getConfiguredPoolAddress(): string {
  if (env.blendPoolContractId && StrKey.isValidContract(env.blendPoolContractId)) {
    return env.blendPoolContractId;
  }
  return isMainnet() ? DEFAULT_MAINNET_POOL_ADDRESS : DEFAULT_TESTNET_POOL_ADDRESS;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Blend RPC simulation timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function toNumber(val: unknown): number {
  if (typeof val === 'bigint') return Number(val);
  const n = Number(val);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Extracts normalized supply APY (decimal fraction) and utilization (0..1) from a
 * Blend Protocol `get_reserve(asset)` simulation result.
 * Blend reserve data encodes fixed-point scalars with 7 or 9 decimals (`1e7` / `1e9`).
 */
export function parseBlendReserveData(raw: unknown): BlendReserveRateSample | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const data = (obj.data && typeof obj.data === 'object' ? obj.data : obj) as Record<string, unknown>;

  const dSupply = toNumber(data.d_supply ?? data.total_liabilities ?? 0);
  const bSupply = toNumber(data.b_supply ?? data.total_supply ?? 0);
  const dRate = toNumber(data.d_rate ?? 1e9);
  const bRate = toNumber(data.b_rate ?? 1e9);

  // Direct apy / utilization fields (if returned by a simplified oracle/mock)
  if (data.apy !== undefined || data.supply_apy !== undefined) {
    const rawApy = toNumber(data.apy ?? data.supply_apy);
    const apy = rawApy > 1 ? rawApy / 100 : rawApy;
    const rawUtil = toNumber(data.utilization ?? data.utilization_rate ?? 0);
    const utilization = Math.max(0, Math.min(1, rawUtil > 1 ? rawUtil / 100 : rawUtil));
    if (apy >= 0 && apy <= 5) {
      return { apy, utilization };
    }
  }

  // Standard Blend v1/v2 ReserveData: compute utilization from scaled liabilities & supply
  const liabilities = dSupply * (dRate > 0 ? dRate / 1e9 : 1);
  const supplied = bSupply * (bRate > 0 ? bRate / 1e9 : 1);
  if (supplied <= 0) return null;

  const utilization = Math.max(0, Math.min(1, liabilities / supplied));
  const irMod = toNumber(data.ir_mod ?? 1e7) / 1e7;
  const config = (obj.config && typeof obj.config === 'object' ? obj.config : {}) as Record<string, unknown>;
  const rBase = toNumber(config.r_base ?? 100_000) / 1e7; // default 1%
  const rOne = toNumber(config.r_one ?? 400_000) / 1e7;   // default 4%
  const utilTarget = toNumber(config.util ?? 7_500_000) / 1e7; // default 75%
  const backstopTakeRate = 0.2;

  const borrowApr =
    utilTarget > 0
      ? (rBase + (Math.min(utilization, utilTarget) / utilTarget) * rOne) * Math.max(0.1, irMod)
      : rBase;
  const supplyApy = Math.max(0, borrowApr * utilization * (1 - backstopTakeRate));

  return {
    apy: Number(supplyApy.toFixed(6)),
    utilization: Number(utilization.toFixed(4)),
  };
}

/**
 * Simulates `get_reserve(asset)` against the configured Blend pool contract via Soroban RPC.
 */
async function simulateBlendReserveFromRpc(
  poolAddress: string,
  tokenAddress: string
): Promise<BlendReserveRateSample | null> {
  if (!StrKey.isValidContract(poolAddress) || !StrKey.isValidContract(tokenAddress)) {
    return null;
  }

  const server = new rpc.Server(env.sorobanRpcUrl, { allowHttp: env.sorobanRpcUrl.startsWith('http://') });
  const contract = new Contract(poolAddress);
  const sourceAccount = new Account(DUMMY_SOURCE_ACCOUNT, '0');

  const tx = new TransactionBuilder(sourceAccount, {
    fee: '100',
    networkPassphrase: env.stellarNetworkPassphrase,
  })
    .addOperation(contract.call('get_reserve', Address.fromString(tokenAddress).toScVal()))
    .setTimeout(30)
    .build();

  const sim = await withTimeout(server.simulateTransaction(tx), env.blendRpcTimeoutMs);
  if (!rpc.Api.isSimulationSuccess(sim) || !sim.result?.retval) {
    return null;
  }

  const native = scValToNative(sim.result.retval);
  return parseBlendReserveData(native);
}

function buildFallbackPools(nowIso: string, poolAddress: string, mainnet: boolean): BlendPoolRateEntry[] {
  return SUPPORTED_BLEND_TOKENS.map((token) => {
    const rates = mainnet ? token.mainnetFallback : token.testnetFallback;
    return {
      asset: token.asset,
      symbol: token.asset,
      name: token.name,
      apy: rates.apy,
      supplyApy: rates.apy,
      utilization: rates.utilization,
      poolAddress,
      tokenAddress: mainnet ? token.mainnetTokenAddress : token.testnetTokenAddress,
      decimals: token.decimals,
      source: 'fallback',
      updatedAt: nowIso,
    };
  });
}

async function readCachedPools(): Promise<BlendPoolsPayload | null> {
  if (redisCache.isReady()) {
    const raw = await redisCache.get(BLEND_CACHE_KEY);
    if (raw) {
      try {
        return JSON.parse(raw) as BlendPoolsPayload;
      } catch {
        // Ignore malformed cache entry and recompute
      }
    }
  }

  if (memoryCache && memoryCache.expiresAt > Date.now()) {
    return memoryCache.payload;
  }

  return null;
}

async function writeCachedPools(payload: BlendPoolsPayload): Promise<void> {
  const ttlSeconds = Math.max(1, env.blendCacheTtlSeconds || 300);
  memoryCache = {
    payload,
    expiresAt: Date.now() + ttlSeconds * 1000,
  };

  if (redisCache.isReady()) {
    await redisCache.set(BLEND_CACHE_KEY, JSON.stringify(payload), ttlSeconds);
  }
}

/**
 * Returns Blend Protocol pool APY and reserve utilization rates, cached for 300s in
 * Redis / memory. Falls back gracefully with `source: 'fallback'` if upstream Soroban
 * RPC simulation is unreachable or unconfigured.
 */
export async function getBlendPools(): Promise<BlendPoolsResult> {
  const cached = await readCachedPools();
  if (cached) {
    return { payload: cached, cached: true };
  }

  const nowIso = new Date().toISOString();
  const mainnet = isMainnet();
  const network: 'testnet' | 'mainnet' = mainnet ? 'mainnet' : 'testnet';
  const poolAddress = getConfiguredPoolAddress();
  const fetcher: BlendReserveFetcher | null =
    customReserveFetcher ??
    (env.blendPoolContractId && StrKey.isValidContract(env.blendPoolContractId)
      ? (pool, token) => simulateBlendReserveFromRpc(pool, token)
      : null);

  if (!fetcher) {
    const fallbackPayload: BlendPoolsPayload = {
      pools: buildFallbackPools(nowIso, poolAddress, mainnet),
      updatedAt: nowIso,
      source: 'fallback',
      network,
    };
    await writeCachedPools(fallbackPayload);
    return { payload: fallbackPayload, cached: false };
  }

  try {
    const settled = await Promise.all(
      SUPPORTED_BLEND_TOKENS.map(async (token): Promise<BlendPoolRateEntry> => {
        const tokenAddress = mainnet ? token.mainnetTokenAddress : token.testnetTokenAddress;
        const fallback = mainnet ? token.mainnetFallback : token.testnetFallback;
        try {
          const sample = await fetcher(poolAddress, tokenAddress, token.asset);
          if (sample) {
            return {
              asset: token.asset,
              symbol: token.asset,
              name: token.name,
              apy: sample.apy,
              supplyApy: sample.apy,
              utilization: sample.utilization,
              poolAddress,
              tokenAddress,
              decimals: token.decimals,
              source: 'live',
              updatedAt: nowIso,
            };
          }
        } catch (err: any) {
          logger.warn(`[Blend] RPC simulation failed for ${token.asset}: ${err?.message || err}`);
        }

        return {
          asset: token.asset,
          symbol: token.asset,
          name: token.name,
          apy: fallback.apy,
          supplyApy: fallback.apy,
          utilization: fallback.utilization,
          poolAddress,
          tokenAddress,
          decimals: token.decimals,
          source: 'fallback',
          updatedAt: nowIso,
        };
      })
    );

    const anyLive = settled.some((p) => p.source === 'live');
    const payload: BlendPoolsPayload = {
      pools: settled,
      updatedAt: nowIso,
      source: anyLive ? 'live' : 'fallback',
      network,
    };
    await writeCachedPools(payload);
    return { payload, cached: false };
  } catch (err: any) {
    logger.warn(`[Blend] Pool oracle degraded to fallback: ${err?.message || err}`);
    const fallbackPayload: BlendPoolsPayload = {
      pools: buildFallbackPools(nowIso, poolAddress, mainnet),
      updatedAt: nowIso,
      source: 'fallback',
      network,
    };
    await writeCachedPools(fallbackPayload);
    return { payload: fallbackPayload, cached: false };
  }
}
