import { and, asc, desc, eq, or, sql } from 'drizzle-orm';
import mammoth from 'mammoth';
import readXlsxFile from 'read-excel-file/node';
import { db } from '../db/client';
import { jobs, messageAttachments, messages, stepRuns } from '../db/schema';
import { StepError, type JobContext } from '../engine/types';
import { filesOfJob } from '../services/request-files';
import { zipProblem } from './zip-check';

/** A file a job can read: an email's attachment, or a file attached to a request in the web UI. */
type Attachment = Omit<typeof messageAttachments.$inferSelect, 'messageId'>;

/** The most text one action call puts into job context. */
const MAX_TEXT = 200_000;
const TEXT_TYPES = /^(text\/|application\/(json|xml|csv))/;
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
/** The image formats the AI model reads. Others, such as HEIC photos from an iPhone, must be sent as JPEG or PNG. */
const MODEL_IMAGES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
/** PDFs and pictures given to one AI step together, before base64. Well inside what one request to the model may carry. */
const MAX_MODEL_FILE_BYTES = 20 * 1024 * 1024;

type File = Pick<Attachment, 'filename' | 'contentType' | 'content'>;
const isDocx = (f: File) => f.contentType === DOCX || /\.docx$/i.test(f.filename);
const isOldWord = (f: File) => f.contentType === 'application/msword' || /\.doc$/i.test(f.filename);
const isSpreadsheet = (f: File) => f.contentType === XLSX || /\.xlsx$/i.test(f.filename) || /csv/.test(f.contentType) || /\.csv$/i.test(f.filename);
const OLD_WORD = ' is an old Word document (.doc), which cannot be read. Ask for it as .docx or PDF.';

/**
 * Whether a message is one a job may read: one that belongs to the job, or
 * the one that started it. An email to a shared mailbox that starts several
 * jobs belongs to the first, yet each of them was started by it. Which
 * message started a job is written when the job starts, and nothing changes
 * it after.
 */
export function messageOfJob(jobId: string) {
  return or(eq(messages.jobId, jobId), eq(messages.id, sql`(select (${jobs.context}->'trigger'->>'messageId')::uuid from ${jobs} where ${jobs.id} = ${jobId})`));
}

/**
 * Attachments of a message that belongs to the job. Default: what came with
 * the request, the email that started it or the files attached in the web UI.
 */
export async function jobAttachments(jobId: string, messageId?: string): Promise<Attachment[]> {
  const [job] = await db.select().from(jobs).where(eq(jobs.id, jobId));
  const id = messageId ?? ((job?.context as JobContext | undefined)?.trigger as { messageId?: string } | null)?.messageId;
  if (!id) return filesOfJob(jobId);
  const [message] = await db.select({ id: messages.id }).from(messages).where(and(eq(messages.id, id), messageOfJob(jobId)));
  // A job may only read mail that is its own.
  if (!message) throw new StepError('That message does not belong to this job.');
  return db.select().from(messageAttachments).where(eq(messageAttachments.messageId, id)).orderBy(asc(messageAttachments.createdAt));
}

/**
 * The files that came with the requester's reply to a wait step of this job,
 * or null when that step got no reply. The reply is found through the wait
 * step that received it, never by a message id a step hands over: only the
 * requester's own reply is delivered to a wait step, so nobody else's mail in
 * the job's thread can be reached this way. A reply in Slack, and the reply
 * of a test run, have no files.
 */
export async function replyAttachments(jobId: string, waitNodeId: string): Promise<Attachment[] | null> {
  const runs = await db
    .select({ output: stepRuns.output })
    .from(stepRuns)
    .where(and(eq(stepRuns.jobId, jobId), eq(stepRuns.nodeId, waitNodeId), eq(stepRuns.status, 'completed')))
    .orderBy(desc(stepRuns.attempt));
  const reply = runs.map((r) => r.output as { event?: unknown; payload?: { messageId?: unknown } | null } | null).find((o) => o?.event === 'reply');
  if (!reply) return null;
  const messageId = reply.payload?.messageId;
  return typeof messageId === 'string' ? jobAttachments(jobId, messageId) : [];
}

/** The same, for a step that names the reply itself: without a reply it stops. */
export async function replyAttachmentsOf(jobId: string, waitNodeId: unknown): Promise<Attachment[]> {
  const id = typeof waitNodeId === 'string' ? waitNodeId.trim() : '';
  const files = id ? await replyAttachments(jobId, id) : null;
  if (!files) throw new StepError('"reply" names the wait step whose reply the files came with, by its id. No step "' + (id || String(waitNodeId)) + '" of this job has had a reply.');
  return files;
}

async function pick(jobId: string, params: Record<string, unknown>): Promise<Attachment> {
  const all = params.reply ? await replyAttachmentsOf(jobId, params.reply) : await jobAttachments(jobId, params.message ? String(params.message) : undefined);
  const wanted = params.filename
    ? all.find((a) => a.filename.toLowerCase() === String(params.filename).toLowerCase())
    : all[Number(params.index ?? 0)];
  if (!wanted) {
    throw new StepError(
      all.length ? 'No such attachment. Available: ' + all.map((a) => a.filename).join(', ') + '.' : 'This job has no attachments.',
    );
  }
  return wanted;
}

const clip = (text: string) => (text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) + '\n[cut off: the file is longer]' : text);

