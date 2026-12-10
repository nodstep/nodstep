/**
 * The worker process: runs workflow jobs and does housekeeping. All state is
 * in the database, so the worker can be stopped and started at any time.
 */
import { loadChannels } from './channels/packages';
import { closeDatabases } from './db/client';
import { baseConfig } from './config';
import { Engine } from './engine/engine';
import { imapConfigured } from './gateway/imap';
import { Gateway } from './gateway/inbound';
import { ChatGateway, processChatEvents } from './gateway/chat/inbound';
import { createModelAdapter, modelSettingsKey } from './model';
import { keepSignInsAlive } from './services/connector-oauth';
import { ensureSettings } from './services/settings';
import { pollAiMailbox } from './services/ai-mailbox';
import { processConfirmedEmails } from './services/email-confirmations';
import { pollSharedMailboxes } from './services/mailboxes';
import { runMaintenance } from './services/maintenance';
import { refreshModelListIfDue } from './services/model-list';
import { runDueSchedules } from './services/triggers';
import { allTenants, eachTenant, isMultiTenant, logPrefix, tenantKey } from './tenancy';

// Chat channel packages, from the image, before any work starts.
await loadChannels(baseConfig.CHANNELS_DIR);

const MAINTENANCE_MS = 60_000;
const POLL_MS = 1_000;
/** How often schedules are checked. A schedule fires within this long of its time. */
const SCHEDULE_POLL_MS = 20_000;
/** How many jobs run at the same time, across every hosted company. */
const CONCURRENCY = 4;

/** Each company has its own engine, gateway and model adapter: nothing in memory is shared. */
const perCompany = new Map<string, { key: string; engine: Engine; gateway: Gateway; chat: ChatGateway }>();
function services() {
  // Rebuilt when the AI model settings change, for example after a save in the web UI.
  const key = modelSettingsKey();
  let entry = perCompany.get(tenantKey());
  if (!entry || entry.key !== key) {
    const model = createModelAdapter();
    entry = { key, engine: new Engine({ model }), gateway: new Gateway({ model }), chat: new ChatGateway({ model }) };
    perCompany.set(tenantKey(), entry);
  }
  return entry;
}

let stopping = false;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (line: string) => console.log(logPrefix() + line);
/** A problem with one company is reported and does not stop the work for the others. */
const report = (what: string) => (err: unknown, tenant: Parameters<typeof logPrefix>[0]) =>
  console.error(logPrefix(tenant) + what + ': ' + (err instanceof Error ? err.message : String(err)));

async function maintain(): Promise<void> {
  await eachTenant(
    async () => {
      const expired = await runMaintenance();
      if (expired.length) log(`Disabled expired accounts: ${expired.join(', ')}`);
      // Once a day: the models the providers offer, so new ones can be chosen and retired ones in use are warned about.
      await ensureSettings();
      if (await refreshModelListIfDue()) log('Fetched the list of AI models from the providers.');
      // Renew sign-ins, the connectors' and people's own, that nothing has used for a day, so they do not end while idle.
      const signIns = await keepSignInsAlive();
      if (signIns.renewed.length) log('Renewed idle sign-ins: ' + signIns.renewed.join(', '));
      if (signIns.ended.length) {
        log('The sign-in has ended for: ' + signIns.ended.join(', ') + '. A system admin signs in again on the Connectors page; a person signs in again on their account page.');
      }
      if (signIns.failed.length) console.error(logPrefix() + 'Could not renew the sign-in of: ' + signIns.failed.join(', '));
    },
    { onError: report('Maintenance failed') },
  );
}

/**
 * Take jobs one after another; sleep briefly when there is nothing to do.
 * With several companies, each pass offers every company one turn, so a
 * busy company cannot keep the others waiting.
 */
async function jobLoop(): Promise<void> {
  while (!stopping) {
    let worked = false;
    await eachTenant(
      async () => {
        // Jobs send mail and call the AI, so they use the settings as last saved in the web UI.
        // Checked often: a job started just after a change, such as the AI key, must already use it.
        await ensureSettings(2_000);
        if (!stopping && (await services().engine.runNext())) worked = true;
      },
      { onError: report('Job loop error') },
    );
    if (!worked) await sleep(POLL_MS);
  }
}

/** Read what is new in each company's AI mailbox every so often. Mail already there when it was connected is left alone. */
async function mailLoop(): Promise<void> {
  while (!stopping) {
    await eachTenant(
      async () => {
        await ensureSettings();
        if (!imapConfigured()) return;
        const { gateway } = services();
        await pollAiMailbox(async (raw) => {
          const result = await gateway.receive(raw);
          log('Inbound email: ' + result.disposition + (result.reason ? ' (' + result.reason + ')' : ''));
        });
      },
      // A slow or broken mail server holds up only its own company.
      { parallel: true, onError: report('Could not read the mailbox') },
    );
    await sleep(baseConfig.IMAP_POLL_SECONDS * 1000);
  }
}

/** Handle emails to the AI that their senders have just confirmed. The web server records the confirmation; the work is done here. */
async function confirmedMailLoop(): Promise<void> {
  while (!stopping) {
    await eachTenant(
      async () => {
        await ensureSettings();
        await processConfirmedEmails(services().gateway, (outcome) => log('Confirmed email: ' + outcome));
      },
      { parallel: true, onError: report('Could not handle confirmed emails') },
    );
    await sleep(POLL_MS);
  }
}

/** Read what is new in the shared mailboxes. They are set up in the product, so this always runs. */
async function sharedMailLoop(): Promise<void> {
  while (!stopping) {
    await eachTenant(
      async () => {
        const started = await pollSharedMailboxes();
        if (started) log('Shared mailboxes started ' + started + ' job(s).');
      },
      { parallel: true, onError: report('Could not read the shared mailboxes') },
    );
    await sleep(baseConfig.IMAP_POLL_SECONDS * 1000);
  }
}

/** Handle what people have sent the bot in the company's chat app. The chat app delivers to the web server, which keeps it for here. */
async function chatLoop(): Promise<void> {
  while (!stopping) {
    await eachTenant(
      async () => {
        await ensureSettings();
        await processChatEvents(services().chat, (outcome) => log('Chat message: ' + outcome));
      },
      { parallel: true, onError: report('Could not handle chat messages') },
    );
    await sleep(POLL_MS);
  }
}

/** Start the jobs of schedules that have come due. */
async function scheduleLoop(): Promise<void> {
  while (!stopping) {
    await eachTenant(
      async () => {
        const started = await runDueSchedules();
        if (started) log('Schedules started ' + started + ' job(s).');
      },
      { onError: report('Could not run schedules') },
    );
    await sleep(SCHEDULE_POLL_MS);
  }
}

console.log(isMultiTenant() ? 'Worker started for ' + allTenants().length + ' companies.' : 'Worker started.');
await maintain();
const timer = setInterval(() => void maintain(), MAINTENANCE_MS);
const loops = Array.from({ length: CONCURRENCY }, jobLoop);
loops.push(scheduleLoop());
loops.push(sharedMailLoop());
loops.push(mailLoop());
loops.push(confirmedMailLoop());
loops.push(chatLoop());
await eachTenant(async () => {
  await ensureSettings();
  if (!imapConfigured()) log('Inbound email is off: no incoming mail server is set, here or in the environment.');
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    // Let steps in flight finish; anything cut off is picked up on the next start.
    await Promise.race([Promise.all(loops), sleep(10_000)]);
    await closeDatabases();
    process.exit(0);
  });
}
