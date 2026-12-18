/**
 * The inbound half of the email gateway.
 *
 * Every message goes through the same steps: skip duplicates and machine
 * mail, verify the sender, split the author's words from quoted content,
 * then route it: to the job it replies to, or to the allocator as a new
 * request. Only verified internal senders can instruct the AI.
 */
import { and, count, desc, eq, gt, inArray, sql } from 'drizzle-orm';
import { readingSentence } from '@nodstep/shared';
import { audit } from '../audit';
import { authForUser, type AuthContext } from '../auth/session';
import { hashToken, newToken } from '../auth/tokens';
import { db } from '../db/client';
import { systemAdminEmails } from '../services/users';
import { auditLog, emailConfirmations, jobs, messageAttachments, messages, triggers, workflowVersions } from '../db/schema';
import type { ApprovalStepInput } from '../engine/runners/approval';
import type { JobRow } from '../engine/types';
import { HttpError } from '../errors';
import { NO_AI_MODEL, type ModelAdapter } from '../model';
import { answerEscalation, decideApproval, deliverEvent, IncompleteAnswers, isActor, listedWords, mayDecide, openItems } from '../services/jobs';
import { handleRequest } from '../services/requests';
import { appUrl, itemLink, itemOfMessageId, ownAddress, sendPlatformMail } from './outbound';
import { parseEmail, type InboundEmail } from './parse';
import { deliverStarted } from './deliver';
import { startedEmail } from './notice-mail';
import { parseApprovalReply } from './replies';
import { outcomeLines } from './chat/words';
import { senderCheck, verifySender } from './verify';

export type Disposition =
  | 'duplicate'
  | 'ignored'
  | 'quarantined'
  | 'job_started'
  | 'clarifying'
  | 'no_workflow'
  | 'not_a_job'
  | 'failed'
  | 'approval_decided'
  | 'approval_unclear'
  | 'escalation_answered'
  | 'event_delivered'
  | 'recorded'
  | 'awaiting_confirmation';

export interface InboundResult {
  disposition: Disposition;
  jobId?: string;
  reason?: string;
}

type MessageRow = typeof messages.$inferSelect;
type TriggerRow = typeof triggers.$inferSelect;
type ConfirmationRow = typeof emailConfirmations.$inferSelect;

const QUARANTINE_NOTICE_MINUTES = 10;
/** How long the sender has to confirm an email whose To line was not signed. */
export const CONFIRM_HOURS = 72;
/**
 * At most this many emails from one sender wait for confirmation in an hour. Anyone who has a
 * genuine email of theirs could send it to the AI mailbox again and again, and each would
 * email them a request to confirm.
 */
const CONFIRM_PER_HOUR = 10;
/**
 * One person's emails that are acted on in an hour, as for chat. Each can cost a call to the
 * AI and start a job, and more than this in an hour is not a person writing.
 */
export const EMAILS_PER_HOUR = 60;

export class Gateway {
  constructor(private readonly deps: { model: ModelAdapter }) {}

  /** Handle one raw message from the mailbox. Never throws for a bad message. */
  async receive(raw: Buffer | string): Promise<InboundResult> {
    const email = await parseEmail(raw);
    const [seen] = await db.select({ id: messages.id }).from(messages).where(eq(messages.messageId, email.messageId));
    if (seen) return { disposition: 'duplicate' };

    // Auto-replies, bounces and the platform's own mail are dropped to prevent loops.
    const automatic = email.from.includes(ownAddress()) ? 'sent by the platform itself' : email.automatic;
    if (automatic) {
      const message = await this.store(email, { disposition: 'ignored', reason: automatic });
      return this.record(message, { disposition: 'ignored', reason: automatic });
    }

    const sender = await verifySender(email, raw);
    if (!sender.ok) return this.quarantine(email, sender.reason);

    const auth = await authForUser(sender.userId);
    if (!auth) return this.quarantine(email, 'The sender is not an active user.');
    if (!sender.recipientSigned) return this.askToConfirm(email, raw, auth);
    const [recent] = await db
      .select({ n: count() })
      .from(messages)
      .where(
        and(
          eq(messages.channel, 'email'),
          eq(messages.direction, 'inbound'),
          eq(messages.from, auth.user.email),
          gt(messages.createdAt, new Date(Date.now() - 3_600_000)),
          sql`${messages.authResult}->>'disposition' = 'accepted'`,
        ),
      );
    if (Number(recent?.n ?? 0) >= EMAILS_PER_HOUR) {
      return this.quarantine(email, 'More emails came from this sender in an hour than Nodstep acts on (' + EMAILS_PER_HOUR + '), so this one was left alone.');
    }
    const message = await this.store(email, { disposition: 'accepted', dmarc: 'pass', checkedBy: senderCheck() });
    return this.handle(email, message, auth);
  }

