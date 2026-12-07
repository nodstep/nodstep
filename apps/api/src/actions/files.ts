/**
 * Files an email step attaches: files that came with the request, files
 * another system returned to an earlier step, and files made from the job's
 * data (a spreadsheet from rows, a Word document, a calendar invite, a text
 * file). Each is
 * described in the step's parameters; this builds them.
 */
import { randomUUID } from 'node:crypto';
import writeXlsxFile from 'write-excel-file/node';
import { config } from '../config';
import { StepError } from '../engine/types';
import { fileIdsOf, filesOfThisJob } from '../services/job-files';
import { jobAttachments, replyAttachmentsOf } from './attachments';
import { DOCX, wordDocument, type DocumentBlock } from './document';

export interface MailFile {
  filename: string;
  contentType: string;
  content: Buffer;
}

/** Together, the files of one email stay well under what mail servers accept. */
const MAX_TOTAL_BYTES = 15 * 1024 * 1024;
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const text = (v: unknown) => (v === null || v === undefined ? '' : String(v));
/** A file name without folders or characters mail programs choke on. */
const safeName = (name: string) => name.replace(/[\\/:*?"<>|\r\n]+/g, '-').trim() || 'file';

/** The JSON Schema of one entry of an email step's "attachments" list. */
export const attachmentParamSchema = {
  type: 'object',
  properties: {
    type: { enum: ['received', 'file', 'spreadsheet', 'document', 'calendar', 'text'] },
    filename: { type: 'string' },
    // received: the id of a wait step, for the files of the reply it received
    reply: { type: 'string' },
    // file: the id an earlier step gave, or its whole handle
    file: { anyOf: [{ type: 'string' }, { type: 'object' }, { type: 'array' }] },
    // spreadsheet
    rows: { type: 'array' },
    columns: { type: 'array', items: { type: 'object', properties: { field: { type: 'string' }, title: { type: 'string' } }, required: ['field'] } },
    sheet: { type: 'string' },
    // document: its parts in order, each a heading, text, fields or a table ("title" and "text" are below)
    content: { type: 'array', items: { type: 'object' }, maxItems: 200 },
    // calendar
    title: { type: 'string' },
    start: { type: 'string' },
    end: { type: ['string', 'null'] },
    allDay: { type: 'boolean' },
    description: { type: ['string', 'null'] },
    location: { type: ['string', 'null'] },
    // text
    text: { type: 'string' },
  },
  required: ['type'],
};

/** Build the files an email step asked for, in the order given. */
export async function buildAttachments(specs: unknown, jobId: string): Promise<MailFile[]> {
  if (specs === undefined || specs === null) return [];
  if (!Array.isArray(specs)) throw new StepError('"attachments" must be a list.');
  const files: MailFile[] = [];
  for (const spec of specs as Record<string, unknown>[]) {
    switch (spec.type) {
      case 'received':
        files.push(...(await receivedFiles(jobId, spec.filename, spec.reply)));
        break;
      case 'file': {
        const found = await filesOfThisJob(jobId, fileIdsOf(spec.file));
        if (spec.filename && found.length > 1) throw new StepError('"filename" renames one file; this attachment names ' + found.length + '.');
        for (const file of found) {
          // The name it was kept under ends in the extension of what it really is: a new name keeps that extension.
          const name = spec.filename ? safeName(text(spec.filename)) : file.filename;
          const extension = file.filename.slice(file.filename.lastIndexOf('.'));
          files.push({ filename: name.toLowerCase().endsWith(extension.toLowerCase()) ? name : name + extension, contentType: file.contentType, content: Buffer.from(file.content) });
        }
        break;
      }
      default: {
        const made = await madeFile(spec);
        if (!made) throw new StepError('Unknown kind of attachment "' + text(spec.type) + '". Use received, file, ' + MADE_KINDS.slice(0, -1).join(', ') + ' or ' + MADE_KINDS.at(-1) + '.');
        files.push(made);
      }
    }
  }
  const total = files.reduce((n, f) => n + f.content.length, 0);
  if (total > MAX_TOTAL_BYTES) {
    throw new StepError('The attachments add up to ' + Math.round(total / 1024 / 1024) + ' MB, more than an email can carry (15 MB).');
  }
  return files;
}

/** The kinds of file Nodstep makes from the job's data. */
export const MADE_KINDS = ['spreadsheet', 'document', 'calendar', 'text'];

/** A file made from the job's data, or null when the description is of another kind. */
export async function madeFile(spec: Record<string, unknown>): Promise<MailFile | null> {
  switch (spec.type) {
    case 'spreadsheet':
      return spreadsheet(spec);
    case 'document':
      return document(spec);
    case 'calendar':
      return calendar(spec);
    case 'text':
      if (!spec.filename) throw new StepError('A text attachment needs a file name.');
      return { filename: safeName(text(spec.filename)), contentType: 'text/plain; charset=utf-8', content: Buffer.from(text(spec.text)) };
    default:
      return null;
  }
}

/** Files that came with the request, or with the reply a wait step received: all of them, or the one named. */
async function receivedFiles(jobId: string, filename: unknown, reply: unknown): Promise<MailFile[]> {
  const all = reply ? await replyAttachmentsOf(jobId, reply) : await jobAttachments(jobId);
  const wanted = filename ? all.filter((a) => a.filename.toLowerCase() === text(filename).toLowerCase()) : all;
  if (filename && wanted.length === 0) {
    throw new StepError(
      all.length ? 'No attachment called ' + text(filename) + '. Attached: ' + all.map((a) => a.filename).join(', ') + '.' : reply ? 'The reply had no attachments.' : 'The request had no attachments.',
    );
  }
  return wanted.map((a) => ({ filename: a.filename, contentType: a.contentType, content: Buffer.from(a.content) }));
}

/** The rows of a table: with a row of titles when the rows are objects, as they are when they are lists. */
function tableOf(spec: Record<string, unknown>, what: string): { table: unknown[][]; header: boolean } {
  const rows = spec.rows;
  if (!Array.isArray(rows)) throw new StepError(what + ' needs "rows": a list, for example {{nodes.read.output.items}}.');
  const columns = Array.isArray(spec.columns)
    ? (spec.columns as { field: string; title?: string }[])
    : rows[0] && typeof rows[0] === 'object' && !Array.isArray(rows[0])
      ? // Without "columns", in alphabetical order: the job's data does not keep the order fields were written in.
        Object.keys(rows[0] as object)
          .sort()
          .map((field) => ({ field, title: field }))
      : null;
  // With columns: a header row, then each row's values. Without (rows are lists already): the rows as they are.
  const table: unknown[][] = columns
    ? [columns.map((c) => c.title ?? c.field), ...rows.map((r) => columns.map((c) => (r as Record<string, unknown>)?.[c.field] ?? null))]
    : rows.map((r) => (Array.isArray(r) ? r : [r]));
  return { table, header: !!columns };
}

/** A spreadsheet from a list of rows: .xlsx, or .csv when the file name says so. */
async function spreadsheet(spec: Record<string, unknown>): Promise<MailFile> {
  const filename = safeName(text(spec.filename) || 'rows.xlsx');
  const { table, header } = tableOf(spec, 'A spreadsheet attachment');

  if (/\.csv$/i.test(filename)) {
    const cell = (v: unknown) => {
      let s = text(v);
      // Text that starts like a formula would run as one when the file is opened in a spreadsheet,
      // so it is kept as text. Numbers, negative ones included, stay numbers.
      if (typeof v !== 'number' && /^[=+\-@\t\r]/.test(s)) s = "'" + s;
      return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    return { filename, contentType: 'text/csv; charset=utf-8', content: Buffer.from(table.map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n') };
  }
  const data = table.map((r, i) =>
    r.map((v) =>
      typeof v === 'number' ? { value: v } : { value: text(v), ...(header && i === 0 ? { fontWeight: 'bold' as const } : {}) },
    ),
  );
  const content = await writeXlsxFile(data, { sheet: (text(spec.sheet) || 'Sheet1').slice(0, 31) }).toBuffer();
  return { filename: /\.xlsx$/i.test(filename) ? filename : filename + '.xlsx', contentType: XLSX, content };
}

/* ---------- Word documents (.docx) ---------- */

/**
 * A Word document from the job's data: a title, then its parts in order.
 * Each part is a heading, text, a list of labelled fields, or a table of rows.
 */
function document(spec: Record<string, unknown>): MailFile {
  const name = safeName(text(spec.filename) || 'document.docx');
  if (/\.(pdf|doc|odt|rtf)$/i.test(name)) throw new StepError('A document attachment is a Word document: give it a file name ending in .docx, not "' + name + '".');
  const parts = spec.content === undefined || spec.content === null ? [] : spec.content;
  if (!Array.isArray(parts)) throw new StepError('The "content" of a document attachment must be a list of its parts.');
  const blocks: DocumentBlock[] = [];
  for (const part of parts as Record<string, unknown>[]) {
    if (!part || typeof part !== 'object' || Array.isArray(part)) throw new StepError('Each part of a document is an object with "heading", "text", "fields" or "rows".');
    if (part.heading !== undefined) blocks.push({ kind: 'heading', text: text(part.heading) });
    else if (part.text !== undefined) blocks.push({ kind: 'text', text: text(part.text) });
    else if (part.fields !== undefined) {
      if (!Array.isArray(part.fields)) throw new StepError('The "fields" of a document must be a list of {"label": …, "value": …}.');
      blocks.push({ kind: 'fields', fields: (part.fields as Record<string, unknown>[]).map((f) => ({ label: text(f?.label), value: text(f?.value) })) });
    } else if (part.rows !== undefined) {
      const { table, header } = tableOf(part, 'A table of a document');
      if (table.length) blocks.push({ kind: 'table', rows: table, header });
    } else throw new StepError('Each part of a document needs "heading", "text", "fields" or "rows".');
  }
  // Without "content": a document of its title and text alone.
  if (!parts.length && spec.text !== undefined && spec.text !== null) blocks.push({ kind: 'text', text: text(spec.text) });
  const title = text(spec.title);
  if (!title.trim() && !blocks.length) throw new StepError('A document attachment needs a "title", "text" or "content".');
  return { filename: /\.docx$/i.test(name) ? name : name + '.docx', contentType: DOCX, content: wordDocument(title, blocks) };
}

/* ---------- Calendar invites (.ics) ---------- */

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/;

/** Escape text for an iCalendar property value. */
const icsText = (s: string) => s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r\n|\r|\n/g, '\\n');

/** Lines longer than 75 bytes are folded, as the iCalendar format requires. */
function fold(line: string): string {
  const out: string[] = [];
  let rest = line;
  while (Buffer.byteLength(rest) > 75) {
    let cut = 75;
    while (Buffer.byteLength(rest.slice(0, cut)) > 75) cut--;
    out.push(rest.slice(0, cut));
    rest = ' ' + rest.slice(cut);
  }
  out.push(rest);
  return out.join('\r\n');
}

const pad = (n: number) => String(n).padStart(2, '0');
const ymd = (d: Date) => d.getUTCFullYear() + pad(d.getUTCMonth() + 1) + pad(d.getUTCDate());
const utcStamp = (d: Date) => ymd(d) + 'T' + pad(d.getUTCHours()) + pad(d.getUTCMinutes()) + pad(d.getUTCSeconds()) + 'Z';

/** A local date and time in the company's time zone, as the moment it is. */
function zonedToUtc(y: number, m: number, d: number, hh: number, mm: number, timeZone: string): Date {
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
      .formatToParts(new Date(guess))
      .map((p) => [p.type, p.value]),
  );
  const shown = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute));
  return new Date(guess - (shown - guess));
}

function parseWhen(value: unknown, what: string): { date: Date; hasTime: boolean } {
  const s = text(value).trim();
  const t = s.match(DATE_TIME);
  if (t) return { date: zonedToUtc(+t[1]!, +t[2]!, +t[3]!, +t[4]!, +t[5]!, config.TIMEZONE), hasTime: true };
  const d = s.match(DATE);
  if (d) return { date: new Date(Date.UTC(+d[1]!, +d[2]! - 1, +d[3]!)), hasTime: false };
  throw new StepError('A calendar invite needs ' + what + ' as a date like 2026-12-03, or a date and time like 2026-12-03 14:30. Got: "' + s + '".');
}

function calendar(spec: Record<string, unknown>): MailFile {
  const title = text(spec.title).trim();
  if (!title) throw new StepError('A calendar invite needs a title.');
  const start = parseWhen(spec.start, 'a start');
  const allDay = spec.allDay === true || !start.hasTime;
  const end = spec.end ? parseWhen(spec.end, 'an end') : null;
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Nodstep//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', 'BEGIN:VEVENT'];
  lines.push('UID:' + randomUUID() + '@nodstep', 'DTSTAMP:' + utcStamp(new Date()));
  if (allDay) {
    // An all-day event ends the day after its last day.
    const last = end ?? start;
    const after = new Date(last.date.getTime() + 24 * 3600 * 1000);
    if (after <= start.date) throw new StepError('The calendar invite ends before it starts.');
    lines.push('DTSTART;VALUE=DATE:' + ymd(start.date), 'DTEND;VALUE=DATE:' + ymd(after));
  } else {
    const finish = end?.hasTime ? end.date : new Date(start.date.getTime() + 3600 * 1000);
    if (finish <= start.date) throw new StepError('The calendar invite ends before it starts.');
    lines.push('DTSTART:' + utcStamp(start.date), 'DTEND:' + utcStamp(finish));
  }
  lines.push('SUMMARY:' + icsText(title));
  if (spec.description) lines.push('DESCRIPTION:' + icsText(text(spec.description)));
  if (spec.location) lines.push('LOCATION:' + icsText(text(spec.location)));
  lines.push('END:VEVENT', 'END:VCALENDAR');
  const name = safeName(text(spec.filename) || 'invite.ics');
  return {
    filename: /\.ics$/i.test(name) ? name : name + '.ics',
    contentType: 'text/calendar; charset=utf-8',
    content: Buffer.from(lines.map(fold).join('\r\n') + '\r\n'),
  };
}
