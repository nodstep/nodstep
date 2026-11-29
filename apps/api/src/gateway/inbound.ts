/**
 * The inbound half of the email gateway.
 *
 * Every message goes through the same steps: skip duplicates and machine
 * mail, verify the sender, split the author's words from quoted content,
 * then route it: to the job it replies to, or to the allocator as a new
 * request. Only verified internal senders can instruct the AI.
 */
import { and, desc, eq, gt, inArray, sql } from 'drizzle-orm';
import { audit } from '../audit';
import { authForUser, type AuthContext } from '../auth/session';
import { db } from '../db/client';
import { systemAdminEmails } from '../services/users';
import { auditLog, jobs, messageAttachments, messages, triggers, workflowVersions } from '../db/schema';
import type { ApprovalStepInput } from '../engine/runners/approval';
import type { JobRow } from '../engine/types';
import { HttpError } from '../errors';
import { NO_AI_MODEL, type ModelAdapter } from '../model';
import { answerEscalation, decideApproval, deliverEvent, IncompleteAnswers, isActor, listedWords, mayDecide, openItems } from '../services/jobs';
import { handleRequest } from '../services/requests';
import { appUrl, itemLink, itemOfMessageId, ownAddress, sendPlatformMail } from './outbound';
import { parseEmail, type InboundEmail } from './parse';
import { parseApprovalReply } from './replies';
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
  | 'recorded';

export interface InboundResult {
  disposition: Disposition;
  jobId?: string;
  reason?: string;
}

type MessageRow = typeof messages.$inferSelect;
type TriggerRow = typeof triggers.$inferSelect;

const QUARANTINE_NOTICE_MINUTES = 10;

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
    const message = await this.store(email, { disposition: 'accepted', dmarc: 'pass', checkedBy: senderCheck() });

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

  /** The approval or question this email replies to: only an email the platform sent to this person. */
  private async answeredItem(email: InboundEmail, auth: AuthContext): Promise<string | null> {
    const item = itemOfMessageId(email.inReplyTo);
    if (!item) return null;
    const [sent] = await db
      .select({ to: messages.to })
      .from(messages)
      .where(and(eq(messages.messageId, email.inReplyTo!), eq(messages.direction, 'outbound')));
    return sent?.to.some((a) => a.toLowerCase() === auth.user.email) ? item : null;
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
    const answered = await this.answeredItem(email, auth);
    const mine = [
      ...pendingApprovals
        .filter(({ approval, step }) => mayDecide(auth, approval, step.input as ApprovalStepInput, version!.workflowId, job.requesterUserId))
        .map(({ approval, step }) => ({ id: approval.id, title: (step.input as ApprovalStepInput).title })),
      ...openEscalations
        .filter(({ escalation }) => isActor(auth, { userId: escalation.assignedTo, roleId: escalation.assignedRoleId }))
        .map(({ escalation }) => ({ id: escalation.id, title: escalation.question })),
    ];
    if (mine.length && !mine.some((item) => item.id === answered)) {
      const lines = [
        answered
          ? 'What your reply answers is no longer waiting for you, so nothing has changed.'
          : 'Your reply does not answer an email that asked you to decide, so nothing has changed. To decide by email, reply to that email itself.',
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
        await reply(
          'Started: ' + workflow.name,
          [
            'The AI read this as ' + (allocation.interpretation || 'a request for the ' + workflow.name + ' workflow') + ' and started the ' + workflow.name + ' workflow.',
            '',
            'Your job number is JOB-' + job.number + '. If the AI read it wrongly, open the job, cancel it, and send your request again with a little more detail.',
            'Follow it here: ' + appUrl('/jobs/' + job.id),
          ],
          job,
        );
        return { disposition: 'job_started', jobId: job.id };
      }

      case 'question': {
        // The answer is matched to this request by the question's Message-ID.
        const clarificationMessageId = await reply('A quick question about your request', [result.question, '', 'Reply to this email and the AI will carry on.']);
        await db.update(triggers).set({ clarificationMessageId }).where(eq(triggers.id, trigger.id));
        return { disposition: 'clarifying' };
      }

      case 'no_workflow': {
        const understood = 'The AI understood your request' + (result.allocation.interpretation ? ' as ' + result.allocation.interpretation : '');
        // Someone limited to some workflows may be asking for one they may not start: say so, without naming it.
        const anyWorkflow = auth.permissions.workflows.start === '*';
        await reply(
          anyWorkflow ? 'No workflow for this yet' : 'Nothing was started',
          anyWorkflow
            ? [understood + ', but there is no workflow for it yet, so nothing was started.', '', 'A business manager can add one.']
            : [understood + ', but none of the workflows you may start handles it, so nothing was started.', '', 'If you should be able to, ask a system admin.'],
        );
        return { disposition: 'no_workflow' };
      }

      // Not a job: nothing to do and nothing to say.
      case 'not_a_job':
        return { disposition: 'not_a_job' };
    }
  }
}
