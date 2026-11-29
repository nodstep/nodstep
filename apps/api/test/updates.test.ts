/** Telling system admins that a newer version of Nodstep has been released. */
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { isNewerVersion, parseVersion, type SettingsDto, type UpdateStatusDto } from '@nodstep/shared';
import { buildApp } from '../src/app';
import { pool } from '../src/db/client';
import { refreshSettings } from '../src/services/settings';
import { checkForUpdate, forgetUpdates } from '../src/services/updates';
import { CURRENT_VERSION } from '../src/version';
import { company, resetDb } from './helpers';

let app: FastifyInstance;
beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  await app.close();
  await pool.end();
});
beforeEach(async () => {
  await resetDb();
  await refreshSettings();
  forgetUpdates();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/** A fetch that answers as GitHub does, and remembers what it was asked. */
function github(status: number, body: unknown = {}) {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fake = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  return { fake, calls };
}

const release = (tag: string, extra: object = {}) => ({
  tag_name: tag,
  html_url: 'https://github.com/nodstep/nodstep/releases/tag/' + tag,
  published_at: '2026-12-01T10:00:00Z',
  draft: false,
  prerelease: false,
  ...extra,
});

/** A version newer than the one being tested. */
const next = () => {
  const [major, minor] = CURRENT_VERSION.split('.').map(Number);
  return major + '.' + (minor! + 1) + '.0';
};

describe('version numbers', () => {
  it('reads plain versions only', () => {
    expect(parseVersion('v1.2.3')).toBe('1.2.3');
    expect(parseVersion('0.10.0')).toBe('0.10.0');
    expect(parseVersion('v1.2.3-beta.1')).toBeNull();
    expect(parseVersion('latest')).toBeNull();
  });

  it('compares each part as a number', () => {
    expect(isNewerVersion('0.10.0', '0.9.9')).toBe(true);
    expect(isNewerVersion('1.0.0', '0.99.0')).toBe(true);
    expect(isNewerVersion('0.1.0', '0.1.0')).toBe(false);
    expect(isNewerVersion('0.1.0', '0.2.0')).toBe(false);
  });
});

describe('the update check', () => {
  it('tells a system admin of a newer release, and only them', async () => {
    const { admin, mei } = await company(app);
    const { fake, calls } = github(200, release('v' + next()));
    await checkForUpdate(fake);

    // Nothing about this server goes to GitHub.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://api.github.com/repos/nodstep/nodstep/releases/latest');
    expect(JSON.stringify(calls[0]!.init?.headers)).not.toContain(CURRENT_VERSION);

    const status = (await admin.get('/api/updates')).body as UpdateStatusDto;
    expect(status).toMatchObject({ current: CURRENT_VERSION, checking: true, newer: true, error: null });
    expect(status.latest).toEqual({ version: next(), url: 'https://github.com/nodstep/nodstep/releases/tag/v' + next(), publishedAt: '2026-12-01T10:00:00Z' });

    expect((await mei.get('/api/updates')).status).toBe(403);
  });

  it('says nothing new for the version this server runs, or when none is released', async () => {
    const { admin } = await company(app);
    await checkForUpdate(github(200, release('v' + CURRENT_VERSION)).fake);
    expect((await admin.get('/api/updates')).body).toMatchObject({ newer: false, latest: { version: CURRENT_VERSION } });

    await checkForUpdate(github(404, { message: 'Not Found' }).fake);
    const none = (await admin.get('/api/updates')).body as UpdateStatusDto;
    expect(none).toMatchObject({ newer: false, latest: null, error: null });
    expect(none.checkedAt).not.toBeNull();
  });

  it('leaves out test releases, and keeps a link to GitHub only', async () => {
    const { admin } = await company(app);
    await checkForUpdate(github(200, release('v' + next(), { prerelease: true })).fake);
    expect((await admin.get('/api/updates')).body).toMatchObject({ newer: false, latest: null });

    await checkForUpdate(github(200, release('v' + next(), { html_url: 'https://example.com/fake' })).fake);
    expect(((await admin.get('/api/updates')).body as UpdateStatusDto).latest?.url).toBe('https://github.com/nodstep/nodstep/releases');
  });

  it('says why a check failed, and keeps what it found before', async () => {
    const { admin } = await company(app);
    await checkForUpdate(github(200, release('v' + next())).fake);
    await checkForUpdate(github(500).fake);
    const status = (await admin.get('/api/updates')).body as UpdateStatusDto;
    expect(status.newer).toBe(true);
    expect(status.error).toContain('GitHub answered 500');
  });
});

describe('the Updates setting', () => {
  it('is on by default, and turning it off stops the notice', async () => {
    const { admin } = await company(app);
    expect(((await admin.get('/api/settings')).body as SettingsDto).updates).toEqual({ source: 'environment', check: true, fixed: false });
    await checkForUpdate(github(200, release('v' + next())).fake);

    const off = await admin.call('PUT', '/api/settings/updates', { check: false });
    expect(off.status).toBe(200);
    expect((off.body as SettingsDto).updates).toMatchObject({ source: 'saved', check: false });
    expect((await admin.get('/api/updates')).body).toMatchObject({ checking: false, newer: false, latest: null });
  });

  it('checks at once when turned on', async () => {
    const { admin } = await company(app);
    await admin.call('PUT', '/api/settings/updates', { check: false });
    const { fake, calls } = github(200, release('v' + next()));
    vi.stubGlobal('fetch', fake);
    await admin.call('PUT', '/api/settings/updates', { check: true });
    expect(calls).toHaveLength(1);
    expect((await admin.get('/api/updates')).body).toMatchObject({ checking: true, newer: true });
  });

  it('can be changed by a system admin only', async () => {
    const { mei } = await company(app);
    expect((await mei.call('PUT', '/api/settings/updates', { check: false })).status).toBe(403);
  });
});
