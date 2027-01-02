# Changelog

All notable changes to Nodstep are recorded in this file. The project follows
[Semantic Versioning](https://semver.org/); while the version is below 1.0, a
minor release may include changes that need action when upgrading, and these
are called out here.

## Unreleased

### Changed

- The starting group **Business manager** is now called **Manager**. Only the
  name shown changes, on existing installations too: its members, its rights
  and its internal name `business_manager`, which workflows use, stay the
  same. A group you renamed yourself keeps your name.
  The steps of a workflow now name groups as the Groups page does.
- Help texts that said a business manager adds workflows now say a system
  admin does, which is how it works.
- The AI that writes workflows is told the names people see for the starting
  groups, so a description can say "ask the Manager group".
- The **Manager** chosen for a user is now called **Direct manager**, so it is
  not mistaken for the Manager group.
- Workflow definitions name the requester's manager as
  `{"direct_manager": true, "otherwise": "<group>"}`, no longer as
  `{"manager": true, ...}`.

### Upgrading

- Saved workflows are changed to `direct_manager` when the new version starts.
  Nothing needs action, and workflow files with the old `manager` still load.
  Back up the database first: version 0.9.0 and older cannot run the changed
  workflows, so going back needs that backup.

## 0.9.0 (2027-01-01)

### New and changed

- **xAI (Grok)** can be used as the AI provider. Save an xAI key under
  Admin → Settings → AI model, then choose Grok models for the default
  model, the tiers or single steps, beside the other providers' models. Grok
  models are sent text and images, not PDF files: a step that reads PDFs
  needs a Claude, GPT or Gemini model.

### Upgrading

- Nothing needs action. `docker-compose.yml` has a new optional setting,
  `XAI_API_KEY`. It is usually set in the web interface instead.
- Chat channel packages built for 0.8.0 or later keep working.

## 0.8.4 (2026-12-30)

### Security

- **Dependencies with known vulnerabilities are updated.** The library that
  reads emails no longer pulls in domutils, which could use too much CPU or
  overflow on deeply nested HTML (GHSA-42h4-gpjh-8xhf, GHSA-67qx-9g9r-35qr
  and four more). hono (GHSA-fchq-xxfc-3c5m) and minimatch
  (GHSA-p9q2-3w37-w9wr) move to fixed versions.

## 0.8.3 (2026-12-29)

### Fixes

- **Small models on Ollama give up less often on steps they can do.** Ollama
  makes a model write the fields of an answer in alphabetical order, so it had
  to write its question and reason before its result, and a small one then
  asked a person although the request was clear. AI steps now have the fields
  written in the intended order, and a result cannot be left empty.
- **Slow local models get 14 minutes to answer.** A request to an
  OpenAI-compatible server was given up after 5 minutes and sent again from
  the start.
- **Choosing a workflow no longer runs on with a small local model.** The
  model could write a question for minutes until it was cut off. Its length is
  now limited.
- **"Ask the AI" says when the AI could not read a request.** The page showed
  only "Something went wrong on the server." It now says that nothing was
  started, and gives a system admin the reason.
- **A request too long for the AI server says what to do.** Ollama's usual
  context length is too short for writing workflows. The message, the settings
  page and the technical guide now say how to raise it.
- **The workflow builder can draft approval reminders and time limits.** It
  was never told that an approval can remind people, stop waiting after a time
  or pass to someone else, so a request such as "if nobody approves within 2
  days, close it" could not be drafted reliably.
- **Replies say how the AI read a request in a sentence of its own.** Emails,
  chat replies and the web inbox set the AI's own sentence inside another one,
  which read badly.

### Security

- **A dependency with a known vulnerability is replaced.** The library that
  writes Excel files pulled in minimatch 10 (GHSA-c859-jr93-m5j4). Other
  dependencies are updated too.

## 0.8.2 (2026-12-12)

### Fixes

- **A job started from a chat message no longer fails at once.** When the
  first step of a workflow read the request's attachments, the job could
  fail with "That message does not belong to this job." The worker could
  run the step before the message was linked to the job, which happened only
  after the bot had said in the chat that the job started. Email requests
  had the same race, less often. The message now belongs to the job from
  the moment the job exists.
- **Every job an email to a shared mailbox starts can read its
  attachments.** When one email matched several triggers, only the first
  job could read the email's files. The others failed when a step read
  them, and their pages neither listed nor downloaded them. A job can still
  read no other email.

## 0.8.1 (2026-12-11)

### Fixes

- **Slack accounts can be linked again.** Nodstep asked Slack about the
  person writing to the bot in a form Slack ignores, so Slack answered that
  the account did not exist. No Slack account could be linked, and the bot
  named people by their Slack id instead of their name. Nothing needs to
  change in the Slack app.
- **Linking a chat account says why it failed.** When the chat app refuses
  to describe an account, the account page now gives the chat app's own
  reason, such as a withdrawn token, and the server's log records it.
  Before, it always suggested adding the `users:read.email` permission.

### For chat channel authors

- `ChatPerson` has a new optional field, `emailProblem`: the chat app's
  reason when it could not describe an account. Channels built for 0.8.0
  keep working without it.

## 0.8.0 (2026-12-11)

Version 0.7.1 was prepared but not published as a release, so a server on
0.7.0 moves straight to this version, and the changes made for 0.7.1 are
included below. Two of them stop the server from starting until `.env` is
changed: see **Upgrading** before you upgrade.

### Security

- **The database no longer has a default password.** Docker Compose now
  needs `POSTGRES_PASSWORD` in `.env` and does not start without it. A new
  installation makes a random one with one extra line, shown in the README.
  Before, the database password was `nodstep` unless it was changed.
  **When upgrading:** if your `.env` already sets `POSTGRES_PASSWORD`, nothing
  changes. If it does not, your database still has the password `nodstep`.
  Put a new random password in `.env` and set it inside PostgreSQL as the
  technical guide describes under "Database password". Or, to upgrade first
  and change it later, put `POSTGRES_PASSWORD=nodstep` in `.env`.
- **A setup code of your own must be as long as a generated one.** The setup
  page limits attempts per client address, so a short `SETUP_CODE` could be
  guessed from many addresses. It now needs at least 16 characters, not
  counting spaces and hyphens. **When upgrading:** the server does not start
  with a shorter `SETUP_CODE`. Make it longer or, once setup is finished,
  remove it: it is not used after that.
- **Older links end when a password is set.** Setting or changing a password
  now ends every other invitation and reset link sent to that person. Before,
  an unused older link could set the password again until it expired.
- **Only a system admin can start a job with data.** `data` in
  `POST /api/jobs` is what an event from another system fills in, and a
  workflow may rely on it. Anyone else who sends it is refused. The web UI
  never sends it.
- **An email is added to a job only when the job concerns its sender:** they
  asked for it, it waits for them, Nodstep has written to them about it, or
  they are a system admin. Before, any user could add an email and its files
  to any job by putting its number in the subject.
- **The words of refused email are removed after 30 days.** The line on the
  Received email page stays.
- **A download's credentials are not sent to an address another host chose.**
  When a host other than the connector's own sends a download on, the
  connector's credentials are no longer attached, even if the new address is
  on the connector's own server.
- **A connector path parameter may not hold a `.` or `..` part,** plain or
  encoded, such as `../admin`. Values with a slash are still allowed.
- **Answers from other systems are read up to a limit.** Before, an answer was
  read whole and then cut, so a very large one could fill the worker's
  memory.
- **Calls to a sign-in service end after 30 seconds,** so one that never
  answers cannot hold up a sign-in or a renewal.
- **People who do not manage a connector see its address without what follows
  `?`,** where a key is often carried.
- **A page over plain http is not Nodstep's own where Nodstep is served over
  https.** Requests that change something are refused from it.
- **A timeout no longer writes over a decision made at the same moment.**
- **Emails are not printed to the log on a real server.** With no outgoing
  mail server set and `NODE_ENV=production`, the log says only that the email
  was not sent. Before, it held the whole email, including links that sign
  someone in. A development machine still prints them.
- **A short encryption key is warned about at start.** A
  `CONNECTOR_SECRET_KEY` under 32 characters could be guessed by someone
  holding a copy of the database.

### New and changed

- **Add a chat app other than Slack.** Each chat app is now a chat channel,
  and Slack is the one built in. Another chat app can be added as a chat
  channel package without changing Nodstep: a folder placed in the image's
  `/app/channels` (set with `CHANNELS_DIR`), which Nodstep loads at start.
  Nodstep loads a package only when none of its files belongs to the user
  Nodstep runs as and none can be changed by that user or by everyone, and
  it loads none at all when Nodstep runs as root. A package runs with the
  server's own rights, so install only packages you trust. Settings → Chat
  lists each package with its version and the fingerprint (SHA-256) of its
  code, so you can check it is the one you meant to install. One chat app is
  connected at a time.
- **Write a chat channel.** The new guide `docs/writing-a-chat-channel.md`
  describes the interface, the rules a package must follow, and how to add
  one to an installation. Each release now carries the chat channel SDK as
  `nodstep-channel-sdk-<version>.tgz`. A package names the Nodstep version it
  was built for; this release loads packages built for 0.8.0.
- **Slack's settings are under Settings → Chat.** The old address
  `/settings/slack` leads there. A new Slack app is given the addresses
  `/api/channels/slack/hooks/events` and
  `/api/channels/slack/hooks/interactions`; apps set up before keep working
  at `/api/slack/events` and `/api/slack/interactions`. People's linked
  Slack accounts and deliveries not yet handled move to new database tables
  on start. The `SLACK_*` variables still work.
- **Rename a workflow.** A system admin can rename a workflow with the pencil
  beside its name. Each rename is written to the audit log with the old and
  new names.
- **Rules are offered only for workflows in use.** The **Add a rule** form
  lists only workflows whose current version is approved and not retired.
- **A step's input and output are easier to read.** Nested values are set
  under their labels instead of being squeezed into narrow columns, a step
  with nested data uses the card's full width, and lists of simple records
  are shown as tables.
- **A job page stops checking for changes once the job has ended.**
- **Dependencies are updated** to versions without known vulnerabilities.

### Upgrading

A server on 0.7.0 moves straight to this version. Database changes are
applied on start.

Before upgrading:

- **Set `POSTGRES_PASSWORD` in `.env`.** Docker Compose does not start
  without it. If your `.env` does not set it yet, your database still has
  the password `nodstep`: see the first item under **Security**.
- **Make `SETUP_CODE` at least 16 characters, or remove it** if setup is
  finished. The server does not start with a shorter one.

After upgrading:

- **Slack needs nothing set again.** Its settings and linked accounts are
  kept, and appear under Settings → Chat.
- **Rolling back to 0.7.0** leaves everyone's Slack account unlinked, because
  the links have moved to tables that 0.7.0 does not read. Take a database
  backup before upgrading if you may need to roll back.

## 0.7.0 (2026-12-07)

### Security

- **An email can no longer hold up the worker.** A message with one very long
  line could keep the worker busy for hours while it looked for quoted text,
  and was read again after every restart. Lines are now read in time in
  proportion to their length, and a message that stops the program three
  times is skipped, with a line in the server log.
- **A genuine email sent again by someone else needs the sender's
  confirmation, whoever checks the sender.** With the mail server's check
  (`SENDER_CHECK=server`), an email is acted on at once only when it came
  straight from the sender's own mail system (`spf=pass` for the sender's
  domain) or their signature covers who it was sent to. Before, a copy of a
  genuine email sent on to the AI mailbox was taken as the sender's request.
  **When upgrading:** if your mail server's `Authentication-Results` header
  gives no `spf=pass` with `smtp.mailfrom` in your own domain, and your mail
  service does not sign the `To` or `Cc` header that names the AI mailbox,
  together with the subject and the Message-ID, each request by email now
  asks its sender to confirm it. An approval or a question can still be
  answered without confirming, with the link in its email.
  The envelope sender is also read where the server gives it as
  `envelope-from=`. To avoid the confirmation, host the AI mailbox at
  another mail service than the people who write to it, and let that mail
  server check senders (see the technical guide).
