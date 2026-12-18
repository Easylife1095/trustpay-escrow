import {
  Account,
  Contract,
  StrKey,
  TransactionBuilder,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import { env } from '../config/env.js';
import { logger } from '../shared/utils/logger.js';
import { sameAddress } from '../shared/utils/projectAccess.js';

export type OnChainProjectState = 'Active' | 'Disputed' | 'Completed';
export type OnChainMilestoneState = 'Pending' | 'Submitted' | 'InRevision' | 'Approved';

export interface OnChainMilestone {
  amount: bigint;
  state: OnChainMilestoneState;
  submitted_at: bigint;
  deliverable_hash: string | null;
  revisions_remaining: number;
}

export interface OnChainProject {
  client: string;
  freelancer: string | null;
  arbiter: string;
  token: string;
  total_amount: bigint;
  remaining_amount: bigint;
  milestones: OnChainMilestone[];
  state: OnChainProjectState;
  yield_enabled: boolean;
}

export interface OnChainVerificationSuccess {
  ok: true;
  skipped?: boolean;
  onChainProject?: OnChainProject;
  onChainMilestone?: OnChainMilestone;
}

export interface OnChainVerificationFailure {
  ok: false;
  status: number;
  error: string;
}

export type OnChainVerificationResult = OnChainVerificationSuccess | OnChainVerificationFailure;

export type SorobanProjectFetcher = (
  contractId: string,
  projectIdOnchain: bigint
) => Promise<OnChainProject | null>;

export class SorobanRpcVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SorobanRpcVerificationError';
  }
}

const DUMMY_SOURCE_ACCOUNT = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
const STROOPS_PER_UNIT = 10_000_000n;
const VERIFICATION_CACHE_TTL_MS = 15_000;
const RPC_TIMEOUT_MS = 5_000;

const verificationCache = new Map<string, { project: OnChainProject | null; expiresAt: number }>();
let customFetcher: SorobanProjectFetcher | null = null;
let bypassOverride: boolean | null = null;

export function setSorobanProjectFetcher(fetcher: SorobanProjectFetcher | null): void {
  customFetcher = fetcher;
}

export function setSorobanVerifierBypass(bypass: boolean | null): void {
  bypassOverride = bypass;
}

export function clearSorobanVerificationCache(): void {
  verificationCache.clear();
}

export function isSorobanVerificationBypassed(): boolean {
  if (bypassOverride !== null) return bypassOverride;
  if (customFetcher !== null) return false;
  if (process.env.SOROBAN_VERIFY_ONCHAIN === 'true') return false;
  if (process.env.SOROBAN_VERIFY_ONCHAIN === 'false') return true;
  return process.env.VITEST === 'true';
}

export function toStroops(amount: number | string): bigint {
  const num = Number(amount);
  if (!Number.isFinite(num) || num < 0) return 0n;
  return BigInt(Math.round(num * Number(STROOPS_PER_UNIT)));
}

function parseProjectIdOnchain(value: number | string | bigint): bigint | null {
  try {
    const str = typeof value === 'bigint' ? value.toString() : String(value).trim();
    if (!/^\d+$/.test(str)) return null;
    return BigInt(str);
  } catch {
    return null;
  }
}

function normalizeEnumTag<T extends string>(raw: unknown, allowed: readonly T[]): T | null {
  let tag: unknown = raw;
  if (Array.isArray(raw) && raw.length > 0) {
    tag = raw[0];
  } else if (raw && typeof raw === 'object' && 'tag' in raw) {
    tag = (raw as { tag: unknown }).tag;
  }
  if (typeof tag === 'string' && (allowed as readonly string[]).includes(tag)) {
    return tag as T;
  }
  return null;
}

function toBigInt(val: unknown): bigint {
  if (typeof val === 'bigint') return val;
  if (typeof val === 'number' && Number.isFinite(val)) return BigInt(Math.trunc(val));
  if (typeof val === 'string' && /^-?\d+$/.test(val.trim())) return BigInt(val.trim());
  return 0n;
}