/** The text of a Word document (.docx): headings, lists and tables as plain text, without formatting or pictures. */
async function wordText(file: File): Promise<string> {
  const problem = zipProblem(Buffer.from(file.content));
  if (problem) throw new StepError(file.filename + ' was not read, because ' + problem + '. Ask for it again, or as PDF.');
  try {
    return (await mammoth.extractRawText({ buffer: Buffer.from(file.content) })).value.trim();
  } catch {
    throw new StepError(file.filename + ' could not be read as a Word document. It may be damaged; ask for it again, or as PDF.');
  }
}

/** The text of a text-like attachment or a Word document. */
export async function readAttachment(jobId: string, params: Record<string, unknown>) {
  const file = await pick(jobId, params);
  if (isDocx(file)) return { filename: file.filename, contentType: file.contentType, text: clip(await wordText(file)) };
  if (isOldWord(file)) throw new StepError(file.filename + OLD_WORD);
  if (!TEXT_TYPES.test(file.contentType)) {
    throw new StepError(
      file.filename +
        ' is not a text file (' +
        file.contentType +
        '). Use spreadsheet_to_text for spreadsheets, or give PDFs and images to an AI node with includeAttachments.',
    );
  }
  return { filename: file.filename, contentType: file.contentType, text: clip(file.content.toString('utf8')) };
}

const csvCell = (value: unknown): string => {
  const text = value === null || value === undefined ? '' : value instanceof Date ? value.toISOString().slice(0, 10) : String(value);
  return /[",\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
};

/** A spreadsheet as CSV text, one block per sheet, so an AI node can read it. */
export async function spreadsheetToText(jobId: string, params: Record<string, unknown>) {
  return sheetsOf(await pick(jobId, params));
}

async function sheetsOf(file: File) {
  const isCsv = /csv/.test(file.contentType) || /\.csv$/i.test(file.filename);
  if (isCsv) return { filename: file.filename, sheets: [{ name: file.filename, csv: clip(file.content.toString('utf8')) }] };
  if (file.contentType !== XLSX && !/\.xlsx$/i.test(file.filename)) {
    throw new StepError(file.filename + ' is not a spreadsheet this action can read. It reads .xlsx and .csv files.');
  }
  const problem = zipProblem(Buffer.from(file.content));
  if (problem) throw new StepError(file.filename + ' was not read, because ' + problem + '. Ask for it again, or as .csv.');
  const sheets = (await readXlsxFile(file.content)).map(({ sheet, data }) => ({
    name: sheet,
    csv: clip(data.map((row) => row.map(csvCell).join(',')).join('\n')),
  }));
  return { filename: file.filename, sheets };
}

/**
 * How an AI step that includes attachments gets each one: PDFs and photos as
 * files the model reads itself, Word documents, spreadsheets and text as
 * text, and anything else named as not read, so the AI can say so instead
 * of carrying on as if it had seen it.
 */
export async function attachmentsForAi(files: Attachment[]): Promise<{
  files: { filename: string; mediaType: string; data: Buffer }[];
  texts: { id?: string; filename: string; text: string }[];
  unread: { filename: string; reason: string }[];
}> {
  const out = { files: [] as { filename: string; mediaType: string; data: Buffer }[], texts: [] as { id?: string; filename: string; text: string }[], unread: [] as { filename: string; reason: string }[] };
  let sent = 0;
  for (const file of files) {
    try {
      if (file.contentType === 'application/pdf' || MODEL_IMAGES.includes(file.contentType)) {
        // One request to the model has a size limit: files past it are named as not read, not sent to fail.
        if (sent + file.content.length > MAX_MODEL_FILE_BYTES) {
          out.unread.push({ filename: file.filename, reason: 'the files given to this step together are too large for the AI to read at once (' + MAX_MODEL_FILE_BYTES / 1024 / 1024 + ' MB)' });
          continue;
        }
        sent += file.content.length;
        out.files.push({ filename: file.filename, mediaType: file.contentType, data: file.content });
      } else if (isDocx(file)) {
        out.texts.push({ id: file.id, filename: file.filename, text: clip(await wordText(file)) });
      } else if (isSpreadsheet(file)) {
        const { sheets } = await sheetsOf(file);
        out.texts.push({ id: file.id, filename: file.filename, text: sheets.map((s) => 'Sheet ' + s.name + ':\n' + s.csv).join('\n\n') });
      } else if (TEXT_TYPES.test(file.contentType)) {
        out.texts.push({ id: file.id, filename: file.filename, text: clip(file.content.toString('utf8')) });
      } else if (isOldWord(file)) {
        out.unread.push({ filename: file.filename, reason: 'an old Word document (.doc); it can be read as .docx or PDF' });
      } else if (file.contentType.startsWith('image/')) {
        out.unread.push({ filename: file.filename, reason: 'a picture format (' + file.contentType + ') that cannot be read; it can be read as JPEG or PNG' });
      } else {
        out.unread.push({ filename: file.filename, reason: 'a file type (' + file.contentType + ') that cannot be read; PDF, Word (.docx), spreadsheets, text and photos can' });
      }
    } catch (err) {
      out.unread.push({ filename: file.filename, reason: err instanceof Error ? err.message : 'it could not be read' });
    }
  }
  return out;
}
