/**
 * Shared mailboxes, such as sales@ or orders@: addresses that customers and
 * suppliers write to. The platform only reads them. It never marks a message
 * as read, moves it, deletes it or answers it.
 *
 * Mail in a shared mailbox comes from outside the company, so it is never an
 * instruction. A trigger set up by a person starts a fixed workflow for each
 * new message, and the message reaches that workflow as data.
 */
import { z } from 'zod';

const connection = {
  /** How the mailbox is shown in the product, for example "Sales". */
  name: z.string().trim().min(1).max(120),
  /** The address people write to, for example sales@example.com. */
  address: z.string().trim().toLowerCase().email().max(254),
  host: z.string().trim().min(1).max(255),
  port: z.number().int().min(1).max(65535).default(993),
  /** Connect with TLS from the start. Turn off only for a test server. */
  secure: z.boolean().default(true),
  username: z.string().trim().min(1).max(254),
  /** Stored encrypted and never shown again. */
  password: z.string().min(1).max(1000),
  folder: z.string().trim().min(1).max(255).default('INBOX'),
  /** The most jobs this mailbox may start in an hour. Mail beyond it is recorded and starts nothing. */
  hourlyLimit: z.number().int().min(1).max(10_000).default(60),
};

export const CreateMailboxSchema = z.object(connection).strict();

export const UpdateMailboxSchema = z
  .object({
    name: connection.name,
    address: connection.address,
    host: connection.host,
    port: z.number().int().min(1).max(65535),
    secure: z.boolean(),
    username: connection.username,
    password: connection.password,
    folder: z.string().trim().min(1).max(255),
    hourlyLimit: z.number().int().min(1).max(10_000),
    status: z.enum(['active', 'disabled']),
  })
  .partial()
  .strict();

/** What a system administrator sees. Never the password, and never any mail. */
export interface MailboxDto {
  id: string;
  name: string;
  address: string;
  host: string;
  port: number;
  secure: boolean;
  username: string;
  folder: string;
  hourlyLimit: number;
  status: 'active' | 'disabled';
  /** How many triggers start workflows from this mailbox. */
  triggers: number;
  lastCheckedAt: string | null;
  lastError: string | null;
}

/** What a person setting up a trigger may choose from. */
export interface MailboxOptionDto {
  id: string;
  name: string;
  address: string;
  /** The workflows its mail already starts, one entry per active trigger: a new trigger adds a job for each email. */
  usedBy: { workflowId: string; workflowName: string }[];
}