  /**
   * Handle an email its sender has confirmed, as if it had just arrived. The sender is
   * checked again: they may have been disabled while it waited.
   */
  async receiveConfirmed(confirmation: ConfirmationRow): Promise<InboundResult> {
    const [message] = await db.select().from(messages).where(eq(messages.id, confirmation.messageId));
    if (!message || !confirmation.raw) return { disposition: 'failed', reason: 'The confirmed email is no longer kept.' };
    const auth = await authForUser(confirmation.userId);
    if (!auth) return this.record(message, { disposition: 'quarantined', reason: 'The sender confirmed the email, but is no longer an active user.' });
    const email = await parseEmail(confirmation.raw);
    const authResult = { ...(message.authResult as Record<string, unknown>), disposition: 'accepted', confirmedAt: confirmation.confirmedAt?.toISOString() };
    await db.update(messages).set({ authResult }).where(eq(messages.id, message.id));
    if (email.attachments.length) await db.insert(messageAttachments).values(email.attachments.map((a) => ({ messageId: message.id, ...a })));
    return this.handle(email, message, auth);
  }

  /** Act on an accepted email: a reply about a job, or a new request. */
  private async handle(email: InboundEmail, message: MessageRow, auth: AuthContext): Promise<InboundResult> {
    let result: InboundResult;
    try {
      const job = await this.findJob(email);
      result = job ? await this.jobReply(job, email, message, auth) : await this.newRequest(email, message, auth);
    } catch (err) {
      console.error('Could not handle inbound message ' + email.messageId, err);
      await audit(db, { actor: auth.user, action: 'mail.failed', object: 'message:' + message.id, detail: { error: String(err) } });
      result = { disposition: 'failed', reason: err instanceof Error ? err.message : String(err) };
    }
    return this.record(message, result);
  }

  /** Note on the message what handling it led to, for the Received email page. */
  private async record(message: MessageRow, result: InboundResult): Promise<InboundResult> {
    await db
      .update(messages)
      .set({ outcome: result.disposition, outcomeReason: result.reason ?? null, ...(result.jobId ? { jobId: result.jobId } : {}) })
      .where(eq(messages.id, message.id))
      .catch((err) => console.error('Could not record what happened to message ' + message.id, err));
    return result;
  }

  /**
   * Keep a message. Files are kept only for mail that is accepted: anyone can write to the
   * mailbox, and mail that starts nothing must not fill the database with attachments.
   */
  private async store(email: InboundEmail, authResult: Record<string, unknown>): Promise<MessageRow> {
    const [message] = await db
      .insert(messages)
      .values({
        direction: 'inbound',
        messageId: email.messageId,
        inReplyTo: email.inReplyTo,
        from: email.from.join(', '),
        to: email.to,
        subject: email.subject,
        authorText: email.authorText,
        quotedData: email.quotedData,
        attachments: email.attachments.map((a) => ({ filename: a.filename, contentType: a.contentType, size: a.size })),
        authResult: { ...authResult, headers: email.authenticationResults },
      })
      .returning();
    if (email.attachments.length && authResult.disposition === 'accepted') {
      await db.insert(messageAttachments).values(email.attachments.map((a) => ({ messageId: message!.id, ...a })));
    }
    return message!;
  }

