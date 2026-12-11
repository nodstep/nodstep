# Writing a chat channel

A chat channel lets people use Nodstep from a chat app: start jobs by
messaging its bot, answer the AI's questions, and decide approvals with
buttons. Slack is built in. Any other chat app can be added as a **chat
channel package**, written and kept in its own repository and added to one
installation's image.

This guide is for developers writing one. How admins set channels up is in
the [technical guide](technical-guide.md#chat-channels).

## Contents

- [What a channel does, and what it does not](#what-a-channel-does-and-what-it-does-not)
- [Trust](#trust)
- [Requirements on the chat app](#requirements-on-the-chat-app)
- [Setting up a project](#setting-up-a-project)
- [The package](#the-package)
- [The interface](#the-interface)
- [Rules every channel must keep](#rules-every-channel-must-keep)
- [A skeleton](#a-skeleton)
- [Trying it out](#trying-it-out)
- [Adding it to an installation](#adding-it-to-an-installation)
- [Versions](#versions)

## What a channel does, and what it does not

A channel only translates between its chat app and Nodstep:

- It checks that a delivery from the chat app is genuine, and hands Nodstep
  the messages and button clicks in it.
- It posts what Nodstep has to say, as the chat app shows it.
- It tells Nodstep a chat account's name and, if the chat app vouches for
  it, its email address.
- It describes its own settings page, and checks the settings an admin
  types in.

Nodstep makes every decision itself: which Nodstep user a chat account
belongs to, what that person may do, how often they may write, what the AI
reads, and when to fall back to email. A channel never sees a Nodstep user,
a permission or a job, and cannot start, approve or change anything on its
own.

What Nodstep does with a channel:

- **Messages.** Only a person's direct conversation with the bot is read.
  A new message is a new request. Nodstep answers in a thread under it, and
  replies in that thread concern that request or its job.
- **Linking.** Nothing a chat account writes is read by the AI or acted on
  until its owner has linked it. The first time an account writes, Nodstep
  answers with a single-use link to Nodstep. The person opens it while
  signed in, and it is linked only if the address the channel gives for the
  account is theirs.
- **Notices.** Approvals, questions and results go to linked people in the
  chat app. An approval offers Approve and Reject buttons where it can be
  decided outside Nodstep. Everyone else, and anything the channel cannot
  deliver, goes by email.
- **Limits.** Each person's messages are acted on at most 60 times an hour.
  Deliveries to a channel's addresses are limited to 600 a minute from one
  address.

## Trust

A channel package is server code. It runs inside the Nodstep web server and
worker with their full rights: it can read the database, the encryption key
and every other company's data. The interface is the contract a channel is
written against, not a sandbox.

So:

- An installation adds only channels whose authors it trusts as much as
  Nodstep's own.
- Packages are loaded only from the channels directory (`/app/channels` in
  the Docker image), once, when the server and the worker start. Nothing in
  the web UI, the API, the database or the data folder can add one.
- Nothing in the directory is loaded unless the user Nodstep runs as could
  not have changed it. The directory, each package's folder, and every file
  and folder in it must not belong to that user, and nobody else may write
  to them. A package may hold no links. In practice: root owns them, and
  Nodstep does not run as root.
- Nodstep logs each package it loads with the SHA-256 of its entry file,
  and shows it to admins under **Settings, Chat**, so an unexpected change
  is visible.

A channel's own duties follow from this: see
[Rules every channel must keep](#rules-every-channel-must-keep).

## Requirements on the chat app

- **Deliveries by HTTP.** The chat app must send messages and button clicks
  to an address of Nodstep's (a webhook), as `application/json` or
  `application/x-www-form-urlencoded`, at most 256 KB each. Nodstep keeps no
  open connection to a chat app, so an app that only offers a socket or
  polling cannot be a channel.
- **Signed deliveries.** Each delivery must carry something only the chat
  app and the channel know, usually a signature of the body with a shared
  secret, and say which workspace it comes from.
- **A bot people can message directly,** and an API to post to that
  conversation and in a thread under a message.
- **Buttons** on a message, with a value the channel chooses, if approvals
  are to be decided in the chat app. Without them, approvals arrive with a
  link to Nodstep.
- **Files,** if the **Tell people** action is to send files there. Without
  them, those messages go by email.
- **A verified email address** per account, if people are to link their
  accounts. Without one, no account can be linked. See
  [The email address](#the-email-address).

## Setting up a project

The interface is the package `@nodstep/channel-sdk`. It is not on npm. Each
Nodstep release carries it as a file, `nodstep-channel-sdk-<version>.tgz`.
Install it from the release of the Nodstep version you build for:

```sh
npm install --save-dev https://github.com/nodstep/nodstep/releases/download/v0.8.1/nodstep-channel-sdk-0.8.1.tgz
```

It holds the interface's types and one helper, `lineText`. Bundle the
channel, with everything it uses, into one ES module for Node.js 22, for
example with esbuild:

```sh
npx esbuild src/channel.ts --bundle --platform=node --target=node22 --format=esm --outfile=dist/channel.js
```

## The package

A package is a folder named by the channel's id, holding a `channel.json`
and the bundled module:

```
example-chat/
  channel.json
  channel.js
```

```json
{ "id": "example-chat", "version": "1.2.0", "nodstep": "0.8.1", "entry": "channel.js" }
```

| Field | What it is |
| --- | --- |
| `id` | Lower-case letters, digits and hyphens, starting with a letter, at most 40 characters. The same as the folder's name and the module's `id`. Stored with every linked account, message and audit entry, so never change it. |
| `version` | The channel's own version. The same as the module's `version`. |
| `nodstep` | The Nodstep version the channel was built for: the version of `@nodstep/channel-sdk` it was built with. See [Versions](#versions). |
| `entry` | The module's file name, in the same folder, ending in `.js` or `.mjs`. |

The module's default export is the channel:

```ts
export default { id: 'example-chat', name: 'Example Chat', version: '1.2.0', create } satisfies ChannelModule;
```

`name` is the chat app's name as people know it. Nodstep uses it in what it
says, such as "link this Example Chat account".

A package that is not right is skipped, and the reason is logged and shown
to admins. Nodstep checks, in this order:

1. The folder name, and `channel.json` with its fields.
2. The `nodstep` version, before any of the package's code runs.
3. That no channel with the same id is installed already.
4. The entry, and every file and folder in the package, as in [Trust](#trust).
5. That the module loads, and names the same id and version.
6. That `create` returns every part of the interface.

## The interface

The full interface, with a comment on every part, is in the SDK's
`index.d.ts`. This section says what each part is for.

### create(ctx)

Called once in each process, the web server and the worker. It returns the
channel. `ctx` gives it:

- `settings()`: the current company's settings for this channel, secrets
  decrypted, or null while it is not connected. **Read it on every use,**
  never once in `create`: an admin can change the settings at any time, and
  when Nodstep hosts several companies, each has its own.
- `company()`: a key for the company the code is working for, for anything
  kept per company, such as a cached access token.
- `appUrl(path)`: an address in this installation, for example
  `ctx.appUrl('/api/channels/example-chat/hooks/events')`.

Start nothing in `create`: no timers, no connections. Everything a channel
does happens when Nodstep calls it.

### Settings: setup, test and workspace

An admin connects the channel under **Settings, Chat**. `setup(state)`
describes that page, as plain text:

- `about`: what connecting it gives people, in a sentence or two.
- `fields`: what the admin fills in. A `secret` field is kept encrypted and
  never shown again. A field's key may not be `secret`.
- `steps`: what to do in the chat app, in order. A step can carry a value to
  copy, such as the addresses to deliver to or an app description.
- `details` and `notes`: shown once connected.
- `needsPublicAddress`: whether the chat app delivers over the internet, so
  Nodstep needs a public `https` address. `state.publicAddress` says whether
  it has one.

`test(input)` checks what the admin typed, by asking the chat app, without
saving it. Nodstep saves the settings only when it answers `ok: true`. Any
`values` it returns, such as the workspace's id, are saved with them and
come back through `ctx.settings()`. `values` are stored as they are, not
encrypted, so never put a secret in them. `test` never throws: it answers
`ok: false` with an error the admin can act on.

`workspace()` gives the connected workspace's id and name, from the
settings. When the id changes, Nodstep removes every person's link, as the
people in another workspace are other people.

### Hooks

`hooks` are the addresses the chat app delivers to. A hook named `events` is
reached at `POST /api/channels/<id>/hooks/events`. Hook names follow the
same rule as ids. A hook is called only while the channel is connected. It
gets the request's headers and its body, exactly as sent, as text.

**Every hook first checks that the request comes from the chat app, and
from the connected workspace,** and answers `{ refused: '<why>' }` if not.
Nodstep then answers 401 and records the refusal in the audit log. Nothing
in a request may be believed, or acted on, before that check.

Then it answers with any of:

- `reply`: what the chat app expects back, such as a challenge it sends
  when the address is set up. Nothing gives an empty answer.
- `queue`: messages for the worker, each with the id the chat app gives the
  delivery. Chat apps send a delivery again when they are not answered in
  time, and Nodstep keeps only the first with each id, so use the chat
  app's own id, never one made up. Answer at once and leave the work to the
  worker: chat apps wait only a few seconds.
- `click`: a button click. Nodstep handles it before answering.

What is queued is stored in Nodstep's database until the worker handles it,
so queue only the message itself: no secrets, no headers.

### message(payload)

Turns a queued payload into a `ChatInbound`, or null. Nodstep calls it when
the hook queues the payload and again when the worker handles it, so it must
give the same answer each time.

Answer null for anything that is not a direct message typed by a person to
the bot: messages from bots (this one's own included), edits, deletions,
joins, and messages in group conversations. `text` is what the person typed
as they saw it, with the chat app's own markup undone: a link shown as a
word becomes the word and its address, escaped characters become the
characters.

### send(to, content)

Posts a message and returns where it went. `to` is either a person, meaning
their direct conversation with the bot, or a conversation and optionally a
message to reply under.

`content` is structured, never markup:

- `lines`: text, a bold line, or text followed by a link. A line may hold
  line breaks.
- `asks`: the message is about an approval or a question, with its id. With
  `buttons: true`, show Approve and Reject buttons whose value carries
  `itemId`, so a click can name it.
- `files`: files to send with it.

See [Everything or nothing](#everything-or-nothing) and
[Escaping](#escaping).

### Clicks and closeButtons

A hook that receives a button click returns it as `click`: who pressed
which button (`approve` or `reject`), the item id from the button's value,
and where the message is. Anything the channel needs later, such as a
response address the chat app gave with the click, goes in `context`.

Nodstep decides the click exactly as it decides one in the web UI: the
account must be linked, and the approval must be that person's to decide,
still waiting, and allowed outside the web UI. A click on an out-of-date or
forged button decides nothing.

`closeButtons(click, outcome)` then replaces the message's buttons with the
outcome, such as "You approved this.", so they cannot be pressed again. It
may throw where the chat app no longer allows changing the message.

### person(id)

The name and email address of a chat account. It never throws: when the
chat app cannot say, it answers the account's id as its name, and no
address. See [The email address](#the-email-address).

When the chat app refused to describe the account at all (a withdrawn
token, a missing permission, the app unreachable), `person` also answers
`emailProblem`: the chat app's own reason, in words an admin can act on.
Nodstep says it to the person linking their account and writes it in the
server's log.

`noEmailHelp`, if given, is said to someone linking their account when
`person` gives no address and no `emailProblem`: for example, which
permission the admin must give the app.

## Rules every channel must keep

### Check every delivery

As in [Hooks](#hooks): the signature, or whatever proves the delivery comes
from the chat app, and the workspace, before anything else. Compare secrets
and signatures in constant time (`crypto.timingSafeEqual`). If the chat app
puts a time in its signature, refuse deliveries older than a few minutes, so
an old delivery cannot be sent again.

### The email address

An account is linked to the Nodstep user whose email address `person` gives
for it. That is what stops one person from linking someone else's account,
so give an address only if the chat app guarantees that it belongs to the
account: one the chat app has verified, which only the account's owner or
the workspace's administrators can set. Give none for an address people can
type in for themselves, and none rather than a guess. Lower-case it.

### Everything or nothing

Either everything in `content` arrives, files included, or `send` throws
before anything is shown. When it throws, Nodstep sends the whole message by
email instead. A message posted without its files, or files posted without
their message, cannot be repaired. Upload the files first, and post the
message only once they are all uploaded.

### Escaping

Everything in `content` is plain text, and much of it comes from people and
from the AI: names, job titles, a reason someone gave. Escape every
character the chat app reads as markup, so that nothing in it can become
formatting, a mention, or a link dressed as something else. Show a link as
its address, written out, after its text: never as a label that hides the
address. Show the address as a link only if it is a plain `https://` or
`http://` address with nothing in it the chat app reads as markup.

The same applies to what `setup` returns: the settings page shows it as
plain text.

### Keep companies apart

When Nodstep hosts several companies, one channel serves them all. Never
keep anything about a company in a module-level variable: key it by
`ctx.company()`, and read the settings through `ctx.settings()` each time.

### Keep secrets out of what Nodstep shows

Errors that `test` returns and errors `send` throws can reach admins and the
log. Never put a token, a secret or a message's contents in them.

### Conversation ids

A `conversation` id may not contain a dot: Nodstep joins it with the
message id to name a message.

## A skeleton

The outline of a channel for an imaginary chat app, "Example Chat", that
signs each delivery with a shared secret and has a JSON API. The parts that
talk to the chat app are left to write.

```ts
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Channel, ChannelContext, ChannelModule, ChatContent, ChatInbound, ChatLine, HookRequest } from '@nodstep/channel-sdk';

const API = 'https://chat.example.com/api';

/** Plain text as Example Chat shows it: its markup characters escaped. */
const plain = (text: string) => text.replace(/[\\*_`<>[\]]/g, (c) => '\\' + c);
const LINKABLE = /^https?:\/\/[^\s<>()[\]]+$/;
const render = (line: ChatLine) =>
  typeof line === 'string' ? plain(line) : 'bold' in line ? '*' + plain(line.bold) + '*' : plain(line.text) + (LINKABLE.test(line.link) ? line.link : plain(line.link));

function create(ctx: ChannelContext): Channel {
  /** Why a request is not from Example Chat's connected workspace, or null. */
  function refused(request: HookRequest, body: { workspace?: unknown } | null) {
    const settings = ctx.settings();
    if (!settings) return { refused: 'not connected' };
    const given = Buffer.from(String(request.headers['x-example-signature'] ?? ''));
    const wanted = Buffer.from(createHmac('sha256', settings.signingSecret).update(request.body).digest('hex'));
    if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) return { refused: 'bad signature' };
    if (body?.workspace !== settings.workspaceId) return { refused: 'another workspace' };
    return null;
  }

  function message(payload: unknown): ChatInbound | null {
    // Only a direct message typed by a person; anything else is null.
    return null;
  }

  return {
    workspace() {
      const settings = ctx.settings();
      return settings ? { id: settings.workspaceId, name: settings.workspaceName } : null;
    },
    setup: () => ({
      about: 'People can message the Nodstep bot in Example Chat to start a job, and answer approvals with buttons.',
      fields: [
        { key: 'botToken', label: 'Bot token', secret: true, required: true },
        { key: 'signingSecret', label: 'Signing secret', secret: true, required: true },
      ],
      steps: [
        { text: 'In Example Chat, create a bot, and set its event address to:', copy: { label: 'Event address', value: ctx.appUrl('/api/channels/example-chat/hooks/events') } },
        { text: 'Copy its token and signing secret here, and save.' },
      ],
      needsPublicAddress: true,
    }),
    async test(input) {
      // Ask Example Chat which workspace the token belongs to, without saving anything.
      return { ok: false, error: 'Example Chat did not accept the token.' };
    },
    hooks: {
      async events(request) {
        let body: { workspace?: unknown; id?: unknown; event?: unknown } | null = null;
        try {
          body = JSON.parse(request.body);
        } catch {}
        const no = refused(request, body);
        if (no) return no;
        return { reply: { ok: true }, queue: message(body!.event) ? [{ eventId: String(body!.id), payload: body!.event }] : [] };
      },
    },
    message,
    async send(to, content: ChatContent) {
      // Upload the files first: if one fails, throw before posting anything.
      const text = content.lines.map(render).join('\n');
      throw new Error('Not written yet.');
    },
    async closeButtons(click, outcome) {},
    async person(id) {
      // The verified address only, lower-cased; none when Example Chat does not vouch for one.
      return { name: id, email: null };
    },
  };
}

export default { id: 'example-chat', name: 'Example Chat', version: '1.0.0', create } satisfies ChannelModule;
```

A complete channel, small enough to read in one sitting, is the package
Nodstep's own tests use:
[`apps/api/test/fixtures/channels/example-chat`](../apps/api/test/fixtures/channels/example-chat/channel.js).
It keeps what it sends in memory instead of talking to a chat app. Slack's
channel, in [`apps/api/src/channels/slack`](../apps/api/src/channels/slack),
talks to a real one.

## Trying it out

Run Nodstep from source as in the technical guide's
[Development](technical-guide.md#development) section, with the package in a
folder that root owns:

```sh
sudo mkdir -p /opt/nodstep-channels/example-chat
sudo cp channel.json dist/channel.js /opt/nodstep-channels/example-chat/
sudo chmod -R go-w /opt/nodstep-channels
```

Add `CHANNELS_DIR=/opt/nodstep-channels` to the `.env` at the root of the
Nodstep repository, which both the server and the worker read, and start
them. Each says in its log which packages it loaded, and why it skipped any
others. Copy the package again after each build, and restart both: a
package is loaded only at start-up. The chat app needs to reach Nodstep, so
while developing, a tunnel to your computer gives it a public address.

## Adding it to an installation

Build an image that adds the package to Nodstep's own, with a Dockerfile
next to the package:

```dockerfile
ARG BASE=nodstep
FROM ${BASE}
USER root
COPY channel.json dist/channel.js /app/channels/example-chat/
RUN chown -R root:root /app/channels && chmod -R go-w /app/channels
USER node
```

With Docker Compose, a `docker-compose.override.yml` next to Nodstep's
`docker-compose.yml` runs the app and the worker from that image:

```yaml
services:
  app:
    image: nodstep-example-chat
    build: !reset null
  worker:
    image: nodstep-example-chat
```

Then, for each new version of Nodstep or of the channel, build Nodstep's
image, the image with the package on top, and start them:

```sh
docker compose -f docker-compose.yml build app
docker build -t nodstep-example-chat --build-arg BASE=nodstep path/to/example-chat
docker compose up -d
```

An admin then connects it under **Settings, Chat**. One chat app is used at
a time: to switch from Slack, disconnect Slack first.

To take a channel out, build without it, or remove the override file. Its
settings and people's links are kept, so it works again if it is put back.
Until then, people are told by email, and the settings page offers to
remove its settings, which lets another chat app be connected.

## Versions

The SDK carries Nodstep's own version number, and a channel's `nodstep`
names the version it was built for. Nodstep loads a channel only if that
version is:

- no newer than its own, as the channel may need something it does not
  have;
- no older than the oldest version whose channels it still works with.

That oldest version is raised only by a release that changes the interface
in a way that breaks channels built for an older one. Nodstep's changelog
says so plainly when it does. Then rebuild the channel with that version's
SDK.

So build each release of a channel with the SDK of the oldest Nodstep
version it should run on, and rebuild it when the changelog says the
interface changed.