- **The subject and Message-ID must be signed, and may appear once.** An email
  with a second `Subject`, `Date`, `Message-ID`, `In-Reply-To` or `References`
  header is quarantined, and one whose signature does not cover its subject
  and Message-ID needs the sender's confirmation. Before, a genuine request
  could be sent again as a new one, with another subject, any number of times.
- **At most 60 emails from one person are acted on in an hour,** as for Slack.
- **With several companies hosted, a company cannot reach the network inside
  the server.** A connector, its sign-in service, a download host or an AI
  server address that points inside a network (localhost, private ranges,
  Docker service names) is refused, unless whoever runs the server lists the
  host in the new `INSIDE_HOSTS` setting. **When upgrading a deployment with a
  tenants file:** a company that uses an AI server or a connector inside your
  network, such as Ollama at `host.docker.internal`, stops reaching it until
  you list that host. One company on its own server is not affected. The AI
  server address now also refuses link-local addresses, such as a cloud's
  metadata service, in every deployment.
- **A saved AI server key stays with its address.** Changing the address of an
  OpenAI-compatible server no longer sends the key saved for the old address,
  or the one in the environment, to the new one. **When upgrading:** after
  changing that address, type the key again.
- **An account moved to another address by a system admin starts afresh.** Its
  password, its link to Slack and its own sign-ins to other systems are
  removed, so whoever held it at the old address keeps no way in. The person
  at the new address chooses a password with **Forgot your password?**.
