import { randomUUID } from 'crypto';
import { Response } from 'express';
import { supabase } from '../../config/supabase.js';
import { env } from '../../config/env.js';
import { logger } from '../../shared/utils/logger.js';
import { presignedUploadSchema } from '../../shared/utils/validators.js';
import { AuthenticatedRequest } from '../../shared/middleware/auth.js';
import {
  auditDenied,
  getProjectParticipants,
  isUserAuthorizedForProject,
} from '../../shared/utils/projectAccess.js';

const PROJECT_FILES_BUCKET = process.env.SUPABASE_STORAGE_BUCKET || 'project-files';

function sanitizeFileName(name: string): string {
  return name.trim().replace(/[^a-zA-Z0-9._-]/g, '_');
}

/**
 * POST /api/projects/:id/files/upload-url (#368)
 *
 * Issues a scoped Supabase Storage signed upload URL for authenticated project participants,
 * enforces MIME/extension allowlists and the 25 MB size cap, and persists the client's
 * 64-character hex SHA-256 checksum commitment on `project_files`.
 */
export const createProjectFileUploadUrl = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<any> => {
  try {
    const actor = req.user?.stellar_address;
    if (!actor) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    const projectId = String(req.params.id || '').trim();
    if (!projectId) {
      return res.status(400).json({ error: 'Project ID is required' });
    }

    const validation = presignedUploadSchema.safeParse(req.body);
    if (!validation.success) {
      const errorMessages = validation.error.issues
        .map((i) => `${i.path.join('.') || 'field'}: ${i.message}`)
        .join(' | ');
      return res.status(400).json({
        error: `Validation failed: ${errorMessages}`,
        details: validation.error.issues,
      });
    }

    const { file_name, file_type, file_size, sha256 } = validation.data;
    const normalizedSha256 = sha256.toLowerCase();

    const participants = await getProjectParticipants(projectId);
    if (!participants) {
      return res.status(404).json({ error: 'Project not found' });
    }

    if (!isUserAuthorizedForProject(actor, req.user?.role, participants)) {
      auditDenied({
        action: 'project.file.upload_url',
        actor,
        resource: 'project',
        resourceId: projectId,
        reason: 'caller is not a participant of this project',
      });
      return res.status(403).json({
        error: 'Forbidden: only project participants (client, freelancer, or arbiter) may upload files',
      });
    }

    const safeBaseName = sanitizeFileName(file_name);
    const storagePath = `projects/${projectId}/${randomUUID()}-${safeBaseName}`;

    const storageClient = (supabase as any).storage;
    if (!storageClient || typeof storageClient.from !== 'function') {
      logger.error('Supabase storage client is not configured');
      return res.status(503).json({ error: 'File storage service unavailable' });
    }

    const { data: signedData, error: signedError } = await storageClient
      .from(PROJECT_FILES_BUCKET)
      .createSignedUploadUrl(storagePath);

    if (signedError || !signedData?.signedUrl) {
      logger.error(`Failed to create signed upload URL for project ${projectId}:`, signedError);
      return res.status(502).json({ error: 'Failed to generate presigned upload URL' });
    }

    const { data: uploader } = await supabase
      .from('users')
      .select('id')
      .eq('stellar_address', actor)
      .maybeSingle();

    const publicBaseUrl = env.supabaseUrl.replace(/\/+$/, '');
    const canonicalFileUrl = `${publicBaseUrl}/storage/v1/object/${PROJECT_FILES_BUCKET}/${storagePath}`;

    const fileRowPayload: Record<string, any> = {
      project_id: projectId,
      file_name,
      file_url: canonicalFileUrl,
      file_type: file_type.toLowerCase(),
      file_size,
      sha256: normalizedSha256,
      uploaded_by: uploader?.id || null,
    };

    const { data: fileRecord, error: insertError } = await supabase
      .from('project_files')
      .insert([fileRowPayload])
      .select('*')
      .single();

    if (insertError) {
      logger.error(`Failed to persist project_files metadata for project ${projectId}:`, insertError);
      return res.status(500).json({ error: 'Failed to record file metadata' });
    }

    return res.status(201).json({
      uploadUrl: signedData.signedUrl,
      token: signedData.token || null,
      path: signedData.path || storagePath,
      file: fileRecord,
    });
  } catch (err: any) {
    logger.error('Unexpected error creating presigned upload URL:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
};