  /**
   * The email is genuinely the sender's, but their mail system did not sign the To or Cc line
   * naming the AI mailbox, or its subject or Message-ID: it may be an email they wrote to
   * someone else, sent on to the AI mailbox, or an old one sent again with those changed. Keep
   * it, start nothing, and ask the sender, at their own address, to confirm it. The link
   * carries a secret that is in no email but that one, so nobody else can confirm it.
   */
  private async askToConfirm(email: InboundEmail, raw: Buffer | string, auth: AuthContext): Promise<InboundResult> {
    const [recent] = await db
      .select({ n: count() })
      .from(emailConfirmations)
      .where(and(eq(emailConfirmations.userId, auth.user.id), gt(emailConfirmations.createdAt, new Date(Date.now() - 3_600_000))));
    if ((recent?.n ?? 0) >= CONFIRM_PER_HOUR) {
      return this.quarantine(email, 'Too many emails from this sender are waiting to be confirmed, so no more requests to confirm were sent this hour.');
    }

    const reason = 'The sender\'s mail system does not sign the To line, the subject or the Message-ID, and the email did not come straight from it, so Nodstep cannot tell the sender wrote it to the AI as it reads. The sender was asked to confirm it.';
    const message = await this.store(email, { disposition: 'awaiting_confirmation', checkedBy: senderCheck(), reason });
    const token = newToken();
    const [confirmation] = await db
      .insert(emailConfirmations)
      .values({
        messageId: message.id,
        userId: auth.user.id,
        tokenHash: hashToken(token),
        raw: typeof raw === 'string' ? Buffer.from(raw) : raw,
        expiresAt: new Date(Date.now() + CONFIRM_HOURS * 3_600_000),
      })
      .returning();
    const words = email.authorText.trim();
    // A reply to an approval or a question can be given in Nodstep instead, where the person is
    // signed in and nothing needs confirming. Say so only for an email Nodstep sent to them.
    const item = itemOfMessageId(email.inReplyTo);
    const [asked] = item
      ? await db.select({ to: messages.to }).from(messages).where(and(eq(messages.messageId, email.inReplyTo!), eq(messages.direction, 'outbound')))
      : [];
    const inNodstep = item && asked?.to.some((a) => a.toLowerCase() === auth.user.email) ? await itemLink(item) : null;
    try {
      await sendPlatformMail({
        to: [auth.user.email],
        subject: 'Please confirm your email to the AI: ' + (email.subject || '(no subject)'),
        inReplyTo: email.messageId,
        text: [
          'Nodstep received this email from you, but has not acted on it yet:',
          '',
          'Subject: ' + (email.subject || '(no subject)'),
          ...(words ? ['', ...(words.length > 300 ? words.slice(0, 299) + '…' : words).split('\n').map((line) => '> ' + line)] : []),
          '',
          'Your email service signs who an email is from, but not everything else Nodstep goes by: who it was sent to, its subject and its Message-ID. So Nodstep cannot be sure you wrote this email to the AI as it reads, and that nobody else passed it on or sent it again.',
          '',
          'If you sent it to the AI, confirm it here:',
          appUrl('/auth/confirm-request#token=' + token),
          '',
          'The link works once and expires in ' + CONFIRM_HOURS / 24 + ' days. Replying to this email does not confirm it. If you did not send this email to the AI, ignore this message: nothing will happen.',
          ...(inNodstep ? ['', 'Next time, you can skip this step: decide or answer in Nodstep with the link in the request email. Nothing needs confirming there:', inNodstep] : []),
        ].join('\n'),
      });
    } catch (err) {
      await db.delete(emailConfirmations).where(eq(emailConfirmations.id, confirmation!.id));
      console.error('Could not send the request to confirm an email', err);
      return this.record(message, { disposition: 'failed', reason: 'The email needed confirming, but the request to confirm it could not be sent: ' + (err instanceof Error ? err.message : String(err)) });
    }
    await audit(db, { actor: auth.user, action: 'mail.confirmation_requested', object: 'message:' + message.id, detail: { subject: email.subject } });
    return this.record(message, { disposition: 'awaiting_confirmation', reason });
  }

  /** Keep the message, start nothing, tell an administrator, and never reply to the sender. */
  private async quarantine(email: InboundEmail, reason: string): Promise<InboundResult> {
    const message = await this.store(email, { disposition: 'quarantined', reason });
    await db.insert(triggers).values({ messageId: message.id, status: 'quarantined', reason });
    await audit(db, {
      actor: null,
      action: 'mail.quarantined',
      object: 'message:' + message.id,
      detail: { from: email.from, subject: email.subject, reason },
    });

    // At most one notice every few minutes, so a flood of forged mail does not become a flood to the admins.
    const since = new Date(Date.now() - QUARANTINE_NOTICE_MINUTES * 60_000);
    const [recent] = await db
      .select({ id: auditLog.id })
      .from(auditLog)
      .where(and(eq(auditLog.action, 'mail.quarantine_notice_sent'), gt(auditLog.at, since)))
      .limit(1);
    if (!recent) {
      const admins = (await systemAdminEmails(db)).map((email) => ({ email }));
      if (admins.length) {
        await audit(db, { actor: null, action: 'mail.quarantine_notice_sent', object: 'message:' + message.id });
        await sendPlatformMail({
          to: admins.map((a) => a.email),
          subject: 'An email to the AI mailbox was quarantined',
          text: [
            'An email to the AI mailbox was not accepted as a request, so it started nothing and the sender was not answered.',
            '',
            'From: ' + (email.from.join(', ') || '(none)'),
            'Subject: ' + email.subject,
            'Reason: ' + reason,
            '',
            'Review quarantined mail: ' + appUrl('/received-email?show=quarantined'),
          ].join('\n'),
        }).catch((err) => console.error('Could not send the quarantine notice', err));
      }
    }
    return this.record(message, { disposition: 'quarantined', reason });
  }

