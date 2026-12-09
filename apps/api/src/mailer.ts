import nodemailer from 'nodemailer';
import { config, isProduction, isTest } from './config';

export interface OutgoingMail {
  to: string | string[];
  cc?: string[];
  subject: string;
  text: string;
  messageId?: string;
  inReplyTo?: string;
  attachments?: { filename: string; contentType: string; content: Buffer }[];
}

/** Mail captured instead of sent while running tests. */
export const testOutbox: OutgoingMail[] = [];
/** Tests turn sending off here, to see what happens without a mail server. */
export const testMail = { sending: true };

/** Whether email leaves the system at all. Without a mail server it is only written to the log. */
export function emailSendingOn(): boolean {
  return isTest ? testMail.sending : Boolean(config.SMTP_URL);
}

/** One connection setup per mail server. Hosted companies may each have their own. */
type Transport = ReturnType<typeof nodemailer.createTransport>;
const transports = new Map<string, Transport>();
function transportFor(url: string | undefined): Transport | null {
  if (!url) return null;
  let transport = transports.get(url);
  if (!transport) transports.set(url, (transport = nodemailer.createTransport(url)));
  return transport;
}

const hostAndPort = (url: string | undefined): string | null => {
  try {
    const u = new URL(url ?? '');
    return u.hostname + ':' + u.port;
  } catch {
    return null;
  }
};

/**
 * Where an email ends up right now:
 * - "inbox": a real mail server is set up, so it reaches the person;
 * - "catcher": it is held by the built-in mail catcher, readable at `catcherUrl`;
 * - "log": no mail server at all, so it is only written to the server's log.
 * Until email is set up, a sign-in link is not delivered, and the person who
 * installed the program has to know where to look for it.
 */
export function mailDelivery(): { kind: 'inbox' | 'catcher' | 'log'; catcherUrl?: string } {
  if (!config.SMTP_URL) return { kind: 'log' };
  if (config.MAIL_CATCHER_SMTP && hostAndPort(config.SMTP_URL) === hostAndPort(config.MAIL_CATCHER_SMTP)) {
    return { kind: 'catcher', ...(config.MAIL_CATCHER_URL ? { catcherUrl: config.MAIL_CATCHER_URL } : {}) };
  }
  return { kind: 'inbox' };
}

/**
 * Send a platform notification to internal users. Email to external parties
 * is never sent from here; it goes through an action node after approval.
 */
export async function sendMail(mail: OutgoingMail): Promise<void> {
  if (isTest) {
    testOutbox.push(mail);
    return;
  }
  const transport = transportFor(config.SMTP_URL);
  if (!transport) {
    // No SMTP configured. On a development machine, print the message so sign-in still works.
    // On a real server only say that it was not sent: an email can carry a link that signs
    // someone in, and the log is read by more people, and kept longer, than a mailbox.
    if (isProduction) {
      console.warn('An email to ' + [mail.to].flat().join(', ') + ' ("' + mail.subject + '") was not sent: no outgoing mail server is set. Set one under Settings, in Email.');
      return;
    }
    console.log(
      `\n----- email (SMTP_URL not set; not sent) -----\nTo: ${[mail.to].flat().join(', ')}\nSubject: ${mail.subject}\n${mail.attachments?.length ? 'Attached: ' + mail.attachments.map((a) => a.filename).join(', ') + '\n' : ''}\n${mail.text}\n----------------------------------------------\n`,
    );
    return;
  }
  try {
    await transport.sendMail({
      from: config.MAIL_FROM,
      to: mail.to,
      cc: mail.cc,
      subject: mail.subject,
      text: mail.text,
      messageId: mail.messageId,
      inReplyTo: mail.inReplyTo,
      references: mail.inReplyTo,
      attachments: mail.attachments?.map((a) => ({ filename: a.filename, contentType: a.contentType, content: a.content })),
      // Marks platform mail as machine-generated, so other systems do not auto-reply to it.
      headers: { 'Auto-Submitted': 'auto-generated' },
    });
  } catch (err) {
    throw new Error(plainMailError(err), { cause: err });
  }
}

/**
 * A mail server failure in plain words, saying where to fix it. The common
 * causes (a server name that does not exist, a port nothing answers on, a
 * certificate for another name, a refused password) get their own sentence; anything else is what the
 * server said.
 */
export function plainMailError(err: unknown, { saySettings = true }: { saySettings?: boolean } = {}): string {
  const e = (err instanceof AggregateError ? err.errors[0] : err) as {
    code?: string;
    hostname?: string;
    address?: string;
    port?: number;
    responseText?: string;
    response?: string;
    message?: string;
  };
  // Not said on the settings page itself.
  const where = saySettings ? ' Check it under Admin → Settings, in Email.' : '';
  if (e?.code === 'ENOTFOUND' || e?.code === 'EAI_AGAIN') {
    return 'Could not find the mail server' + (e.hostname ? ' "' + e.hostname + '"' : '') + '. Its name may be mistyped; it usually looks like smtp.example.com.' + where;
  }
  // A certificate problem arrives with a connection code, so it is told apart by what it says.
  const said = e?.message ?? '';
  const altnames = /Host: (.+?)\. is not in the cert's altnames: (.+)$/.exec(said);
  if (altnames || e?.code === 'ERR_TLS_CERT_ALTNAME_INVALID') {
    const names = altnames?.[2]!.split(',').map((n) => n.trim().replace(/^(DNS|IP Address):/, '')).join(', ');
    return (
      'The mail server answered, but its security certificate is for another name' +
      (names ? ' (' + names + ')' : '') +
      (altnames ? ', not "' + altnames[1] + '"' : '') +
      '. Enter the server name your mail provider gives for secure connections, which matches the certificate.' +
      where
    );
  }
  if (/self[- ]signed certificate|certificate has expired|unable to verify the first certificate|unable to get local issuer certificate/i.test(said)) {
    return 'The mail server answered, but its security certificate could not be trusted (' + said + '). Ask your mail provider to renew or replace it.' + where;
  }
  if (e?.code === 'ECONNREFUSED' || e?.code === 'ETIMEDOUT' || e?.code === 'ECONNECTION' || e?.code === 'ESOCKET' || e?.code === 'ECONNRESET') {
    return 'Could not connect to the mail server' + (e.address ? ' at ' + e.address + (e.port ? ':' + e.port : '') : '') + '. The port or encryption may be wrong, or the server may be down.' + where;
  }
  if (e?.code === 'EAUTH') {
    return 'The mail server refused the user name or password. Some providers, such as Gmail, need an app password here.' + where;
  }
  return e?.responseText || e?.response || e?.message || e?.code || String(err);
}

/** Send without letting a mail failure break the calling request. */
export function sendMailSafely(mail: OutgoingMail, onError: (err: unknown) => void): Promise<void> {
  return sendMail(mail).catch(onError);
}
