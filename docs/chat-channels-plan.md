# Plan: chat channels

Status: all five phases are built (see "Progress" at the end).

## Goal

Today Slack is the only chat app Nodstep can talk to, and it is wired into
the core: the users table, the delivery rules, notification settings, the
worker, the web UI and the `tell_people` action all name Slack.

This plan turns Slack into the first **chat channel** behind one interface,
so that:

1. The core never names a chat app. It knows "the company's chat channel",
   and email.
2. Other chat apps can be added as **channel packages**, including packages
   kept in a separate repository and added to one installation's image only.
3. A channel package can be removed again without breaking Nodstep: people
   are then told by email, and nothing else changes.

Slack users must see no change in behaviour, and existing Slack apps must
keep working without being reconfigured.

Out of scope: building any channel other than Slack.

## Decisions

| # | Decision | Why |
| --- | --- | --- |
| D1 | Channel packages are **chosen when the image is built**, never installed from the web UI, the API, the database or the data volume. | A channel runs inside the server with its full rights. Only whoever builds and runs the server may decide what code it runs. A runtime install path would let a compromised admin account, or a bad upload, run code with access to every company's data. |
| D2 | **One chat channel active per company** at a time. Links are kept per channel, so switching back keeps them. | Keeps the rule for who is told where simple: the way they asked, otherwise chat if linked, otherwise email. Nothing in the data model stops allowing more later. |
| D3 | The core passes channels **structured content** (title, lines, link, buttons, files), never markup. Each channel escapes for its own format. | Today the core builds Slack markup in several places. With plain content, escaping lives in one place per channel, and a name or AI text cannot dress itself up as a link. |
| D4 | Channels **own no database tables** and ship no migrations. The core has generic tables; a channel keeps its own details in a JSON column. | Adding or removing a channel never needs a migration, so removal can never leave the schema in a broken state. |
| D5 | The core keeps every security decision: who a chat account is, what they may do, limits, audit, email fallback. A channel only translates between its chat app and the core. | A channel package written elsewhere cannot weaken a permission check, because it never makes one. |
| D6 | External channels are set up **in the web UI only**. Slack keeps its `SLACK_*` environment variables as a fallback. | The environment and tenants-file settings are a closed, checked list, so a typo is caught. Opening that list to names each package invents would lose that check. |
| D7 | Slack stays built in, but goes through the same interface and registry as an external package, and may import only the interface. | Proves the interface is complete, and keeps the core honest. |

## Trust model (read before building)

A channel package is server code. The small context object the core hands it
is a **stability contract, not a sandbox**: Node.js cannot stop in-process code
from reaching the database or the encryption key. So:

- Channels load only from one directory inside the image (default
  `/app/channels`), owned by root and not writable by the `node` user that runs
  Nodstep. Never from `DATA_DIR`, never from a path stored in the database.
- They load once, at start-up. There is no endpoint that loads, reloads or
  uploads a channel.
- At start-up Nodstep logs each channel's id, version, interface version and
  the SHA-256 of its entry file. System admins see the same list under
  Settings, so an unexpected package is visible.
- The developer guide says plainly that installing a channel package means
  trusting its authors as much as Nodstep's own.

## The interface

A new package, `packages/channel-sdk` (`@nodstep/channel-sdk`): TypeScript
types, plus small pure helpers such as a timing-safe compare and a
request-age check. A channel package needs it at build time only.

Sketch as first proposed. The interface as built is in
`packages/channel-sdk/src/index.ts`, and differs in the details listed under
"Progress":

