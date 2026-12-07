/**
 * Files a job gets from other systems while it runs, such as a label PDF an
 * ERP action returns. Every file is checked before
 * it is kept: its contents must be one of a short list of document types, and
 * its name must end in the extension of that type, so a mail program opens it
 * as what it really is. A file belongs to one job: workflows and AI steps see
 * its id, name, type and size, never its contents.
 */
import { createHash } from 'node:crypto';
import { and, asc, eq, inArray, isNull, lt, sql } from 'drizzle-orm';
import type { JobFileHandle } from '@nodstep/shared';
import { jobAttachments, replyAttachmentsOf } from '../actions/attachments';
import { zipProblem } from '../actions/zip-check';
import { audit } from '../audit';
import { config } from '../config';
import { db } from '../db/client';
import { connectors, jobFiles } from '../db/schema';
import { StepError } from '../engine/types';

/** A file as another system handed it over: what it claims to be, and its bytes. */
export interface RawFile {
  filename: string;
  /** The type the system gave. Checked against the contents, never trusted alone. */
  contentType: string;
  content: Buffer;
  /** Why the system's file was refused before it was read in full, such as being too large. */
  refused?: string;
}

const MB = 1024 * 1024;
/** The setting on the Connectors page, as it is labelled there. */
export const MAY_LEAVE_LABEL = 'Files from this system may go to other systems and to people outside the company';
/** The setting on the Connectors page for files that came with a request, as it is labelled there. */
export const REQUEST_FILES_LABEL = 'Files that came with a request may be sent to this system';
const PDF = 'application/pdf';
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';

/** The types a job may keep, each with the extensions its name may end in. The first is added when the name has none of them. */
const TYPES: Record<string, string[]> = {
  [PDF]: ['pdf'],
  'image/png': ['png'],
  'image/jpeg': ['jpg', 'jpeg'],
  'image/gif': ['gif'],
  'image/webp': ['webp'],
  [DOCX]: ['docx'],
  [XLSX]: ['xlsx'],
  [PPTX]: ['pptx'],
  'text/plain': ['txt', 'text', 'log'],
  'text/csv': ['csv'],
  'application/json': ['json'],
  'application/xml': ['xml'],
  'text/calendar': ['ics'],
};
const OFFICE = [DOCX, XLSX, PPTX];
const TEXT = ['text/plain', 'text/csv', 'application/json', 'application/xml', 'text/calendar'];
/** Types that say nothing about the file: the contents decide. */
const UNSAID = ['', 'application/octet-stream', 'binary/octet-stream', 'application/binary'];
/** Other names systems use for an allowed type. */
const ALIASES: Record<string, string> = { 'image/jpg': 'image/jpeg', 'image/pjpeg': 'image/jpeg', 'text/xml': 'application/xml', 'application/csv': 'text/csv' };

const extensionOf = (filename: string): string => (/\.([a-z0-9]{1,8})$/i.exec(filename)?.[1] ?? '').toLowerCase();
const typeOfExtension = (ext: string): string | undefined => Object.keys(TYPES).find((t) => TYPES[t]!.includes(ext));
const plainType = (contentType: string): string => {
  const bare = contentType.split(';')[0]!.trim().toLowerCase();
  return ALIASES[bare] ?? bare;
};

