/**
 * Slack as a chat channel: a bot people message directly, told about those
 * messages and about button clicks, and nothing more. It cannot read channels.
 *
 * Settings: botToken (xoxb-...), signingSecret, teamId (the one workspace
 * whose messages are accepted) and teamName.
 *
 * Imports nothing from Nodstep but the channel interface.
 */
import { z } from 'zod';
import type { Channel, ChannelContext, ChannelModule, ChatClick, ChatContent, ChatLine, ChatTarget, HookResult } from '@nodstep/channel-sdk';
import { authTest, plain, post, shareFiles, SlackError, typedText, updateMessage, uploadFiles, usersInfo } from './api';
import { checkSlackSignature, directMessage } from './verify';

/** The buttons under an approval. Their value is the approval's id. */
export const APPROVE = 'approval_approve';
export const REJECT = 'approval_reject';

/** Slack shows at most 3000 characters in one block of text. */
const fit = (text: string): string => (text.length > 2900 ? text.slice(0, 2899) + '…' : text);
const section = (text: string) => ({ type: 'section', text: { type: 'mrkdwn', text: fit(text) } });

/** An address Slack shows as a link as it is written, with nothing in it Slack would read as markup. */
const LINKABLE = /^https?:\/\/[^\s<>|]+$/;

/** Plain text as Slack shows it: escaped, with bold lines between asterisks and links as written. */
const render = (lines: ChatLine[]): string =>
  lines
    .map((line) =>
      typeof line === 'string' ? plain(line) : 'bold' in line ? '*' + plain(line.bold) + '*' : plain(line.text) + (LINKABLE.test(line.link) ? line.link : plain(line.link)),
    )
    .join('\n');

const EventBody = z.object({ type: z.string(), challenge: z.string().optional(), team_id: z.string().optional(), event_id: z.string().max(200).optional(), event: z.unknown().optional() });

const Click = z.object({
  type: z.literal('block_actions'),
  team: z.object({ id: z.string() }),
  user: z.object({ id: z.string() }),
  channel: z.object({ id: z.string() }),
  message: z.object({ ts: z.string(), thread_ts: z.string().optional(), blocks: z.array(z.unknown()).optional() }),
  actions: z.array(z.object({ action_id: z.string(), value: z.string().optional() })).min(1),
});

/**
 * What the Slack app must be: a bot people message directly, told about
 * those messages and about button clicks, and nothing more. It cannot read
 * channels.
 */
function manifest(ctx: ChannelContext): string {
  return JSON.stringify(
    {
      display_information: { name: 'Nodstep', description: 'Start jobs and answer approvals in Nodstep.' },
      features: {
        app_home: { home_tab_enabled: false, messages_tab_enabled: true, messages_tab_read_only_enabled: false },
        bot_user: { display_name: 'Nodstep', always_online: true },
      },
      oauth_config: { scopes: { bot: ['chat:write', 'files:write', 'im:history', 'users:read', 'users:read.email'] } },
      settings: {
        event_subscriptions: { request_url: ctx.appUrl('/api/channels/slack/hooks/events'), bot_events: ['message.im'] },
        interactivity: { is_enabled: true, request_url: ctx.appUrl('/api/channels/slack/hooks/interactions') },
        org_deploy_enabled: false,
        socket_mode_enabled: false,
        token_rotation_enabled: false,
      },
    },
    null,
    2,
  );
}

const TOKEN = /^xoxb-[A-Za-z0-9-]{1,300}$/;
const SIGNING_SECRET = /^[a-f0-9]{16,64}$/i;

