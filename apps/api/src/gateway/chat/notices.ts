/**
 * What Nodstep starts saying in the company's chat app itself: that a job
 * waits for someone (an approval, a question from the AI), how a job ended,
 * what a workflow step wrote, and that a proposal waits.
 *
 * Each goes to one person, in their direct conversation with the bot (for
 * the requester of a job asked for in chat, in the request's thread). An
 * approval that can be decided with a plain yes or no has buttons; anything
 * that needs values typed or changed is decided in Nodstep itself.
 */
import { lineText, type ChatTarget } from '@nodstep/channel-sdk';
import type { InstalledChannel } from '../../channels/registry';
import { db } from '../../db/client';
import { messages } from '../../db/schema';
import type { Notice, Person } from '../../engine/actors';
import type { JobSummary } from '../../engine/summary';
import type { JobRow } from '../../engine/types';
import { itemLink } from '../outbound';
import type { RuleProposal } from '../proposal-mail';
import { chatMessageId } from './ids';
import { messageContent, noticeContent, ruleProposalContent, summaryContent } from './words';

/**
 * Tell one person that a job waits for them. The message is kept with the
 * item it asks about, so an answer in its thread is matched to it.
 *
 * For the requester of a job asked for in chat, `where` is the request's
 * thread: the notice goes there only, so the whole job stays in one thread.
 * A reply typed in that thread reaches the job (see the chat inbound
 * gateway). Everyone else gets it in their own conversation with the bot.
 */
export async function chatNotice(chat: InstalledChannel, job: JobRow, person: Person, where: ChatTarget, notice: Notice): Promise<void> {
  const link = notice.kind === 'question' ? '' : await itemLink(notice.item);
  const content = noticeContent(job, notice, link, 'thread' in where && Boolean(where.thread));
  const sent = await chat.channel.send(where, content);
  await db.insert(messages).values({
    direction: 'outbound',
    channel: chat.id,
    messageId: chatMessageId(chat.id, sent.conversation, sent.message),
    from: 'Nodstep',
    to: [person.email],
    authorText: content.lines.map(lineText).join('\n'),
    jobId: job.id,
    itemId: notice.item,
  });
}

/** Tell the requester how their job ended, where the delivery rule says. */
export async function chatSummary(chat: InstalledChannel, summary: JobSummary, where: ChatTarget): Promise<void> {
  await chat.channel.send(where, summaryContent(summary));
}

/**
 * Say something a workflow step wrote to one person, with files. Should the
 * chat app refuse the files, nothing has been posted, and the person is
 * emailed instead. The message is kept with the job, so a reply in its
 * thread comes back to it.
 */
export async function chatMessage(
  chat: InstalledChannel,
  job: { id: string; number: number },
  person: Person,
  where: ChatTarget,
  message: { subject: string; text: string; files: { filename: string; contentType: string; content: Buffer }[] },
): Promise<void> {
  const sent = await chat.channel.send(where, messageContent(job, message));
  await db.insert(messages).values({
    direction: 'outbound',
    channel: chat.id,
    messageId: chatMessageId(chat.id, sent.conversation, sent.message),
    from: 'Nodstep',
    to: [person.email],
    authorText: message.text,
    jobId: job.id,
  });
}

export async function chatRuleProposal(chat: InstalledChannel, where: ChatTarget, proposal: RuleProposal): Promise<void> {
  await chat.channel.send(where, ruleProposalContent(proposal));
}