```ts
export const CHANNEL_API_VERSION = 1;

export interface ChannelModule {
  apiVersion: 1;
  id: string;            // lower-case, e.g. "slack"; also the message and audit prefix
  name: string;          // as people know it, e.g. "Slack"
  version: string;
  create(ctx: ChannelContext): Channel;   // once per company
}

export interface ChannelContext {
  /** This company's saved settings for the channel, secrets decrypted. Null until connected. */
  settings(): Promise<Record<string, string> | null>;
  appUrl(path: string): string;
  /** Whether chat services on the internet can reach this installation. */
  publicAddress(): boolean;
  /** The core's guarded fetch, for any address an admin typed. */
  fetch: typeof fetch;
  log(line: string): void;
}

export interface Channel {
  /** What the settings page shows: fields to fill in, values to copy, steps, warnings. */
  describe(state: SetupState): SetupDescription;
  /** Check typed settings against the chat service. Returns who it connects to. */
  test(input: Record<string, string>): Promise<{ ok: true; workspace: string; extra?: Record<string, string> } | { ok: false; error: string }>;

  /** Inbound HTTP, under /api/channels/<id>/hooks/<hook>. Must check the request is genuine before anything else. */
  hooks: Record<string, (req: RawRequest) => Promise<HookResult>>;

  /** Send to a person (their direct conversation) or into a thread. Either delivers everything, files included, or throws before anything shows. */
  send(to: ChatPlace | { person: string }, content: ChatContent): Promise<ChatPlace>;
  /** Replace a message's buttons with what happened. May throw where the chat service no longer allows it. */
  closeButtons(at: ChatPlace, outcome: string): Promise<void>;

  /** A person's name and email. Email only if the chat service guarantees it belongs to the account, otherwise null. */
  person(externalUserId: string): Promise<{ name: string; email: string | null }>;
}

export type HookResult =
  | { refused: string }                              // core answers 401 and audits
  | { reply: unknown }                               // e.g. a URL check challenge
  | { messages: ChatInbound[]; reply?: unknown }     // core queues them for the worker
  | { click: ChatClick; reply?: (outcome: ClickOutcome) => unknown };

export interface ChatInbound { eventId: string; person: string; place: ChatPlace; text: string }
export interface ChatClick { person: string; action: 'approve' | 'reject'; itemId: string; at: ChatPlace }
export interface ChatPlace { conversation: string; message: string; thread?: string }

export interface ChatContent {
  title?: string;                  // shown bold, e.g. "JOB-12 · Approval needed"
  lines: string[];                 // plain text; the channel escapes it
  buttons?: { itemId: string };    // Approve and Reject for this approval
  files?: { filename: string; contentType: string; content: Buffer }[];
}
```

A channel only reports direct messages a person typed, from its own connected
workspace. Messages from bots, edits, joins and anything from another
workspace are refused or ignored inside the channel. The core then still checks
the chat account is linked to an active user.

## Data changes (one migration, in the core)

| Today | Becomes |
| --- | --- |
| `users.slack_user_id`, `slack_name`, `slack_linked_at` | `chat_accounts (user_id, channel, external_user_id, display_name, linked_at)`, unique on `(channel, external_user_id)` and on `(user_id, channel)`. Slack rows copied with `channel = 'slack'`. The old columns stop being read now and are dropped one release later. |
| `slack_link_tokens` | `chat_link_tokens`, with a `channel` column. Rows copied. |
| `slack_events` | `chat_events`, with a `channel` column, unique on `(channel, event_id)`. Pending rows copied, so nothing waiting is lost in the upgrade. |
| Settings row `slack` | `channel.slack`. Any `channel.<id>` row stores that channel's settings, secrets encrypted with the existing key. |
| Notification choices `{ email, slack }` in the `notifications` settings row and in `users.notifications` | `{ email, chat }`, rewritten in the same migration. |
| `messages.channel`, `approvals.channel` | Same columns, already text. Their TypeScript types widen from `'slack'` to any channel id. Message ids stay `<channel>.<conversation>.<message>`, which is what Slack ids already look like, so stored ids need no rewrite. A channel's conversation id may not contain a dot, or must be encoded. |

Audit action names keep the channel's id as their prefix (`slack.linked`,
`slack.refused`, and so on), so the history reads the same before and after.

## Core changes, by area