  /** The job a message belongs to: by the message it replies to, else by the job number in the subject. */
  private async findJob(email: InboundEmail): Promise<JobRow | null> {
    const ids = [email.inReplyTo, ...email.references].filter((id): id is string => Boolean(id));
    if (ids.length) {
      const [earlier] = await db
        .select({ jobId: messages.jobId })
        .from(messages)
        .where(and(inArray(messages.messageId, ids), sql`${messages.jobId} is not null`))
        .orderBy(desc(messages.createdAt))
        .limit(1);
      if (earlier?.jobId) return (await db.select().from(jobs).where(eq(jobs.id, earlier.jobId)))[0] ?? null;
    }
    const number = email.subject.match(/\[JOB-(\d+)\]/i)?.[1];
    if (number) return (await db.select().from(jobs).where(eq(jobs.number, Number(number))))[0] ?? null;
    return null;
  }

  /* ---------- A reply about an existing job ---------- */

  /**
   * The approval or question this email replies to: only an email the platform sent to this
   * person, and only under its own subject, which names the job. The Message-ID of that email
   * travels with everything the person sends on from its thread, so someone who has seen it
   * could write to them about something else under that Message-ID, with the AI's address to
   * reply to. The reply to such an email carries their subject, not the job's.
   */
  private async answeredItem(email: InboundEmail, auth: AuthContext, job: JobRow): Promise<string | null> {
    const item = itemOfMessageId(email.inReplyTo);
    if (!item) return null;
    if (!email.subject.toLowerCase().includes('[job-' + job.number + ']')) return null;
    const [sent] = await db
      .select({ to: messages.to })
      .from(messages)
      .where(and(eq(messages.messageId, email.inReplyTo!), eq(messages.direction, 'outbound')));
    return sent?.to.some((a) => a.toLowerCase() === auth.user.email) ? item : null;
  }

  /** Whether a job concerns this person: they asked for it, Nodstep has written to them about it, or they are a system admin. */
  private async concerns(job: JobRow, auth: AuthContext): Promise<boolean> {
    if (job.requesterUserId === auth.user.id || auth.permissions.system.admin) return true;
    const [sent] = await db
      .select({ id: messages.id })
      .from(messages)
      .where(and(eq(messages.jobId, job.id), eq(messages.direction, 'outbound'), sql`${messages.to} @> ${JSON.stringify([auth.user.email])}::jsonb`))
      .limit(1);
    return Boolean(sent);
  }