function normalizeOnChainProject(raw: unknown): OnChainProject | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (!obj.client || typeof obj.client !== 'string') return null;

  const rawMilestones = Array.isArray(obj.milestones) ? obj.milestones : [];
  const milestones: OnChainMilestone[] = rawMilestones.map((m: any) => ({
    amount: toBigInt(m?.amount),
    state: normalizeEnumTag(m?.state, ['Pending', 'Submitted', 'InRevision', 'Approved'] as const) ?? 'Pending',
    submitted_at: toBigInt(m?.submitted_at),
    deliverable_hash: typeof m?.deliverable_hash === 'string' ? m.deliverable_hash : null,
    revisions_remaining: Number(m?.revisions_remaining ?? 0),
  }));

  return {
    client: obj.client,
    freelancer: typeof obj.freelancer === 'string' ? obj.freelancer : null,
    arbiter: typeof obj.arbiter === 'string' ? obj.arbiter : '',
    token: typeof obj.token === 'string' ? obj.token : '',
    total_amount: toBigInt(obj.total_amount),
    remaining_amount: toBigInt(obj.remaining_amount),
    milestones,
    state: normalizeEnumTag(obj.state, ['Active', 'Disputed', 'Completed'] as const) ?? 'Active',
    yield_enabled: Boolean(obj.yield_enabled),
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new SorobanRpcVerificationError(`Soroban RPC timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function defaultRpcFetchProject(contractId: string, projectIdOnchain: bigint): Promise<OnChainProject | null> {
  if (!StrKey.isValidContract(contractId)) {
    throw new SorobanRpcVerificationError(`Invalid Soroban escrow contract_id: ${contractId}`);
  }

  const server = new rpc.Server(env.sorobanRpcUrl, { allowHttp: env.sorobanRpcUrl.startsWith('http://') });
  const contract = new Contract(contractId);
  const sourceAccount = new Account(DUMMY_SOURCE_ACCOUNT, '0');
  const idScVal = xdr.ScVal.scvU64(xdr.Uint64.fromString(projectIdOnchain.toString()));

  const tx = new TransactionBuilder(sourceAccount, {
    fee: '100',
    networkPassphrase: env.stellarNetworkPassphrase,
  })
    .addOperation(contract.call('get_project', idScVal))
    .setTimeout(30)
    .build();

  let sim: rpc.Api.SimulateTransactionResponse;
  try {
    sim = await withTimeout(server.simulateTransaction(tx), RPC_TIMEOUT_MS);
  } catch (err: any) {
    if (err instanceof SorobanRpcVerificationError) throw err;
    throw new SorobanRpcVerificationError(`Soroban RPC unreachable: ${err?.message || err}`);
  }

  if (!rpc.Api.isSimulationSuccess(sim)) {
    const errText = 'error' in sim ? String(sim.error) : 'Simulation failed';
    // Contract panic / missing storage entry for unknown project ID
    if (
      errText.includes('MissingValue') ||
      errText.includes('UnreachableCodeReached') ||
      errText.includes('unwrap') ||
      errText.includes('not found')
    ) {
      return null;
    }
    throw new SorobanRpcVerificationError(`Soroban simulation error: ${errText}`);
  }

  if (!sim.result?.retval) {
    return null;
  }

  const native = scValToNative(sim.result.retval);
  if (native === null || native === undefined) {
    return null;
  }
  return normalizeOnChainProject(native);
}

/**
 * Fetches an on-chain escrow project via Soroban RPC `get_project(u64)` with brief
 * read-only TTL caching (15s).
 */
export async function fetchOnChainProject(
  contractId: string,
  projectIdOnchain: number | string | bigint
): Promise<OnChainProject | null> {
  const parsedId = parseProjectIdOnchain(projectIdOnchain);
  if (parsedId === null) return null;

  const cacheKey = `${contractId}:${parsedId.toString()}`;
  const cached = verificationCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.project;
  }

  const fetcher = customFetcher ?? defaultRpcFetchProject;
  const project = await fetcher(contractId, parsedId);

  verificationCache.set(cacheKey, {
    project,
    expiresAt: Date.now() + VERIFICATION_CACHE_TTL_MS,
  });

  return project;
}

/**
 * Verifies that `project_id_onchain` exists on `contractId`, that its on-chain `client`
 * matches `expectedClientAddress`, and (when provided) that `total_amount` matches
 * `expectedBudget` in stroops.
 */
export async function verifyOnChainProjectBinding(params: {
  contractId?: string | null;
  projectIdOnchain: number | string | bigint;
  expectedClientAddress: string;
  expectedBudget?: number | string | null;
}): Promise<OnChainVerificationResult> {
  if (isSorobanVerificationBypassed()) {
    return { ok: true, skipped: true };
  }

  const contractId = params.contractId || env.escrowContractId;
  const parsedId = parseProjectIdOnchain(params.projectIdOnchain);
  if (parsedId === null) {
    return { ok: false, status: 400, error: 'Invalid project_id_onchain: must be a non-negative integer' };
  }

  let onChainProject: OnChainProject | null;
  try {
    onChainProject = await fetchOnChainProject(contractId, parsedId);
  } catch (err: any) {
    logger.warn(`[SorobanVerifier] RPC verification failed for ${contractId}#${parsedId}: ${err?.message || err}`);
    return {
      ok: false,
      status: 502,
      error: `Unable to verify on-chain escrow state via Soroban RPC: ${err?.message || 'RPC error'}`,
    };
  }

  if (!onChainProject) {
    return {
      ok: false,
      status: 400,
      error: `On-chain escrow project #${parsedId.toString()} does not exist on contract ${contractId}`,
    };
  }

  if (!sameAddress(onChainProject.client, params.expectedClientAddress)) {
    return {
      ok: false,
      status: 403,
      error: 'Forbidden: on-chain escrow client wallet does not match the authenticated client',
    };
  }

  if (params.expectedBudget !== undefined && params.expectedBudget !== null) {
    const expectedStroops = toStroops(params.expectedBudget);
    const diff =
      onChainProject.total_amount >= expectedStroops
        ? onChainProject.total_amount - expectedStroops
        : expectedStroops - onChainProject.total_amount;
    if (diff > 1n) {
      return {
        ok: false,
        status: 400,
        error: `On-chain escrow total_amount (${onChainProject.total_amount.toString()} stroops) does not match project budget (${expectedStroops.toString()} stroops)`,
      };
    }
  }

  return { ok: true, onChainProject };
}