- **Only the admin who started setting up can carry on with it.** They come
  back with their password at any time, or, for 24 hours, with the setup code
  and a new password. A system admin added before **Finish** was pressed can
  no longer be taken over through the setup page, and with `SETUP_CODE=off`
  the setup page no longer sets a new password for anyone.
- **An OAuth client registered by hand is used at one sign-in service only.**
  If a connector's server later names a different sign-in service, the
  sign-in is refused and the client's secret is not sent there.
- **A decision by email reply needs the request's own subject.** A reply
  counts as a decision only when its subject still carries the job number, so
  a reply to an unrelated email made to look like part of the thread decides
  nothing.
- **The port can be kept to the server itself.** `BIND_ADDRESS=127.0.0.1` in
  `.env` opens Nodstep's port only to a reverse proxy on the same computer.
  The guide now says to set `TRUST_PROXY` only where Nodstep cannot be reached
  except through the proxy.

### New and changed

- **Keep a made file with the job.** A new built-in action, **Make a file**
  (`make_file`), makes a spreadsheet, CSV, Word document, calendar invite or
  text file from the job's data and keeps it with the job, so a later step
  can give it to another system, for example a quotation filed in the ERP.
  It holds only the job's own data and cannot be made from a file that
  already exists. The job page lists it under **Made by this job**.