**Registry** (`apps/api/src/channels/registry.ts`, new)
- Registers the built-in Slack channel, then loads the packages in the
  channels directory: one folder each, containing a `channel.json` (id,
  version, entry file) and one self-contained ESM bundle.
- Skips, never crashes on: a missing entry, a module that fails to load, a
  wrong `apiVersion`, a duplicate id. Each is logged and shown to admins.
- `activeChannel()` gives the current company's connected channel, or none.

**Inbound** (`gateway/slack/inbound.ts` becomes `gateway/chat/inbound.ts`)
- Everything in it except Slack's wording is generic already: identity first,
  offering a link, the hourly limit, threads standing in for email threads,
  answers to questions, replies to jobs. Move it to the core and feed it
  `ChatInbound`.
- `processSlackEvents` becomes `processChatEvents` over `chat_events`. The
  worker's `slackLoop` becomes `chatLoop`.

**Clicks** (`gateway/slack/interactions.ts` becomes `gateway/chat/clicks.ts`)
- The core links the person, calls `decideApproval` with the channel id, and
  hands the outcome back to the channel to show.

**Linking** (`services/slack-links.ts` becomes `services/chat-links.ts`)
- The same rules: a single-use link that only works for a signed-in user, the
  email check through `channel.person()`, one account per user per channel.
  The account page link becomes `/account#chat=<token>`. `#slack=` is still
  accepted for one release, for links sent just before an upgrade.

**Delivery** (`gateway/deliver.ts`)
- `SlackWhere` becomes `ChatPlace`; `slackAccounts` becomes `chatAccounts`.
  `slackNotice`, `slackSummary`, `slackMessage` and `slackRuleProposal` become
  core functions that build `ChatContent` and call `channel.send`.
- The rules themselves do not change.

**Wording**
- `request-slack.ts` (what a request led to) and the text built in
  `notice-slack.ts` move to the core as `ChatContent` builders, beside the
  email wording.
- The email gateway's "About your email …" chat message uses the same builder.

**Routes**
- `/api/channels/:id/hooks/:hook` (POST): raw body kept as text, 256 KB limit,
  600 per minute, exempt from the same-origin check (as `/api/slack/*` is
  today), 404 when the channel is not installed or not connected.
- `/api/slack/events` and `/api/slack/interactions` stay as aliases of
  `/api/channels/slack/hooks/events` and `.../interactions`, so existing Slack
  apps need no change.
- `/api/channels` (admin): installed channels with version, state and any load
  problem. `/api/channel-settings/:id` (GET, PUT, DELETE, test) replaces
  `/api/slack-settings`.
- `/api/me/chat` and `/api/users/:id/chat` replace the `slack` ones.

**Settings and config**
- `Section` gains `channel.<id>` keys. A channel's saved settings are read
  through `ctx.settings()`, not through `config`.
- `SLACK_*` stay in `config` and are read only by the Slack channel.
- `settings:reset` takes `channel.<id>` (and still `slack`, as an alias).

**Everything else that names Slack**
- `services/notifications.ts`: `slack: { connected, linked }` becomes
  `chat: { name, connected, linked }`.
- `services/users.ts`: an email change clears every chat account of the person.
- `services/jobs.ts`: `source` and `channel` types widen.
- `actions/builtin/tell-people.ts`: describe "the company's chat app"
  generically; `told[].via` is `"email"` or the channel id.

## Web UI

- **Settings, Chat** (replaces the Slack section): a list of installed
  channels; picking one shows a form drawn from `describe()`. That covers
  fields (text or secret), facts (workspace, linked people), values to copy
  (addresses, an app description), numbered steps and warnings (no public
  address). Plus test, save and disconnect. The page draws it all as plain text.
  A channel never supplies HTML or script to the browser.
  Connecting a second channel first asks to disconnect the current one (D2).
- **Notifications** (Settings and account page): the column is titled with the
  active channel's name, and is shown only when one is connected.
