<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/nodstep-logo-dark.svg">
    <img src="docs/brand/nodstep-logo.svg" alt="Nodstep" width="276" height="64">
  </picture>
</h1>

**Your processes. Your approval rules. AI does the work.**

Nodstep is an open-source platform for bringing AI into the everyday work of
a company. A team describes how a process should run; Nodstep turns the
description into a workflow; AI carries out the steps, and people approve
whatever the company's rules say they must. Every step is visible and recorded.

[Website](https://nodstep.com) ·
[Watch the video](https://www.youtube.com/watch?v=01jDar4SzdQ) ·
[Get started](#get-started) ·
[Technical guide](docs/technical-guide.md)

**Open source · Self-hosted · Apache 2.0**

<a href="https://github.com/user-attachments/assets/f8e4748f-c7c0-4ea9-a90e-d73a5bd51896">
  <img src="docs/images/nodstep-demo.gif" alt="An employee asks for something in plain words in the Nodstep inbox, and the AI starts the workflow that fits." width="1024">
</a>

▶ [Watch the full video with sound](https://github.com/user-attachments/assets/f8e4748f-c7c0-4ea9-a90e-d73a5bd51896)

> **Early release.** Nodstep is under active development. Begin with sample
> data and test workflows before connecting live business systems.

## Why Nodstep

Most companies meet AI through personal chat assistants. Results then depend on
each person's skill, the company learns nothing it can keep, and nobody can see
what the AI did or why.

Nodstep brings AI to the level of the organisation:

- **The process is shared.** A workflow sets out the steps, the decisions and
  who is responsible for each. Everyone follows the same process.
- **People stay in charge.** Anything that changes data or sends a message to
  someone waits for a person's approval, unless a business rule allows it to
  run on its own.
- **Every step can be inspected.** Each job keeps a timeline of what the AI
  read, what it produced, which rules applied and who decided what.
- **Knowledge stays with the company.** Workflows, approved rules and job
  records remain when people change roles.

## How it works

![A purchase request moves from an employee's email to AI extraction and spending rules, then automatic approval, a manager decision, or a blocked approval, with a shared record of the outcome.](docs/images/request-to-outcome.svg)

An employee writes: *"Could I get approval for a new office chair? The quotation
is attached."* Nodstep then:

1. Reads the request and takes the details from the attachment.
2. Checks them against the company's purchasing rules.
3. Approves within the automatic limit, asks a manager above it, and refuses
   above the company maximum.
4. Tells the employee the outcome.
5. Records every step in the job's timeline.

Requests can come from the web inbox, by email or in a chat app (Slack is
built in, and others can be added). Workflows can also start on a schedule,
when another system reports an event, or when mail arrives in a shared
mailbox.

## What you can do with it

| | |
| --- | --- |
| **Describe a process in plain language** | AI drafts the workflow. It stays a draft until a system admin reviews, tests and approves it. |
| **Set approval rules** | Decide which requests proceed automatically and which go to a person, a group or the requester's manager. |
| **Give each team the right access** | Groups decide who may start each workflow and who may approve its steps. Only system admins change workflows and put them into use. |
| **Connect existing systems** | Add actions from MCP servers and REST APIs, such as looking up an order or updating a spreadsheet. Each action is classified as reading or changing data. |
| **Change a process safely** | Every change is a new version, tested before it replaces the one in use. |
| **Review what happened** | Job timelines, received email and an append-only audit log show who did what. |

![A system admin adds a connector on the Connectors page, linking Nodstep to a system the company already uses, such as its ERP.](docs/images/nodstep-connectors.gif)

## Rules

Rules say how the company works. System admins manage them on the **Rules**
page. A rule can apply to the whole company, one workflow, one step or, for
limits and checks, one action wherever it is used.
There are four kinds:

- **Guidance** in plain language, such as *"Reply to customers in the language
  they wrote in"*. The AI is given it at every step in scope.
- **Limits and values**, such as an automatic approval limit of 1,000.
  Workflows read them instead of repeating the number in each one.
- **Checks**, which code runs before an action, such as *"No payment above
  5,000"*. A failed check stops the action, whatever the AI decided.
- **Permission to run without approval**, which lets one action that changes
  data run on its own in one workflow.

Rules also grow from everyday work. When the AI is unsure and asks a person,
it drafts a general rule from the answer; the rule takes effect only once a
system admin approves it. Every change makes a new version, and each job
records which rules it applied.

See [Rules in the technical guide](docs/technical-guide.md#rules) for the
details.

## Typical processes

Nodstep suits recurring work with a clear request, clear rules and a clear
outcome, such as:

- purchase requests checked against spending limits;
- expense claims read from receipts and sent for review;
- leave requests that end with a calendar invitation;
- customer orders read from spreadsheets or documents;
- replies to customers or suppliers drafted for a person to review;
- payment reminders prepared for approval before they are sent.

## Get started

You need Git and Docker with Docker Compose. AI features need an API key from
Anthropic, OpenAI or Google Gemini, or an AI server that speaks OpenAI's API, such
as Ollama on your own computers; a provider bills model usage separately.

```bash
git clone https://github.com/nodstep/nodstep.git
cd nodstep
echo "POSTGRES_PASSWORD=$(openssl rand -hex 24)" > .env
docker compose up --build
```

The third line gives the database a random password, kept in `.env`. Without
`openssl`, put any long string of letters and digits there instead.

Once Nodstep is running, the terminal shows:

```text
Open http://localhost:3000 and enter this setup code:

    XXXX-XXXX-XXXX-XXXX
```

If it has scrolled out of sight, run `docker compose logs app` in the same
folder and look for "setup code".

The setup wizard creates the first administrator and connects the AI model.
Email can be connected later. To create a first workflow, open **Workflows**,
choose **New workflow**, describe a process in your own words, review the
draft, and use **Test run** with a fictional request.

Running Nodstep on a server, connecting email and a chat app, and every setting are
described in the [technical guide](docs/technical-guide.md).

## Your data and AI providers

Nodstep runs on your own infrastructure, and its database stays there. AI
steps send the information they need to the model provider chosen under
**Admin → Settings → AI model** (Anthropic, OpenAI, Google Gemini, or an
OpenAI-compatible server such as Ollama or OpenRouter), where it is processed
under that provider's terms. Choose processes and data accordingly.

## Who it is for

- **Operations teams** with repeatable processes and clear approval
  responsibilities.
- **IT teams** introducing AI alongside existing business systems.
- **Consultants and implementers** building processes for clients.
- **Developers** who want a self-hosted platform they can inspect and extend.

A good first project is one recurring task with a clear input, a clear outcome
and rules someone in the organisation can explain.

## Documentation

- [Technical guide](docs/technical-guide.md): architecture, installation,
  configuration, email, chat channels, connectors, the workflow format and
  the security model.
- [Writing a chat channel](docs/writing-a-chat-channel.md): adding a chat
  app other than Slack.
- [Security policy](SECURITY.md): how to report a vulnerability.
- [Contributing](CONTRIBUTING.md): how to propose changes.
- [Changelog](CHANGELOG.md)

## Contributing

Bug reports, documentation improvements, use cases and integrations are
welcome. Describe a process you would like to run with Nodstep by
[opening an issue](https://github.com/nodstep/nodstep/issues/new/choose); please
use fictional or anonymised examples. See [CONTRIBUTING.md](CONTRIBUTING.md)
before opening a pull request. Everyone taking part is expected to follow the
[code of conduct](CODE_OF_CONDUCT.md).

## Licence

Nodstep is released under the [Apache License 2.0](LICENSE). The licence does
not grant rights to the Nodstep name or logo; see [NOTICE](NOTICE).
