import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { Prisma } from '@prisma/client';
import { prisma, checkPrismaConnection, disconnectPrisma } from '../config/prisma.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = path.resolve(__dirname, '../../prisma/schema.prisma');
const MIGRATION_PATH = path.resolve(
  __dirname,
  '../../prisma/migrations/0001_sync_full_escrow_schema/migration.sql'
);

function extractModelBlock(schemaText: string, modelName: string): string {
  const re = new RegExp(`model\\s+${modelName}\\s*\\{([\\s\\S]*?)\\n\\}`, 'm');
  const match = schemaText.match(re);
  if (!match) {
    throw new Error(`Model ${modelName} not found in schema.prisma`);
  }
  return match[1];
}

describe('Prisma Client & Supabase PostgreSQL Integration', () => {
  it('instantiates the Prisma Client singleton with all Supabase models available', () => {
    expect(prisma).toBeDefined();
    // Validate that all schema models mapped to Supabase are present on Prisma instance
    expect(prisma.user).toBeDefined();
    expect(prisma.project).toBeDefined();
    expect(prisma.milestone).toBeDefined();
    expect(prisma.dispute).toBeDefined();
    expect(prisma.disputeEvidence).toBeDefined();
    expect(prisma.projectFile).toBeDefined();
    expect(prisma.proposal).toBeDefined();
    expect(prisma.notification).toBeDefined();
    expect(prisma.message).toBeDefined();
    expect(prisma.processedEvent).toBeDefined();
    expect(prisma.indexerState).toBeDefined();
    expect(prisma.review).toBeDefined();
  });

  it('safely performs checkPrismaConnection without crashing when unconfigured or offline', async () => {
    const isConnected = await checkPrismaConnection();
    // In CI / local test environment without direct DB credentials, gracefully returns false
    expect(typeof isConnected).toBe('boolean');
  });

  it('gracefully executes disconnectPrisma without unhandled rejection', async () => {
    await expect(disconnectPrisma()).resolves.not.toThrow();
  });
});

describe('Prisma Schema Parity & Introspection (#358)', () => {
  const schemaText = fs.readFileSync(SCHEMA_PATH, 'utf8');

  it('exposes all live controller fields on Project in generated Prisma client', () => {
    const fields = Object.values(Prisma.ProjectScalarFieldEnum);
    expect(fields).toEqual(
      expect.arrayContaining([
        'id',
        'title',
        'description',
        'category',
        'clientId',
        'freelancerId',
        'arbiterId',
        'status',
        'budget',
        'deadline',
        'visibility',
        'contractId',
        'projectIdOnchain',
        'token',
        'tokenAddress',
        'yieldEnabled',
        'estimatedYield',
        'yieldEarnedClient',
        'yieldEarnedPlatform',
        'blendPoolAddress',
        'retainerConfig',
        'createdAt',
      ])
    );

    const projectBlock = extractModelBlock(schemaText, 'Project');
    expect(projectBlock).toContain('@map("retainer_config")');
    expect(projectBlock).toContain('@@unique([contractId, projectIdOnchain]');
  });

  it('exposes all live controller fields and composite unique constraint on Milestone', () => {
    const fields = Object.values(Prisma.MilestoneScalarFieldEnum);
    expect(fields).toEqual(
      expect.arrayContaining([
        'id',
        'projectId',
        'milestoneIndex',
        'title',
        'description',
        'amount',
        'status',
        'startDate',
        'dueDate',
        'dependsOn',
        'revisionLimit',
        'revisionsRemaining',
        'revisionNote',
        'revisionChecklist',
        'revisionAttachments',
        'deliverableType',
        'deliverableHash',
        'deliverableUrl',
        'deliverableNotes',
        'submittedAt',
        'autoReleaseAt',
        'lastReminderDay',
        'createdAt',
      ])
    );

    const milestoneBlock = extractModelBlock(schemaText, 'Milestone');
    for (const col of [
      'start_date',
      'depends_on',
      'revisions_remaining',
      'revision_note',
      'revision_checklist',
      'revision_attachments',
      'deliverable_hash',
      'deliverable_url',
      'deliverable_notes',
    ]) {
      expect(milestoneBlock).toContain(`@map("${col}")`);
    }
    expect(milestoneBlock).toContain('@@unique([projectId, milestoneIndex]');
  });

  it('exposes negotiation fields and composite unique constraint on Proposal', () => {
    const fields = Object.values(Prisma.ProposalScalarFieldEnum);
    expect(fields).toEqual(
      expect.arrayContaining([
        'id',
        'projectId',
        'freelancerAddress',
        'coverNote',
        'portfolioUrl',
        'status',
        'counterOffer',
        'negotiationStatus',
        'createdAt',
      ])
    );

    const proposalBlock = extractModelBlock(schemaText, 'Proposal');
    expect(proposalBlock).toContain('@map("counter_offer")');
    expect(proposalBlock).toContain('@map("negotiation_status")');
    expect(proposalBlock).toContain('@@unique([projectId, freelancerAddress]');
  });

  it('exposes all required fields on User, Message, and Notification', () => {
    expect(Object.values(Prisma.UserScalarFieldEnum)).toEqual(
      expect.arrayContaining([
        'id',
        'stellarAddress',
        'email',
        'role',
        'isClient',
        'isFreelancer',
        'notificationPreferences',
        'createdAt',
      ])
    );
    expect(Object.values(Prisma.MessageScalarFieldEnum)).toEqual(
      expect.arrayContaining([
        'id',
        'projectId',
        'senderAddress',
        'receiverAddress',
        'content',
        'createdAt',
      ])
    );
    expect(Object.values(Prisma.NotificationScalarFieldEnum)).toEqual(
      expect.arrayContaining([
        'id',
        'recipientAddress',
        'senderAddress',
        'projectId',
        'type',
        'title',
        'message',
        'link',
        'isRead',
        'createdAt',
      ])
    );
  });

  it('includes an idempotent baseline SQL migration safe for existing Supabase databases', () => {
    expect(fs.existsSync(MIGRATION_PATH)).toBe(true);
    const sql = fs.readFileSync(MIGRATION_PATH, 'utf8');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS retainer_config');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS start_date');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS depends_on');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS deliverable_hash');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS deliverable_url');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS deliverable_notes');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS revisions_remaining');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS revision_note');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS revision_checklist');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS revision_attachments');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS counter_offer');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS negotiation_status');
    expect(sql).toContain('CREATE UNIQUE INDEX IF NOT EXISTS uq_milestones_project_index');
    expect(sql).toContain('CREATE UNIQUE INDEX IF NOT EXISTS uq_proposals_project_freelancer');
  });
});