- **Make a Word document.** A message can now carry a Word document made
  from the job's data, such as a quotation, a letter or a confirmation:
  `{"type": "document", "filename": "quotation.docx", "title": …,
  "content": […]}` in `attachments`, with headings, text, labelled fields and
  tables. Nodstep writes the file itself and puts every value in as plain
  text; no template, no HTML, and nothing new installed on the server. PDF is
  not made.
- **Use the files that come with a reply.** When a workflow waits for the
  requester's reply, the files in that reply can now be used: an AI step
  reads them with `"includeReplyFiles": ["<wait step id>"]`, and a message,
  a read action or a connector file parameter takes them with
  `"reply": "<wait step id>"`. A step gets a reply's files only by naming
  the wait step that received it; `includeAttachments` still covers only the
  request, so no workflow in use reads more than before.
- **Hand a request's files to another system.** A workflow can now give a
  connector action the files that came with the request, such as an invoice a
  supplier emailed, by writing `{"type": "received"}` in a file parameter
  (with `"filename"` or `"index"` for one of them). It is off for every
  connector until a system admin ticks **Files that came with a request may
  be sent to this system** on the Connectors page. Each file is checked
  first, as files from other systems are: only documents, pictures and text
  are sent. Every such call is written to the audit log as
  `request_file.sent`. Adds a database column, applied on start.