function create(ctx: ChannelContext): Channel {
  const settings = () => ctx.settings();
  const token = () => settings()?.botToken;

  /** Refuse anything Slack did not sign with this company's signing secret. */
  function unsigned(request: { headers: Record<string, string | string[] | undefined>; body: string }): HookResult | null {
    const secret = settings()?.signingSecret;
    if (!secret) return { refused: 'not connected', message: 'Slack is not connected.' };
    const check = checkSlackSignature(secret, request.headers, request.body);
    return check.ok ? null : { refused: check.reason, message: 'Not from Slack.' };
  }

  return {
    workspace: () => {
      const saved = settings();
      return saved?.teamId ? { id: saved.teamId, name: saved.teamName || saved.teamId } : null;
    },

    setup: () => ({
      about:
        'People can send Nodstep a direct message in Slack to start a job, as they do by email, and answer approvals with buttons. Each person first links their own Slack account from a link the bot gives them, signed in here. Nodstep reads only direct messages sent to it, never channels.',
      fields: [
        { key: 'botToken', label: 'Bot User OAuth Token', secret: true, required: true, placeholder: 'xoxb-…' },
        { key: 'signingSecret', label: 'Signing Secret', secret: true, required: true },
      ],
      steps: [
        {
          text: 'At api.slack.com/apps, choose Create New App, then "Paste a manifest". Pick your workspace and paste this description. It asks for the least Slack allows: direct messages with the bot, and sharing a job\'s files in them.',
          copy: { label: 'Copy the app description', value: manifest(ctx) },
        },
        { text: 'In the new app, open Install App and install it to your workspace. Copy the Bot User OAuth Token it shows into the first box below.' },
        { text: 'Open Basic Information, show the Signing Secret and copy it into the second box. Save.' },
        { text: 'Back in Slack, open Event Subscriptions and press Retry next to the address, so Slack checks it can reach Nodstep. It can only do that after you have saved here.' },
      ],
      details: [
        { label: 'Where Slack sends messages', value: ctx.appUrl('/api/channels/slack/hooks/events') },
        { label: 'Where Slack sends button clicks', value: ctx.appUrl('/api/channels/slack/hooks/interactions') },
      ],
      notes: [
        'Connected before Nodstep could send files in Slack? In the Slack app, open OAuth & Permissions, add the bot permission files:write, and reinstall the app. Until then, people get files by email instead.',
      ],
      needsPublicAddress: true,
    }),

    async test(input) {
      const botToken = input.botToken?.trim() ?? '';
      if (!TOKEN.test(botToken)) return { ok: false, error: 'Give the Bot User OAuth Token from Slack. It starts with xoxb-.' };
      if (input.signingSecret && !SIGNING_SECRET.test(input.signingSecret.trim())) return { ok: false, error: 'Give the Signing Secret from Slack: a row of letters a-f and digits.' };
      try {
        const who = await authTest(botToken);
        return { ok: true, workspace: { id: who.teamId, name: who.teamName }, detail: 'the bot "' + who.botName + '" in ' + who.teamName, values: { teamId: who.teamId, teamName: who.teamName } };
      } catch (err) {
        return { ok: false, error: err instanceof SlackError ? err.message : 'Slack could not be reached.' };
      }
    },

    hooks: {
      /** Messages people send the bot. Slack waits three seconds, so they are kept for the worker. */
      async events(request) {
        const refused = unsigned(request);
        if (refused) return refused;
        const body = EventBody.parse(JSON.parse(request.body));
        // Slack asks this once, when the address is entered in the app's settings.
        if (body.type === 'url_verification') return { reply: { challenge: body.challenge ?? '' } };
        if (body.team_id !== settings()?.teamId) {
          return { refused: 'another workspace', message: 'Not from this company\'s Slack workspace.', detail: { teamId: body.team_id ?? null } };
        }
        // Only direct messages typed by a person are kept. Slack is told "received" for the rest, or it would send them again.
        const keep = body.type === 'event_callback' && body.event_id && directMessage(body.event);
        return { reply: { ok: true }, queue: keep ? [{ eventId: body.event_id!, payload: body.event }] : [] };
      },

      /** Button clicks. Answered with nothing: what happened is shown by changing the message. */
      async interactions(request) {
        const refused = unsigned(request);
        if (refused) return refused;
        let payload: unknown = null;
        try {
          payload = JSON.parse(new URLSearchParams(request.body).get('payload') ?? 'null');
        } catch {
          // Not a click as Slack sends them: nothing to do.
        }
        const parsed = Click.safeParse(payload);
        if (!parsed.success || parsed.data.team.id !== settings()?.teamId) return { reply: '' };
        const click = parsed.data;
        const { action_id: action, value } = click.actions[0]!;
        if ((action !== APPROVE && action !== REJECT) || !value) return { reply: '' };
        return {
          reply: '',
          click: {
            person: click.user.id,
            action: action === APPROVE ? 'approve' : 'reject',
            itemId: value,
            conversation: click.channel.id,
            message: click.message.ts,
            thread: click.message.thread_ts ?? null,
            context: { blocks: click.message.blocks ?? [] },
          },
        };
      },
    },

    message(payload) {
      const dm = directMessage(payload);
      return dm ? { person: dm.user, conversation: dm.channel, message: dm.ts, thread: dm.threadTs, text: typedText(dm.text) } : null;
    },

    async send(to: ChatTarget, content: ChatContent) {
      // Files first: should Slack refuse them, nothing has been posted.
      const uploaded = await uploadFiles(token(), content.files ?? []);
      const text = render(content.lines);
      const threadTs = 'person' in to ? undefined : to.thread;
      const blocks = content.asks
        ? [
            section(text),
            ...(content.asks.buttons
              ? [
                  {
                    type: 'actions',
                    elements: [
                      { type: 'button', style: 'primary', action_id: APPROVE, value: content.asks.itemId, text: { type: 'plain_text', text: 'Approve' } },
                      { type: 'button', style: 'danger', action_id: REJECT, value: content.asks.itemId, text: { type: 'plain_text', text: 'Reject' } },
                    ],
                  },
                ]
              : []),
          ]
        : undefined;
      const sent = await post(token(), 'person' in to ? to.person : to.conversation, text, { ...(threadTs ? { threadTs } : {}), ...(blocks ? { blocks } : {}) });
      await shareFiles(token(), sent.channel, uploaded, threadTs);
      return { conversation: sent.channel, message: sent.ts };
    },

    async closeButtons(click: ChatClick, outcome: string) {
      // What the message said stays; its buttons are replaced by what happened.
      const blocks = ((click.context as { blocks?: unknown[] } | undefined)?.blocks ?? []) as { type?: string }[];
      const shown = blocks.find((b) => b.type === 'section');
      await updateMessage(token(), click.conversation, click.message, outcome, [...(shown ? [shown] : []), section('*' + plain(outcome) + '*')]);
    },

    person: (externalUserId) => usersInfo(token(), externalUserId),

    noEmailHelp: 'A system admin can fix this by adding the users:read.email permission to the Slack app (Settings, Chat) and reinstalling it.',
  };
}

const slack: ChannelModule = { id: 'slack', name: 'Slack', version: 'built-in', create };
export default slack;
