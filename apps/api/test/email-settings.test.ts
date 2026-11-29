/** Email settings a system admin manages in the web UI instead of the server's environment. */
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AuditEntryDto, EmailSettingsDto, MailTestResult, SignInMethodsDto } from '@nodstep/shared';
import { buildApp } from '../src/app';
import { config, setSettingOverrides } from '../src/config';
import { db, pool } from '../src/db/client';
import { settings } from '../src/db/schema';
import { Engine } from '../src/engine/engine';
import { imapConfigured } from '../src/gateway/imap';
import { plainMailError } from '../src/mailer';
import { Gateway } from '../src/gateway/inbound';
import { ownAddress } from '../src/gateway/outbound';
import { MockAdapter } from '../src/model';
import { ensureSettings as ensureEmailSettings, refreshSettings as refreshEmailSettings } from '../src/services/settings';
import { saveWorkflow } from '../src/services/workflows';
import { Client, company, resetDb } from './helpers';

let app: FastifyInstance;
let admin: Client;
let manager: Client;

beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  await app.close();
  await pool.end();
});
beforeEach(async () => {
  await resetDb();
  // Nothing saved yet: back to the environment's values.
  await refreshEmailSettings();
  ({ admin, manager } = await company(app));
});

const put = (client: Client, body: object) => client.call('PUT', '/api/email-settings', body);
const get = async () => (await admin.get('/api/email-settings')).body as EmailSettingsDto;

const FULL = {
  address: 'Assistant@acme.test',
  displayName: 'Acme Assistant',
  domains: ['acme.test', 'ACME.hk'],
  authservId: 'mx.acme.test',
  incoming: { host: 'imap.acme.test', port: 993, secure: true, username: 'assistant@acme.test', password: 'imap-pass-123', folder: 'INBOX' },
  outgoing: { host: 'smtp.acme.test', port: 465, security: 'tls', username: 'assistant@acme.test', password: 'smtp p@ss/456' },
};