- **Account page**: "Your <channel> account", linking from `#chat=`.
- **Users page**: "<channel>: name" and "Unlink <channel>".
- **Job page**: the approval's channel shown by the channel's name, or its id
  if the channel is no longer installed.

## Removing a channel

| Situation | What happens |
| --- | --- |
| Admin disconnects it | As Slack today: secrets forgotten, links kept, everyone told by email. |
| Package removed from the image while connected | Nodstep starts normally and logs it. The company counts as having no chat channel, so people are told by email, and the hooks answer 404. Settings show "configured, but not installed", with Disconnect. Stored messages, links and history stay. |
| Package reinstalled | Its saved settings and links are used again. |
| Approval buttons already sent in that chat app | Clicks no longer arrive. The approval still waits in the web inbox and by email. |

## Phases (one pull request each)

1. **Data model.** New tables and the migration. Slack code reads and writes
   the new tables, otherwise unchanged. Tests: migration from a database with
   Slack links, pending events and personal notification choices.
2. **Interface and Slack behind it.** `channel-sdk`, the registry with Slack
   only, the generic inbound, clicks, linking and delivery, and the route
   aliases. The existing Slack tests pass with at most changed import paths.
   This is the proof of no behaviour change.
3. **Web UI.** The generic settings, account, users and job pieces.
4. **External packages.** Loading from the channels directory, `channel.json`,
   the version check, the installed-channels list, start-up logging.
   Tests use a **fake channel** fixture, not Slack, through every core flow:
   linking, a request, a notice with buttons, a click, files, falling back to
   email, removal while connected, a wrong interface version, a module that
   throws on load.
5. **Documentation.** The technical guide's Slack section becomes "Chat
   channels", with Slack as one subsection. A new "Writing a chat channel"
   guide covers the interface, the trust model, the "everything or nothing"
   rule for `send`, the email rule for `person`, escaping, and how to build
   an image with a package added.

## Adding a channel package to one installation

