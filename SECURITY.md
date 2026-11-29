# Security policy

Nodstep runs business processes that read company documents, send email and
call other systems, so its security matters to everyone who installs it.
Reports of vulnerabilities are welcome and are handled with priority.

## Supported versions

Nodstep is in its early releases. Security fixes are made in the latest
release only. Keep installations up to date.

| Version | Supported |
| --- | --- |
| Latest release | Yes |
| Earlier releases | No |

## Reporting a vulnerability

**Do not open a public issue for a security problem.**

Report it privately through GitHub: open the repository's **Security** tab and
choose **Report a vulnerability**. Alternatively, email
**support@nodstep.com**.

Please include:

- a description of the problem and its possible impact;
- the steps to reproduce it, or a proof of concept;
- the version or commit, and the relevant configuration (for example, how
  email sender verification is set up);
- whether the problem is already known to others.

Use test data only. Do not access, change or delete data that is not your own,
and do not test against installations you do not operate.

## What happens next

- The report is acknowledged within five working days.
- It is assessed and, where confirmed, fixed in a new release. The reporter is
  kept informed of progress.
- The fix is published with a security advisory. Reporters are credited unless
  they ask not to be.

Please allow time for a fix to be released before disclosing the problem
publicly.

## Scope

In scope: the code in this repository, including the API, the worker, the web
interface, the email and Slack gateways, connectors and the default Docker
Compose configuration.

Out of scope: vulnerabilities in third-party services (AI providers, mail
servers, Slack, connected MCP servers), problems that require an administrator
to configure an installation insecurely, and findings from automated scanners
without a demonstrated impact.

## Hardening an installation

The [technical guide](docs/technical-guide.md#security-model) describes the
security model and gives a checklist for production installations, including
https behind a reverse proxy, proxy trust, database credentials, backups of the
encryption key, and email sender verification.