- **An empty choice no longer stops a job.** When an AI step leaves an
  optional field empty (`''`) and the action only accepts certain values for
  it, such as a priority of Low, Normal, High or Urgent, the field is now left
  out of the call instead of being refused. A required field left empty is
  still refused, and a field that accepts empty text still gets it.
- **Choose which notifications people get.** A system admin can turn each
  notification (a request was started, a job ended, a job waits for you,
  reminders, a rule is proposed) on or off for email and for Slack, under
  **Settings → Notifications**. Each person can choose otherwise for
  themselves on their account page, and their choice wins. Everything stays
  on until changed. Adds a database column, applied on start.
- **Longer workflow descriptions.** Describing a new workflow, or asking for a
  change to one, now takes up to 20,000 characters instead of 4,000. A system
  admin can set the limit, from 1,000 to 100,000, under **Settings →
  Workflows** (or with `WORKFLOW_DESCRIPTION_MAX_CHARS`). A description that
  is too long is refused with a message saying how long it may be.

### Upgrading

Version 0.6.0 was not published as a release, so a server on 0.5.0 moves
straight to this version; the notes for 0.6.0 below apply as well. Two
database columns are added on start. After upgrading, check the following:

- **Requests by email may ask their sender to confirm them.** This happens
  when the sender's mail service does not sign the `To` or `Cc` header, the
  subject and the Message-ID, and the mail server's header shows no
  `spf=pass` for the sender's domain. To avoid it, host the AI mailbox at
  another mail service than the people who write to it, and let that mail
  server check senders. Approvals and questions can always be answered with
  the link in their email.
- **A reply that decides an approval must keep the subject of the email it
  answers.**
- **After changing an AI server's address, type its key again.**
- **Changing someone's email address as an admin** makes them choose a new
  password and link Slack again.
- **With several companies hosted,** list in `INSIDE_HOSTS` each host inside
  the server's network that a company may reach.

## 0.6.0 (2026-12-05)

- **People can sign in to a connector themselves.** For an MCP server with
  its own sign-in page, a system admin can tick "Each person may sign in at
  the server's sign-in page themselves" under People's own keys. Each person
  then signs in from their account page, and the jobs they request act on
  that server as them. Nodstep renews their sign-in by itself, so it does not
  expire the way a pasted key does. If a person's sign-in ends, their steps
  stop and tell them to sign in again; the shared account is never used in
  their place. Adds a database column, applied on start.
- The Users page has a **Connectors** column showing, for each person, the
  connectors where they act as themselves: with a key from a system admin,
  signed in (and whether Nodstep can renew it), or with a sign-in that has
  ended. Where people may sign in themselves, it also shows who has not
  signed in yet.
- **Connector sign-ins stay signed in while idle.** The worker renews a
  sign-in at a server's own sign-in page once a day, even when no job has
  called that server. Sign-in services end a sign-in whose renewal goes
  unused for a while (for example 30 days), so before this a connector
  that sat idle had to be signed in again.
- A sign-in service that is down, busy or behind a failing proxy no longer
  ends a connector's sign-in. Only a refused renewal ends it; anything else
  is tried again.
- On the Connectors page, **Edit** opens the form in place of the
  connector's details, right under its name, with the cursor in the first
  field. Before, the form opened at the bottom of a long card, often off
  screen, so pressing Edit seemed to do nothing.
- On the Connectors page, the "Files from this system may go to other
  systems" and "Each person may sign in" ticks, and the choice of what to do
  when a person has no key of their own, each have their own **Save**
  button, like every other setting. Before, they were saved the moment they
  were changed.
