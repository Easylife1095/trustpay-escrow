-- Migration: 0001_sync_full_escrow_schema
-- Idempotent baseline migration reconciling schema.prisma with all live Express controller columns (#358).
-- Safe to run against existing Supabase PostgreSQL databases.

-- 1. Projects: retainer_config and composite uniqueness on on-chain binding
ALTER TABLE IF EXISTS public.projects
  ADD COLUMN IF NOT EXISTS retainer_config jsonb;

CREATE UNIQUE INDEX IF NOT EXISTS uq_projects_contract_onchain_id
  ON public.projects (contract_id, project_id_onchain)
  WHERE contract_id IS NOT NULL AND project_id_onchain IS NOT NULL;

-- 2. Milestones: timeline, dependencies, deliverables, and structured revision fields
ALTER TABLE IF EXISTS public.milestones
  ADD COLUMN IF NOT EXISTS start_date date,
  ADD COLUMN IF NOT EXISTS depends_on integer[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS revisions_remaining integer,
  ADD COLUMN IF NOT EXISTS revision_note text,
  ADD COLUMN IF NOT EXISTS revision_checklist jsonb DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS revision_attachments jsonb DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS deliverable_hash text,
  ADD COLUMN IF NOT EXISTS deliverable_url text,
  ADD COLUMN IF NOT EXISTS deliverable_notes text;

CREATE UNIQUE INDEX IF NOT EXISTS uq_milestones_project_index
  ON public.milestones (project_id, milestone_index);

-- 3. Proposals: two-way counter-offer negotiation fields & uniqueness per project/freelancer
ALTER TABLE IF EXISTS public.proposals
  ADD COLUMN IF NOT EXISTS counter_offer jsonb,
  ADD COLUMN IF NOT EXISTS negotiation_status text DEFAULT 'none';

CREATE UNIQUE INDEX IF NOT EXISTS uq_proposals_project_freelancer
  ON public.proposals (project_id, freelancer_address);

CREATE INDEX IF NOT EXISTS idx_proposals_negotiation_status
  ON public.proposals (negotiation_status);
