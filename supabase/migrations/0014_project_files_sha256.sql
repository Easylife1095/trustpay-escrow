-- Issue #368: Persist SHA-256 deliverable checksums on project_files
ALTER TABLE project_files
  ADD COLUMN IF NOT EXISTS sha256 VARCHAR(64);