A channel kept in its own repository is built into one self-contained file,
then layered on top of the Nodstep image. How, with the Compose override
that runs it, is in
[Writing a chat channel](writing-a-chat-channel.md#adding-it-to-an-installation).

## Settled

1. `@nodstep/channel-sdk` is not published to npm. Each GitHub release carries
   it as a tarball (`nodstep-channel-sdk-<version>.tgz`), which channel
   repositories install from by its address.
2. The interface follows Nodstep's own version: the SDK carries Nodstep's
   version number, and a channel names the Nodstep version it was built for.
   A change that breaks channels is called out in the changelog.
3. The old `users.slack_*` columns and `slack_*` tables are dropped in the
   release after the one that moves the data, so that one release can still
   be rolled back to.

## Progress

**Phase 1 (data model)** is built. The migration empties the old Slack
columns and tables instead of keeping copies: the previous release still
starts, but a link removed after the upgrade cannot come back by rolling back.

**Phase 2 (interface, Slack behind it)** is built. The interface differs from
the sketch above in these ways:

- `ChatLine` also has a link kind, `{ text, link }`: text followed by an
  address in Nodstep that is shown as written. Links carry `&`, which must
  not be escaped like other text.
- `ChatContent.asks` replaces `buttons`: it names the approval or question a
  notice is about, and whether it offers Approve and Reject.
- A hook asks for deliveries to be kept as raw payloads (`queue`), and the
  worker reads them through `channel.message(payload)`, so deliveries kept
  before an upgrade can still be read after it.
- No `describe()` or `test()` yet: they come with the settings page, in
  phase 3. `ctx.fetch` is left out until a channel needs an address an
  admin typed.
- The link a bot sends ends in `#<channel id>=<token>`, so Slack's links are
  unchanged.

**Phase 3 (web UI)** is built. A channel now also has:

- `setup(state)`: what the Chat settings page shows, all plain text: an
  introduction, the fields (secret or not), numbered steps with a value to
  copy, and, once connected, addresses and notes.
- `test(input)`: checks typed settings with the chat app, and says which
  workspace they connect to. It may return extra `values` to save, such as
  the workspace's id, but never one named like a field or `secret`.
- `workspace()` returns `{ id, name }`. The core removes every link when a
  save changes the id.

The core keeps a channel's settings in the `channel.<id>` settings row: the
fields it does not keep secret as they are, and the secret ones encrypted
together under `secret`. Slack's existing rows already have that shape, so no
migration was needed. Slack's `SLACK_*` environment values are read by the
registry, as Slack's fallback, and no longer go through `config` overrides.

The endpoints are `/api/channels`, `/api/channel-settings/:id` (GET, PUT,
DELETE, and `/test`), `/api/me/chat` and `/api/users/:id/chat`. The last one
removes a person's links in every chat app. The bot's link stays
`/account#<channel id>=<token>`. The Slack manifest now gives the
`/api/channels/slack/hooks/...` addresses; the `/api/slack/...` aliases stay
for apps set up before. `/settings/slack` in the web UI goes to
`/settings/chat`.

**Phase 4 (external packages)** is built, in `apps/api/src/channels/packages.ts`:

- Packages load from `CHANNELS_DIR` (default `/app/channels`, empty in the
  Docker image), once, at start-up of the web server and of the worker.
- Nothing loads unless the user Nodstep runs as could not have changed the
  directory, the package's folder, its `channel.json` or its entry file:
  they must not belong to that user, and nobody else may write to them. So
  nothing loads while Nodstep runs as root.
- `channel.json` is `{ id, version, nodstep, entry }`. `nodstep` is the
  version of `@nodstep/channel-sdk` the channel was built with, which is
  always Nodstep's own version (a test checks it). It is checked before any
  of the package's code runs: no newer than this Nodstep, and no older than
  `OLDEST_CHANNEL_VERSION`, which a release that breaks channels raises.
- The folder name, the manifest's id and the module's id must agree, and
  the module's version must match the manifest's. The entry is a plain file
  in the folder, not a link. A package without every part of the interface
  is refused when it is installed.
- A package that fails is skipped and said why, in the log and under
  Settings, Chat; the rest of Nodstep starts as usual. Each loaded package is
  logged and listed with the SHA-256 of its code.
- Settings saved for a channel that is no longer installed are shown with
  a button to remove them. Until then they count as the company's chat app,
  so another cannot be connected, and links stay for if it comes back.
- `pnpm --filter @nodstep/channel-sdk release-pack` builds
  `release/nodstep-channel-sdk-<version>.tgz`, with the compiled code and its
  types, for attaching to the GitHub release.

The test fixture `apps/api/test/fixtures/channels/example-chat` is a channel
package as another repository would build one. It is taken through linking,
a request, an approval with buttons, a click, files, email fallback, and
removal.

Not checked: building the Docker image and layering a package onto it, as
Docker was not available where this was built.

**Phase 5 (documentation)** is written:

- `docs/writing-a-chat-channel.md`, for developers: what a channel does and
  does not, the trust model, what the chat app must offer, the SDK and the
  bundle, `channel.json`, each part of the interface, the rules every
  channel keeps (checking deliveries, the email address, everything or
  nothing in `send`, escaping, keeping companies apart, secrets), a
  skeleton, trying it locally, the image and Compose override, and versions.
  The skeleton was built with the SDK tarball and esbuild outside the
  repository, and loaded by the package loader.
- The technical guide's Slack section is now "Chat channels": what it does
  and account linking for any chat app, Slack as a subsection, and adding a
  package for admins. The rest of the guide says "chat" where any chat app
  is meant.
- The README and the SDK's README point at the new guide.

Writing the guide turned up a gap, closed in the same change: only the
entry file and `channel.json` were checked for who could change them, but
the entry may import other files of its package. Now every file and folder
in a package is checked, a package holding a link anywhere is refused, and
a package may hold at most 200 files and folders.
