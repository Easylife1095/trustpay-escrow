import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import { fakeSupabase } from './helpers/fakeSupabase.js';
import { createPersonas, seedBaseTables } from './helpers/testHarness.js';

vi.mock('../config/supabase.js', async () => {
  const { fakeSupabase } = await import('./helpers/fakeSupabase.js');
  return { supabase: fakeSupabase };
});

const { app } = await import('../app.js');

describe('Project Messages & Notifications HTTP Integration Suite (#365)', () => {
  const personas = createPersonas();
  const projectId = 'proj-msg-int';

  beforeEach(() => {
    seedBaseTables(personas, {
      projects: [
        {
          id: projectId,
          title: 'Direct Messaging Escrow',
          client_id: personas.client.id,
          freelancer_id: personas.freelancer.id,
          arbiter_id: personas.arbiter.id,
          status: 'in_progress',
        },
      ],
    });
  });

  it('enforces 401/403/400 contracts and completes client <-> freelancer chat with notifications', async () => {
    // Unauthenticated GET & POST -> 401
    expect((await request(app).get(`/api/projects/${projectId}/messages`)).status).toBe(401);
    expect(
      (
        await request(app)
          .post(`/api/projects/${projectId}/messages`)
          .send({ receiver_address: personas.freelancer.address, content: 'Hello' })
      ).status
    ).toBe(401);

    // Outsider cannot read or send messages -> 403
    expect(
      (
        await request(app)
          .get(`/api/projects/${projectId}/messages`)
          .set('Authorization', personas.outsider.auth)
      ).status
    ).toBe(403);
    expect(
      (
        await request(app)
          .post(`/api/projects/${projectId}/messages`)
          .set('Authorization', personas.outsider.auth)
          .send({ receiver_address: personas.client.address, content: 'Snooping' })
      ).status
    ).toBe(403);

    // Sender spoofing -> 403
    const spoofed = await request(app)
      .post(`/api/projects/${projectId}/messages`)
      .set('Authorization', personas.client.auth)
      .send({
        sender_address: personas.arbiter.address,
        receiver_address: personas.freelancer.address,
        content: 'Impersonating arbiter',
      });
    expect(spoofed.status).toBe(403);

    // Self-messaging -> 400
    const selfMsg = await request(app)
      .post(`/api/projects/${projectId}/messages`)
      .set('Authorization', personas.client.auth)
      .send({
        receiver_address: personas.client.address,
        content: 'Talking to myself',
      });
    expect(selfMsg.status).toBe(400);

    // Sending to non-participant -> 400
    const badReceiver = await request(app)
      .post(`/api/projects/${projectId}/messages`)
      .set('Authorization', personas.client.auth)
      .send({
        receiver_address: personas.outsider.address,
        content: 'Hey outsider',
      });
    expect(badReceiver.status).toBe(400);

    // Client sends valid message to freelancer -> 201 + notification created
    const sent = await request(app)
      .post(`/api/projects/${projectId}/messages`)
      .set('Authorization', personas.client.auth)
      .send({
        receiver_address: personas.freelancer.address,
        content: 'Ready to start Milestone 1!',
      });
    expect(sent.status).toBe(201);
    expect(sent.body.data.content).toBe('Ready to start Milestone 1!');

    // Freelancer reads chat history -> 200
    const history = await request(app)
      .get(`/api/projects/${projectId}/messages`)
      .set('Authorization', personas.freelancer.auth);
    expect(history.status).toBe(200);
    expect(history.body.messages).toHaveLength(1);
    expect(history.body.messages[0].sender_address).toBe(personas.client.address);

    // Arbiter can also audit project messages -> 200
    const arbiterView = await request(app)
      .get(`/api/projects/${projectId}/messages`)
      .set('Authorization', personas.arbiter.auth);
    expect(arbiterView.status).toBe(200);
    expect(arbiterView.body.messages).toHaveLength(1);

    // Notification was delivered to freelancer
    const notifs = fakeSupabase.table('notifications');
    expect(notifs).toHaveLength(1);
    expect(notifs[0]).toMatchObject({
      recipient_address: personas.freelancer.address,
      type: 'new_message',
    });
  });
});