/** The type the bytes themselves show, for formats that start with a fixed signature. */
function signatureType(content: Buffer): string | 'zip' | 'old-office' | null {
  const starts = (...bytes: number[]) => bytes.every((b, i) => content[i] === b);
  // A PDF may have a few bytes before its header; readers allow up to 1024.
  if (content.subarray(0, 1024).includes('%PDF-')) return PDF;
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (starts(0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (content.subarray(0, 6).toString('latin1') === 'GIF87a' || content.subarray(0, 6).toString('latin1') === 'GIF89a') return 'image/gif';
  if (content.subarray(0, 4).toString('latin1') === 'RIFF' && content.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (starts(0x50, 0x4b, 0x03, 0x04)) return 'zip';
  if (starts(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1)) return 'old-office';
  return null;
}

/** Text a person or program can read: valid UTF-8, with no NUL bytes. */
function isText(content: Buffer): boolean {
  if (content.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(content);
    return true;
  } catch {
    return false;
  }
}

/** A file name without folders, control characters or characters mail programs choke on. */
function cleanName(name: string): string {
  return (
    name
      .split(/[\\/]/)
      .pop()!
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .replace(/[:*?"<>|]+/g, '-')
      .trim()
      .slice(0, 200) || 'file'
  );
}

/**
 * What the file really is, from its contents, and a name that ends in the
 * extension of that type. Refuses a type that is not on the list, and a file
 * whose contents are not what the system said they are. The same check is
 * made of a file that is kept and of one that is sent to another system;
 * `done` says which, for the message.
 */
export function checkFile(file: RawFile, done: 'kept' | 'sent' = 'kept'): { filename: string; contentType: string } {
  const name = cleanName(file.filename);
  const claimed = plainType(file.contentType);
  const said = UNSAID.includes(claimed) ? undefined : claimed;
  const refuse = (why: string): never => {
    throw new StepError('The file "' + name + '" was not ' + done + ', because ' + why + '.');
  };

  let type: string;
  const signed = signatureType(file.content);
  if (signed === 'old-office') return refuse('it is an old Office file (.doc, .xls or .ppt), which can carry macros. ' + (done === 'kept' ? 'Ask the system for PDF' : 'Ask for PDF') + ' or the newer format (.docx, .xlsx)');
  if (signed === 'zip') {
    // Word, Excel and PowerPoint files are zip files. Any other zip is an archive, which is not kept.
    const office = said && OFFICE.includes(said) ? said : typeOfExtension(extensionOf(name));
    if (!office || !OFFICE.includes(office) || (said && said !== office)) return refuse('it is an archive (zip), and only documents, pictures and text are ' + done);
    const problem = zipProblem(file.content);
    if (problem) return refuse(problem);
    type = office;
  } else if (signed) {
    if (said && said !== signed) return refuse((done === 'kept' ? 'the system said it is ' : 'it was said to be ') + said + ', but its contents are ' + signed);
    type = signed;
  } else if (isText(file.content)) {
    const text = said ?? typeOfExtension(extensionOf(name)) ?? 'text/plain';
    if (!TEXT.includes(text)) return refuse(said ? 'files of type ' + said + ' are not ' + done + '; documents, pictures and text are' : 'its contents do not match its name');
    type = text;
  } else {
    return refuse(said ? 'files of type ' + said + ' are not ' + done + '; documents, pictures and text are' : 'its contents are not a document, picture or text');
  }

  // The name must say what the file is, so a mail program opens it as that and nothing else.
  const extensions = TYPES[type]!;
  const filename = extensions.includes(extensionOf(name)) ? name : name + '.' + extensions[0];
  return { filename, contentType: type };
}

/**
 * Check and keep files a connector action returned, or ones Nodstep made
 * from the job's data, and give back their handles. All or none: a file that fails its check stops the step, so a
 * workflow never carries on with half of what it was given.
 */
export async function keepFiles(
  files: RawFile[],
  owner: { jobId: string; nodeId: string; source?: 'connector' | 'download' | 'made'; origin: string; connectorId: string | null; requester: { id: string; email: string } },
): Promise<JobFileHandle[]> {
  if (files.length === 0) return [];
  const maxFile = config.FILE_MAX_MB * MB;
  const checked = files.map((file) => {
    if (file.refused) throw new StepError(file.refused);
    if (file.content.length > maxFile) {
      throw new StepError(
        'The file "' + cleanName(file.filename) + '" from ' + owner.origin + ' is ' + (file.content.length / MB).toFixed(1) + ' MB, more than the ' + config.FILE_MAX_MB + ' MB a job may keep. A system admin can change the limit under Settings.',
      );
    }
    return { ...checkFile(file), content: file.content };
  });

  const withHash = checked.map((f) => ({ ...f, sha256: createHash('sha256').update(f.content).digest('hex') }));
  return db.transaction(async (tx) => {
    // The job's row is locked, so two steps of one job running side by side count each other's files.
    await tx.execute(sql`select id from jobs where id = ${owner.jobId} for update`);
    // A step tried again (a retry, or each item of a repeated step run again) gets the same file back:
    // it is not kept twice, and does not count twice against the limit.
    const earlier = await tx
      .select({ id: jobFiles.id, filename: jobFiles.filename, contentType: jobFiles.contentType, size: jobFiles.size, sha256: jobFiles.sha256 })
      .from(jobFiles)
      .where(and(eq(jobFiles.jobId, owner.jobId), eq(jobFiles.nodeId, owner.nodeId), isNull(jobFiles.contentRemovedAt), inArray(jobFiles.sha256, withHash.map((f) => f.sha256))));
    const same = (f: (typeof withHash)[number]) => earlier.find((e) => e.sha256 === f.sha256 && e.filename === f.filename && e.contentType === f.contentType);
    const fresh = withHash.filter((f) => !same(f));

    const [{ used }] = (await tx
      .select({ used: sql<number>`coalesce(sum(${jobFiles.size}), 0)::bigint` })
      .from(jobFiles)
      .where(eq(jobFiles.jobId, owner.jobId))) as [{ used: number }];
    const adding = fresh.reduce((n, f) => n + f.content.length, 0);
    if (Number(used) + adding > config.JOB_FILES_MAX_MB * MB) {
      throw new StepError('This job would hold more than ' + config.JOB_FILES_MAX_MB + ' MB of files, the most a job may keep. A system admin can change the limit under Settings.');
    }
    const rows = fresh.length
      ? await tx
          .insert(jobFiles)
          .values(
            fresh.map((f) => ({
              jobId: owner.jobId,
              nodeId: owner.nodeId,
              source: owner.source ?? ('connector' as const),
              origin: owner.origin,
              connectorId: owner.connectorId,
              filename: f.filename,
              contentType: f.contentType,
              size: f.content.length,
              sha256: f.sha256,
              content: f.content,
            })),
          )
          .returning({ id: jobFiles.id, filename: jobFiles.filename, contentType: jobFiles.contentType, size: jobFiles.size, sha256: jobFiles.sha256 })
      : [];
    if (rows.length) {
      await audit(tx, {
        actor: owner.requester,
        action: 'job_file.kept',
        object: 'job:' + owner.jobId,
        detail: { node: owner.nodeId, source: owner.source ?? 'connector', origin: owner.origin, files: rows.map((r) => ({ id: r.id, filename: r.filename, contentType: r.contentType, size: r.size, sha256: r.sha256 })) },
      });
    }
    // In the order the system gave them.
    return withHash.map((f) => {
      const row = same(f) ?? rows.find((r) => r.sha256 === f.sha256 && r.filename === f.filename)!;
      return { id: row.id, filename: row.filename, contentType: row.contentType, size: row.size };
    });
  });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The ids a step names files by: an id ({{nodes.labels.output.files.0.id}}),
 * a whole handle ({{nodes.labels.output.files.0}}), or a list of either
 * ({{nodes.labels.output.files}}: every file that step got).
 */
export function fileIdsOf(value: unknown): string[] {
  const all = Array.isArray(value) ? value : [value];
  const ids = all.map((one) => (one && typeof one === 'object' ? (one as { id?: unknown }).id : one));
  if (ids.length === 0 || ids.some((id) => typeof id !== 'string' || !UUID.test(id.trim()))) {
    throw new StepError('A file attachment needs "file": a file an earlier step of this job got, for example {{nodes.labels.output.files.0.id}}, or {{nodes.labels.output.files}} for all of them.');
  }
  return (ids as string[]).map((id) => id.trim().toLowerCase());
}

/** Files of this job, by id. Only this job's: an id from another job is not found. */
export async function filesOfThisJob(jobId: string, ids: string[]) {
  if (ids.length === 0) return [];
  const rows = await db
    .select({ file: jobFiles, mayLeave: connectors.filesMayLeave, connector: connectors.name })
    .from(jobFiles)
    .leftJoin(connectors, eq(connectors.id, jobFiles.connectorId))
    .where(and(eq(jobFiles.jobId, jobId), inArray(jobFiles.id, ids)));
  const missing = ids.filter((id) => !rows.some((r) => r.file.id === id));
  if (missing.length) throw new StepError('This job has no file with the id ' + missing.join(', ') + '. Use the id an earlier step of this job gave, such as {{nodes.labels.output.files.0.id}}.');
  const removed = rows.filter((r) => r.file.contentRemovedAt);
  if (removed.length) throw new StepError(removedMessage(removed.map((r) => r.file.filename)));
  // A file whose system was deleted may not leave: nobody can say any more that it may.
  // A file Nodstep made holds only the job's own data, as the body of an email does, so it goes where the email goes.
  return rows.map((r) => ({ ...r.file, mayLeave: r.file.source === 'made' || r.mayLeave === true, connector: r.connector }));
}

/** The ids of the job files an email step attaches. */
export function attachedFileIds(attachments: unknown): string[] {
  if (!Array.isArray(attachments)) return [];
  return attachments.filter((a): a is { type: 'file'; file: unknown } => a?.type === 'file').flatMap((a) => fileIdsOf(a.file));
}

/**
 * Why these attachments may not go to people outside the company, or null
 * when they may. A file may leave only when a system admin has said that its
 * system's files may.
 */
export async function filesKeptInside(jobId: string, attachments: unknown): Promise<string | null> {
  const files = await filesOfThisJob(jobId, attachedFileIds(attachments));
  const kept = files.filter((f) => !f.mayLeave);
  if (kept.length === 0) return null;
  const systems = [...new Set(kept.map((f) => f.connector ?? 'a system that has since been removed'))];
  return (
    'Files from ' + systems.join(', ') + ' may not be emailed outside the company: ' + kept.map((f) => f.filename).join(', ') + '. ' +
    'A system admin can allow it on the Connectors page ("' + MAY_LEAVE_LABEL + '"), or send the email only to people inside the company.'
  );
}

/**
 * The files earlier steps of this job got from other systems, for an AI step
 * that reads them. A file whose contents were removed after the time a system
 * admin set is left out.
 */
export async function readableJobFiles(jobId: string) {
  const rows = await db
    .select({ id: jobFiles.id, filename: jobFiles.filename, contentType: jobFiles.contentType, size: jobFiles.size, content: jobFiles.content, createdAt: jobFiles.createdAt })
    .from(jobFiles)
    .where(eq(jobFiles.jobId, jobId))
    .orderBy(asc(jobFiles.createdAt));
  return rows.filter((r) => r.content.length > 0);
}

const removedMessage = (names: string[]): string =>
  'The contents of ' + names.join(', ') + ' were removed after the number of days a system admin set under Settings, so ' + (names.length > 1 ? 'they' : 'it') + ' can no longer be used. Run the step that got ' + (names.length > 1 ? 'them' : 'it') + ' again in a new job.';

/**
 * A file another system returned to this job, by id, for an upload to the
 * system `to`. It goes back to its own system freely; to another one only
 * when a system admin said its system's files may leave it. A file Nodstep
 * made holds the job's own data, which a step's other parameters carry too.
 */
async function fileForUpload(jobId: string, id: string, to: string | null): Promise<{ filename: string; contentType: string; content: Buffer }> {
  const [row] = await db
    .select({ file: jobFiles, mayLeave: connectors.filesMayLeave, connector: connectors.name })
    .from(jobFiles)
    .leftJoin(connectors, eq(connectors.id, jobFiles.connectorId))
    .where(and(eq(jobFiles.jobId, jobId), eq(jobFiles.id, id)));
  if (!row) throw new StepError('This job has no file with the id ' + id + '. Use the id an earlier step of this job gave, such as {{nodes.labels.output.files.0.id}}.');
  if (row.file.contentRemovedAt) throw new StepError(removedMessage([row.file.filename]));
  if (row.file.source !== 'made' && row.file.connectorId !== to && row.mayLeave !== true) {
    throw new StepError(
      'Files from ' + (row.connector ?? 'a system that has since been removed') + ' may not go to another system: ' + row.file.filename + '. ' +
        'A system admin can allow it on the Connectors page ("' + MAY_LEAVE_LABEL + '").',
    );
  }
  return row.file;
}

type Schema = { type?: unknown; items?: unknown };
const typeOf = (schema: unknown): string | undefined => {
  const t = (schema as Schema | undefined)?.type;
  return Array.isArray(t) ? (t.find((x) => x !== 'null') as string | undefined) : (t as string | undefined);
};

/** Whether a parameter can carry a file: as base64 text, as an object, or as a list of either. */
export function canTakeFile(schema: unknown): boolean {
  const type = typeOf(schema);
  if (type === 'array') return ['string', 'object'].includes(typeOf((schema as Schema).items) ?? '');
  return type === 'string' || type === 'object';
}

type OutgoingFile = { filename: string; contentType: string; content: Buffer };

/**
 * The value a file parameter gets when the action is called: for a text
 * parameter the file's contents in base64; for an object parameter
 * { filename, contentType, data } with data in base64; for a list, one of
 * those for each file.
 */
function fileValue(files: OutgoingFile[], schema: unknown, tooMany: (count: number) => string): unknown {
  const one = (file: OutgoingFile, as: string | undefined) =>
    as === 'string' ? Buffer.from(file.content).toString('base64') : { filename: file.filename, contentType: file.contentType, data: Buffer.from(file.content).toString('base64') };
  const type = typeOf(schema);
  if (type === 'array') return files.map((f) => one(f, typeOf((schema as Schema).items)));
  if (files.length > 1) throw new StepError(tooMany(files.length));
  return one(files[0]!, type);
}

/** A file parameter's value from files other systems returned. The step names them by id, as for an email. */
export async function fileParamValue(jobId: string, value: unknown, schema: unknown, param: string, to: string | null): Promise<unknown> {
  if (value === undefined || value === null) return value;
  const ids = fileIdsOf(value);
  const files = await Promise.all(ids.map((id) => fileForUpload(jobId, id, to)));
  return fileValue(files, schema, (count) => '"' + param + '" takes one file, and the step gives ' + count + '. Name one, such as {{nodes.<step>.output.files.0.id}}.');
}

/**
 * How a file parameter names the files that came with the request: all of
 * them, or one by its name or by its position, counting from 0. With "reply",
 * the id of a wait step, the files that came with the reply it received.
 */
export interface RequestFilesSpec {
  type: 'received';
  filename?: unknown;
  index?: unknown;
  reply?: unknown;
}

export const namesRequestFiles = (value: unknown): value is RequestFilesSpec =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && (value as { type?: unknown }).type === 'received';

/** A file of the request as it is sent to another system: what it really is, and its fingerprint for the audit log. */
export interface SentRequestFile extends OutgoingFile {
  size: number;
  sha256: string;
}

const given = (v: unknown): boolean => v !== undefined && v !== null && v !== '';

/**
 * The files of the request a step names, checked as a file from another
 * system is before it is kept: its type is taken from its contents, only
 * documents, pictures and text pass, and none is larger than a job may keep.
 * A request's files are stored as they arrived, and may come from anyone who
 * can write to a shared mailbox, so the check is made here, before any of
 * them reaches another system. All or none: one refused file stops the step.
 */
export async function requestFilesFor(jobId: string, spec: RequestFilesSpec): Promise<SentRequestFile[]> {
  const unknown = Object.keys(spec).filter((k) => !['type', 'filename', 'index', 'reply'].includes(k));
  if (unknown.length) throw new StepError('The files that came with the request are named as {"type": "received"}, with "filename" or "index" for one of them, and "reply" for those of a reply. Not: ' + unknown.join(', ') + '.');
  // Only what came with the request itself (the email that started the job, or the files attached in the
  // web UI), or with the requester's reply to the wait step named.
  const from = given(spec.reply) ? 'reply' : 'request';
  const all = given(spec.reply) ? await replyAttachmentsOf(jobId, spec.reply) : await jobAttachments(jobId);
  let wanted = all;
  if (given(spec.filename)) wanted = all.filter((f) => f.filename.toLowerCase() === String(spec.filename).toLowerCase());
  else if (given(spec.index)) {
    const index = Number(spec.index);
    wanted = Number.isInteger(index) && index >= 0 && all[index] ? [all[index]] : [];
  }
  if (wanted.length === 0) {
    throw new StepError(all.length ? 'The ' + from + ' came with no such file. It came with: ' + all.map((f) => f.filename).join(', ') + '.' : 'The ' + from + ' came with no files.');
  }
  const maxFile = config.FILE_MAX_MB * MB;
  return wanted.map((f) => {
    const content = Buffer.from(f.content);
    if (content.length > maxFile) {
      throw new StepError(
        'The file "' + cleanName(f.filename) + '" is ' + (content.length / MB).toFixed(1) + ' MB, more than the ' + config.FILE_MAX_MB + ' MB that may be sent to another system. A system admin can change the limit under Settings.',
      );
    }
    return { ...checkFile({ filename: f.filename, contentType: f.contentType, content }, 'sent'), content, size: content.length, sha256: createHash('sha256').update(content).digest('hex') };
  });
}

/** A file parameter's value from files that came with the request. */
export function requestFilesValue(files: SentRequestFile[], schema: unknown, param: string): unknown {
  return fileValue(files, schema, (count) => '"' + param + '" takes one file, and the request came with ' + count + '. Name one with "filename" or "index", such as {"type": "received", "index": 0}.');
}

/**
 * Remove the contents of files other systems returned, once they are older
 * than the number of days a system admin set and their job is finished. The
 * record of each file stays: its name, type, size, fingerprint and where it
 * came from. Returns how many were removed.
 */
export async function removeOldFileContents(now = new Date()): Promise<number> {
  const days = config.JOB_FILES_KEEP_DAYS;
  if (!days) return 0;
  const before = new Date(now.getTime() - days * 24 * 3600 * 1000);
  return db.transaction(async (tx) => {
    const removed = await tx
      .update(jobFiles)
      .set({ content: Buffer.alloc(0), contentRemovedAt: now })
      .where(
        and(
          isNull(jobFiles.contentRemovedAt),
          lt(jobFiles.createdAt, before),
          sql`${jobFiles.jobId} in (select id from jobs where status not in ('pending', 'running', 'waiting'))`,
        ),
      )
      .returning({ id: jobFiles.id, jobId: jobFiles.jobId, filename: jobFiles.filename });
    if (removed.length) {
      await audit(tx, { actor: null, action: 'job_file.contents_removed', detail: { days, files: removed.map((r) => ({ id: r.id, job: r.jobId, filename: r.filename })) } });
    }
    return removed.length;
  });
}

/** The files a system returned with an answer, travelling on it under a symbol until they are kept. */
export const RETURNED_FILES = Symbol('returned files');
export type Answer = Record<string, unknown> & { [RETURNED_FILES]?: RawFile[] };

/** The answer without the files it carries: what is recorded before they are kept. */
export function withoutReturnedFiles(answer: unknown): unknown {
  if (!answer || typeof answer !== 'object' || !(RETURNED_FILES in (answer as object))) return answer;
  const { [RETURNED_FILES]: _, ...rest } = answer as Answer;
  return rest;
}

/**
 * An answer with the files the system returned checked and kept, and in
 * their place under "files" the handles later steps use. Should the system's
 * own answer also have "files", that is kept as "systemFiles".
 */
export async function keepReturnedFiles(
  answer: unknown,
  owner: { jobId: string; nodeId: string; origin: string; connectorId: string; requester: { id: string; email: string } },
): Promise<unknown> {
  const files = answer && typeof answer === 'object' ? (answer as Answer)[RETURNED_FILES] : undefined;
  if (!files?.length) return withoutReturnedFiles(answer);
  const { [RETURNED_FILES]: _, files: own, ...rest } = answer as Answer;
  const handles = await keepFiles(files, owner);
  return { ...rest, ...(own === undefined ? {} : { systemFiles: own }), files: handles };
}
