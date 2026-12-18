import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import { fakeSupabase } from './helpers/fakeSupabase.js';
import { ARBITER, CLIENT, FREELANCER, OUTSIDER, USERS, bearer } from './helpers/actors.js';
import { MAX_UPLOAD_FILE_SIZE_BYTES } from '../shared/utils/validators.js';

vi.mock('../config/supabase.js', async () => {
  const { fakeSupabase } = await import('./helpers/fakeSupabase.js');
  return { supabase: fakeSupabase };
});

const { app } = await import('../app.js');

const VALID_SHA256 = 'a'.repeat(64);
const PROJECT_ID = 'proj-files-368';
const MILESTONE_ID = 'ms-files-368';

function seed() {
  fakeSupabase.reset({
    users: USERS,
    projects: [
      {
        id: PROJECT_ID,
        title: 'Secure Deliverables',
        client_id: 'user-client',
        freelancer_id: 'user-freelancer',
        arbiter_id: 'user-arbiter',
        budget: 1000,
        status: 'in_progress',
      },
    ],
    milestones: [
      {
        id: MILESTONE_ID,
        project_id: PROJECT_ID,
        milestone_index: 0,
        title: 'Audit Deliverable',
        amount: 1000,
        status: 'pending',
        revision_limit: 2,
        revisions_remaining: 2,
      },
    ],
    project_files: [],
  });
}

describe('Attachment URI & Executable Security Across Projects, Milestones & Revisions (#368)', () => {
  beforeEach(() => seed());

  const maliciousUrls = [
    ['javascript URI', 'javascript:alert(1)'],
    ['vbscript URI', 'vbscript:msgbox(1)'],
    ['file URI', 'file:///etc/passwd'],
    ['data:text/html URI', 'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg=='],
    ['.exe executable', 'https://cdn.example.com/payload.exe'],
    ['.sh shell script', 'https://cdn.example.com/install.sh'],
    ['.bat batch script', 'https://cdn.example.com/run.bat'],
  ] as const;

  it.each(maliciousUrls)('rejects %s on POST /api/projects with 400', async (_label, url) => {
    const res = await request(app)
      .post('/api/projects')
      .set('Authorization', bearer(CLIENT))
      .send({
        title: 'Project With Bad Attachment',
        description: 'Testing security',
        category: 'Development',
        budget: 500,
        attachments: [{ name: 'spec.pdf', url }],
      });

    expect(res.status).toBe(400);
  });

  it.each(maliciousUrls)('rejects %s on PATCH /api/milestones/:id/status deliverable_url with 400', async (_label, url) => {
    const res = await request(app)
      .patch(`/api/milestones/${MILESTONE_ID}/status`)
      .set('Authorization', bearer(FREELANCER))
      .send({
        status: 'submitted',
        deliverable_url: url,
      });

    expect(res.status).toBe(400);
    expect(fakeSupabase.row('milestones', MILESTONE_ID)!.status).toBe('pending');
  });

  it.each(maliciousUrls)('rejects %s on POST /api/milestones/:id/request-revision with 400', async (_label, url) => {
    fakeSupabase.row('milestones', MILESTONE_ID)!.status = 'submitted';

    const res = await request(app)
      .post(`/api/milestones/${MILESTONE_ID}/request-revision`)
      .set('Authorization', bearer(CLIENT))
      .send({
        revision_note: 'Please review the attached notes',
        revision_attachments: [{ name: 'notes.pdf', url }],
      });

    expect(res.status).toBe(400);
    expect(fakeSupabase.row('milestones', MILESTONE_ID)!.status).toBe('submitted');
  });

  it('rejects executable attachment filenames (.exe, .sh, .bat) on POST /api/projects with 400', async () => {
    for (const badName of ['malware.exe', 'deploy.sh', 'runner.bat']) {
      const res = await request(app)
        .post('/api/projects')
        .set('Authorization', bearer(CLIENT))
        .send({
          title: 'Project With Bad File Name',
          category: 'Development',
          budget: 500,
          attachments: [{ name: badName, url: 'https://storage.example.com/safe-id' }],
        });
      expect(res.status).toBe(400);
    }
  });

  it('persists valid optional 64-hex sha256 checksum on project_files and rejects invalid sha256', async () => {
    const badSha = await request(app)
      .post('/api/projects')
      .set('Authorization', bearer(CLIENT))
      .send({
        title: 'Invalid Checksum Project',
        category: 'Development',
        budget: 500,
        attachments: [{ name: 'spec.pdf', url: 'https://storage.example.com/spec.pdf', sha256: 'not-a-sha256' }],
      });
    expect(badSha.status).toBe(400);

    const goodSha = await request(app)
      .post('/api/projects')
      .set('Authorization', bearer(CLIENT))
      .send({
        title: 'Valid Checksum Project',
        category: 'Development',
        budget: 500,
        attachments: [{ name: 'spec.pdf', url: 'https://storage.example.com/spec.pdf', sha256: VALID_SHA256 }],
      });
    expect(goodSha.status).toBe(201);
    const saved = fakeSupabase.table('project_files').find((f) => f.file_name === 'spec.pdf');
    expect(saved?.sha256).toBe(VALID_SHA256);
  });
});