- **Add a user without inviting them yet.** The Add user form has a "Send
  the invitation now" tick. Unticked, the person is added without any email
  to them, for example while Nodstep is still being set up; they can already
  email the AI if their address is allowed. The user list says "Not invited
  yet" and offers **Send invitation**. System admins are still told, and the
  audit log records it. Adds a database column, applied on start.
- **Any system admin may approve a workflow version, their own included.**
  Since only system admins write workflows, the setting that made a second
  admin approve each version is removed, with its Settings page and the
  `WORKFLOW_SEPARATE_APPROVER` environment variable. An uploaded workflow
  file is in use at once.
- The setup code is printed last in the start-up output, once the server is
  listening, so it is no longer pushed out of sight by Docker's health
  checks. The setup page points to the terminal where Nodstep was started.
- The audit log calls an account disabled at its access expiry date "A
  user's access expired", instead of "An invitation expired".

### Upgrading

- `WORKFLOW_SEPARATE_APPROVER` is no longer read; remove it from `.env` if
  it is there. A saved value of the old setting is ignored. Any system admin
  can now approve a workflow version, including one they wrote.
- The new database columns are added when the new version starts. Everyone
  added before this version counts as already invited.

## 0.5.0 (2026-12-04)

- **A step can act as the approver.** A step that calls another system can
  use the own key of the person who approved an earlier approval step,
  instead of the requester's. For example, A asks for a sales order and B
  approves it: the step that validates the order then acts in the ERP as B,
  so the ERP shows B as the validator. Choose it under **Who each step acts
  as** on the workflow page; it makes a draft, approved like any other
  change.
- The approval request tells the approver which steps will act as them, in
  Nodstep, by email and in Slack. If they have no key of their own, the step
  stops and names them; the shared credentials are never used in their
  place.
- The job page says "Done with B's own key (approver of …)", and the audit
  log names the approver.
- **Only system admins write workflows and put them into use.** Writing a new
  workflow, asking for a change, editing one by hand (also the AI models of
  its steps), test runs, approving a version, retiring, putting back into use,
  deleting, and setting up schedules, events and shared mailboxes that start
  a workflow are for system admins only. So are rules: only system admins
  add, change and approve them, are told when the AI proposes one, and can
  retry a step a rule stopped.
- Groups now give two rights on each workflow: **May start** and **May
  approve steps** (decide the approval steps of its jobs). The Groups page,
  a workflow's "Who may do what" panel and the menu show only these. People
  who are not system admins no longer see Workflows, Actions or Rules in the
  menu.

### Upgrading

- Groups lose "May draft and test", "May put into use" and the rules
  setting. The built-in **Business manager** group keeps starting every
  workflow, approving its steps, calling every action and seeing all jobs,
  but its members can no longer change workflows or rules. Nobody becomes a
  system admin: make someone a system admin under Users if they should keep
  doing that work.
- This happens automatically when the new version starts. Each group that
  lost a right gets an entry in the audit log, by "system", naming what was
  removed.
- Drafts written by people who are not system admins stay, waiting for a
  system admin to approve or discard them. Triggers they set up keep running
  as them, as long as they may still start the workflow; only a system admin
  can pause, change or delete those triggers now.
- Scripts that call the API as someone who is not a system admin to load
  workflows (`POST /api/workflows`), manage triggers or rules now get `403`.

## 0.4.0 (2026-12-03)

- **People's own keys for a connector.** On the Connectors page, a system
  admin can give a person a key of their own for a system, such as their own
  API key in the ERP. A job that person requests then calls the system with
  their key instead of the connector's shared credentials, so the system
  records them as the one who created a sales order, for example, and applies
  their own permissions there. Nodstep's groups, rules and approvals still
  come first. Only the person's key is sent: if the system refuses it, the
  step stops with a message saying whose key it was, and the shared
  credentials are not tried instead.
- For each connector, a system admin chooses what happens when the person
  who asked has no key of their own: use the shared credentials (the
  default, as before) or stop the step.
