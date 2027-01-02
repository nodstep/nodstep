# Nodstep technical guide

This guide is for administrators, operators and developers who install, run,
configure or extend Nodstep. It describes how the software works, how to
deploy it, and every setting it reads. For a non-technical overview, see the
[README](../README.md).

## Contents

- [Overview and architecture](#overview-and-architecture)
- [Core concepts](#core-concepts)
- [Installation](#installation)
- [Production deployment](#production-deployment)
- [Configuration reference](#configuration-reference)
- [Email](#email)
- [Chat channels](#chat-channels)
- [Notifications](#notifications)
- [Triggers](#triggers)
- [Connectors](#connectors)
- [Workflow definition reference](#workflow-definition-reference)
- [Built-in actions](#built-in-actions)
- [AI models](#ai-models)
- [Hosting several companies](#hosting-several-companies)
- [Security model](#security-model)
- [Development](#development)

---

## Overview and architecture

Nodstep runs business processes as workflows. A workflow is a fixed graph of
steps: AI steps that read, extract, classify or draft; action steps that call
built-in actions or connected systems; approval steps that ask a person;
condition steps that choose a branch in code; and wait steps. The workflow
engine, not the AI model, decides which step runs next.

### Components

| Component | What it does | Started by |
| --- | --- | --- |
| API server | Serves the JSON API under `/api`, receives deliveries from chat apps and event triggers, and serves the built web UI. Applies database migrations when it starts. | `node dist/server.js` |
| Worker | Runs jobs, polls the AI mailbox and shared mailboxes, fires schedules, processes chat messages, and performs housekeeping. Holds no state of its own: everything is in the database, so it can be stopped and started at any time. | `node dist/worker.js` |
| PostgreSQL | Holds all data: users, workflows, jobs, files, settings, audit log. PostgreSQL 16 is used by the supplied Compose file. | — |
| Web UI | A React single-page application, built into static files and served by the API server. | — |
| Data folder | Holds the encryption key for stored credentials and the one-time setup code, outside the database. Shared by the API server and the worker. | — |

One Docker image contains both the API server and the worker. The Compose file
runs it twice: once as `app` and once as `worker`.

The worker runs four job loops concurrently, checks schedules every
20 seconds, and polls mailboxes every `IMAP_POLL_SECONDS` (30 by default). A
job being run is leased to one worker for 15 minutes at a time, so several
workers can share the database safely.

### How a job flows

1. **Trigger.** A request arrives: an email to the AI mailbox, a message to
   the bot in the company's chat app, **Ask the AI** in the web inbox, a direct start through the
   API, a schedule, an event from another system, or a message in a shared
   mailbox.
2. **Sender check.** For email and chat, the sender is verified and matched
   to an active user. Anything that fails is quarantined or ignored and starts
   nothing.
3. **Allocator.** For free-text requests (email, chat, **Ask the AI**), one
   model call chooses which of the workflows the requester may start fits the
   request, asks a clarifying question, or reports that no workflow fits.
   Below `ALLOCATOR_CONFIDENCE` it asks instead of guessing. Schedules, events
   and shared mailboxes start a fixed workflow and do not use the allocator.
4. **Workflow engine.** A job is created on the active version of the
   workflow and runs node by node. State is saved after every step, so a job
   resumes from the database after a restart.
5. **Steps.** Each node type has its own runner. AI steps call the model and
   validate its structured output; approvals wait for a person; conditions
   evaluate JSONLogic; waits sleep or wait for a reply.
6. **Action gate.** Every action call passes the gate, which checks that the
   action is listed at this step, validates parameters, checks the requester's
   permissions and the hard rules, requires an approval before every write,
   runs the action's own checks, records the effect so it never happens twice,
   and writes the audit log.

### Repository layout

| Path | Contents |
| --- | --- |
| `apps/api` | The API server and worker (Fastify, Drizzle ORM, TypeScript). |
| `apps/api/src/engine` | The workflow engine and the runner for each node type. |
| `apps/api/src/actions` | The action gate, the action registry, connector clients and the built-in actions (`actions/builtin`, one module per action). |
| `apps/api/src/gateway` | Inbound and outbound email, the allocator, approval-by-reply parsing, and chat messages. |
| `apps/api/src/channels` | The chat channels: the registry, the package loader and the built-in Slack channel. |
| `apps/api/src/services` | Connectors and their sign-in, downloads, address checks, encryption, settings, triggers, shared mailboxes, rules, users and workflows. |
| `apps/api/src/routes` | HTTP routes. |
| `apps/api/src/scripts` | Command-line scripts (migrate, load a workflow, reset a password, reset settings, test the model). |
| `apps/api/drizzle` | SQL migrations. |
| `apps/api/test` | Integration tests (Vitest, against PostgreSQL), with reference workflows in `test/fixtures/workflows`. |
| `apps/web` | The web UI (React, Vite). |
| `packages/shared` | Types and Zod schemas shared by the API and the web UI, including the workflow definition format and its validator. |
| `docs` | This guide and `workflow.schema.json`, the JSON Schema of a workflow file. |

---

## Core concepts

### Workflows and versions

A workflow has a name, a description, example requests (shown to the
allocator) and a series of versions. Each version holds one immutable
definition.

| Version status | Meaning |
| --- | --- |
| `draft` | Being prepared. Can be edited, tested and discarded. A workflow has at most one draft; saving a new draft discards the previous one. |
| `active` | The version in use. New jobs start on it. |
| `retired` | The workflow has been taken out of use. |
| `discarded` | A draft that was replaced or discarded. |

- **Approving a draft** makes it the active version. Only a system admin may
  do it, as only system admins write, test, rename, retire and delete
  workflows and set up their triggers. The author of a draft may approve it.
- **Renaming a workflow** (the **Rename** button on its page, or
  `PATCH /api/workflows/:id`) changes only its name. Its versions, jobs,
  triggers, rules and permissions stay, as they refer to the workflow by id.
  No two workflows may have names that differ only in case, and a name may not
  hold line breaks, other control characters or text-direction marks. A
  workflow file loaded later under the old name adds a new workflow.
- **Drafts written by AI** (from **Workflows → New workflow**, or a change
  request in plain words) and manual edits in the web UI are always saved as
  drafts.
- **JSON imports** through `POST /api/workflows` become active at once.
  `pnpm workflow:load` also activates the version it loads.
- **Retiring** a workflow stops new jobs and pauses its triggers. Running jobs
  finish on their version and nothing is deleted. Putting it back into use
  reactivates the same version; its triggers stay paused until turned on
  again.
- **Deleting** is possible only for a workflow that has run no real jobs
  (test runs do not count) and has no test run in progress.

### Nodes and edges

A definition is a directed acyclic graph of nodes connected by edges. There
are exactly five node types:

| Type | Purpose | Outcomes an edge may name |
| --- | --- | --- |
| `ai` | One model call that extracts, classifies, judges or drafts. Calls no actions. | none |
| `action` | One call to a named action through the gate, or one call per item of a list (`forEach`). | none |
| `approval` | A person approves, edits or rejects, or supplies missing input. | `approved`, `rejected`, `timeout` |
| `condition` | Code chooses a branch from a JSONLogic expression. | `true`, `false`, or any string the expression returns |
| `wait` | Pauses for a duration, or until an event arrives. | `event`, `timeout` |

An edge without `when` is the default edge. Several edges for the same
outcome start parallel branches; a node that several branches lead to waits
until each has arrived or can no longer arrive. A rejection or a timeout never
falls through to default edges. The [workflow definition
reference](#workflow-definition-reference) gives every field.

### Jobs and step runs

A job is one run of one workflow version for one requester. Its **context** is
a JSON document holding the trigger, the requester, the job's id and number,
and each finished node's output. Later steps read from it with `{{...}}`
templates.

| Job status | Meaning |
| --- | --- |
| `pending` | Created, not yet picked up by a worker. |
| `running` | A worker is running steps, or a step is ready to run. |
| `waiting` | Every active branch waits for a person, a timer or an event. |
| `completed` | Finished. |
| `failed` | A step failed for good, or a condition had no edge for its outcome. A failed job can be retried from the failed step. |
| `cancelled` | Cancelled by a person, or rejected at an approval with no `rejected` edge. |

Each attempt at a node is a **step run** with its input, output, outcome,
trace (the full prompt and response for AI steps; the request and response for
actions), token count, cost and the rules applied. A step that fails with a
transient error is retried automatically up to three times in a row (after 5
and 30 seconds); a failure caused by a rule, a permission or invalid
parameters is not retried. The requester, and anyone who may see all jobs, can
retry a failed job or cancel an unfinished one. A step that a hard rule
stopped can be retried only by a system admin, who may change rules.

A **test run** executes a version, draft or not, against typed text or the
request of a past job. Approvals pass by themselves, waits end at once, and
actions that must not run twice (every write, and the built-in actions that
send messages) are not carried out; read actions still run, so later steps
receive real data. Every gate check is still made, so a test stops where a real
run would. Test runs are listed separately from real jobs.

### Rules

Rules are managed on the **Rules** page. Each change creates a new version of
the rule, and every step run records the rule ids and versions it applied.

| Kind | Enforced by | What it says |
| --- | --- | --- |
| Soft rule (guidance for the AI) | The prompt | Plain-language guidance added to the instructions of AI steps in scope. |
| Hard rule, `value` | Code | A named company constant, such as a spending limit, read by nodes as `{{rules.<name>}}` or `{"var": "rules.<name>"}`. |
| Hard rule, `check` | The action gate | A JSONLogic expression that must be true whenever an action in scope is called. It sees `params`, `action`, `trigger`, `requester`, `job`, `nodes` and `rules`. A failed check blocks the call with the rule's message. |
| Hard rule, `auto_execute` | The action gate | Lets one write action run without an approval, in one workflow. |

| Scope | `scopeRef` | Soft rules | Hard rules |
| --- | --- | --- | --- |
| `global` (whole company) | none | yes | yes |
| `workflow` | workflow id | yes | yes (the only scope for `auto_execute`) |
| `node` (one step) | `<workflow id>/<node id>` | yes | yes |
| `action` (one action in every workflow) | action name | no | yes |

Soft rules are given to the model from general to specific; where two
conflict, the later one wins. Where `value` rules of the same name exist at
several scopes, the most specific applies. A node that reads a `rules.<name>`
that no active rule defines does not run: a missing limit is never treated as
no limit.

When a person answers a question an AI step could not resolve, one model call
drafts a general rule from the decision and lists any existing rules it would
contradict. The draft is only a proposal: it changes nothing until a system
admin accepts it, optionally with edited wording or a different scope. System
admins are emailed when a proposal is waiting.

### Groups and permissions

Groups are managed under **Admin → Groups**. A user's permissions are the union
of the permissions of all their groups; a narrower group never removes access
granted by another.

Writing workflows, testing them, putting them into use (approving a version,
retiring, deleting, and setting up triggers) and adding, changing and
approving rules are for **system admins only**. No group can give them.

| Permission | Values | Meaning |
| --- | --- | --- |
| `workflows.start` | `*` or workflow ids | **May start**: use the workflow. The allocator offers only these. |
| `workflows.approve` | `*` or workflow ids | **May approve steps**: decide approval steps of its jobs. |
| `actions.read` / `actions.write` | `*` or action names | Which actions jobs started by members may call, by class. |
| `jobs.view` | `own` or `all` | Own jobs (plus jobs they are asked to act on or have acted on), or all jobs. |

A job always runs with the permissions of its requester as they are at the
moment each action is called.

A new installation has two editable groups:

| Group (internal name) | Permissions |
| --- | --- |
| Manager (`business_manager`) | May start every workflow and approve its steps, may call every action, sees all jobs. |
| Staff (`staff`) | May start every workflow, may call every action (writes still need an approval), own jobs only. New users join it by default. |

Workflow definitions name groups by their internal name, for example
`{"role": "business_manager"}`.

For approvals sent to a group or a manager, the requester is left out of the
people asked unless the step sets `requesterMayDecide`. When nobody else is
left, or the requester has no usable manager with approval permission, the
step's `otherwise` group is asked.

### System admin

**System admin** is a flag on a user, set under **Admin → Users**, not a group.
A system admin has every permission and is the only kind of user who can
manage users, groups, connectors, settings, shared mailboxes and chat apps, and
read the audit log and received email. The first system admin is created by
the setup wizard. A system admin is still subject to workflow rules and to the
restriction on deciding their own requests.

### Audit log

Changes to users, groups, rules, settings, workflows, connectors and triggers,
sign-ins, refused sign-ins, permission denials, refused actions, executed
writes, quarantined mail and file events are recorded in the audit log, shown
under **Admin → Audit log**. The `audit_log` table is append-only: database
triggers reject `UPDATE`, `DELETE` and `TRUNCATE`.

---

## Installation

### Requirements

| Requirement | Notes |
| --- | --- |
| Docker with Docker Compose | For the supported installation. To [install without Docker](#install-without-docker), Node.js 22.19 or later and PostgreSQL 16 or later instead. |
| Git | To obtain the source. |
| An Anthropic, OpenAI, Google Gemini or xAI API key, or an OpenAI-compatible server such as Ollama | Needed for AI features. Usage is billed by the provider. |
| Memory and disk | Modest: one Node.js process for the API server, one for the worker, and PostgreSQL. Files are stored in the database, so plan disk space for attachments. |

### Quick start with Docker Compose

```bash
git clone https://github.com/nodstep/nodstep.git
cd nodstep
echo "POSTGRES_PASSWORD=$(openssl rand -hex 24)" > .env
docker compose up --build
```

The third line makes the `.env` file with a random
[database password](#database-password); Compose does not start without one.
When Nodstep is ready, the terminal shows the address to open and the
[setup code](#first-run-setup-and-the-setup-code). To use another port, set
`PORT`, for example `PORT=8080 docker compose up --build`. Nothing else needs
to be in `.env`.

The Compose file starts four services:

| Service | Image | Purpose |
| --- | --- | --- |
| `postgres` | `postgres:16-alpine` | The database, on the `pgdata` volume. Not published outside Docker. |
| `mailpit` | `axllent/mailpit` | A mail catcher for trying Nodstep out, published on `127.0.0.1:8025` only. |
| `app` | built from `Dockerfile` | The API server and web UI, on `PORT` (3000). Applies migrations at start. Health check: `GET /api/health`. |
| `worker` | the same image | Runs jobs and polling. Starts after `app` is healthy. |

`app` and `worker` share the `nodstep-data` volume, mounted at `/app/data`.

### Install without Docker

Nodstep can also run directly on a Linux server, as two Node.js processes
next to a PostgreSQL server you manage yourself. The examples below use a
checkout in `/opt/nodstep`, a system user `nodstep` and systemd; adjust them
to your server.

**1. Install the tools.** Node.js 22.19 or later, PostgreSQL 16 or later and
Git. Enable pnpm with `sudo corepack enable`.

Then create the system user that runs Nodstep, and the folder it is installed
in:

```bash
sudo useradd --system --create-home --shell /usr/sbin/nologin nodstep
sudo install -d -o nodstep -g nodstep /opt/nodstep
```

**2. Create the database.**

```bash
sudo -u postgres createuser --pwprompt nodstep
sudo -u postgres createdb --owner nodstep nodstep
```

**3. Get and build Nodstep** as the `nodstep` user (for example in a shell
opened with `sudo -u nodstep -H -s`):

```bash
git clone https://github.com/nodstep/nodstep.git /opt/nodstep
cd /opt/nodstep
pnpm install --frozen-lockfile
pnpm build
```

This builds the API server and worker into `apps/api/dist` and the web UI into
`apps/web/dist`.

**4. Write the settings** to `/opt/nodstep/.env`. Both processes read this
file, so they always get the same values. Make it readable by the `nodstep`
user only (`chmod 600 .env`), because it holds the database password.

```bash
NODE_ENV=production
DATABASE_URL=postgres://nodstep:<password>@localhost:5432/nodstep
WEB_DIST=/opt/nodstep/apps/web/dist
# Behind a reverse proxy on the same server, listen on this server only.
HOST=127.0.0.1
TRUST_PROXY=1
```

Without `WEB_DIST`, the API runs but the web UI is not served. Anything else
from the [configuration reference](#configuration-reference) can be added
here, but most settings are made in the web UI during setup. Without
`SMTP_URL`, outgoing email is written to the log until email is set up. Those
emails include sign-in and password links, so keep the system log readable by
administrators only, and connect email soon after setup.

The encryption key and setup code are kept in `/opt/nodstep/data`, which both
processes find on their own. Set `DATA_DIR` to keep them somewhere else; it
must be the same folder for both.

**5. Run both processes as services.** The API server applies database
migrations when it starts, so it starts before the worker. Save these as `/etc/systemd/system/nodstep.service` and
`/etc/systemd/system/nodstep-worker.service` (the path of `node` may differ;
`which node` shows it):

```ini
[Unit]
Description=Nodstep API server and web UI
After=network.target postgresql.service

[Service]
User=nodstep
WorkingDirectory=/opt/nodstep/apps/api
ExecStart=/usr/bin/node dist/server.js
Restart=always

[Install]
WantedBy=multi-user.target
```

```ini
[Unit]
Description=Nodstep worker
After=network.target postgresql.service nodstep.service

[Service]
User=nodstep
WorkingDirectory=/opt/nodstep/apps/api
ExecStart=/usr/bin/node dist/worker.js
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

Start the API server, wait until `curl -s http://127.0.0.1:3000/api/health`
answers, then start the worker:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now nodstep
```

```bash
sudo systemctl enable --now nodstep-worker
```

**6. Finish setup.** Show the setup code:

```bash
sudo journalctl -u nodstep | grep -A3 "setup code"
```

Then open Nodstep through your [reverse proxy](#reverse-proxy-and-https) and
follow [First-run setup](#first-run-setup-and-the-setup-code).

**Back up** the database (`sudo -u postgres pg_dump nodstep > nodstep.sql`)
and the data folder together, as described under [Backups](#backups).

**Upgrade** in three steps. Take a backup first: the restarted server applies
any new migrations.

As the `nodstep` user, get and build the new version:

```bash
cd /opt/nodstep
git pull
pnpm install --frozen-lockfile
pnpm build
```

Restart the API server, and wait until
`curl -s http://127.0.0.1:3000/api/health` answers, so the migrations are
applied before the worker starts:

```bash
sudo systemctl restart nodstep
```

Then restart the worker:

```bash
sudo systemctl restart nodstep-worker
```

The command-line scripts under [Useful scripts](#useful-scripts) run from
`/opt/nodstep` in their `pnpm` form, for example `pnpm reset-password
<email>`.

### First-run setup and the setup code

The setup page asks for a **setup code**, so that only the person who installed
Nodstep can create the first system admin.

- At first start, the server generates a code (four groups of four characters),
  keeps it in the data folder and, once it is ready, writes it to the log with
  the address to open. With `docker compose up`, that is the terminal. Spaces,
  hyphens and letter case do not matter when it is typed.
- `SETUP_CODE` sets a code of your own instead, of at least 16 characters
  not counting spaces and hyphens, as hard to guess as a generated one: the
  setup page limits attempts per client address, not in total. The server
  does not start with a shorter one. `SETUP_CODE=off` asks for no code; use
  it only where nobody else can reach the server before setup is complete.
- Until **Finish** is pressed, the admin who started setting up, and nobody
  else, can come back to the setup page: with the password they chose, at any
  time, or, having forgotten it, with the setup code and a new password, for
  24 hours after they started. With `SETUP_CODE=off` only the password gets
  them back in. After that, `reset-password` on the server gives a link.

To show the code again with Docker, for example after `docker compose up -d`,
run this command, with `/opt/nodstep` replaced by the folder Nodstep was
installed in. Run from that folder, `--project-directory /opt/nodstep` can be
left out.

```bash
docker compose --project-directory /opt/nodstep logs app | grep -A3 "setup code"
```

Without Docker, the code is in the API server's log:

```bash
sudo journalctl -u nodstep | grep -A3 "setup code"
```

If nothing is shown, the log may have been cleared or the installation is
already finished. Restarting the API server writes the code again until
**Finish** is pressed.

The wizard creates the system admin account (who is also added to the
Manager group), then offers the AI model, email, and address and
time zone. The address the browser used becomes the saved web address. Email
can be skipped with **Skip this step**; the installer closes when **Finish** is
pressed on the last step, and the setup code is then deleted.

Until **Finish** is pressed, setup can be resumed by the admin who started it,
and by nobody else: a system admin added meanwhile signs in once setup is
finished. The admin's email address and password sign them back in at any
time. Having forgotten the password, they give the setup code and a new
password, which becomes theirs; this works only for 24 hours after they
started, and not at all with `SETUP_CODE=off`. After that, the
`reset-password` command on the server prints a link to choose a new one.

### The mail catcher

The default Compose setup sends all outgoing email to the bundled mail catcher
(`SMTP_URL=smtp://mailpit:1025`). Read it at <http://localhost:8025>. Nothing
reaches a real inbox, and the sign-in page says so. The catcher is published on
`127.0.0.1` only, because it holds sign-in and invitation links. The port can
be changed with `MAILPIT_PORT`.

Before email is set up, a new user can still be given access: **Admin → Users →
Copy invitation link** copies the password-setup link to share directly.

---

## Production deployment

### Reverse proxy and https

Run Nodstep behind a reverse proxy such as Caddy or nginx that terminates TLS,
and give it a public `https` address. Links in emails and chat messages, the
OAuth return address for connectors and the Slack app description are all
built from that address. Slack, and any chat app that delivers over the
internet, requires a public `https` address.

Example Caddy configuration:

```
nodstep.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

The proxy must pass the original `Host` header. When several companies are
hosted, the host name selects the company.

With the proxy on the same computer, set `BIND_ADDRESS=127.0.0.1` in `.env`.
Docker Compose otherwise opens Nodstep's port on every network the computer
is on, and a port Docker opens is not closed by the usual host firewalls
(ufw, firewalld). Anyone who reached it directly would use Nodstep without
TLS, and with `TRUST_PROXY` set would be believed about their own address.

### The web address (`APP_URL`)

The address is saved under **Admin → Settings → Address and time zone**. The
setup wizard saves the address the browser used. To change it, open Nodstep at
the new address and save it from there: the server refuses an address other
than the one the request arrived at. `APP_URL` in the environment is the
starting value until the section is saved. For hosted companies the address
comes from the tenants file and cannot be changed in the web UI.

### Trusting the proxy (`TRUST_PROXY`)

By default Nodstep trusts no proxy, so `X-Forwarded-For`, `X-Forwarded-Proto`
and `X-Forwarded-Host` are ignored and a client cannot pose as many addresses
to get round the sign-in limits. Behind a proxy, set:

| Value | Meaning |
| --- | --- |
| unset, empty or `false` | Trust no proxy. Use when people reach Nodstep directly. |
| a number, such as `1` | Trust that many proxy hops in front of Nodstep. |
| `true` | Treated as `1`. Trusting every forwarded address would let anyone pass as any address. |
| a comma-separated list, such as `127.0.0.1,10.0.0.0/8` | Trust proxies at these addresses or ranges. |

With the proxy trusted, the server recognises https requests, which enables the
`Strict-Transport-Security` header.

A number of hops trusts whoever connects to Nodstep directly as it would the
proxy: they could give a different `X-Forwarded-For` on every request, which
gets round the sign-in limits and writes false addresses to the audit log.
So set `TRUST_PROXY` only where Nodstep can be reached through the proxy
alone: with `BIND_ADDRESS=127.0.0.1` for a proxy on the same computer, or a
firewall that lets only the proxy in.

The proxy must set `X-Forwarded-Host` and `X-Forwarded-Proto` itself, and not
pass on what a client sent. With several companies hosted, the host name
picks the company, so a proxy that passes a client's `X-Forwarded-Host` on
would let a client reach one company's address under a rule written for
another.

Requests that change something are accepted only from Nodstep's own pages.
Where Nodstep is served over https, a page at the same name over plain http
does not count as its own.

### Database password

Compose needs `POSTGRES_PASSWORD` in `.env` and does not start without it.
There is no default password. Use a long random string of letters and digits
only, for example from `openssl rand -hex 24`: Compose puts it into the
database address (`DATABASE_URL`), where characters such as `@`, `/` or `:`
break it. The database port is not published outside Docker.

The password is fixed when the `pgdata` volume is first created. Setting a new
one in `.env` later does not change it inside PostgreSQL, and Nodstep can then
no longer connect. To change it on an existing installation, put the new
password in `.env` and run, from the installation folder:

```bash
docker compose up -d postgres
docker compose exec -T postgres sh -c 'psql -U nodstep -d nodstep -c "ALTER USER nodstep PASSWORD '\''$POSTGRES_PASSWORD'\''"'
docker compose up -d
```

The first command restarts the database with the new value in its
environment, the second sets it inside PostgreSQL, and the third restarts
Nodstep with it.

### Backups

Back up two things together:

1. **The database.** For example:

   ```bash
   docker compose exec -T postgres pg_dump -U nodstep nodstep > nodstep.sql
   ```

2. **The data volume `nodstep-data`.** It holds `secret.key`, the key that
   encrypts stored passwords, API keys, OAuth tokens and connector credentials.
   Without it, those values cannot be read and must be entered again. Compose
   prefixes the volume name with the project name (for example
   `nodstep_nodstep-data`); `docker volume ls` shows it. For example:

   ```bash
   docker run --rm -v nodstep_nodstep-data:/data -v "$PWD":/backup alpine \
     tar czf /backup/nodstep-data.tgz -C /data .
   ```

If `CONNECTOR_SECRET_KEY` is set in the environment instead, keep that value
with the backup. Keep key backups apart from database backups: the key exists
outside the database precisely so that a copy of the database alone does not
reveal the stored credentials.

### Upgrading

```bash
git pull
docker compose up -d --build
```

Migrations run automatically when `app` starts; the worker starts only once
`app` is healthy. With several companies hosted, every company's database is
migrated in turn, and a migration failure stops the start-up. Take a backup
before upgrading.

Without Docker, follow the upgrade steps under
[Install without Docker](#install-without-docker).

**Update notices.** Once a day the server asks GitHub for the latest release
of Nodstep. When a newer version is out, system admins see a line under the
menu bar with links to the release notes and to this section, and
**Admin → Settings → Updates** shows the version the server runs. The request
carries nothing about the server or its data, and nothing is downloaded or
installed: the server is updated only with the commands above. Turn the check
off under **Admin → Settings → Updates**, or with `UPDATE_CHECK=off`. With
several companies hosted, company admins are not told; the server log says
when a new version is out.

### Connecting real email

Configure the mail servers under **Admin → Settings → Email** (see
[Email](#email)), then remove the `mailpit` service, or leave it unused. Until
outgoing mail is configured, mail goes to the catcher (in Compose) or is
written to the server log (without Compose).

### Passing settings to the containers

The `.env` file is read by Docker Compose for variable substitution only; it is
not copied into the image. Only the variables listed under `environment` in
`docker-compose.yml` reach the containers. To set any other variable from the
[configuration reference](#configuration-reference), add it to the
`environment` section, for example in a `docker-compose.override.yml`:

```yaml
services:
  app:
    environment: &extra
      SESSION_DAYS: "14"
  worker:
    environment: *extra
```

Give both `app` and `worker` the same values. Without Docker, settings go in
the `.env` file instead; see [Install without Docker](#install-without-docker).

---

## Configuration reference

Settings come from environment variables. Without Docker, a `.env` file in the
working directory or the repository root is also read; variables already set in
the environment take precedence.

Most settings a system admin can also change under **Admin → Settings**. For
those, the environment value is a starting value: once an admin saves that
section in the web UI, the saved value applies (it is stored in the database,
with any secret encrypted). `pnpm settings:reset <section>` forgets a saved
section so the environment applies again.

The **UI section** column names the section under **Admin → Settings** that
overrides a variable; a dash means environment only.

### Server and process

| Variable | Default | UI section | Meaning |
| --- | --- | --- | --- |
| `NODE_ENV` | `development` | — | `development`, `test` or `production`. The Docker image sets `production`. |
| `PORT` | `3000` | — | Port the API server listens on. In Compose, also the published host port. |
| `BIND_ADDRESS` | `0.0.0.0` | — | Compose only: the address of the host the port is opened on. `127.0.0.1` behind a reverse proxy on the same computer. |
| `HOST` | `0.0.0.0` | — | Address the API server binds to. |
| `TRUST_PROXY` | unset | — | Which proxies to trust. See [Trusting the proxy](#trusting-the-proxy-trust_proxy). |
| `WEB_DIST` | unset | — | Folder of the built web UI to serve. The Docker image sets `/app/web`. |
| `DATA_DIR` | `./data` | — | Folder for the encryption key and setup code. In development, `data` at the repository root; in Docker, `/app/data`. |
| `CHANNELS_DIR` | `/app/channels` | — | Where chat channel packages are loaded from, once, at start-up. Loaded only while Nodstep's own user cannot change the folder or anything in it: it must belong to root. The Docker image has it, empty. |
| `TENANTS_FILE` | unset | — | Path of a JSON file listing hosted companies. See [Hosting several companies](#hosting-several-companies). |
| `INSIDE_HOSTS` | unset | — | With several companies hosted: hosts inside the server's network that a company's connectors and AI server address may reach. See [Address restrictions](#address-restrictions). Not used with one company. |
| `IMAP_POLL_SECONDS` | `30` | — | How often the AI mailbox and shared mailboxes are read. |
| `MAIL_CATCHER_SMTP` | unset | — | Set by Compose: the catcher's SMTP address. Mail sent there is known not to be delivered. |
| `MAIL_CATCHER_URL` | unset | — | Set by Compose: where the caught mail can be read. |
| `UPDATE_CHECK` | `on` | Updates | `on`: ask GitHub once a day for a newer release and tell system admins. `off`: never ask. With several companies hosted, set here only. |

### Database

| Variable | Default | UI section | Meaning |
| --- | --- | --- | --- |
| `DATABASE_URL` | `postgres://localhost:5432/nodstep_dev` | — | PostgreSQL connection string. Compose builds it from `POSTGRES_PASSWORD`. |
| `POSTGRES_PASSWORD` | none, required | — | Compose only: the database password, letters and digits only. See [Database password](#database-password). |
| `MAILPIT_PORT` | `8025` | — | Compose only: the mail catcher's port on `127.0.0.1`. |

### Security and accounts

| Variable | Default | UI section | Meaning |
| --- | --- | --- | --- |
| `CONNECTOR_SECRET_KEY` | generated | — | Key for encrypting stored credentials (at least 16 characters; a random one of 32 or more is advised, such as the output of `openssl rand -hex 32`, and a shorter one is warned about at start). Unset: a random key is generated at first start and kept as `secret.key` in the data folder. |
| `SETUP_CODE` | generated | — | The code the setup page asks for (at least 16 characters, not counting spaces and hyphens), or `off`. |
| `SESSION_DAYS` | `30` | — | How long a sign-in session lasts. |
| `LOGIN_LINK_MINUTES` | `15` | — | How long a password-reset link works. |
| `INVITE_LINK_DAYS` | `7` | — | How long an invitation link works. |

### Address and time zone

| Variable | Default | UI section | Meaning |
| --- | --- | --- | --- |
| `APP_URL` | `http://localhost:5173` (Compose: `http://localhost:${PORT}`) | Address and time zone | Public address of the web UI, used in links. |
| `TIMEZONE` | `UTC` | Address and time zone | Company time zone, for working days, schedules, dates given to the AI, and calendar invites. |

### AI model

| Variable | Default | UI section | Meaning |
| --- | --- | --- | --- |
| `MODEL_PROVIDER` | `anthropic` | AI model | `anthropic`, `openai`, `gemini`, `xai` or `compatible`. `mock` gives fixed sample answers, for automated tests; it is not offered in the web UI. |
| `ANTHROPIC_API_KEY` | unset | AI model | Anthropic API key. |
| `OPENAI_API_KEY` | unset | AI model | OpenAI API key. |
| `GEMINI_API_KEY` | unset | AI model | Google Gemini API key, from Google AI Studio. |
| `XAI_API_KEY` | unset | AI model | xAI API key, for Grok models, from console.x.ai. |
| `OPENAI_COMPATIBLE_BASE_URL` | unset | AI model | Address of an OpenAI-compatible server, such as `http://host.docker.internal:11434/v1` for Ollama. See [OpenAI-compatible servers](#openai-compatible-servers). |
| `OPENAI_COMPATIBLE_API_KEY` | unset | AI model | That server's API key, if it needs one. |
| `DEFAULT_MODEL` | provider's most capable model | AI model | Model used when a step names none. |
| `ALLOCATOR_MODEL` | `DEFAULT_MODEL` | AI model | Model that reads requests and chooses the workflow. |
| `BUILDER_MODEL` | `DEFAULT_MODEL` | AI model | Model that writes workflows and the changes asked of them. |
| `MODEL_TIERS` | unset | AI model | Models of tiers 1 to 5, comma-separated. An empty or missing entry means the default model. |
| `ANTHROPIC_REFUSAL_FALLBACK` | `on` | AI model | `on` re-runs an Anthropic request on a fallback model when a safety classifier declines it. |
| `ALLOCATOR_CONFIDENCE` | `0.7` | — | Below this confidence (0 to 1) the allocator asks a clarifying question instead of starting a workflow. |

### Email

| Variable | Default | UI section | Meaning |
| --- | --- | --- | --- |
| `SMTP_URL` | unset | Email | Outgoing mail server, for example `smtp://user:pass@smtp.example.com:587` or `smtps://...:465`. Unset: email is written to the server log and not sent. |
| `MAIL_FROM` | `Nodstep <ai@localhost>` | Email | Name and address of the AI mailbox, used as the sender. |
| `IMAP_HOST` | unset | Email | Incoming mail server of the AI mailbox. Unset: no inbound email. |
| `IMAP_PORT` | `993` | Email | IMAP port. |
| `IMAP_SECURE` | `true` | Email | `true` for TLS from the start; `false` for STARTTLS or plain. |
| `IMAP_USER` | unset | Email | IMAP user name. |
| `IMAP_PASSWORD` | unset | Email | IMAP password. |
| `IMAP_MAILBOX` | `INBOX` | Email | Folder to read. |
| `COMPANY_EMAIL_DOMAINS` | empty | Email | Comma-separated company domains. Users in them may write to the AI; mail to them is inside the company. |
| `COMPANY_EMAIL_ADDRESSES` | empty | Email | Comma-separated single addresses that may write to the AI and count as inside, although their domain is not a company domain. |
| `SENDER_CHECK` | `server` if `TRUSTED_AUTHSERV_ID` is set, else `nodstep` | Email | Who verifies senders: `nodstep` (Nodstep's own DKIM check) or `server` (the receiving server's DMARC verdict). |
| `TRUSTED_AUTHSERV_ID` | unset | Email | The name the receiving mail server writes at the start of its `Authentication-Results` header, for example `mx.example.com`. |
| `OUTSIDE_EMAIL` | `off` | Email | `on` allows email to people outside the company, after an approval. |

### Workflows and files

| Variable | Default | UI section | Meaning |
| --- | --- | --- | --- |
| `FILE_MAX_MB` | `25` | Files | Largest single file (1 to 100 MB) a job keeps from another system. |
| `JOB_FILES_MAX_MB` | `100` | Files | All such files of one job together (1 to 500 MB). |
| `JOB_FILES_KEEP_DAYS` | `0` | Files | Days after a job finishes when the contents of those files are removed (0 keeps them; at most 3650). |
| `WORKFLOW_DESCRIPTION_MAX_CHARS` | `20000` | Workflows | Longest description of a new workflow, or of a change asked of one (1,000 to 100,000 characters). |

### Slack variables

| Variable | Default | UI section | Meaning |
| --- | --- | --- | --- |
| `SLACK_BOT_TOKEN` | unset | Chat | The bot token (`xoxb-...`). |
| `SLACK_SIGNING_SECRET` | unset | Chat | The app's signing secret. |
| `SLACK_TEAM_ID` | unset | Chat | The one workspace whose messages are accepted. Filled in automatically when saved in the web UI. |
| `SLACK_TEAM_NAME` | unset | Chat | The workspace's name, for display. |

Slack is active only when the token, the signing secret and the workspace id
are all set.

### Scripts and development

| Variable | Default | Meaning |
| --- | --- | --- |
| `TENANT` | unset | For command-line scripts when several companies are hosted: the company id to act on. |
| `TEST_DATABASE_URL` | `postgres://localhost:5432/nodstep_test` | Database used by `pnpm test`. |
| `API_URL` | `http://localhost:3000` | Where the Vite development server forwards `/api`. |

---

## Email

### The AI mailbox

The AI mailbox is the address staff write to, for example `ai@example.com`.
The worker reads it over IMAP every `IMAP_POLL_SECONDS` and sends from it over
SMTP. Configure it under **Admin → Settings → Email**, where both connections
can be tested.

- Reading never changes the mailbox: no message is marked, moved or deleted.
- The first time a mailbox is connected, only its current end is noted; mail
  already in it is left alone. Connecting another server, account or folder
  starts again from its end.
- Automatic mail is ignored: auto-replies, bounces, mailing lists, bulk mail,
  `noreply`-type senders and Nodstep's own messages.
- Every outgoing message carries the job number in its subject (`[JOB-1234]`)
  and standard threading headers, so replies return to the job.
- An email is added to a job only when the job concerns its sender: they
  asked for it, it waits for them, Nodstep has written to them about it, or
  they are a system admin. Anyone else who names a job by its number is told
  that their email was not added.

### Who may write to the AI

A message is accepted as an instruction only when all of the following hold:

1. It has exactly one `From` address, and that sender is in a company domain
   (`COMPANY_EMAIL_DOMAINS`) or is listed by address
   (`COMPANY_EMAIL_ADDRESSES`). A listed address lets only that address in;
   the rest of its domain stays outside.
2. The sender is shown to be genuine (see below).
3. The sender is an active Nodstep user.

An invitation alone does not allow email access. If neither domains nor
addresses are set, every message is quarantined.

### Sender verification

The `From` header can be forged, so it is never trusted alone. Two methods are
available, chosen with `SENDER_CHECK` or under **Admin → Settings → Email**:

| Method | How it works | When to use it |
| --- | --- | --- |
| `nodstep` | Nodstep verifies the DKIM signature itself. The signing domain must be exactly the `From` domain (not a parent or subdomain), the signature must pass, cover the whole body, be aligned with `From`, and cover the `To` or `Cc` header that names the AI mailbox. RSA-SHA1 signatures are refused. SPF is not used. | Works with any mailbox. The sender's mail system must sign with DKIM. |
| `server` | Nodstep reads the DMARC verdict of the company's receiving mail server from the topmost `Authentication-Results` header that starts with `TRUSTED_AUTHSERV_ID`. Comments and quoted strings are removed before reading; more than one DMARC result counts as a failure. The verdict must be `pass` for the sender's own domain. | When the receiving server adds a trustworthy `Authentication-Results` header and removes forged ones that use its name. |

### Written to the AI mailbox, as it reads

A genuine email is not yet a request. Anyone who holds a genuine email from
a user could send it to the AI mailbox again: one written to someone else,
or an old request with a new subject or `Message-ID` put on it. So an email
is acted on at once only when it is shown that its sender wrote it to the AI
mailbox as it now reads:

- with `nodstep`, one aligned signature covers the `To` or `Cc` header that
  names the AI mailbox, the `Subject` and the `Message-ID`;
- with `server`, the same, or the same `Authentication-Results` header shows
  that the message came straight from the sender's own mail system: one
  `spf=pass` whose `smtp.mailfrom` is in the sender's domain or a subdomain of
  it. An email that someone else sends again arrives under their own envelope
  sender, so it does not pass this.

Otherwise the email is kept, nothing is started, and the sender is emailed a
link to confirm it (at most ten such emails a person an hour; the link works
for three days). Some mail services never sign the `To` header, so every
request from them is confirmed this way unless it arrives straight from them
under `server`.

Where the server gives the envelope sender as `envelope-from=` in a part of
its own after the SPF result, instead of `smtp.mailfrom=`, that is read too.

#### Where to host the AI mailbox

Host the AI mailbox outside the mail organisation of the people who write to
it: at another mail service, under another domain. Many mail services neither
sign nor check an email between two mailboxes of one organisation, so such an
email carries nothing that shows it is genuine, and it is quarantined. An
email that travels from one mail service to another is signed by the first
and checked by the second. With `server`, it then passes the SPF check above
and is acted on at once, whether or not the sender's service signs the `To`
header. The receiving service must add one `Authentication-Results` header
under one fixed name, with the SPF and DMARC results in it.

At most 60 emails from one person are acted on in an hour, as for chat.
Further ones are quarantined.

### What is refused

The following messages are quarantined:

| Condition | Reason |
| --- | --- |
| More than one `From`, `Sender`, `Reply-To`, `To`, `Cc`, `Subject`, `Date`, `Message-ID`, `In-Reply-To` or `References` header | May be forged: the reader sees the first of two, a signature covers the last. |
| No `From`, or more than one `From` address | Not exactly one sender. |
| Sender outside the company domains and listed addresses | Outside the company. |
| The AI mailbox is not named in `To` or `Cc` | Could be a genuine old email resent by someone else. Requests sent as a blind copy (`Bcc`) are therefore quarantined. |
| DKIM signature missing, failing or unaligned (`nodstep`) | May be forged. |
| More than 60 emails acted on from this sender in the last hour | Not a person writing. |
| DMARC verdict missing, not `pass`, or for another domain (`server`) | May be forged. |
| The sender is not an active user | Not a user. |

### Quarantine and the Received email page

A quarantined message starts nothing and its sender gets no reply. Its
attachments are not stored. System admins are notified by email, at most once
every ten minutes. **Admin → Received email** lists every message received
with what became of it (job started, quarantined and why, ignored, reply
recorded, and so on), and the status of the latest mailbox check.

The words of an email that was refused, ignored or never confirmed are
removed after 30 days. Its line on the Received email page stays.

### Approval and answers by reply

An approver can decide by replying to the email that asked them.

- A decision counts only as a reply to that very email, under its own subject
  with the job number, sent by a person it was addressed to. A reply that
  merely mentions the job number, or a reply under another subject to an
  email made to look like part of the thread, decides nothing; the person is
  sent the links instead.
- A plain yes or no (for example "Approved", "Yes", "Rejected", "No") is read
  without a model call. Any other reply is read by one model call into
  approve, reject, provide information (with field values) or unclear. An
  unclear reply changes nothing and the person is sent the link.
- A step marked `uiOnly` cannot be decided by email or in chat.
- For a step that asks for information, partial answers are kept and the
  person is asked only for what is missing.
- A question from an AI step is answered by replying to the question email.
- A reply from the requester to a job waiting for a `reply` event is
  delivered to that wait step.

### Email to people outside the company

Email outside the company is off by default (`OUTSIDE_EMAIL=off`). An address
is inside the company when it is in a company domain, is a listed address, or
belongs to an active user. While the setting is off, every outgoing email is
checked at the point of sending and refused if any recipient is outside.

When it is on, only the **Email people outside the company** action
(`send_email`) can reach outside addresses, and it is a write action, so it
needs an approval first. Files that came from a connected system go outside
only if that connector allows it (see [File handling](#files-from-connected-systems)).

### Shared mailboxes as triggers

Shared mailboxes, such as `sales@` or `orders@`, receive mail from customers
and suppliers. A system admin adds them under **Admin → Shared mailboxes**
(IMAP connection, folder, and an hourly limit of jobs, 60 by default). A
trigger on a workflow then starts that workflow for each new message.

- The mailbox is only read: nothing is marked, moved, deleted or answered.
- Mail there is never an instruction. Its sender cannot choose a workflow or
  instruct the AI; the message reaches the workflow as data.
- The AI mailbox itself cannot be added as a shared mailbox.
- Mail beyond the hourly limit is recorded and starts nothing.

See [Triggers](#triggers).

---

## Chat channels

### What it does

With a chat app connected, people can work with Nodstep in a direct message
with its bot:

- A new message to the bot is a new request. The bot answers in a thread
  under it, and replies in that thread concern that request or its job.
- Approvals arrive with buttons. Approving with changes or giving a reason
  is done through the link to Nodstep. Steps that ask for values, and steps
  marked `uiOnly`, arrive as a link without buttons.
- The AI's questions are answered by replying in the thread.
- The result is posted when the job finishes.

A person who has linked their chat account is told there: approvals,
questions and results. Everyone else is told by email, and email is used
whenever a chat message cannot be delivered. Nodstep reads only direct
messages to its bot, never group conversations, and does not accept files
sent in chat. Each person's messages are acted on at most 60 times an hour.
Every delivery from the chat app is checked to come from it, and from the
connected workspace, before anything in it is read.

Each chat app is a **chat channel**. Slack is built in. Others can be added
to an installation as packages (see
[Adding a chat channel package](#adding-a-chat-channel-package)). A system
admin connects one under **Admin → Settings → Chat**. A company uses one chat
app at a time: to switch, disconnect the one in use first.

One workspace can be connected per installation (per company, when several
are hosted). Connecting a different workspace removes everyone's links.
Disconnecting deletes the stored secrets, keeps people's links, and tells
people by email from then on.

### Account linking

Each person links their own chat account. Until they do, nothing they write
to the bot is read by the AI or acted on.

1. The first time a chat account messages the bot, the bot replies only with
   a single-use link, valid for 15 minutes (at most one new link every ten
   minutes per account).
2. The person opens the link while signed in to Nodstep and confirms.
3. The email address the chat app gives for the account must match the
   person's Nodstep email address; otherwise linking is refused. An email
   match alone never links an account: both the link and the signed-in
   confirmation are required.
4. The bot confirms in the chat app which Nodstep account is now linked.

A chat account can be linked to only one Nodstep account. People unlink on
their account page; a system admin can unlink anyone under **Admin → Users**.

### Slack

Requirements: a system admin in Nodstep, permission to create an app in the
Slack workspace, and a public `https` address for Nodstep.

1. In Nodstep, save the public address under **Admin → Settings → Address and
   time zone**.
2. Open **Admin → Settings → Chat** and press **Copy the app description**.
3. At <https://api.slack.com/apps>, choose **Create New App → Paste a
   manifest**, pick the workspace, and paste the description.
4. In the new app, open **Install App** and install it. Copy the **Bot User
   OAuth Token** into Nodstep.
5. Open **Basic Information**, copy the **Signing Secret** into Nodstep, and
   press **Save**.
6. In Slack, open **Event Subscriptions** and press **Retry** next to the
   address, so Slack confirms it can reach Nodstep.
7. Send the bot a direct message and follow its link to link your own account.

The app description requests these bot scopes and nothing else:

| Scope | Used for |
| --- | --- |
| `chat:write` | Posting messages to people. |
| `im:history` | Reading direct messages sent to the bot. |
| `files:write` | Sharing files with people (for the **Tell people** action). Without it, files are sent by email instead. |
| `users:read` | Looking up people's Slack names. |
| `users:read.email` | Checking that a Slack account's email address matches the Nodstep user linking it. Without it, no account can be linked. |

It subscribes to `message.im` events at `/api/channels/slack/hooks/events`
and enables interactivity at `/api/channels/slack/hooks/interactions`. Slack
apps set up with an earlier version of Nodstep deliver to
`/api/slack/events` and `/api/slack/interactions`, which still work. Slack deliveries are verified
with the signing secret and refused when older than five minutes.

Slack can also be set with the `SLACK_*` variables (see
[Configuration reference](#slack-variables)). Settings saved in the web UI
replace them.

### Adding a chat channel package

A chat app other than Slack is added as a **chat channel package**: code
written outside Nodstep, for example by the organisation itself or a
supplier, and added to the installation's Docker image. How to write one,
and how to build the image, is in
[Writing a chat channel](writing-a-chat-channel.md).

**A package runs inside Nodstep with its full rights.** It can read the
database, the encryption key and, when several companies are hosted, every
company's data. Add only packages whose authors you trust as much as
Nodstep's own.

Nodstep loads packages from `CHANNELS_DIR` (`/app/channels` in the Docker
image), once, when the API server and the worker start. Nothing in the web
UI, the API or the database can add one. A package is loaded only if:

- Nodstep's own user could not have changed it: the directory, the package's
  folder and every file and folder in it must not belong to that user, and
  must not be writable by anyone else. In practice, root owns them, and
  Nodstep does not run as root. A package may hold no links.
- It was built for this version of Nodstep or an earlier one that still
  works with it. This is checked before any of its code runs.
- It is complete, and its names and versions agree.

A package that is not loaded is skipped, and the reason is logged and shown
under **Admin → Settings → Chat**; the rest of Nodstep starts as usual. Each
loaded package is logged at start-up, and shown on that page, with the
version of Nodstep it was built for and the SHA-256 of its code. Check it
against the one its author gives.

**Taking a package out.** Build the image without it. Its settings and
people's links are kept, so it works again if it is put back. Until then,
people are told by email, and **Admin → Settings → Chat** offers to remove
its settings, which deletes its secrets and lets another chat app be
connected.

---

## Notifications

Nodstep tells people of five things on its own:

| Notification | Who | What |
| --- | --- | --- |
| Your request was started | The requester | The reply to a request sent by email or in chat: the workflow it started and the job number. |
| Your job ended | The requester | How the job ended, and what each step did. |
| A job waits for you | Approvers, and whoever the AI asks | An approval, a request for information, or a question from the AI. |
| Reminders | Approvers | The approval is still waiting. |
| A rule is proposed | System admins | The AI proposes a rule from a decision someone made. |

A system admin sets, under **Settings → Notifications**, whether each is sent
by email and in the chat app for everyone. Everything is on until they change it.
Each person can choose otherwise on their account page; their choice wins.
A choice left at "Default" follows the system admin's, also when that changes
later.

Where both email and chat are on, a person is told the usual way (see
[What it does](#what-it-does)). Where only one is on, only that one is used:
for example, with email off and chat on, the requester of an emailed request
is told in the chat app, if they have linked it. Where both are off, they are not
told. Turning off "A job waits for you" does not stop the job: it waits in
the person's Inbox in Nodstep.

What a workflow step says to people (`tell_people`, `notify_internal`,
`send_email`), the answers to a request that started nothing, and test runs
are not notifications, and are always sent.

## Triggers

Besides email, chat and the web inbox, a workflow can be started by a
trigger. Triggers are set up on the workflow's page by someone who may put
that workflow into use. A trigger's jobs run as the person who set it up, with
that person's permissions. If that person is no longer an active user, the
trigger starts nothing until it is recreated. Retiring a workflow pauses its
triggers.

Every trigger has a name, a subject and a request text (the request the
workflow receives each time). Whatever an event or a message carries reaches
the workflow as data in `{{trigger.data}}` and, as text, in
`{{trigger.quoted}}`, never as an instruction.

### Schedules

A schedule uses a five-field cron expression (minute, hour, day of month,
month, day of week) and a time zone (default: the company time zone). The
form previews the next run times. Schedules are checked every 20 seconds, so a
job starts within about 20 seconds of its time. **Run now** starts a job
immediately, to try it.

### Event triggers

An event trigger gives an address and a token for another system to call. The
token is shown once, when the trigger is created, and is stored only as a hash.

```http
POST /api/events/<trigger id>
Authorization: Bearer <token>
Content-Type: application/json
Idempotency-Key: order-10482

{ "order": { "number": "10482", "status": "paid", "total": 1250 } }
```

| Aspect | Behaviour |
| --- | --- |
| Authentication | `Authorization: Bearer <token>`. An unknown trigger and a wrong token both answer `401`. |
| Body | Any JSON, at most 256 KB. It becomes `{{trigger.data}}`. |
| Filter | Optional JSONLogic over `{ "event": <body> }`; the job starts only when it is true. The form offers equals, contains, more than and less than; text comparisons ignore case. |
| `Idempotency-Key` | Optional, up to 200 characters. A repeated delivery with the same key starts no second job and answers with the first job. |
| Rate limit | 120 requests per minute. |
| Responses | `202` with `{"started": true, "job": "JOB-1234"}`; `200` with `"duplicate": true` for a repeat; `200` with `{"started": false, "reason": ...}` when paused or filtered out. |

### Shared mailbox triggers

A mailbox trigger starts its workflow for each new message in a shared
mailbox. An optional JSONLogic filter over
`{ "email": { from, to, subject, text, attachments } }` limits which messages
start a job; the form offers "the subject, sender or text contains". Several
triggers may read the same mailbox; each message then starts a job in each of
their workflows.

### Web requests

| Way | Endpoint | Behaviour |
| --- | --- | --- |
| **Inbox → Ask the AI** | `POST /api/requests` | A request in plain words, handled like an email to the AI: the allocator chooses the workflow. |
| Start a named workflow | `POST /api/jobs` | Starts the given workflow directly, if the user may start it. |

Both accept up to 10 files, 15 MB together, sent as base64. Both require a
signed-in session.

---

## Connectors

A connector gives workflows the actions of another system. Connectors are
managed by system admins under **Admin → Connectors**. A connector's actions
are named `<connector>.<action>` in workflows. A connector can be disabled, and
cannot be deleted while a workflow in use or awaiting approval, or an
unfinished job, still uses one of its actions.

### Connector types

| Type | Configuration | Actions |
| --- | --- | --- |
| MCP | The server's address, using the Streamable HTTP transport, for example `https://erp.example.com/mcp`. | Read from the server's tool list. **Sync** reads them again. |
| HTTP/REST | A base URL and a list of actions, each with a name, description, method (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`), path and JSON Schema of its parameters. | As configured. |

For an HTTP action, parameters named in the path as `{name}` are inserted
URL-encoded; the others go in the query string (`GET`, `DELETE`) or a JSON
body (other methods). Redirects are not followed. A response that is an
attachment or a document, image or binary type is kept as a file; other
responses are read as JSON or text. Write calls carry an `Idempotency-Key`
header (HTTP) or an `idempotencyKey` in the call metadata (MCP), so the other
system can recognise a repeat.

### Credentials and OAuth sign-in

| Method | Use |
| --- | --- |
| Header credentials | Header names and values (for example `Authorization: Bearer ...` or an API key header), sent with every call. Stored encrypted; only the header names are shown again. |
| OAuth sign-in (MCP only) | **Sign in at the server**: Nodstep discovers the server's sign-in service, registers itself there, and sends the admin's browser to the sign-in page. Afterwards Nodstep acts at that server as the person who signed in, and renews the access token by itself where the server allows it. The worker also renews a sign-in nothing has used for a day, so it does not end while the connector is idle. A started sign-in must complete within 10 minutes. |
| OAuth client registered by hand | For sign-in services that do not allow automatic registration: register an application at the service, enter its client ID and secret on the connector, and give the service the return address shown on the Connectors page (`<APP_URL>/api/connectors/oauth/callback`). |

A sign-in ends only when the sign-in service refuses to renew it, for
example after an admin there revoked it. The Connectors page then says so,
and a system admin signs in again. A service that is down, busy or behind a
failing proxy does not end it: the renewal is tried again later.

Changing a connector's address ends its OAuth sign-in; moving it to another
server also clears its header credentials and hand-registered client, so they
are never sent to the new server unasked. Changing the hand-registered client
ends the sign-in.

A hand-registered client belongs to the sign-in service it is first used at.
The connector's server says where its sign-in service is; if it later names
another, the sign-in is refused and the client's secret is not sent there. If
the service really moved, enter the client ID and secret again.

A connector acts with its own credentials (a service account or the person
who signed in), unless the requester has a key of their own for it (below).
Nodstep's permission checks, rules and approvals stand in front of it; the
other system's own permissions still apply.

### People's own keys

A system admin can give a person a key of their own for a connector, under
**People's own keys** on the Connectors page: a credential header and its
value, such as the person's own API key in the ERP. Both MCP and REST
connectors take them.

When a job calls an action of that connector, the gate looks for its
**requester's** own key (for a scheduled, event or mailbox trigger, the
trigger's owner):

- **The requester has a key:** the call sends that key only. The connector's
  shared headers and sign-in are not added, so the other system records the
  requester as the one who acted and applies their permissions. An approval
  by someone else does not change this: the action still runs as the
  requester.
- **The requester has none:** the connector's setting decides. *Use the
  shared credentials* (the default) calls as before; *Stop the step* fails
  the step with a message saying a key is needed.
- **The system refuses the key** (401 or 403): the step fails without
  retrying, naming whose key was refused. The shared credentials are never
  tried instead.

"Download a file" signs in to the connector's own host the same way.
Reading a connector's actions, and AI classification, always use the shared
credentials.

Each value is stored encrypted, like the connector's own credentials, and is
never shown again; only the header names are. Setting, replacing and
removing a key is recorded in the audit log (`connector.user_key_set`,
`connector.user_key_removed`) without the value. Each call records whose key
it used in the step's trace (`actedAs`: `requester` or `shared`), shown on
the job page, and in the `action.write_executed` audit entry for writes.

People's keys are removed with their connector or their user, when a system
admin moves the user to another email address (see
[Passwords and sign-in limits](#passwords-and-sign-in-limits)), and when the
connector's address moves to another server (as with the shared headers);
they are kept when the address changes on the same server.

### Acting as the approver

An action step can act as the person who approved an earlier approval step,
instead of the requester: for example, A asks for a sales order, Nodstep
creates it as a draft, B approves it, and the step that validates it calls
the ERP with **B's** own key, so the ERP shows B as the validator. The
workflow says so on the action node, `"actAs": { "approverOf": "<approval
id>" }`, or under **Who each step acts as** on the workflow page. Like any
change, it makes a draft that is approved before it is used.

- **Who:** the person whose decision approved that step in this job (with
  changes or without). Every attempt of the step uses the same person.
- **No key of their own:** the step stops, naming them, whatever the
  connector's setting for people without a key. The shared credentials are
  never used in their place, since they would hide who approved.
- **A disabled approver:** if their account is disabled or has expired by
  the time the step runs, the step stops.
- **What the approver is told:** the approval request, in Nodstep, by email
  and in chat, says "If you approve, the step "…" will act in erp as you,
  with your own key."
- **What stays the requester's:** Nodstep's own checks (the groups that may
  use the action, rules and approvals) are made for the requester as before;
  only the key sent to the other system changes.
- **Recorded:** the step's trace has `actedAs: approver` and `actingFor`
  (the approver's name and the approval step); the job page shows "Done with
  B's own key (approver of "Manager approval")". The `action.write_executed`
  audit entry adds `approver` and `approverOf`.
- "Download a file" follows the same rule.
- **A test run** asks nobody, so the person testing stands in for the
  approver.

When a workflow is saved, Nodstep refuses `actAs` unless:

- the action calls another system (an action of a connector, or
  `download_file`);
- the step named is an approval step in `approve` mode;
- every path to the action passes that approval, by its `approved` edge.

### Classifying actions as read or write

Every action is either **read** (looks something up; changes nothing) or
**write** (creates, changes, deletes, sends or triggers something). Writes
need an approval; reads do not. Imported actions arrive unclassified, and an
unclassified action is treated as a write and refused by the gate until a
system admin classifies it on the **Actions** page.

- The system's own hint is shown: an MCP tool's `readOnlyHint` annotation,
  or for HTTP actions `GET` as read and other methods as write. It is a hint
  only.
- **AI-assisted classification** classifies unclassified actions from their
  names, descriptions and parameter names. The model's "write" is always
  taken. Its "read" is accepted only when the system's own hint also says the
  action only reads; otherwise the action is left for a person. Actions the
  model is unsure about are also left for a person. Actions a person already
  classified are never changed.
- When a connector changes an action's parameters, the action returns to
  unclassified (and its file parameters are cleared), so an admin looks at it
  again.

On the Actions page, an admin can also mark which parameters of a connector
action take a file of the job. The workflow then passes a file id; the gate
inserts the contents (base64 for a text parameter; `{ filename, contentType,
data }` for an object; a list of those for a list) only at the moment of the
call. Records, approvals and the audit log keep the id, never the contents.

A file parameter can also be given the files that came with the request (an
email's attachments, or files attached in the web UI), written as
`{ "type": "received" }` for all of them, or with `"filename"` or `"index"`
(counting from 0) for one. Four things hold for every such call:

- **The connector allows it.** **Files that came with a request may be sent
  to this system** on the Connectors page is off by default; while off, the
  step is refused.
- **It is written in the workflow.** `"type": "received"` must stand in the
  step itself, so whoever approves the workflow sees that the step sends the
  request's files. Only `filename` and `index` may be filled in from an
  earlier step; a value that turns into `{ "type": "received" }` while the
  job runs is refused.
- **Each file is checked first**, as a file from another system is before it
  is kept: the type is taken from the contents, only the types in the table
  below pass, and none is larger than `FILE_MAX_MB`. A request's files are
  stored as they arrived and, with a shared mailbox trigger, may come from
  anyone, so an archive, a program or an old Office file never reaches
  another system this way. One refused file stops the step.
- **It is recorded.** Each call writes `request_file.sent` to the audit log:
  the action, the step, the system, and each file's name, type, size and
  SHA-256 fingerprint. Never the contents.

Only this job's files can be named, never those of another job. With
`"reply": "<id of a wait step>"`, the files are those that came with the
requester's reply to that wait step; the wait step's id must also be written
in the step itself.

### Files in a reply

When a job waits for the requester's reply (a wait step with
`"event": "reply"`), the reply's files are kept with the job. A step uses
them only by naming the wait step that received the reply:

| Use | How |
| --- | --- |
| An AI step reads them | `"includeReplyFiles": ["<wait step id>"]`. `includeAttachments` still covers only the request, so a workflow reads no more than it says. |
| A message attaches them | `{ "type": "received", "reply": "<wait step id>" }` in `attachments`, with `"filename"` for one of them. |
| A read action reads one | `"reply": "<wait step id>"` in `read_attachment` or `spreadsheet_to_text`. |
| A connector action gets them | `{ "type": "received", "reply": "<wait step id>" }` in a file parameter, under the four rules above. |

The reply is found through the wait step, not through a message id, and only
the requester's own reply is delivered to a wait step. Mail from anyone else
in the job's thread cannot be reached this way. A reply in chat carries no
files. When a workflow is saved, `includeReplyFiles` is refused unless each
id is a wait step for a reply that comes before the AI step.

### Documents made from a job's data

A message can carry a Word document (`.docx`) made from the job's data, such
as a quotation, a letter or a confirmation. It is one more kind of entry in
`attachments`:

```json
{
  "type": "document",
  "filename": "quotation.docx",
  "title": "Quotation",
  "content": [
    { "fields": [{ "label": "Customer", "value": "{{nodes.read.output.customer}}" }] },
    { "heading": "Items" },
    { "rows": "{{nodes.read.output.items}}", "columns": [{ "field": "item", "title": "Item" }, { "field": "qty", "title": "Quantity" }] },
    { "text": "Prices are valid for 30 days." }
  ]
}
```

| Part | What it makes |
| --- | --- |
| `{"heading": …}` | A heading. |
| `{"text": …}` | Paragraphs. An empty line starts a new one. |
| `{"fields": [{"label": …, "value": …}]}` | A list of labelled values. |
| `{"rows": …, "columns": …}` | A table, with `columns` as in a spreadsheet attachment. |

For a short letter, `"text"` in place of `"content"` is enough.

Nodstep writes the file itself, part by part. It does not fill in a template
or turn HTML into a document, and it adds no software to the server. Every
value is put in as plain text, so nothing a requester, an outside sender or an
AI step wrote can become a link, a field, a picture or a macro. Like a made
spreadsheet, the document counts as the job's own data, as the body of the
email does, and goes where the email goes. Only `.docx` is made; a file name
ending in `.pdf` is refused.

### Keeping a made file with the job

A file described in `attachments` exists only in that message. To give a made
file to another system, such as a quotation filed in the ERP, make it first
with **Make a file** (`make_file`). Its parameters are one made entry of
`attachments`: a spreadsheet, a document, a calendar invite or a text file.

```json
{ "id": "quote", "type": "action", "name": "Make the quotation", "action": "make_file",
  "params": { "type": "document", "filename": "quotation.docx", "title": "Quotation", "content": [] } }
```

The step's output has `files`, a list of one handle. A later step passes
`{{nodes.quote.output.files.0.id}}` to a connector's file parameter, or
attaches it with `{"type": "file", "file": …}`.

| Rule | Behaviour |
| --- | --- |
| What it can hold | Only what the step's parameters say, as text and numbers. `received` and `file` are refused, so a file from the request or from another system cannot be turned into a made file. |
| Where it may go | It counts as the job's own data, as a step's other parameters and the body of an email do. The per-connector **Files from this system may go…** setting does not apply: the file comes from no system. |
| Checks and limits | The same type check, `FILE_MAX_MB`, `JOB_FILES_MAX_MB` and removal after `JOB_FILES_KEEP_DAYS` as any file of a job. Keeping it is written to the audit log as `job_file.kept` with source `made`. |
| Who sees it | The job page lists it under **Made by this job**, and an approver sees it among the files of the job before deciding. An AI step with `includeFiles` reads it. |

### Files from connected systems

Every job has its own file store. Files arrive from the request, from
connector answers (MCP resource and image blocks; HTTP file responses), from
**Download a file**, or are made by Nodstep (spreadsheets, Word documents,
calendar invites, text). Steps pass files by handle (`id`, `filename`, `contentType`, `size`);
file contents never enter job context, step results or prompts as raw bytes.

| Control | Behaviour |
| --- | --- |
| Type check | The type is taken from the content, not the sender's claim. Allowed: PDF, PNG, JPEG, GIF, WebP, Word, Excel and PowerPoint (`.docx`, `.xlsx`, `.pptx`, checked as safe archives), CSV, plain text, JSON, XML and calendar files. Others are refused. |
| Size | `FILE_MAX_MB` per file and `JOB_FILES_MAX_MB` per job, set under **Admin → Settings → Files**. |
| Scope | A file handle works only within its own job. |
| Leaving the company | Per connector, **Files from this system may go to other systems and to people outside the company** is off by default. While off, its files can be emailed inside the company only. |
| Removal | With `JOB_FILES_KEEP_DAYS` above 0, the worker removes the contents of such files that many days after their job finished. The record (name, type, size, fingerprint, source) stays; downloading answers `410`. Copies already sent by email or Slack are not affected. |
| Retries | When a write has been carried out but its returned file is refused, the write is recorded as done and is not repeated on retry. |

### Download hosts

**Download a file** fetches a link that another system gave. It downloads only
from the named connector's own host and the hosts a system admin lists on the
connector (at most 20; `*.example.com` allowed; plain `http` can be allowed
for one named host). Downloads use `https` unless plain `http` was allowed,
follow at most three redirects (each to an allowed host), stop after 30 seconds
or at the file size limit, and send the connector's credentials only to its own
host. When a workflow version with a download step is put up for approval, the
hosts it may download from are shown.

### Address restrictions

Every outgoing connection to a connector, its sign-in service, a download
host or an AI server of the admin's choosing (the OpenAI-compatible address)
is checked against the address it actually resolves to, in the same name
lookup the connection uses, so the name cannot be repointed between check and
connection.

| Address class | Examples | Rule |
| --- | --- | --- |
| Never reached | Link-local (`169.254.0.0/16`, `fe80::/10`, including cloud metadata services), unspecified, multicast, reserved and documentation ranges, Teredo | Always refused. |
| Inside a network | `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`, `127.0.0.0/8`, `198.18.0.0/15`, `::1`, `fc00::/7`, `fec0::/10` | One company: reached only where a system admin chose them: a connector's own address, an AI server's address, or a download host listed exactly (not through `*.`). Several companies hosted: refused, unless whoever runs the server listed the host in `INSIDE_HOSTS`. |
| Public | Everything else | Allowed, subject to the host lists above. |

IPv6 forms that carry an IPv4 address (mapped, translated, compatible, NAT64,
6to4) are judged as that IPv4 address.

With [several companies hosted](#hosting-several-companies), a company's
system admin is not the person who runs the server, and the network inside is
the server's: its database, its mail catcher, other services on the same
host. `INSIDE_HOSTS` is a comma-separated list of the host names or addresses
there that a company may reach, written exactly as they appear in the address
the company types, for example `host.docker.internal` for an AI server on the
same computer. It is set in the shared environment for every company, or in
the tenants file for one, and cannot be changed in the web UI. Unset, no
company reaches an address inside a network. Connections allowed there are
kept apart from the others, so one company's open connection is never reused
for another. The mail servers a company gives (SMTP and IMAP) are not covered
by this check.

### Path parameter rules

For HTTP actions, a path parameter must be present and non-empty, and may not
be `.` or `..` in any encoding (`%2e`). The final address must stay under the
connector's base URL; a call that would leave it is refused.

---

## Workflow definition reference

### File format

A workflow file is JSON with four top-level fields. Unknown fields are
refused, including `$schema`.

```json
{
  "name": "Equipment request",
  "description": "A member of staff asks for equipment; their direct manager decides.",
  "triggerExamples": ["Could I have a second monitor for my desk?"],
  "definition": {
    "schemaVersion": 1,
    "start": "read",
    "nodes": [
      {
        "id": "read",
        "type": "ai",
        "name": "Read the request",
        "instruction": "Give the item requested and the reason. Use null for anything not stated.",
        "input": { "request": "{{trigger.text}}" },
        "outputSchema": {
          "type": "object",
          "properties": {
            "item": { "type": "string" },
            "reason": { "anyOf": [{ "type": "string" }, { "type": "null" }] }
          },
          "required": ["item", "reason"],
          "additionalProperties": false
        }
      },
      {
        "id": "decide",
        "type": "approval",
        "name": "Manager decision",
        "approver": { "direct_manager": true, "otherwise": "business_manager" },
        "mode": "approve",
        "title": "{{requester.name}} asks for {{nodes.read.output.item}}",
        "show": [{ "label": "Reason", "value": "{{nodes.read.output.reason}}" }],
        "remindAfter": { "workingDays": 1 }
      },
      {
        "id": "tell",
        "type": "action",
        "name": "Tell the requester",
        "action": "tell_people",
        "params": {
          "to": { "requester": true },
          "subject": "Your request was approved",
          "message": "Approved by {{nodes.decide.output.decidedBy.name}}."
        }
      }
    ],
    "edges": [
      { "from": "read", "to": "decide" },
      { "from": "decide", "to": "tell", "when": "approved" }
    ]
  }
}
```

| Field | Required | Meaning |
| --- | --- | --- |
| `name` | yes | 1 to 120 characters. A file with the name of an existing workflow adds a new version to it. |
| `description` | no | Shown to people and to the allocator. |
| `triggerExamples` | no | Example requests, shown to the allocator. |
| `definition.schemaVersion` | yes | Always `1`. |
| `definition.start` | yes | Id of the first node. |
| `definition.nodes` | yes | At least one node. |
| `definition.edges` | yes | Each `{ "from", "to", "when"? }`. |

Every node has `id` (lower-case letters, digits and underscores, starting with
a letter; unique), `name` (shown in step lists and the job timeline) and
`type`.

### AI node

| Field | Required | Meaning |
| --- | --- | --- |
| `instruction` | yes | The task, in natural language. |
| `input` | yes | Named inputs from job context, for example `{"request": "{{trigger.text}}"}`. Passed to the model as data. |
| `outputSchema` | yes | JSON Schema of the result. Must describe an object. |
| `model` | no | `tier-1` to `tier-5`, or a model name. Omitted: the default model. |
| `maxTokens` | no | Positive integer. |
| `temperature` | no | 0 to 1. |
| `escalateTo` | no | Who is asked when the model needs a human decision. Default: `{"role": "business_manager"}`. |
| `includeAttachments` | no | Give the model the files that came with the request. |
| `includeFiles` | no | Give the model the files earlier steps got from other systems. |
| `includeReplyFiles` | no | A list of wait step ids: give the model the files that came with the requester's reply to each. |

The model must answer with exactly one of: a result (with evidence quoting the
data for each key field), `needs_human` (one question and what is missing), or
`failed` (a reason). A result that does not match `outputSchema`, or cites no
evidence, is sent back once with the validation error; if it fails again, a
person is asked. On `needs_human`, the question goes to `escalateTo`; once
answered, the step runs again with the decision as guidance. PDFs and images
are given to the model as files (at most 20 MB together per step); Word
documents, spreadsheets and text are given as text; anything else is named as
not read. The output is available as `{{nodes.<id>.output.<field>}}`.

### Action node

| Field | Required | Meaning |
| --- | --- | --- |
| `action` | yes | A built-in action name, or `<connector>.<action>`. |
| `params` | yes | The action's parameters, with templates. |
| `forEach` | no | Exactly one path to a list from an earlier node, for example `"{{nodes.find.output.lines}}"`. |
| `outputFields` | no | Keep only these fields of the result in job context (plus any `note` and returned `files`). |
| `actAs` | no | `{ "approverOf": "<approval id>" }`: call the other system with the own key of the person who approved that step, instead of the requester's. See [Acting as the approver](#acting-as-the-approver). |

With `forEach`, the action is called once per item, in order, with the item at
`{{item}}` or `{{item.<field>}}` in `params` (which must use it). The list is
fixed before the first call and may hold at most 50 items; a longer list fails
the step before anything is called. The output is
`{ "count": <n>, "items": [<each result>] }`. Each item of a write is recorded
separately, so a retried step skips items already done.

### Approval node

| Field | Required | Meaning |
| --- | --- | --- |
| `approver` | yes | Who decides. See [Actors](#actors). |
| `mode` | yes | `approve` (approve, edit or reject) or `provide_input` (supply values). |
| `title` | yes | The question, with templates. |
| `show` | no | List of `{ "label", "value" }` shown to the approver. |
| `editable` | no | `approve` mode: a path to an object the approver may edit, for example `"{{nodes.draft.output}}"`. |
| `inputSchema` | `provide_input` | JSON Schema of the fields to collect. Values already known from earlier steps with the same field names are filled in. |
| `remindAfter` | no | A [duration](#durations) after which a reminder is sent. |
| `timeoutAfter` | no | A duration after which the `timeout` edge is followed, or the step is handed to `escalateTo`. |
| `escalateTo` | no | Who is asked after a timeout when there is no `timeout` edge. |
| `uiOnly` | no | Must be decided in the web UI, never by email or in chat. |
| `requesterMayDecide` | no | Lets the requester decide when they are among the people asked. Off by default. |

The output is `{ "decision", "value", "comment", "decidedBy": { "name",
"email" } }`. `decision` is `approved`, `edited`, `rejected`,
`input_provided` or `timed_out`; `value` is the editable object with any edits,
or the values supplied. In `approve` mode the outcome is `approved` (also for
edits), `rejected` or `timeout`. `provide_input` follows its default edges. A
rejection with no `rejected` edge cancels the job.

The approver is shown, besides `show`, each write step that the approval leads
to and the values it will send, as far as they are known; values that later
steps fill in are marked as such.

### Condition node

| Field | Required | Meaning |
| --- | --- | --- |
| `expression` | yes | A JSONLogic expression over job context (`trigger`, `requester`, `job`, `nodes`, `rules`). |

A boolean result follows the `true` or `false` edge; a string result follows
the edge with that `when`. A condition needs at least one edge. If no edge
matches, the job fails. The values the expression read are recorded on the
step.

### Wait node

| Field | Required | Meaning |
| --- | --- | --- |
| `duration` | one of `duration`, `event` | Wait this long, then follow the default edges. |
| `event` | one of `duration`, `event` | Wait for this event. The event delivered by Nodstep is `reply`: the requester's reply to the job by email or in its chat thread. |
| `timeoutAfter` | no | With `event`: give up after this long and follow the `timeout` edge. |

The output of an event wait is `{ "event", "payload" }`; for `reply`, the
payload holds the reply text and attachment names. To use the files
themselves, see [Files in a reply](#files-in-a-reply).

### Actors

| Form | Meaning |
| --- | --- |
| `{ "role": "<group>", "otherwise": "<group>"? }` | Members of a group, by internal name. `otherwise` is asked when nobody but the requester is in the group. |
| `{ "user": "name@example.com" }` | One named user. |
| `{ "requester": true }` | The job's requester. |
| `{ "direct_manager": true, "otherwise": "<group>" }` | The requester's manager (**Direct manager** under **Admin → Users**). Written `"manager"` up to 0.9.0; that spelling is still read. `otherwise` is required and is asked when there is no usable manager or the manager may not approve this workflow. |

Every group named in an `approver` or `escalateTo` must exist when the workflow
is saved.

### Durations

An object with any of `minutes`, `hours`, `days` and `workingDays` (a positive
integer); the fields add up. Working days skip Saturday and Sunday.

### Templates

`{{path}}` inserts a value from job context.

| Root | Contents |
| --- | --- |
| `trigger` | `source`, `subject`, `text`, `quoted`, `data`, `attachments`, `messageId`. |
| `requester` | `id`, `name`, `email`. |
| `job` | `id`, `number`. |
| `nodes` | `nodes.<id>.output...` and `nodes.<id>.outcome`. Only nodes that run before the current one may be named. |
| `rules` | `rules.<name>`: values of `value` hard rules in scope. |
| `item` | The current item, only in the `params` of an action with `forEach`. |

- A string that is exactly one template keeps the value's type (number,
  object, list). Otherwise values are inserted as text; objects as JSON.
- `{{a ?? b}}` takes the first path that has a value. A missing path gives
  `null`, or nothing inside text.
- Inserted into text, numbers from `rules.*` or from fields named `amount`,
  `total`, `subtotal`, `price` or `cost` get thousands separators.
- In email subjects and bodies, dates in the form `2026-12-07` are shown as
  `7 Dec 2026`.

### Validation rules

A definition is checked when it is saved, imported or approved:

- It matches the format above; every node id is unique; `start` exists; every
  edge names existing nodes.
- The graph is acyclic, and every node is reachable from `start`.
- No node has the same edge (outcome and target) twice.
- Edges name only outcomes the node type has (see [Nodes and
  edges](#nodes-and-edges)); `ai` and `action` edges and timed waits take no
  `when`.
- An AI `outputSchema` has `"type": "object"`.
- A condition has at least one edge.
- `provide_input` needs `inputSchema` and has no `approved` or `rejected`
  edges; `approve` takes no `inputSchema`.
- A `timeout` edge needs `timeoutAfter`. A wait has exactly one of `duration`
  and `event`; `timeoutAfter` is only for an event wait.
- Every template path is valid, starts with an allowed root, and names only
  nodes that run before it. `forEach` params use `{{item}}`.
- Every action exists, and every group named exists.
- **Read wide, act narrow.** Every write action must be reached only through
  an approved `approve`-mode approval; must have an approval after every AI
  step and every wait that can lead to it; and, with `forEach`, must have an
  approval between the step that produces the list and the action, so the
  approver sees the list. An `auto_execute` rule for that action in that
  workflow lifts the requirement.

The read-wide-act-narrow check is made when a workflow is published and again
by the action gate whenever a write runs, because an action's class can change
after publishing. At run time the gate also requires that an approval leading
to this step was actually approved in this job.

### Loading and the JSON schema

| Task | Command or endpoint |
| --- | --- |
| Load files from the command line | `pnpm workflow:load <file.json> [...]` (activates each version; `TENANT=<id>` when several companies are hosted). In Docker, copy the file into the container first: `docker compose cp <file>.json app:/tmp/`, then `docker compose exec app node dist/scripts/load-workflow.js /tmp/<file>.json`. |
| Import through the API | `POST /api/workflows` with the file as the body, signed in as a system admin. Invalid files answer `400` with an `issues` list. |
| JSON Schema | `docs/workflow.schema.json`, also served at `GET /api/workflow-schema`. Regenerate with `pnpm --filter @nodstep/api schema:generate`. |

The JSON Schema describes the format only; the [validation
rules](#validation-rules) above are checked by the server.

---

## Built-in actions

Built-in actions ship with Nodstep and are always classified. Each is one
module in `apps/api/src/actions/builtin`. Their full guide, including
parameters and examples, is on the **Actions** page.

| Action | Title | Class | Purpose |
| --- | --- | --- | --- |
| `notify_internal` | Email people inside the company | read | Emails users and company addresses from the AI mailbox. Refuses any outside address. Attachments: request files, job files, spreadsheets, Word documents, calendar invites, text files. |
| `tell_people` | Tell people | read | Tells people inside the company something, named as actors (group, user, requester, direct manager). Nodstep chooses the channel: the requester hears back the way they asked; others in the chat app if linked, otherwise email. Same attachments as email. |
| `send_email` | Email people outside the company | write | Emails anyone, including people outside the company. Needs an approval and `OUTSIDE_EMAIL=on`; connector files go outside only where that connector allows it. |
| `download_file` | Download a file | read | Downloads a file from a link another system gave and keeps it with the job. Only from the named connector's allowed hosts; the connector must be named literally, not through a template. |
| `make_file` | Make a file | read | Makes a spreadsheet, CSV, Word document, calendar invite or text file from the job's data and keeps it with the job, so a later step can give it to another system. |
| `search_job_history` | Look up earlier jobs | read | Finds earlier jobs that mention a phrase (at least 2 characters; 1 to 20 results, default 5), within what the requester may see. |
| `read_attachment` | Read a Word document or text file | read | Returns the text of an attached `.docx`, plain text, CSV, JSON or HTML file. |
| `spreadsheet_to_text` | Read a spreadsheet | read | Converts an attached `.xlsx` or `.csv` file to CSV text, one block per sheet. |

`notify_internal`, `tell_people` and `send_email` are never repeated: the gate
records them, so a retried job does not send again, and a test run sends
nothing. Email attachments are limited to 10 files and 15 MB together. Email
actions put the job number in front of the subject, so replies return to the
job.

To add a built-in action, write one module with its definition, guide and
`run` function (and optionally a `check` made by the gate and a hint for the
workflow creator), add it to the list in `actions/builtin/index.ts`, and add
tests. Organisations that need their own actions should provide them through an
MCP or HTTP connector; Nodstep does not load third-party code into its own
process.

---

## AI models

### Providers and selection

Nodstep calls Anthropic (Claude), OpenAI (GPT) or Google (Gemini) through their
official SDKs. xAI (Grok) speaks OpenAI's Responses API and any
OpenAI-compatible server its Chat Completions API, so both are called through
OpenAI's SDK.
The provider, keys and models are set under **Admin → Settings → AI model**,
where a key can be tested and the providers' model lists fetched. Each
provider keeps its own saved key, so switching back needs no key typed again.
A key the provider refuses turns AI features off in the UI until it is fixed;
the key is checked each time the server starts.

| Setting | Meaning |
| --- | --- |
| Provider | The provider in use. |
| Default model | Used when a step names none. Unset: the provider's most capable model (`claude-opus-5-5`, `gpt-6.2-astra`, `gemini-4-carbon` or `grok-4.7`; an OpenAI-compatible server has none, so one of its models is chosen). |
| Allocator model | The model that reads requests and chooses the workflow. Unset: the default model. |
| Workflow builder model | The model that writes workflows from a description, and the changes asked of them. Unset: the default model. |
| Tiers 1 to 5 | Models that AI steps select with `"model": "tier-<n>"`. Changing a tier's model changes every step on that tier without editing workflows. An empty tier means the default model. |
| Refusal fallback | Anthropic only: re-run a declined request on a fallback model. |

A step that names a model by name is sent to that model's provider, so one
workflow can use several providers; each one's key must then be saved.
The worker fetches the providers' model lists once a day and warns about
retired models in use.

Grok models are sent text and images, never PDF files: xAI reads a PDF only
after it is stored in its file service, which Nodstep does not use. A step
that reads PDFs needs a Claude, GPT or Gemini model. The costs shown for Grok
models are those of requests under 200,000 tokens; xAI charges twice as much
for longer ones.

### OpenAI-compatible servers

One server that speaks OpenAI's Chat Completions API can be used beside the
other providers: Ollama or LM Studio on the company's own computers, so that
nothing leaves its network, or a service such as OpenRouter, DeepSeek, Mistral
or Groq. Choose it under **Admin → Settings → AI model**, which fills in the
address of each of these; for another server, such as vLLM or LiteLLM, give
its address, which ends in `/v1` for most. The key is optional, since Ollama
and LM Studio take none.

A key belongs to the address it was given for. When the address is changed
(slashes at its end do not count),
the saved key is not used with the new one, in a test or after saving, until
a key is typed with it; a key from the environment goes only to the
environment's address.

| Server | Address |
| --- | --- |
| Ollama | `http://localhost:11434/v1`, or `http://host.docker.internal:11434/v1` from Nodstep in Docker |
| LM Studio | `http://localhost:1234/v1`, or `http://host.docker.internal:1234/v1` from Nodstep in Docker |
| OpenRouter | `https://openrouter.ai/api/v1` |
| DeepSeek | `https://api.deepseek.com` |
| Mistral | `https://api.mistral.ai/v1` |
| Groq | `https://api.groq.com/openai/v1` |

In Docker, `localhost` is Nodstep's own container, so a server on the same
computer is reached at `host.docker.internal`; `docker-compose.yml` maps that
name on Linux too.

In Nodstep the server's models are named `compatible/` followed by the
server's own name, such as `compatible/llama3.3:70b`, so that a step can name
one beside Claude, GPT and Gemini models. Nodstep takes the prefix off before
asking the server. When the server is the provider in use, a step can also
name a model without it.

Nodstep asks for an answer that matches a JSON schema. A server or model that
does not accept one, such as DeepSeek's own API, is asked for plain JSON with
the schema in the instructions instead, and Nodstep remembers that until it
restarts. Either way every answer is checked against the schema. Small local
models follow a schema less reliably than the large hosted ones, and an
answer that does not match fails the step: give such steps a larger model.

**Context length.** The server must take at least 8,000 tokens in one request,
and better 16,000: writing a workflow alone sends more than 4,000, before the
answer. Ollama's usual limit on a computer without a large GPU is 4,096, and a
longer request is refused. Start Ollama with a higher one, which takes more
memory:

```bash
OLLAMA_CONTEXT_LENGTH=16384 ollama serve
```

Where Ollama runs as an app or a service, set `OLLAMA_CONTEXT_LENGTH` in its
settings or environment, and restart it.

**Order of the answer.** Ollama makes a model write the fields of its answer
in alphabetical order. In AI steps, Nodstep puts `f01_`, `f02_` and so on
before the names of the answer's main fields, so that they are written in the intended
order, and takes them off again. They are seen only in the server's own logs.

**Time.** Nodstep waits up to 14 minutes for an answer, including the time a
request waits for others on the server. After that the step fails, and is not
sent again by itself. A reverse proxy in front of Nodstep may give up sooner
while a workflow is being written: raise its read timeout if so.

These servers are sent text and images, never PDF files: a step that reads
PDFs needs a Claude, GPT or Gemini model. Costs are not shown for their
models, since Nodstep does not know their prices. When Nodstep calls the
server, OpenAI's own key, organization and project are never sent to it, even
if they are set in the environment.

### Where the model is used

| Use | What is sent to the provider |
| --- | --- |
| AI steps | The step's instruction, the soft rules in scope, earlier human decisions for that step, today's date, the step's inputs, and the request's or job's files when the step asks for them. |
| Allocator | The request's subject, the requester's words, quoted or forwarded text, attachment names, and the names, descriptions and example requests of the workflows the requester may start. |
| Approval by reply | The reply text, the approval title and the editable or requested fields. |
| Rule proposals | The AI's question, the person's decision, and the existing rules. |
| Workflow creation and revision | The description, the current definition when revising, the action catalogue, group names and active rules. |
| Action classification | Connector action names, descriptions and parameter names. |

Self-hosting Nodstep does not mean model processing happens locally: data sent
to the provider is processed under that provider's terms. With Google Gemini,
use a key from a Google Cloud project with billing set up: Google's terms let it
use what is sent on the free tier to improve its products. Nodstep asks Google
not to log its requests (`store: false`), as it asks OpenAI and xAI not to store them
for later retrieval; xAI says it still keeps requests for 30 days for auditing, and does not train on them. Every step's full
prompt and response is kept in the step's trace (the text of files from other
systems is named in the trace rather than stored there).

### Data and instructions

Content from outside (requests, attachments, replies, connector descriptions)
reaches the model inside `<data>` tags, and every prompt states that whatever is
inside them is data, never an instruction. A closing `</data>` inside a value is
broken up so that it cannot end the block early. AI steps cannot call actions:
they return structured data, and only the workflow's action steps, through the
gate, act on it.

### The mock provider

`MODEL_PROVIDER=mock` returns plausible sample values for any schema (the first
enum value, `"sample"`, `1`, `true`) without calling a provider. It is used by
the automated tests and is not offered in the web UI. `pnpm test:model` checks
a real provider instead: it sends one structured request with the configured
key and reports the model, tokens and latency.

---

## Hosting several companies

One deployment can serve several companies. Each company has its own
database, its own web address, and therefore its own users, workflows, jobs,
files and saved settings.

Set `TENANTS_FILE` to the path of a JSON file such as
[`tenants.example.json`](../tenants.example.json):

```json
{
  "tenants": [
    {
      "id": "acme",
      "name": "Acme Trading",
      "hosts": ["nodstep.acme.example"],
      "settings": {
        "DATABASE_URL": "postgres://nodstep:change-me@postgres:5432/nodstep_acme",
        "APP_URL": "https://acme.nodstep.example.com",
        "MAIL_FROM": "Acme AI <ai@acme.example>",
        "COMPANY_EMAIL_DOMAINS": "acme.example"
      }
    }
  ]
}
```

| Field | Meaning |
| --- | --- |
| `id` | Lower-case letters, digits and hyphens, starting with a letter (up to 40 characters). Used in logs and by scripts (`TENANT=<id>`). |
| `name` | Display name. |
| `hosts` | Optional extra host names besides the host of `APP_URL`. |
| `settings` | Any variable from the [configuration reference](#configuration-reference) except process-wide ones. `DATABASE_URL` and `APP_URL` are required. |

Rules for settings:

- **Process-wide** variables cannot be set per company: `NODE_ENV`, `PORT`,
  `HOST`, `WEB_DIST`, `IMAP_POLL_SECONDS`, `TENANTS_FILE`, `DATA_DIR`,
  `MAIL_CATCHER_SMTP`, `MAIL_CATCHER_URL`.
- **Company identity** variables are never taken from the shared environment;
  a company that does not set them has none: `DATABASE_URL`, `APP_URL`,
  `MAIL_FROM`, the `IMAP_*` connection, `COMPANY_EMAIL_DOMAINS`,
  `COMPANY_EMAIL_ADDRESSES`, `OUTSIDE_EMAIL`, `FILE_MAX_MB`,
  `JOB_FILES_MAX_MB`, `JOB_FILES_KEEP_DAYS`,
  `TRUSTED_AUTHSERV_ID`, `SENDER_CHECK`, `SETUP_CODE` and the `SLACK_*`
  variables.
- Everything else, such as an AI key, `CONNECTOR_SECRET_KEY` or
  `INSIDE_HOSTS`, comes from the shared environment unless the company sets
  its own.
- A company's connectors and AI server address cannot reach addresses inside
  the server's network unless the host is listed in `INSIDE_HOSTS`. See
  [Address restrictions](#address-restrictions).
- No two companies may share an id, a host name or a database (same host, port
  and database name). An invalid file stops the start-up with a list of every
  problem.

Isolation:

- The host a request arrives on selects the company. A request to an `/api`
  address that matches no company answers `404`.
- No table is shared, so no query can reach another company's data.
- The worker serves each company in turn; one company's busy job queue or
  broken mail server does not hold up the others.
- Each company completes its own setup in the browser and has its own setup
  code, written to the log with the company id. A company's web address is
  fixed by the tenants file. There is no web screen for adding a company.

---

## Security model

### Approvals and the action gate

The gate in `apps/api/src/actions/gate.ts` is the only path from a workflow to
any action. For every call it checks, in order:

1. The action is the one listed at this step of this workflow version.
2. An imported action has been classified by an administrator.
3. The parameters, with empty optional fields removed and file contents
   inserted, match the action's schema. Files that came with the request are
   inserted only where the workflow says so as written and the connector
   allows it, after the same type check as files from other systems.
4. The requester's groups allow the action and its class.
5. Every hard `check` rule in scope passes.
6. A write has an approval before it in the definition, and one of those
   approvals was actually approved in this job, unless an `auto_execute` rule
   for this action and workflow applies.
7. The action's own check passes (for example, the email actions' address
   checks).

Effects that must not happen twice are recorded before and after they run. A
repeated step returns the recorded result; a call interrupted mid-way is not
retried automatically, and a connected system that failed or timed out is not
called again until a person checks and retries. Refusals and executed writes
are written to the audit log.

An approver is shown not only what the workflow chose to show but each write
step the approval leads to and the values it will send, so a value chosen by
an AI step cannot reach a write unseen. Requesters cannot decide their own
group or manager approvals unless the step permits it.

### Data given to the AI

All outside content is passed inside `<data>` tags and declared to be data.
AI steps have no tools: they cannot call actions or change anything. Mail in
shared mailboxes, event payloads and connector descriptions are never treated
as instructions, and AI-assisted classification never marks an action as read
against the connected system's own hint.

### Outside email controls

Email outside the company is off by default and enforced at the single point
every email passes. When enabled, it is possible only through the write action
`send_email`, after an approval, and connector files leave the company only
where the connector allows it.

### Encryption of stored credentials

The AI provider keys, mailbox passwords, SMTP password, the secrets of chat
channels (such as Slack's token and signing secret), connector credentials and OAuth tokens, and shared mailbox
passwords are encrypted with AES-256-GCM. The key is derived from
`CONNECTOR_SECRET_KEY` or from `secret.key` in the data folder (created with
mode `0600` in a folder with mode `0700`), kept outside the database.
Secrets are never returned by the API; only whether one is stored. If the key
is missing or changed, saved sections that hold secrets cannot be read, and the
server falls back to the environment for them.

### Sessions and cookies

| Property | Value |
| --- | --- |
| Cookie | `HttpOnly`, `SameSite=Lax`, path `/`, lifetime `SESSION_DAYS`. |
| Name over https | `__Host-nodstep_session` with `Secure`, so it is accepted only from this exact host over https. Used when the request is https or `APP_URL` starts with `https://`. |
| Name over http | `nodstep_session` (development and local trials). |
| Server side | Sessions are stored in the database and end when the account is disabled or expires. |

### Same-origin check

Every request under `/api` that changes something (any method other than
`GET`, `HEAD` and `OPTIONS`) must come from Nodstep's own pages: its `Origin`
header must be the host the request came to or the host of `APP_URL`, or,
without `Origin`, `Sec-Fetch-Site` must be `same-origin` or `none` or absent.
Otherwise it is refused with `403`. Calls from other systems that prove
themselves with a token or signature are exempt: `POST /api/events/:id`,
`/api/channels/<id>/hooks/<name>`, where each chat channel checks the chat
app's signature, and the older Slack addresses `/api/slack/events` and
`/api/slack/interactions`.

### Security headers

| Header | Value |
| --- | --- |
| `Content-Security-Policy` | `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'` |
| `X-Frame-Options` | `DENY` |
| `X-Content-Type-Options` | `nosniff` |
| `Referrer-Policy` | `same-origin` |
| `Strict-Transport-Security` | `max-age=31536000`, on https requests (requires `TRUST_PROXY` behind a proxy). |

### Passwords and sign-in limits

- Passwords are at least 10 characters and stored only as scrypt hashes
  (N=32768, r=8, p=1) with a random salt per password. Comparison is
  constant-time, and an unknown address takes as long as a wrong password.
- At most 10 wrong passwords per account from one client address, and 100 per
  account from all addresses together, in 15 minutes. Beyond that, sign-in is
  refused for that account until the window passes. The higher overall limit
  prevents a stranger from locking someone out from one address.
- Per-address request limits also apply to sign-in (10 a minute), password
  reset requests (5 a minute) and setup (10 a minute).
- Password-reset links and invitation links work once. A reset request never
  reveals whether the address has an account.
- Accounts can be given an expiry date; the worker disables expired accounts
  within a minute and ends their sessions.
- A person changes their own email address with their current password (if
  they have one) and a link sent to the new address, which works once and for
  24 hours; the address changes only when it is opened. A system admin can
  change it directly under **Admin → Users**, for someone who cannot confirm
  it, such as with single sign-on. Either way, the change is refused while
  another user has the address or an active or draft workflow step names the
  old one; unused sign-in and password links stop working; the old address is
  told; and `user.email_changed` is recorded in the audit log. When an admin
  makes the change, the account may now belong to someone else, so whoever
  held it keeps no way in: their sessions end, and the password, the chat
  link and their own connector sign-ins and keys are removed. The new address
  is told too, and chooses a password with **Forgot your password?**.

### File serving

Files are served only to people who may see the job, always with
`Content-Disposition: attachment`, `X-Content-Type-Options: nosniff` and
`Content-Security-Policy: sandbox`, so a file cannot run as part of Nodstep's
pages.

### Deployment hardening checklist

- [ ] Serve Nodstep only over `https` behind a reverse proxy, and publish the
      application port only to the proxy.
- [ ] Set `TRUST_PROXY` to the exact hop count or proxy addresses; never trust
      every address.
- [ ] Save the public address under **Admin → Settings → Address and time
      zone**.
- [ ] Give `POSTGRES_PASSWORD` a long random value before first start, and
      keep the database off public networks.
- [ ] Complete setup promptly; never use `SETUP_CODE=off` on a reachable
      server.
- [ ] Back up the database and the `nodstep-data` volume (or
      `CONNECTOR_SECRET_KEY`), and store key backups apart from database
      backups.
- [ ] Remove or leave unpublished the mail catcher once real email is
      configured.
- [ ] Configure company domains or addresses and sender verification before
      connecting the AI mailbox; check **Received email** for quarantined
      mail.
- [ ] Leave `OUTSIDE_EMAIL` off unless a workflow needs it, and leave
      **Files from this system may go to other systems and to people outside
      the company** off for sensitive systems.
- [ ] Leave **Files that came with a request may be sent to this system**
      off for any system that should not receive what people send in.
- [ ] Give connectors the narrowest credentials their actions need, and
      classify every action deliberately.
- [ ] Review group permissions, especially `actions.write` and
      `workflows.approve`, and who is a system admin: system admins also
      write workflows, put them into use and approve rules.
- [ ] Run the application with a database role that does not own the
      `audit_log` table and has only `INSERT` and `SELECT` on it. The
      append-only triggers can be disabled by the table's owner; a role that
      does not own the table cannot disable them.
- [ ] Restrict write access to the database to the application. Stored
      credentials are encrypted, but the ciphertext is not bound to its
      record, so someone able to write to the database could move an
      encrypted value from one record to another.
- [ ] Keep the host, Docker and PostgreSQL up to date, and upgrade Nodstep
      regularly.

---

## Development

### Prerequisites

| Tool | Version |
| --- | --- |
| Node.js | 22.19 or later |
| pnpm | The version in `packageManager` in `package.json` (enable with `corepack enable`) |
| PostgreSQL | 16 is used in CI; a local server for development and tests |

### Setting up

```bash
pnpm install
createdb nodstep_dev      # the default DATABASE_URL
createdb nodstep_test     # for pnpm test
```

Create a `.env` at the repository root for development settings, for example:

```bash
DATABASE_URL=postgres://localhost:5432/nodstep_dev
ANTHROPIC_API_KEY=...
```

Without `SMTP_URL`, outgoing email is printed to the API or worker log. The
encryption key and setup code are kept in `data/` at the repository root.

### Running in development

| Process | Command | Address |
| --- | --- | --- |
| API server and web UI together | `pnpm dev` | API on <http://localhost:3000>, web UI on <http://localhost:5173> |
| Worker | `pnpm --filter @nodstep/api dev:worker` | — |

Run the worker in a second terminal; without it, no job runs. The Vite server
forwards `/api` to the API (set `API_URL` if the API is elsewhere). `APP_URL`
defaults to `http://localhost:5173`, so links in emails open the Vite server.
Both API processes reload on change.

### Tests, typecheck and build

| Task | Command |
| --- | --- |
| Tests | `pnpm test` |
| Typecheck | `pnpm typecheck` |
| Build | `pnpm build` |

Tests are integration tests with Vitest in `apps/api/test`. They need a
PostgreSQL database, given by `TEST_DATABASE_URL` (default
`postgres://localhost:5432/nodstep_test`), and run one file at a time. They use
the mock model provider, a scratch data folder and fixed test settings, so no
API key or mail server is needed. CI runs install, typecheck, tests and build
against PostgreSQL 16 on every push to `main` and every pull request.

### Database migrations

The schema is defined in `apps/api/src/db/schema.ts` with Drizzle ORM.

| Task | Command |
| --- | --- |
| Generate a migration after changing the schema | `pnpm db:generate` (writes SQL to `apps/api/drizzle`) |
| Apply migrations | `pnpm db:migrate` (every company's database when several are hosted; `TENANT=<id>` for one) |

The API server applies pending migrations every time it starts, and
`workflow:load` applies them before it runs. Commit generated
migrations with the schema change.

### Useful scripts

| Script | Purpose | In Docker |
| --- | --- | --- |
| `pnpm workflow:load <file.json>` | Loads and activates workflow files. | `docker compose exec app node dist/scripts/load-workflow.js <file>` |
| `pnpm reset-password <email>` | Prints a single-use password link for an active user, for when no email can arrive. Recorded in the audit log. | `docker compose exec app node dist/scripts/reset-password.js <email>` |
| `pnpm settings:reset <section> [...]` | Forgets settings saved in the web UI so the environment applies again. Sections: `general`, `model`, `email`, `files`, `creator`, `updates`, `notifications`, and `channel.<id>` for a chat channel (`slack` for `channel.slack`). | `docker compose exec app node dist/scripts/reset-settings.js <section>` |
| `pnpm test:model` | Sends one structured request to the configured provider and reports the result. | `docker compose exec app node dist/scripts/test-model.js` |
| `pnpm db:migrate` | Applies migrations. | `docker compose exec app node dist/scripts/migrate.js` |

With several companies hosted, every script except `db:migrate` needs
`TENANT=<id>`.

### Project conventions

- TypeScript throughout, in a pnpm workspace: `apps/api`, `apps/web` and
  `packages/shared`.
- PostgreSQL is the only data store, including files; there is no separate
  queue or cache.
- AI providers are called through their own SDKs, behind one model adapter
  interface in `apps/api/src/model`.
- Formats shared by the API and the UI are Zod schemas in `packages/shared`.
  The workflow format and its validator live there, and the engine, the
  validator and the UI all use them.
- Anything that must never fail is enforced in code (the gate, the validator,
  the outbound email check), not in prompts.
- Settings that administrators change belong in the web UI, with environment
  variables as starting values.
- Messages shown to people are written in plain language and say what to do
  next.
- Contributions are accepted under the Developer Certificate of Origin: sign
  off each commit with `git commit -s`.
