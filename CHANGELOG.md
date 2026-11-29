# Changelog

All notable changes to Nodstep are recorded in this file. The project follows
[Semantic Versioning](https://semver.org/); while the version is below 1.0, a
minor release may include changes that need action when upgrading, and these
are called out here.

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