- A job's page says, for each step that called another system, whether it
  was done with the requester's own key or with the shared credentials. The
  Users page lists the systems each person has their own key for.

### Upgrading

- The database gains a table for people's own keys, and connectors gain a
  setting for people without one. Both are created automatically when the
  new version starts. Nothing changes until a system admin gives someone a key.

## 0.3.0 (2026-12-02)

- **Email from mail services that do not sign the To line** is now accepted
  after the sender confirms it. Some services, such as NetEase and
  Microsoft 365, sign who an email is from but not who it was sent to, so
  such an email could be one written to someone else and passed on to the AI
  mailbox. Until now these emails were quarantined. Nodstep now emails the
  sender a link instead, and acts on the email only once they confirm it on
  the page the link opens. Links work once and expire after three days. This
  applies when Nodstep checks senders itself; replies about a job need
  confirming in the same way.
- The **Received email** page shows emails waiting for their sender to
  confirm them, and emails that were not confirmed in time.
- Under Admin → Settings → AI model, a **workflow builder model** can be
  chosen for writing workflows and the changes asked of them. Left empty, the
  default model is used, as before.
- On the Actions page, **classifying connector actions by hand** now waits
  for Save, with Undo changes beside it and a mark on each changed row.

### Upgrading

- The database gains a table for emails waiting to be confirmed. It is
  created automatically when the new version starts.
- `docker-compose.yml` has a new optional setting, `BUILDER_MODEL`. It is
  usually set in the web interface instead.

## 0.2.0 (2026-11-30)

- **Google Gemini** can be used as the AI provider. Save a Gemini key under
  Admin → Settings → AI model, then choose Gemini models for the default
  model, the allocator and the model tiers, alongside other providers' models
  in the same workflow.
- **OpenAI-compatible servers** can be used as an AI provider: Ollama or
  LM Studio on the company's own computers, or a service such as OpenRouter,
  DeepSeek, Mistral or Groq. Enter the server's address under Admin →
  Settings → AI model; a key is optional. Every answer is checked against the
  expected format, and PDF attachments are not sent to these servers. With
  Docker, a server on the same computer can be reached at
  `http://host.docker.internal`, on Linux as well.
- MCP servers are told the version of Nodstep in use, instead of a fixed
  number.

### Upgrading

- Nodstep now requires **Node.js 22.19 or later**. Docker installations
  already meet this; installations without Docker must update Node.js before
  upgrading.
- `docker-compose.yml` has new optional settings: `GEMINI_API_KEY`,
  `OPENAI_COMPATIBLE_BASE_URL` and `OPENAI_COMPATIBLE_API_KEY`. They are
  usually set in the web interface instead.

## 0.1.0 (2026-11-29)

The first public release.

- **Workflows** of AI steps, actions, approvals, conditions and waits, with
  versions, drafts, test runs and approval of new versions. AI can draft a
  workflow, or a change to one, from a plain-language description.
- **Requests** from the web inbox, email and Slack. Workflows can also start
  on a schedule, from an event reported by another system, or from mail in a
  shared mailbox.
- **Approvals** routed to a person, a group or the requester's manager, with
  reminders, time limits and hand-over. Approvers see what the following
  steps will change or send.
- **Rules**: hard rules checked in code and guidance for AI steps, proposed
  from decisions and approved by business managers.
- **Connectors** to MCP servers (Streamable HTTP, with OAuth sign-in) and REST
  APIs, with each action classified as reading or changing data.
- **Built-in actions** for email, notifications to people inside the company,
  reading attachments and spreadsheets, downloading files from allowed hosts
  and searching job history.
- **Access control** with groups and per-workflow permissions, and an
  append-only audit log.
- **Administration** in the web interface: AI model, email, Slack, address
  and time zone, with a first-run setup wizard.
- **Self-hosting** with Docker Compose, and optional hosting of several
  companies from one installation.
- **Update notices**: system admins are told when a newer version is
  released, with links to the release notes and the upgrade steps.