  private async jobReply(job: JobRow, email: InboundEmail, message: MessageRow, auth: AuthContext): Promise<InboundResult> {
    await db.update(messages).set({ jobId: job.id }).where(eq(messages.id, message.id));
    // With an item, a reply to this email answers that item, as a reply to the request does.
    const reply = (subject: string, lines: string[], item?: string) =>
      sendPlatformMail({ to: [auth.user.email], subject, text: lines.join('\n'), job, inReplyTo: email.messageId, ...(item ? { item } : {}) });
    const { pendingApprovals, openEscalations } = await openItems([job.id]);
    const [version] = await db.select().from(workflowVersions).where(eq(workflowVersions.id, job.workflowVersionId));

    // A decision by email counts only as a reply to the email that asked for it. Matching by the
    // job alone would let anyone who can get a "Yes" out of the approver, for example by writing
    // to them with the job number and the AI's address to reply to, decide in their name.
    const answered = await this.answeredItem(email, auth, job);
    const mine = [
      ...pendingApprovals
        .filter(({ approval, step }) => mayDecide(auth, approval, step.input as ApprovalStepInput, version!.workflowId, job.requesterUserId))
        .map(({ approval, step }) => ({ id: approval.id, title: (step.input as ApprovalStepInput).title })),
      ...openEscalations
        .filter(({ escalation }) => isActor(auth, { userId: escalation.assignedTo, roleId: escalation.assignedRoleId }))
        .map(({ escalation }) => ({ id: escalation.id, title: escalation.question })),
    ];
    // A job number is easy to guess. Only someone the job concerns may add to it: the person who
    // asked for it, someone it waits for or Nodstep has written to about it, or a system admin.
    if (!mine.length && !(await this.concerns(job, auth))) {
      await db.update(messages).set({ jobId: null }).where(eq(messages.id, message.id));
      await sendPlatformMail({
        to: [auth.user.email],
        subject: 'Your email was not added to the job',
        text: 'Your email names a job that you did not ask for and that has not been sent to you, so it was not added to it and nothing has changed. To ask for something new, write to the AI without the job number in the subject.',
        inReplyTo: email.messageId,
      });
      return { disposition: 'not_a_job', reason: 'The email names a job that does not concern its sender, so it was not added to it.' };
    }
    if (mine.length && !mine.some((item) => item.id === answered)) {
      const lines = [
        answered
          ? 'What your reply answers is no longer waiting for you, so nothing has changed.'
          : 'Your reply does not answer an email that asked you to decide, so nothing has changed. To decide by email, reply to that email itself, and leave its subject as it is.',
        '',
        mine.length > 1 ? 'Or decide each one here:' : 'Or decide here:',
      ];
      for (const item of mine) lines.push('', item.title, await itemLink(item.id));
      await reply('Please reply to the request, or use its link', lines);
      return { disposition: 'approval_unclear', jobId: job.id, reason: 'The reply does not answer the request email' };
    }

    // 1. An approval or a request for input that this person may decide.
    const pending = pendingApprovals.find(
      ({ approval, step }) =>
        approval.id === answered && mayDecide(auth, approval, step.input as ApprovalStepInput, version!.workflowId, job.requesterUserId),
    );
    if (pending) {
      const input = pending.step.input as ApprovalStepInput;
      const link = await itemLink(pending.approval.id);
      if (input.uiOnly) {
        await reply('Please decide this in Nodstep', ['This decision can only be made in Nodstep, not by email. Open it here:', link]);
        return { disposition: 'approval_unclear', jobId: job.id, reason: 'This decision can only be made in Nodstep, not by email.' };
      }
      const parsed = await parseApprovalReply(this.deps.model, email.authorText, input);
      if (parsed.decision === 'unclear') {
        await reply('Your reply could not be read', [
          'The AI could not tell what you decided from your reply, so nothing has changed.',
          '',
          'Please use this link instead:',
          link,
        ]);
        return { disposition: 'approval_unclear', jobId: job.id };
      }
      try {
        await decideApproval(auth, pending.approval.id, parsed, 'email');
      } catch (err) {
        if (!(err instanceof HttpError)) throw err;
        if (err instanceof IncompleteAnswers && err.missing.length) {
          // Part of the answer was kept: ask for the rest, as the request did.
          await reply('More information needed: ' + input.title, [
            ...(err.kept.length ? ['Thank you. Your answers for ' + listedWords(err.kept) + ' have been kept.', ''] : []),
            'Still needed: ' + err.missing.join(', ') + '.',
            '',
            'To answer, reply to this email with ' + (err.kept.length ? 'just these' : 'them') + '. Or open it here:',
            link,
          ], pending.approval.id);
          return { disposition: 'approval_unclear', jobId: job.id, reason: err.message };
        }
        await reply('Your reply could not be applied', [err.message, '', 'Please use this link instead:', link]);
        return { disposition: 'approval_unclear', jobId: job.id, reason: err.message };
      }
      return { disposition: 'approval_decided', jobId: job.id };
    }

    // 2. A question from the AI that this person may answer. Their own words are the answer.
    const question = openEscalations.find(
      ({ escalation }) => escalation.id === answered && isActor(auth, { userId: escalation.assignedTo, roleId: escalation.assignedRoleId }),
    );
    if (question && email.authorText) {
      await answerEscalation(auth, question.escalation.id, email.authorText);
      return { disposition: 'escalation_answered', jobId: job.id };
    }

    // 3. The requester's reply to a job that is waiting for one.
    if (job.requesterUserId === auth.user.id) {
      const delivered = await deliverEvent(job.id, 'reply', {
        messageId: message.id,
        text: email.authorText,
        attachments: email.attachments.map((a) => ({ filename: a.filename, contentType: a.contentType, size: a.size })),
      });
      if (delivered) return { disposition: 'event_delivered', jobId: job.id };
      await reply('Your reply was recorded', [
        'Your reply was added to the job, but the job is not waiting for anything from you right now.',
        '',
        'See the job: ' + appUrl('/jobs/' + job.id),
      ]);
    }
    return { disposition: 'recorded', jobId: job.id };
  }

