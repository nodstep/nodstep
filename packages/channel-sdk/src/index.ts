/**
 * The interface a chat channel implements: what Nodstep needs from a chat app
 * such as Slack to let people start jobs, answer questions and decide
 * approvals there.
 *
 * A channel only translates between its chat app and Nodstep. Nodstep makes
 * every decision itself: who a chat account belongs to, what that person may
 * do, how often they may write, and when to fall back to email. A channel
 * never sees a Nodstep user, a permission or a job.
 *
 * Trust: a channel runs inside the Nodstep server. This interface is the
 * contract it is written against, not a sandbox. Install only channels whose
 * authors you trust as much as Nodstep's own.
 */

/** What a channel package exports as its default export. */
export interface ChannelModule {
  /** Lower-case letters, digits and hyphens, starting with a letter, such as "slack". Stored with every account, message and audit entry. */
  id: string;
  /** The chat app's name, as people know it, such as "Slack". */
  name: string;
  /** The channel's own version. */
  version: string;
  /** Called once per process. Everything that differs between hosted companies is read through `ctx`. */
  create(ctx: ChannelContext): Channel;
}

/** What Nodstep gives a channel. */
export interface ChannelContext {
  /**
   * The current company's settings for this channel, secrets decrypted, or
   * null while it is not connected. Read it on every use: an admin may change
   * the settings at any time, and each hosted company has its own.
   */
  settings(): Record<string, string> | null;
  /** A key for the company the running code works for, to keep anything per company, such as an access token. */
  company(): string;
  /** An address in this Nodstep installation, such as appUrl('/api/channels/slack/hooks/events'). */
  appUrl(path: string): string;
}

export interface Channel {
  /**
   * The connected workspace, or null: an id that changes when the settings
   * point to another workspace (Nodstep then removes every person's link, as
   * the people there are others), and a name for people to recognise it.
   */
  workspace(): { id: string; name: string } | null;

  /** What a system admin sees and fills in on the settings page to connect it. */
  setup(state: SetupState): ChannelSetup;

  /**
   * Check settings an admin typed, with the chat app, without saving them.
   * Nodstep saves them only once this says they work, together with any
   * `values` it returns (such as the workspace's id), and gives them all back
   * through `ctx.settings()`. Fields left empty are passed as "". Never throws.
   */
  test(input: Record<string, string>): Promise<SetupTest>;

  /**
   * Inbound HTTP from the chat app, at /api/channels/<id>/hooks/<name>. Each
   * hook must first check that the request really comes from the chat app,
   * and from the connected workspace, and refuse it otherwise. Nothing in a
   * request may be believed before that.
   */
  hooks: Record<string, (request: HookRequest) => Promise<HookResult>>;

  /**
   * The message in a delivery a hook asked to keep, or null for anything that
   * is not a direct message typed by a person: messages from bots (this one's
   * own included), edits, deletions, joins, messages in shared conversations.
   * Called again by the worker when it handles the delivery.
   */
  message(payload: unknown): ChatInbound | null;

  /**
   * Say something. Either everything arrives, files included, or this throws
   * before anything is shown: Nodstep then tells the person by email instead.
   */
  send(to: ChatTarget, content: ChatContent): Promise<ChatPlace>;

  /** Replace a message's buttons with what came of a click on one of them. May throw where the chat app no longer allows it. */
  closeButtons(click: ChatClick, outcome: string): Promise<void>;

  /**
   * A person's name and email address in the chat app. The address only if
   * the chat app guarantees that it belongs to the account: Nodstep links an
   * account only to the Nodstep user with that address. Never throws: falls
   * back to the account's id as its name, and to no address with the chat
   * app's reason as `emailProblem`.
   */
  person(externalUserId: string): Promise<ChatPerson>;

  /** Said to someone linking their account when `person` gives no address: how an admin can let Nodstep read it. */
  noEmailHelp?: string;
}

/** What the settings page knows when it asks a channel how it is set up. */
export interface SetupState {
  connected: boolean;
  /** Whether services on the internet can reach this installation at its address. */
  publicAddress: boolean;
}