describe('email settings', () => {
  it('starts from the server\'s own values and is for system admins only', async () => {
    expect((await manager.get('/api/email-settings')).status).toBe(403);
    expect((await put(manager, FULL)).status).toBe(403);
    expect(await get()).toEqual({
      source: 'environment',
      address: 'ai@acme.test',
      displayName: 'Nodstep',
      domains: ['acme.test'],
      addresses: [],
      authservId: 'mx.acme.test',
      senderCheck: 'server',
      // The tests run as a company that allows it; a new installation does not.
      outsideEmail: true,
      incoming: null,
      outgoing: null,
      canStorePasswords: true,
      mailCatcher: null,
    });
  });

  it('saves the mailbox, and the whole program uses it from then on', async () => {
    const res = await put(admin, FULL);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      source: 'saved',
      address: 'assistant@acme.test',
      displayName: 'Acme Assistant',
      domains: ['acme.test', 'acme.hk'],
      addresses: [],
      authservId: 'mx.acme.test',
      senderCheck: 'server',
      outsideEmail: false,
      incoming: { host: 'imap.acme.test', port: 993, secure: true, username: 'assistant@acme.test', folder: 'INBOX', hasPassword: true },
      outgoing: { host: 'smtp.acme.test', port: 465, security: 'tls', username: 'assistant@acme.test', hasPassword: true },
      canStorePasswords: true,
      mailCatcher: null,
    });

    // What sends and reads mail now sees the saved values.
    expect(config.MAIL_FROM).toBe('Acme Assistant <assistant@acme.test>');
    expect(ownAddress()).toBe('assistant@acme.test');
    expect(config.COMPANY_EMAIL_DOMAINS).toEqual(['acme.test', 'acme.hk']);
    // Saved settings keep email inside the company unless the admin allows otherwise.
    expect(config.OUTSIDE_EMAIL).toBe('off');
    expect(imapConfigured()).toBe(true);
    expect(config.IMAP_PASSWORD).toBe('imap-pass-123');
    expect(config.SMTP_URL).toBe('smtps://assistant%40acme.test:smtp%20p%40ss%2F456@smtp.acme.test:465');

    // Passwords are never shown again, never stored in the clear and never in the audit log.
    const [row] = await db.select().from(settings).where(eq(settings.key, 'email'));
    const everything = JSON.stringify([res.body, row, (await admin.get('/api/audit-log')).body]);
    expect(everything).not.toContain('imap-pass-123');
    expect(everything).not.toContain('p@ss');
    const entry = ((await admin.get('/api/audit-log')).body as AuditEntryDto[]).find((e) => e.action === 'settings.email_changed');
    expect(entry).toMatchObject({ actor: 'admin@acme.test', detail: { address: 'assistant@acme.test', incoming: { host: 'imap.acme.test' } } });
  });

  it('lets an admin allow email to people outside the company, on the record', async () => {
    expect((await put(admin, { ...FULL, outsideEmail: true })).body).toMatchObject({ outsideEmail: true });
    expect(config.OUTSIDE_EMAIL).toBe('on');
    const entry = ((await admin.get('/api/audit-log')).body as AuditEntryDto[]).find((e) => e.action === 'settings.email_changed');
    expect(entry).toMatchObject({ detail: { outsideEmail: true } });
    expect((await put(admin, FULL)).body).toMatchObject({ outsideEmail: false });
    expect(config.OUTSIDE_EMAIL).toBe('off');
  });

  it('decides who may instruct the AI from the saved domains', async () => {
    const roles = (await admin.get('/api/roles')).body as { id: string; name: string }[];
    await admin.post('/api/users', { email: 'lee@acme.hk', name: 'Lee', roleIds: [roles.find((r) => r.name === 'staff')!.id] });
    const gateway = new Gateway({ model: new MockAdapter() });
    let n = 0;
    const mail = () =>
      [
        'Authentication-Results: mx.acme.test;\r\n spf=pass smtp.mailfrom=acme.hk;\r\n dkim=pass header.d=acme.hk;\r\n dmarc=pass (p=REJECT) header.from=acme.hk',
        'From: lee@acme.hk',
        // The AI mailbox's address once the settings are saved.
        'To: assistant@acme.test',
        'Subject: A request',
        'Message-ID: <settings-' + ++n + '@mail.acme.hk>',
        'Date: Mon, 16 Nov 2026 09:00:00 +0800',
        'MIME-Version: 1.0',
        'Content-Type: text/plain; charset=utf-8',
        '',
        'Please help with this.',
      ].join('\r\n');

    expect(await gateway.receive(mail())).toMatchObject({ disposition: 'quarantined', reason: 'The sender is outside the company.' });
    await put(admin, { ...FULL, incoming: null, outgoing: null });
    expect((await gateway.receive(mail())).disposition).not.toBe('quarantined');
  });

  it('lets a listed address write to the AI without letting in the rest of its domain', async () => {
    // A small company with no domain of its own: people use Gmail for work.
    const roles = (await admin.get('/api/roles')).body as { id: string; name: string }[];
    const staff = [roles.find((r) => r.name === 'staff')!.id];
    await admin.post('/api/users', { email: 'mei.work@gmail.com', name: 'Mei', roleIds: staff });
    await admin.post('/api/users', { email: 'sam.work@gmail.com', name: 'Sam', roleIds: staff });
    const gateway = new Gateway({ model: new MockAdapter() });
    let n = 0;
    const mail = (from: string, dmarc = 'pass') =>
      [
        'Authentication-Results: mx.acme.test;\r\n spf=pass smtp.mailfrom=gmail.com;\r\n dkim=pass header.d=gmail.com;\r\n dmarc=' + dmarc + ' (p=NONE) header.from=gmail.com',
        'From: ' + from,
        'To: assistant@acme.test',
        'Subject: A request',
        'Message-ID: <listed-' + ++n + '@mail.gmail.com>',
        'Date: Mon, 16 Nov 2026 09:00:00 +0800',
        'MIME-Version: 1.0',
        'Content-Type: text/plain; charset=utf-8',
        '',
        'Please help with this.',
      ].join('\r\n');
    const outside = { disposition: 'quarantined', reason: 'The sender is outside the company.' };
    expect(await gateway.receive(mail('mei.work@gmail.com'))).toMatchObject(outside);

    // No domain at all, and one address listed by name, typed with capitals.
    const saved = await put(admin, { ...FULL, domains: [], addresses: ['Mei.Work@gmail.com'], incoming: null, outgoing: null });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ domains: [], addresses: ['mei.work@gmail.com'] });
    expect(config.COMPANY_EMAIL_ADDRESSES).toEqual(['mei.work@gmail.com']);

    expect((await gateway.receive(mail('mei.work@gmail.com'))).disposition).not.toBe('quarantined');
    // Another user at the same public domain is still outside, and so is a stranger there.
    expect(await gateway.receive(mail('sam.work@gmail.com'))).toMatchObject(outside);
    expect(await gateway.receive(mail('stranger@gmail.com'))).toMatchObject(outside);
    // Being listed is not enough: the address must be a user, and the message must be shown to be genuine.
    await put(admin, { ...FULL, domains: [], addresses: ['mei.work@gmail.com', 'ghost@gmail.com'], incoming: null, outgoing: null });
    expect(await gateway.receive(mail('ghost@gmail.com'))).toMatchObject({ disposition: 'quarantined', reason: 'The sender is not an active user.' });
    expect(await gateway.receive(mail('mei.work@gmail.com', 'fail'))).toMatchObject({ disposition: 'quarantined', reason: 'The email could not be shown to come from the sender\'s own mail system, so it may be forged (DMARC: fail).' });

    // The public domain did not become "inside the company": a workflow step
    // cannot email a stranger there without an approval.
    const { id: workflowId } = await saveWorkflow(
      {
        name: 'Tell a stranger',
        definition: {
          schemaVersion: 1,
          start: 'tell',
          nodes: [{ id: 'tell', type: 'action', name: 'Tell', action: 'notify_internal', params: { to: 'stranger@gmail.com', subject: 'Hello', body: 'Hi' } }],
          edges: [],
        },
      },
      null,
    );
    const started = (await manager.post('/api/jobs', { workflowId, text: 'Go' })).body as { id: string };
    await new Engine({ model: new MockAdapter() }).runUntilIdle();
    const job = (await manager.get('/api/jobs/' + started.id)).body as { status: string; error: string };
    expect(job.status).toBe('failed');
    expect(job.error).toMatch(/only emails people inside the company/);
  });

  it('tells the sign-in page where a link ends up, so nobody waits for an email that cannot arrive', async () => {
    const delivery = async () => ((await new Client(app).get('/api/auth/methods')).body as SignInMethodsDto).delivery;
    // No mail server at all: mail is only written to the server's log.
    expect(await delivery()).toEqual({ kind: 'log' });

    // A fresh Docker install: mail goes to the built-in catcher and reaches nobody.
    config.SMTP_URL = 'smtp://mailpit:1025';
    config.MAIL_CATCHER_SMTP = 'smtp://mailpit:1025';
    config.MAIL_CATCHER_URL = 'http://localhost:8025';
    try {
      expect(await delivery()).toEqual({ kind: 'catcher', catcherUrl: 'http://localhost:8025' });
      // Saving the catcher from the form changes nothing about where mail goes.
      await put(admin, { ...FULL, incoming: null, outgoing: { host: 'mailpit', port: 1025, security: 'auto', username: '' } });
      expect((await delivery()).kind).toBe('catcher');
      // A real mail server, saved by the admin: links reach inboxes.
      await put(admin, { ...FULL, incoming: null });
      expect(await delivery()).toEqual({ kind: 'inbox' });
    } finally {
      config.SMTP_URL = undefined;
      config.MAIL_CATCHER_SMTP = undefined;
      config.MAIL_CATCHER_URL = undefined;
    }
  });

  it('needs someone who may write, when the mailbox is read', async () => {
    const none = await put(admin, { ...FULL, domains: [], addresses: [] });
    expect(none.status).toBe(400);
    expect((none.body as { error: string }).error).toContain('at least one company domain or one address');
    expect((await put(admin, { ...FULL, domains: [], addresses: ['not-an-address'] })).status).toBe(400);
    expect((await put(admin, { ...FULL, domains: [], addresses: ['mei.work@gmail.com'] })).status).toBe(200);
  });

  it('keeps a password that is not typed again, but asks for it when the server changes', async () => {
    await put(admin, FULL);
    const { password: _a, ...incoming } = FULL.incoming;
    const { password: _b, ...outgoing } = FULL.outgoing;
    expect((await put(admin, { ...FULL, displayName: 'Renamed', incoming, outgoing })).status).toBe(200);
    expect(config.MAIL_FROM).toBe('Renamed <assistant@acme.test>');
    expect(config.IMAP_PASSWORD).toBe('imap-pass-123');
    expect(config.SMTP_URL).toContain('smtp%20p%40ss%2F456');

    const moved = await put(admin, { ...FULL, incoming: { ...incoming, host: 'imap.elsewhere.test' }, outgoing });
    expect(moved).toMatchObject({ status: 400, body: { error: 'Give the password of the mailbox.' } });
    expect((await put(admin, { ...FULL, incoming, outgoing: { ...outgoing, host: 'smtp.elsewhere.test' } })).status).toBe(400);
    // Nothing changed.
    expect(config.IMAP_HOST).toBe('imap.acme.test');
  });

  it('checks what is typed', async () => {
    const bad = async (change: object) => (await put(admin, { ...FULL, ...change })).status;
    expect(await bad({ address: 'not an address' })).toBe(400);
    expect(await bad({ domains: [] })).toBe(400);
    expect(await bad({ domains: ['@acme.test'] })).toBe(400);
    expect(await bad({ displayName: 'Evil" <x@evil.test>' })).toBe(400);
    // Leaving the check to the mail server without naming it would quarantine everything.
    const res = await put(admin, { ...FULL, senderCheck: 'server', authservId: '' });
    expect(res.status).toBe(400);
    expect((res.body as { error: string }).error).toContain('or let Nodstep check senders itself');
    expect((await put(admin, { ...FULL, senderCheck: 'server', authservId: '', incoming: null })).status).toBe(200);
  });

  it('lets an admin choose who checks that a sender is genuine', async () => {
    // Settings saved with a mail server's name, as before the choice existed, keep that method.
    expect(((await put(admin, FULL)).body as EmailSettingsDto).senderCheck).toBe('server');
    expect(config.SENDER_CHECK).toBe('server');

    // Nodstep's own check needs no server name, and forgets one that was given.
    const own = (await put(admin, { ...FULL, senderCheck: 'nodstep' })).body as EmailSettingsDto;
    expect(own).toMatchObject({ senderCheck: 'nodstep', authservId: '' });
    expect(config.SENDER_CHECK).toBe('nodstep');
    const entry = ((await admin.get('/api/audit-log')).body as AuditEntryDto[]).find((e) => e.action === 'settings.email_changed');
    expect(entry!.detail).toMatchObject({ senderCheck: 'nodstep', authservId: '' });

    // Without a server name, Nodstep checks.
    expect(((await put(admin, { ...FULL, authservId: '' })).body as EmailSettingsDto).senderCheck).toBe('nodstep');

  });

  it('will not make a shared mailbox the AI mailbox', async () => {
    expect(
      (await admin.post('/api/mailboxes', { name: 'Sales', address: 'sales@acme.test', host: 'imap.acme.test', port: 993, secure: true, username: 'sales@acme.test', password: 'pw-123456' })).status,
    ).toBe(201);
    const byAddress = await put(admin, { ...FULL, address: 'sales@acme.test' });
    expect(byAddress.status).toBe(400);
    expect((byAddress.body as { error: string }).error).toContain('shared mailbox "Sales"');
    expect((await put(admin, { ...FULL, incoming: { ...FULL.incoming, username: 'sales@acme.test' } })).status).toBe(400);
    expect((await put(admin, FULL)).status).toBe(200);
  });

  it('reaches another process, such as the worker, within its refresh time', async () => {
    await put(admin, FULL);
    // A process that has not looked yet still has the environment's values.
    setSettingOverrides({});
    expect(config.MAIL_FROM).toBe('Nodstep <ai@acme.test>');
    await ensureEmailSettings(60_000);
    expect(config.MAIL_FROM).toBe('Nodstep <ai@acme.test>');
    await ensureEmailSettings(0);
    expect(config.MAIL_FROM).toBe('Acme Assistant <assistant@acme.test>');
  });

  it('can go back to the server\'s own values', async () => {
    await put(admin, FULL);
    const res = await admin.call('DELETE', '/api/email-settings');
    expect(res.body).toMatchObject({ source: 'environment', address: 'ai@acme.test', incoming: null, outgoing: null });
    expect(config.MAIL_FROM).toBe('Nodstep <ai@acme.test>');
    expect(imapConfigured()).toBe(false);
    expect(config.SMTP_URL).toBeUndefined();
  });

  it('tests a connection before saving and says plainly when it fails', async () => {
    const incoming = (await admin.post('/api/email-settings/test-incoming', { ...FULL.incoming, host: '127.0.0.1', port: 9, secure: false })).body as MailTestResult;
    expect(incoming.ok).toBe(false);
    expect(incoming.error).toBeTruthy();
    const outgoing = (
      await admin.post('/api/email-settings/test-outgoing', { address: FULL.address, displayName: FULL.displayName, outgoing: { ...FULL.outgoing, host: '127.0.0.1', port: 9, security: 'none' } })
    ).body as MailTestResult;
    expect(outgoing.ok).toBe(false);
    expect(outgoing.error).toContain('Could not connect to the mail server');
    // A mistyped server name, as when "smtp" is entered for smtp.gmail.com, is said in plain words with where to fix it.
    const notFound = Object.assign(new Error('getaddrinfo ENOTFOUND smtp'), { code: 'ENOTFOUND', hostname: 'smtp' });
    expect(plainMailError(notFound)).toBe(
      'Could not find the mail server "smtp". Its name may be mistyped; it usually looks like smtp.example.com. Check it under Admin → Settings, in Email.',
    );
    expect(plainMailError(Object.assign(new Error('Invalid login'), { code: 'EAUTH' }), { saySettings: false })).toContain('refused the user name or password');
    // A certificate for another name is not "could not connect": the server answered, and the name to enter is the one on the certificate.
    const wrongName = Object.assign(
      new Error("Hostname/IP does not match certificate's altnames: Host: mail.example.com. is not in the cert's altnames: DNS:*.web-hosting.com, DNS:web-hosting.com"),
      { code: 'ESOCKET' },
    );
    expect(plainMailError(wrongName, { saySettings: false })).toBe(
      'The mail server answered, but its security certificate is for another name (*.web-hosting.com, web-hosting.com), not "mail.example.com". Enter the server name your mail provider gives for secure connections, which matches the certificate.',
    );
    expect(plainMailError(Object.assign(new Error('self-signed certificate'), { code: 'ESOCKET' }), { saySettings: false })).toContain('could not be trusted (self-signed certificate)');
    // Before the AI mailbox has an address, the test is sent from the server's default sender rather than refused.
    const noAddress = await admin.post('/api/email-settings/test-outgoing', { address: '', displayName: 'Nodstep', outgoing: { ...FULL.outgoing, host: '127.0.0.1', port: 9, security: 'none' } });
    expect(noAddress.status).toBe(200);
    expect((noAddress.body as MailTestResult).error).not.toContain('full email address');
    expect((await manager.post('/api/email-settings/test-incoming', FULL.incoming)).status).toBe(403);
    // Testing saves nothing.
    expect((await get()).source).toBe('environment');
  });

  it('says so when the server cannot store passwords', async () => {
    const key = config.CONNECTOR_SECRET_KEY;
    config.CONNECTOR_SECRET_KEY = undefined;
    try {
      expect((await get()).canStorePasswords).toBe(false);
      const res = await put(admin, FULL);
      expect(res.status).toBe(400);
      expect((res.body as { error: string }).error).toContain('CONNECTOR_SECRET_KEY');
      // Settings without a password can still be saved.
      expect((await put(admin, { ...FULL, incoming: null, outgoing: { host: 'relay.acme.test', port: 25, security: 'none', username: '' } })).status).toBe(200);
      expect(config.SMTP_URL).toBe('smtp://relay.acme.test:25/?ignoreTLS=true');
    } finally {
      config.CONNECTOR_SECRET_KEY = key;
    }
  });
});