  /* ---------- A new request ---------- */

  private async newRequest(email: InboundEmail, message: MessageRow, auth: AuthContext): Promise<InboundResult> {
    const ids = [email.inReplyTo, ...email.references].filter((id): id is string => Boolean(id));

    // An answer to a clarifying question continues the earlier request.
    const [asked] = ids.length
      ? await db
          .select({ trigger: triggers, original: messages })
          .from(triggers)
          .innerJoin(messages, eq(messages.id, triggers.messageId))
          .where(
            and(
              inArray(triggers.clarificationMessageId, ids),
              eq(triggers.status, 'clarifying'),
              eq(triggers.senderUserId, auth.user.id),
            ),
          )
      : [];

    let trigger: TriggerRow;
    let subject = email.subject;
    let text = email.authorText;
    let quoted = email.quotedData;
    let attachments = email.attachments.map((a) => ({ filename: a.filename, contentType: a.contentType, size: a.size }));
    let source = message;
    if (asked) {
      trigger = asked.trigger;
      source = asked.original;
      subject = asked.original.subject;
      text = asked.original.authorText + '\n\nIn answer to "' + ((asked.trigger.allocatorDecision as { question?: string } | null)?.question ?? '') + '":\n' + email.authorText;
      quoted = asked.original.quotedData;
      attachments = asked.original.attachments as typeof attachments;
    } else {
      [trigger] = (await db.insert(triggers).values({ messageId: message.id, senderUserId: auth.user.id }).returning()) as [TriggerRow];
    }

    const reply = (replySubject: string, lines: string[], job?: JobRow) =>
      sendPlatformMail({ to: [auth.user.email], subject: replySubject, text: lines.join('\n'), job, inReplyTo: email.messageId });

    const result = await handleRequest(this.deps.model, auth, trigger, { source: 'email', subject, text, quoted, attachments, messageId: source.id });

    switch (result.outcome) {
      case 'failed':
        await reply(
          'Your request could not be read',
          result.reason === NO_AI_MODEL
            ? ['No AI model is connected to Nodstep yet, so the AI cannot read requests and nothing was started. Please ask a system admin to connect an AI model under Settings, then send your request again.']
            : ['A technical problem stopped the AI from reading your request, so nothing was started. Please send it again in a little while.'],
        );
        return { disposition: 'failed', reason: result.reason };

      case 'job_started': {
        const { job, workflow, allocation } = result;
        await db.update(messages).set({ jobId: job.id }).where(inArray(messages.id, [message.id, source.id]));
        // A notification each person may turn off, or have in the chat app instead.
        await deliverStarted(auth.user, { via: 'email' }, {
          byEmail: async () => {
            const started = startedEmail(job, workflow.name, allocation.interpretation);
            await reply(started.subject, started.lines, job);
          },
          inChat: async (chat, where) => {
            await chat.channel.send(where, { lines: ['About your email "' + (subject || '(no subject)') + '":', ...outcomeLines(result, auth.permissions.workflows.start === '*')] });
          },
        });
        return { disposition: 'job_started', jobId: job.id };
      }

      case 'question': {
        // The answer is matched to this request by the question's Message-ID.
        const clarificationMessageId = await reply('A quick question about your request', [result.question, '', 'Reply to this email and the AI will carry on.']);
        await db.update(triggers).set({ clarificationMessageId }).where(eq(triggers.id, trigger.id));
        return { disposition: 'clarifying' };
      }

      case 'no_workflow': {
        const reading = readingSentence('The AI', result.allocation.interpretation);
        const said = (what: string) => [what, reading].filter(Boolean).join(' ');
        // Someone limited to some workflows may be asking for one they may not start: say so, without naming it.
        const anyWorkflow = auth.permissions.workflows.start === '*';
        await reply(
          anyWorkflow ? 'No workflow for this yet' : 'Nothing was started',
          anyWorkflow
            ? [said('There is no workflow for this yet, so nothing was started.'), '', 'A business manager can add one.']
            : [said('None of the workflows you may start handles this, so nothing was started.'), '', 'If you should be able to, ask a system admin.'],
        );
        return { disposition: 'no_workflow' };
      }

      // Not a job: nothing to do and nothing to say.
      case 'not_a_job':
        return { disposition: 'not_a_job' };
    }
  }
}