describe('POST /api/projects/:id/files/upload-url — Presigned Upload Pipeline (#368)', () => {
  beforeEach(() => seed());

  const validPayload = {
    file_name: 'deliverable-v1.pdf',
    file_type: 'application/pdf',
    file_size: 1024 * 512,
    sha256: VALID_SHA256,
  };

  it('rejects unauthenticated requests with 401', async () => {
    const res = await request(app)
      .post(`/api/projects/${PROJECT_ID}/files/upload-url`)
      .send(validPayload);
    expect(res.status).toBe(401);
  });

  it('rejects non-participant outsider with 403', async () => {
    const res = await request(app)
      .post(`/api/projects/${PROJECT_ID}/files/upload-url`)
      .set('Authorization', bearer(OUTSIDER))
      .send(validPayload);
    expect(res.status).toBe(403);
    expect(fakeSupabase.table('project_files')).toHaveLength(0);
  });

  it('enforces the 25 MB file size cap with 400', async () => {
    const res = await request(app)
      .post(`/api/projects/${PROJECT_ID}/files/upload-url`)
      .set('Authorization', bearer(FREELANCER))
      .send({ ...validPayload, file_size: MAX_UPLOAD_FILE_SIZE_BYTES + 1 });
    expect(res.status).toBe(400);
  });

  it('rejects disallowed MIME types and executable extensions with 400', async () => {
    const badMime = await request(app)
      .post(`/api/projects/${PROJECT_ID}/files/upload-url`)
      .set('Authorization', bearer(CLIENT))
      .send({ ...validPayload, file_type: 'text/html', file_name: 'page.html' });
    expect(badMime.status).toBe(400);

    const badExt = await request(app)
      .post(`/api/projects/${PROJECT_ID}/files/upload-url`)
      .set('Authorization', bearer(CLIENT))
      .send({ ...validPayload, file_name: 'virus.exe' });
    expect(badExt.status).toBe(400);
  });

  it.each([
    ['client', CLIENT],
    ['freelancer', FREELANCER],
    ['arbiter', ARBITER],
  ])('issues a scoped signed upload URL and persists sha256 for %s', async (_role, actor) => {
    const res = await request(app)
      .post(`/api/projects/${PROJECT_ID}/files/upload-url`)
      .set('Authorization', bearer(actor))
      .send(validPayload);

    expect(res.status).toBe(201);
    expect(res.body.uploadUrl).toContain(`projects/${PROJECT_ID}/`);
    expect(res.body.token).toBeTruthy();
    expect(res.body.file).toMatchObject({
      project_id: PROJECT_ID,
      file_name: 'deliverable-v1.pdf',
      file_type: 'application/pdf',
      file_size: validPayload.file_size,
      sha256: VALID_SHA256,
    });
  });
});
