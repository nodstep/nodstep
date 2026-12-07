/**
 * Files attached to a request in the web UI: Ask the AI, Start a job and test
 * runs. They reach a workflow exactly as an email's attachments do. The
 * limits match what one email can carry.
 */
import { z } from 'zod';

export const MAX_REQUEST_FILES = 10;
/** All files of one request together. */
export const MAX_REQUEST_FILE_BYTES = 15 * 1024 * 1024;

/** One file as the browser sends it: its name, type and contents in base64. */
export const RequestFileSchema = z.object({
  filename: z.string().trim().min(1).max(200),
  contentType: z.string().max(200).default(''),
  data: z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/, 'A file could not be read. Choose it again.'),
});
export type RequestFile = z.infer<typeof RequestFileSchema>;

export const RequestFilesSchema = z
  .array(RequestFileSchema)
  .max(MAX_REQUEST_FILES, 'Attach at most ' + MAX_REQUEST_FILES + ' files to one request.')
  .default([]);

/**
 * A file a step of a job got from another system, as the step's output shows
 * it: `{{nodes.<step>.output.files[0].id}}` names it in a later step. Never
 * the contents.
 */
export interface JobFileHandle {
  id: string;
  filename: string;
  contentType: string;
  size: number;
}

/** A file of a job, for the job page: sent with the request, got from another system, made by a step, or attached to an email the job sent. */
export interface JobFileDto {
  id: string;
  filename: string;
  contentType: string;
  size: number;
  /** "request": came with the request (web or email). "system": another system returned it to a step. "made": a step made it from the job's data. "sent": attached to an email the job sent. */
  from: 'request' | 'system' | 'made' | 'sent';
  /** For a sent file: the subject of the email it went out with. */
  subject?: string;
  /** For a file from a system: the action that returned it, for example "erp.labels_pdf". */
  origin?: string;
  /** For a file from a system: whether it may be emailed to people outside the company. */
  mayLeave?: boolean;
  /** For a file from a system or made by a step: its contents were removed after the days a system admin set. */
  removed?: boolean;
  createdAt: string;
}