/**
 * Verifies that an on-chain milestone is in one of `expectedStates` before accepting
 * a direct off-chain status mutation (e.g. `approved` or `submitted`) on a funded project.
 */
export async function verifyOnChainMilestoneState(params: {
  contractId?: string | null;
  projectIdOnchain: number | string | bigint;
  milestoneIndex: number;
  expectedStates: OnChainMilestoneState[];
}): Promise<OnChainVerificationResult> {
  if (isSorobanVerificationBypassed()) {
    return { ok: true, skipped: true };
  }

  const contractId = params.contractId || env.escrowContractId;
  const parsedId = parseProjectIdOnchain(params.projectIdOnchain);
  if (parsedId === null) {
    return { ok: false, status: 400, error: 'Invalid project_id_onchain on parent project' };
  }

  let onChainProject: OnChainProject | null;
  try {
    onChainProject = await fetchOnChainProject(contractId, parsedId);
  } catch (err: any) {
    logger.warn(`[SorobanVerifier] Milestone RPC verification failed for ${contractId}#${parsedId}: ${err?.message || err}`);
    return {
      ok: false,
      status: 502,
      error: `Unable to verify on-chain milestone state via Soroban RPC: ${err?.message || 'RPC error'}`,
    };
  }

  if (!onChainProject) {
    return {
      ok: false,
      status: 400,
      error: `On-chain escrow project #${parsedId.toString()} does not exist on contract ${contractId}`,
    };
  }

  const onChainMilestone = onChainProject.milestones[params.milestoneIndex];
  if (!onChainMilestone) {
    return {
      ok: false,
      status: 400,
      error: `On-chain milestone index ${params.milestoneIndex} not found on escrow #${parsedId.toString()}`,
    };
  }

  if (!params.expectedStates.includes(onChainMilestone.state)) {
    return {
      ok: false,
      status: 409,
      error: `On-chain milestone #${params.milestoneIndex} state is '${onChainMilestone.state}', expected ${params.expectedStates.join(' or ')}`,
    };
  }

  return { ok: true, onChainProject, onChainMilestone };
}
