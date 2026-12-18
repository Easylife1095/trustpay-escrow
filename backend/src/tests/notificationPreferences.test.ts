import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fakeSupabase } from './helpers/fakeSupabase.js';
import { CLIENT, FREELANCER } from './helpers/actors.js';
import { realtimeService } from '../services/realtime.service.js';

vi.mock('../config/supabase.js', async () => {
  const { fakeSupabase } = await import('./helpers/fakeSupabase.js');
  return { supabase: fakeSupabase };
});

const { createNotification } = await import('../modules/notifications/notification.service.js');
const { checkAndProcessTimelockReminders } = await import('../modules/auto-release/autoRelease.service.js');

const HOUR_MS = 60 * 60 * 1000;

function seedUserWithPrefs(prefs: Record<string, any>, milestoneOverrides: Record<string, any> = {}) {
  const now = Date.now();
  fakeSupabase.reset({
    users: [
      {
        id: 'user-client',
        stellar_address: CLIENT,
        role: 'client',
        notification_preferences: prefs,
      },
      {
        id: 'user-freelancer',
        stellar_address: FREELANCER,
        role: 'freelancer',
      },
    ],
    projects: [
      {
        id: 'proj-notify',
        title: 'Escrow Audit',
        client_id: 'user-client',
        freelancer_id: 'user-freelancer',
        status: 'in_progress',
      },
    ],
    milestones: [
      {
        id: 'ms-notify',
        project_id: 'proj-notify',
        milestone_index: 0,
        title: 'Security Report',
        amount: 500,
        status: 'submitted',
        submitted_at: new Date(now - 6 * 24 * HOUR_MS).toISOString(),
        auto_release_at: new Date(now + 1.5 * HOUR_MS).toISOString(),
        last_reminder_day: 0,
        ...milestoneOverrides,
      },
    ],
    notifications: [],
  });
}

describe('Multi-Channel Notification Dispatcher & Preferences (#367)', () => {
  const originalBotToken = process.env.TELEGRAM_BOT_TOKEN;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.restoreAllMocks();
    realtimeService.reset();
    process.env.TELEGRAM_BOT_TOKEN = 'test-bot-token-123';
    fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (originalBotToken === undefined) {
      delete process.env.TELEGRAM_BOT_TOKEN;
    } else {
      process.env.TELEGRAM_BOT_TOKEN = originalBotToken;
    }
  });

  it('suppresses in-app DB insert and SSE broadcast when channels.in_app is false', async () => {
    seedUserWithPrefs({
      intervals: { '7d': true, '3d': true, '24h': true, '2h': true },
      channels: { in_app: false, browser_push: false, telegram: false },
      telegramChatId: '',
    });

    const sseSpy = vi.spyOn(realtimeService, 'broadcastToUser');

    const result = await createNotification({
      recipient_address: CLIENT,
      sender_address: FREELANCER,
      project_id: 'proj-notify',
      type: 'milestone_submitted',
      title: 'Muted In-App',
      message: 'Should not persist in-app',
    });

    expect(result).toBeNull();
    expect(fakeSupabase.table('notifications')).toHaveLength(0);
    expect(sseSpy).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('suppresses delivery when the notification interval toggle is disabled', async () => {
    seedUserWithPrefs(
      {
        intervals: { '7d': true, '3d': false, '24h': true, '2h': false },
        channels: { in_app: true, browser_push: false, telegram: true },
        telegramChatId: '99887766',
      },
      {
        // 50 hours left -> within 3d (<= 72h) window, not yet in 24h window
        auto_release_at: new Date(Date.now() + 50 * HOUR_MS).toISOString(),
        last_reminder_day: 1,
      }
    );

    await checkAndProcessTimelockReminders();

    expect(fakeSupabase.table('notifications')).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(fakeSupabase.row('milestones', 'ms-notify')!.last_reminder_day).toBe(1);
  });

  it('fires enabled 2h urgent reminder once and dispatches Telegram webhook without duplicating', async () => {
    seedUserWithPrefs(
      {
        intervals: { '7d': true, '3d': true, '24h': true, '2h': true },
        channels: { in_app: true, browser_push: false, telegram: true },
        telegramChatId: '55443322',
      },
      {
        auto_release_at: new Date(Date.now() + 1.5 * HOUR_MS).toISOString(),
        last_reminder_day: 6,
      }
    );

    await checkAndProcessTimelockReminders();

    expect(fakeSupabase.table('notifications')).toHaveLength(1);
    expect(fakeSupabase.table('notifications')[0].title).toContain('2 Hours');
    expect(fakeSupabase.row('milestones', 'ms-notify')!.last_reminder_day).toBe(7);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.telegram.org/bottest-bot-token-123/sendMessage');
    const body = JSON.parse(init.body);
    expect(body.chat_id).toBe('55443322');
    expect(body.text).toContain('2 Hours');

    // Second run must NOT re-send the already delivered 2h reminder
    await checkAndProcessTimelockReminders();
    expect(fakeSupabase.table('notifications')).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('still delivers Telegram alert even when channels.in_app is false', async () => {
    seedUserWithPrefs({
      intervals: { '7d': true, '3d': true, '24h': true, '2h': true },
      channels: { in_app: false, browser_push: false, telegram: true },
      telegramChatId: '11223344',
    });

    await createNotification({
      recipient_address: CLIENT,
      project_id: 'proj-notify',
      type: 'milestone_approved',
      title: 'Telegram Only Alert',
      message: 'Escrow funds released.',
    });

    expect(fakeSupabase.table('notifications')).toHaveLength(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.chat_id).toBe('11223344');
    expect(body.text).toContain('Telegram Only Alert');
  });

  it('fails gracefully on Telegram network errors without throwing', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNRESET'));

    seedUserWithPrefs({
      intervals: { '7d': true, '3d': true, '24h': true, '2h': true },
      channels: { in_app: true, browser_push: false, telegram: true },
      telegramChatId: '77665544',
    });

    const created = await createNotification({
      recipient_address: CLIENT,
      project_id: 'proj-notify',
      type: 'milestone_submitted',
      title: 'Resilient Alert',
      message: 'In-app should succeed even if Telegram fails.',
    });

    expect(created).not.toBeNull();
    expect(fakeSupabase.table('notifications')).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalled();
  });
});