/**
 * How a channel is set up, all of it plain text: the page shows it as
 * written, never as markup.
 */
export interface ChannelSetup {
  /** What connecting it gives people, in a sentence or two. */
  about: string;
  /** What the admin fills in. A field's key may not be "secret". */
  fields: SetupField[];
  /** What to do in the chat app, in order. */
  steps: { text: string; copy?: { label: string; value: string } }[];
  /** Shown once connected, for instance the addresses the chat app delivers to. */
  details?: { label: string; value: string }[];
  /** Shown once connected, for instance a permission added since. */
  notes?: string[];
  /** The chat app delivers over the internet, so this installation needs a public https address. */
  needsPublicAddress: boolean;
}

export interface SetupField {
  /** Letters and digits, starting with a letter. */
  key: string;
  label: string;
  /** Kept encrypted, never shown again, and left as it is when the admin leaves it empty. */
  secret: boolean;
  /** Needed to connect. */
  required: boolean;
  placeholder?: string;
}

export type SetupTest =
  /** `detail` says what the settings connect to, such as 'the bot "Nodstep" in Example Co'. */
  | { ok: true; workspace: { id: string; name: string }; detail: string; values?: Record<string, string> }
  | { ok: false; error: string };

/** An HTTP request from the chat app, with its body exactly as sent, for checking its signature. */
export interface HookRequest {
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

export type HookResult =
  /** Not from the chat app, or not from the connected workspace. Nodstep answers 401 and records why. */
  | { refused: string; message?: string; detail?: Record<string, unknown> }
  | {
      /** The answer the chat app expects. Nothing: an empty answer. */
      reply?: unknown;
      /** Deliveries for the worker, each with an id the chat app keeps when it sends it again. */
      queue?: { eventId: string; payload: unknown }[];
      /** A button click, handled before answering. */
      click?: ChatClick;
    };

/** A message a person typed to the bot in their direct conversation with it. */
export interface ChatInbound {
  /** Their account id in the chat app. */
  person: string;
  conversation: string;
  message: string;
  /** The message it is a reply under, or null for a message on its own. */
  thread: string | null;
  /** What they typed, as they saw it: plain text, with the chat app's own markup undone. */
  text: string;
}

/** A click on Approve or Reject under an approval Nodstep sent. */
export interface ChatClick {
  person: string;
  action: 'approve' | 'reject';
  /** The approval's id, as given in `ChatContent.asks`. Nodstep checks it is still theirs to decide. */
  itemId: string;
  conversation: string;
  message: string;
  thread: string | null;
  /** Anything the channel needs back in `closeButtons`. */
  context?: unknown;
}

/** Where to say something: to a person, in their direct conversation with the bot, or in a conversation, under a message. */
export type ChatTarget = { person: string } | { conversation: string; thread?: string };

/** Where a message went. Conversation ids may not contain a dot. */
export interface ChatPlace {
  conversation: string;
  message: string;
}

/**
 * What to say. Plain text throughout: the channel escapes it for its chat
 * app, so nothing in it can become a link, a mention or formatting.
 */
export interface ChatContent {
  lines: ChatLine[];
  /** The message asks about an approval or a question. With `buttons`, it offers Approve and Reject for the approval. */
  asks?: { itemId: string; buttons: boolean };
  files?: ChatFile[];
}

/**
 * A line of text, a line shown in bold, or text followed by a link to an
 * address in Nodstep, shown as written so it can be opened. A line may hold
 * line breaks.
 */
export type ChatLine = string | { bold: string } | { text: string; link: string };

export interface ChatFile {
  filename: string;
  contentType: string;
  content: Uint8Array;
}

export interface ChatPerson {
  name: string;
  /** Lower-case, or null when the chat app does not vouch for one. */
  email: string | null;
  /**
   * Why there is no address, when the chat app refused to describe the
   * account: its reason, in words an admin can act on. Said to the person
   * linking their account in place of `noEmailHelp`, and logged.
   */
  emailProblem?: string;
}

/** The text of a line, without formatting. */
export const lineText = (line: ChatLine): string => (typeof line === 'string' ? line : 'bold' in line ? line.bold : line.text + line.link);
