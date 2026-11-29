/**
 * Files attached to a request in the web UI. They are stored with the
 * request and reach the job exactly as an email's attachments do: AI steps
 * read them, actions can attach them to an email, and they are data, never
 * instructions.
 */
import { eq } from 'drizzle-orm';
import { MAX_REQUEST_FILE_BYTES, type RequestFile } from '@nodstep/shared';
import { db, type DbOrTx } from '../db/client';
import { requestFiles } from '../db/schema';
import { HttpError } from '../errors';

export interface UploadedFile {
  filename: string;
  contentType: string;
  content: Buffer;
}

/** Route options with room for the files of one request, sent as base64, which is a third larger than the files. */
export const WITH_FILES = { bodyLimit: 22 * 1024 * 1024 };

/** Types a browser may leave empty, by file name. */
const BY_EXTENSION: Record<string, string> = {
  pdf: 'application/pdf',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  heic: 'image/heic',
  csv: 'text/csv',
  txt: 'text/plain',
  json: 'application/json',
  xml: 'application/xml',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  doc: 'application/msword',
};

/** A file name without any folder, control characters or path tricks. */
const safeName = (name: string): string =>
  name
    .split(/[\\/]/)
    .pop()!
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 200) || 'file';

/** The files of a request, decoded and checked against the limits. */
export function decodeFiles(files: RequestFile[]): UploadedFile[] {
  const decoded = files.map((f) => {
    const filename = safeName(f.filename);
    const guessed = BY_EXTENSION[filename.split('.').pop()?.toLowerCase() ?? ''];
    const contentType = f.contentType.trim().toLowerCase() || guessed || 'application/octet-stream';
    return { filename, contentType, content: Buffer.from(f.data, 'base64') };
  });
  const total = decoded.reduce((n, f) => n + f.content.length, 0);
  if (total > MAX_REQUEST_FILE_BYTES) {
    throw new HttpError(400, 'The files add up to ' + (total / 1024 / 1024).toFixed(1) + ' MB. Attach at most ' + MAX_REQUEST_FILE_BYTES / 1024 / 1024 + ' MB to one request.');
  }
  if (decoded.some((f) => f.content.length === 0)) throw new HttpError(400, 'One of the files is empty. Choose it again.');
  return decoded;
}

/** What a workflow and the allocator are told about the files: names and types, not contents. */
export const fileList = (files: { filename: string; contentType: string; size?: number; content?: Buffer }[]) =>
  files.map((f) => ({ filename: f.filename, contentType: f.contentType, size: f.size ?? f.content?.length ?? 0 }));

/** Store a request's files as the job's own. Returns their ids. */
export async function storeFiles(dbOrTx: DbOrTx, userId: string, files: UploadedFile[], jobId: string): Promise<string[]> {
  if (files.length === 0) return [];
  const rows = await dbOrTx
    .insert(requestFiles)
    // One millisecond apart, so they keep the order they were attached in.
    .values(
      files.map((f, i) => ({
        uploadedBy: userId,
        jobId,
        filename: f.filename,
        contentType: f.contentType,
        size: f.content.length,
        content: f.content,
        createdAt: new Date(Date.now() + i),
      })),
    )
    .returning({ id: requestFiles.id });
  return rows.map((r) => r.id);
}

/** A job's web-uploaded files, contents included, in the order they were attached. */
export async function filesOfJob(jobId: string) {
  return db.select().from(requestFiles).where(eq(requestFiles.jobId, jobId)).orderBy(requestFiles.createdAt);
}
