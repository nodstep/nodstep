/**
 * A chat channel package for tests, as one built in its own repository would
 * be: one self-contained ES module that imports nothing from Nodstep. It
 * keeps what it sends in globalThis.exampleChat instead of a chat app.
 *
 * Requests are signed: header x-example-signature, the HMAC-SHA256 of the
 * body with the app secret, in hex.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

const state = (globalThis.exampleChat ??= { sent: [], closed: [], people: {}, refuseFiles: false, count: 0 });

function create(ctx) {
  const settings = () => ctx.settings();

  /** Refuse anything not signed with this company's app secret, or from another workspace. */
  function check(request, body) {
    const s = settings();
    if (!s) return { refused: 'not connected' };
    const given = Buffer.from(String(request.headers['x-example-signature'] ?? ''));
    const wanted = Buffer.from(createHmac('sha256', s.appSecret).update(request.body).digest('hex'));
    if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) return { refused: 'bad signature', message: 'Not from Example Chat.' };
    if (body?.workspace !== s.workspaceId) return { refused: 'another workspace', detail: { workspace: body?.workspace ?? null } };
    return null;
  }
  const parse = (text) => {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  };
  const message = (p) =>
    p && p.type === 'message' && typeof p.user === 'string' && typeof p.conversation === 'string' && !p.conversation.includes('.') && typeof p.id === 'string' && typeof p.text === 'string'
      ? { person: p.user, conversation: p.conversation, message: p.id, thread: typeof p.thread === 'string' ? p.thread : null, text: p.text }
      : null;

  return {
    workspace: () => {
      const s = settings();
      return s ? { id: s.workspaceId, name: s.workspaceName } : null;
    },
    setup: () => ({
      about: 'Example Chat, for tests.',
      fields: [
        { key: 'appId', label: 'App ID', secret: false, required: true },
        { key: 'appSecret', label: 'App secret', secret: true, required: true },
      ],
      steps: [{ text: 'Make an app in Example Chat.' }],
      needsPublicAddress: false,
    }),
    test: async (input) =>
      input.appId && input.appSecret
        ? { ok: true, workspace: { id: 'W-' + input.appId, name: 'Workspace ' + input.appId }, detail: 'app ' + input.appId, values: { workspaceId: 'W-' + input.appId, workspaceName: 'Workspace ' + input.appId } }
        : { ok: false, error: 'Give the app id and secret.' },
    hooks: {
      async events(request) {
        const body = parse(request.body);
        const refused = check(request, body);
        if (refused) return refused;
        return { reply: { ok: true }, queue: message(body.message) ? [{ eventId: String(body.id), payload: body.message }] : [] };
      },
      async clicks(request) {
        const body = parse(request.body);
        const refused = check(request, body);
        if (refused) return refused;
        const c = body.click;
        return { reply: '', click: { person: c.user, action: c.action, itemId: c.itemId, conversation: c.conversation, message: c.message, thread: c.thread ?? null } };
      },
    },
    message,
    async send(to, content) {
      if (content.files?.length && state.refuseFiles) throw new Error('Example Chat refuses files.');
      const conversation = 'person' in to ? 'D-' + to.person : to.conversation;
      const id = 'm' + ++state.count;
      state.sent.push({ conversation, thread: 'thread' in to ? (to.thread ?? null) : null, message: id, content });
      return { conversation, message: id };
    },
    async closeButtons(click, outcome) {
      state.closed.push({ conversation: click.conversation, message: click.message, outcome });
    },
    async person(id) {
      return state.people[id] ?? { name: id, email: null };
    },
  };
}

export default { id: 'example-chat', name: 'Example Chat', version: '1.0.0', create };
