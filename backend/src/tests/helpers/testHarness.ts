import jwt from 'jsonwebtoken';
import { Keypair } from '@stellar/stellar-sdk';
import { env } from '../../config/env.js';
import { fakeSupabase } from './fakeSupabase.js';

export interface TestPersonas {
  client: { id: string; keypair: Keypair; address: string; auth: string };
  freelancer: { id: string; keypair: Keypair; address: string; auth: string };
  arbiter: { id: string; keypair: Keypair; address: string; auth: string };
  outsider: { id: string; keypair: Keypair; address: string; auth: string };
}

/**
 * Generates a signed SEP-0010 JWT matching the exact claims issued by `/api/auth/verify`.
 */
export function signSep10Jwt(
  address: string,
  role: 'user' | 'client' | 'freelancer' | 'arbiter' = 'user'
): string {
  const token = jwt.sign(
    {
      sub: address,
      stellar_address: address,
      role,
      is_client: true,
      is_freelancer: true,
    },
    env.jwtSecret,
    { expiresIn: '1h' }
  );
  return `Bearer ${token}`;
}

export function createPersonas(): TestPersonas {
  const clientKp = Keypair.random();
  const freelancerKp = Keypair.random();
  const arbiterKp = Keypair.random();
  const outsiderKp = Keypair.random();

  return {
    client: {
      id: 'user-client',
      keypair: clientKp,
      address: clientKp.publicKey(),
      auth: signSep10Jwt(clientKp.publicKey(), 'client'),
    },
    freelancer: {
      id: 'user-freelancer',
      keypair: freelancerKp,
      address: freelancerKp.publicKey(),
      auth: signSep10Jwt(freelancerKp.publicKey(), 'freelancer'),
    },
    arbiter: {
      id: 'user-arbiter',
      keypair: arbiterKp,
      address: arbiterKp.publicKey(),
      auth: signSep10Jwt(arbiterKp.publicKey(), 'arbiter'),
    },
    outsider: {
      id: 'user-outsider',
      keypair: outsiderKp,
      address: outsiderKp.publicKey(),
      auth: signSep10Jwt(outsiderKp.publicKey(), 'user'),
    },
  };
}

export function seedBaseTables(
  personas: TestPersonas,
  extraTables: Record<string, Array<Record<string, any>>> = {}
) {
  fakeSupabase.reset({
    users: [
      { id: personas.client.id, stellar_address: personas.client.address, role: 'client', is_client: true, is_freelancer: true },
      { id: personas.freelancer.id, stellar_address: personas.freelancer.address, role: 'freelancer', is_client: true, is_freelancer: true },
      { id: personas.arbiter.id, stellar_address: personas.arbiter.address, role: 'arbiter', is_client: false, is_freelancer: false },
      { id: personas.outsider.id, stellar_address: personas.outsider.address, role: 'user', is_client: true, is_freelancer: true },
    ],
    projects: [],
    milestones: [],
    project_files: [],
    proposals: [],
    messages: [],
    notifications: [],
    ...extraTables,
  });
}

export const flushAsync = () => new Promise((resolve) => setTimeout(resolve, 15));
