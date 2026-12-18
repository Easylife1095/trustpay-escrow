import { Keypair } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import {
  normalizeContractId,
  normalizeStellarAddress,
  normalizeTokenIdentifier,
  projectSchema,
  proposalSchema,
  sorobanContractIdSchema,
  stellarPublicKeySchema,
  updateProjectSchema,
} from '../shared/utils/validators.js';

describe('Stellar address & contract ID validation (#376)', () => {
  const validPub = Keypair.random().publicKey();
  const validContract = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';

  it('normalizes valid lowercase/whitespace-padded G... keys and rejects corrupted checksums', () => {
    expect(normalizeStellarAddress(`  ${validPub.toLowerCase()}  `)).toBe(validPub);
    expect(stellarPublicKeySchema.parse(validPub.toLowerCase())).toBe(validPub);

    const corrupted = validPub.slice(0, -1) + (validPub.endsWith('A') ? 'B' : 'A');
    expect(normalizeStellarAddress(corrupted)).toBeNull();
    expect(() => stellarPublicKeySchema.parse(corrupted)).toThrow();
    expect(() => stellarPublicKeySchema.parse('not-a-key')).toThrow();
  });

  it('validates Soroban C... contract IDs and classic CODE:G... token identifiers', () => {
    expect(normalizeContractId(validContract.toLowerCase())).toBe(validContract);
    expect(sorobanContractIdSchema.parse(validContract.toLowerCase())).toBe(validContract);
    expect(normalizeContractId('invalid-contract')).toBeNull();

    expect(normalizeTokenIdentifier(validContract.toLowerCase())).toBe(validContract);
    expect(normalizeTokenIdentifier(`usdc:${validPub.toLowerCase()}`)).toBe(`USDC:${validPub}`);
    expect(normalizeTokenIdentifier('bad-token')).toBeNull();
  });

  it('validates and normalizes addresses in project, updateProject, and proposal schemas', () => {
    const project = projectSchema.parse({
      title: 'Valid Escrow Project',
      category: 'Web',
      budget: 1000,
      client_address: validPub.toLowerCase(),
      contract_id: validContract.toLowerCase(),
      token_address: `usdc:${validPub.toLowerCase()}`,
    });
    expect(project.client_address).toBe(validPub);
    expect(project.contract_id).toBe(validContract);
    expect(project.token_address).toBe(`USDC:${validPub}`);

    expect(() =>
      updateProjectSchema.parse({ freelancer_address: 'bad-address' }),
    ).toThrow();

    const proposal = proposalSchema.parse({
      project_id: 'proj-1',
      freelancer_address: ` ${validPub.toLowerCase()} `,
      cover_note: 'I can deliver this milestone cleanly.',
    });
    expect(proposal.freelancer_address).toBe(validPub);
  });
});
