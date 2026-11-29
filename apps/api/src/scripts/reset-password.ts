/**
 * Print a link that lets someone choose a new password, instead of emailing
 * it. For getting back in when no email can arrive: before email is set up,
 * or after it was set up wrongly. Being able to run this already means having
 * full control of the server, so it gives away nothing new.
 *
 * Run with `pnpm reset-password <email>`, or in Docker with
 * `docker compose exec app node dist/scripts/reset-password.js <email>`.
 * With several companies hosted, say which one with TENANT=<id>.
 */
import { eq } from 'drizzle-orm';
import { audit } from '../audit';
import { config } from '../config';
import { closeDatabases, db } from '../db/client';
import { users } from '../db/schema';
import { refreshSettings } from '../services/settings';
import { createLoginLink, isUsable, loadUser, normalizeEmail } from '../services/users';
import { enterTenantFromEnv } from '../tenancy';

const given = process.argv[2];
if (!given) {
  console.error('Usage: reset-password <email>');
  process.exit(1);
}
enterTenantFromEnv();
// The link must point at the address saved in the web UI, if one was.
await refreshSettings();

const email = normalizeEmail(given);
const [row] = await db.select({ id: users.id }).from(users).where(eq(users.email, email));
const user = row ? await loadUser(db, row.id) : null;
let failed = false;
if (!user || !isUsable(user)) {
  console.error('There is no active user with the address ' + email + '.');
  failed = true;
} else {
  const link = await createLoginLink(db, user.id, config.LOGIN_LINK_MINUTES * 60_000);
  await audit(db, { actor: null, action: 'auth.password_link_issued_on_server', object: 'user:' + user.id, detail: { email } });
  console.log(['', 'Open this link to choose a new password for ' + email + ':', '', '    ' + link, '', 'It works once and expires in ' + config.LOGIN_LINK_MINUTES + ' minutes.', ''].join('\n'));
}
await closeDatabases();
process.exit(failed ? 1 : 0);
