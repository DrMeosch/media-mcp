# Security

What arr-mcp does about the risks specific to running an MCP server, what it
deliberately does not do, and where the boundary sits.

The structure follows the [OWASP MCP Top 10](https://owasp.org/www-project-mcp-top-10/)
(v0.1, beta). Each risk gets the same three answers: what it is, what this
server does about it, and what it still does not solve.

To report something, see [SECURITY.md](../SECURITY.md).

## The threat model first

arr-mcp is a **single-operator LAN appliance**. One person configures it, one
set of MCP tokens reaches it, one set of permissions applies. It is not multi-tenant,
it does not federate, and it is
[not designed to be exposed to the internet](../README.md#security).

Within that, two questions are separate and both matter:

| Question | Answered by |
| --- | --- |
| Who may reach this server at all? | MCP tokens or OAuth access tokens, config UI password, `allowed_hosts` |
| What may a caller do once it is in? | Permission tiers, the confirm handshake, the audit trail |

Most published MCP security work stops at the first question.
["Exposed by Design"](https://arxiv.org/abs/2608.00150) (July 2026) audited 640
production servers and found 91.8% without OAuth and 687 instances with
unrestricted shell tool access. arr-mcp answers the first row with a mandatory
token (its own MCP tokens, or OAuth 2.1 access tokens from an identity provider
you already run) and spends most of its design effort on the second: an
authenticated caller is not automatically a trustworthy one, because the caller
is a language model acting on text it read somewhere else.

## MCP01 Token Mismanagement and Secret Exposure

**The risk.** Credentials in logs, in model context, in debug traces, in the
transcript. This server holds every service credential you configure plus the hashes of its own
MCP tokens, so it is a concentrated target.

**What arr-mcp does.**

- Credentials live in `config.yaml` in the mounted config volume. No tool
  returns one, and no tool takes one as an argument.
- Upstream errors carry the **origin and path only**, never the full URL
  (`src/core/http.ts`). SABnzbd authenticates by query parameter, so a logged
  full URL would be a logged API key.
- `get_stack_health`, the management API and the config page all show service
  URLs with any `user:pass@` userinfo stripped (`withoutCredentials` in
  `src/tools/stackHealth.ts`).
- Audit arguments pass through a key-name redactor before they are written, even
  though no write tool accepts a credential today (`src/core/audit.ts`).
- The config UI password is stored as a scrypt hash and nothing else. MCP tokens
  created in the UI are 32 random bytes; one written into `config.yaml` by hand
  must be at least 32 characters. Either is stored only as a SHA-256 hash, and revoking or creating one from the UI takes effect on the very next request.
- The maintenance scripts redact configured hostnames from their output, with a
  test that says so (`test/scriptsRedact.test.ts`).

**What it does not solve.** `config.yaml` is plaintext on disk. There is no
secret manager integration and no encryption at rest, so filesystem permissions
on the config volume are the real boundary. And
[`allow_token_in_url`](configuration.md#allow_token_in_url) puts an MCP
token in the address when you turn it on, which a reverse proxy access log will
record. It is off by default.

## The repair page renders the config file verbatim

The config UI otherwise follows one rule: a secret is never rendered back. API
keys and passwords come back as empty fields with an `unchanged` placeholder. The
[event log's secret](#the-library-event-log) is the one other exception, shown
masked.

The repair page, served when `config.yaml` does not load, breaks that rule. It
shows the file as text, credentials included, because there is no parsed config
to build a form from, and a file with a syntax error cannot be reliably
redacted.

The file's contents go no further than that editor, which is behind the same
session as the rest of the UI, sends `cache-control: no-store`, and is only
reachable while the configuration is invalid. An instance nobody has claimed
cannot be claimed here while the file holds a credential (a service, an MCP
token, a management key or the event log's secret), because the claim lands on
that editor. When the sign-in fields in `auth` cannot be read, no editor is
served at all; see
[When config.yaml will not load](configuration.md#when-configyaml-will-not-load).

The *error text* is a separate question, because it is not behind the session:
it is the body of `/healthz`, the body of the 503 from `/mcp`, and the whole of
the read-only page. So it carries a position (`at line 3, column 12`) and never
the line itself, since a YAML syntax error is usually an API key holding a `:`
or starting with a `*`. The parser's own message is stripped of the source it
quotes (`src/config/load.ts`); `/healthz` is read by the Docker healthcheck, so
an unstripped one would sit in the health log for `docker inspect` to print.

A schema error can quote the file too: an unknown key is named in it, and a
mis-indented value can end up in key position. All three drop every quoted
literal, so that reads `Unrecognized key: "…"`, with the path after it. The
startup log keeps the key, so it can hold a secret written that way.

## The library event log

Off by default. While it's off, `/webhooks/*` answers 404 to everyone. While
it's on, Radarr, Sonarr and Lidarr post events to it and Jellyfin and Plex can
post plays, so it takes requests with neither a session nor an MCP token.

**How a request is authenticated.** HTTP Basic, because that's what an *arr can
send on a webhook. Plex can send only a URL, so for Plex the username and
password go in it, and Plex sends them as that header; Plex keeps that URL,
password included, with the account's webhooks. Any username works and the
password is compared in constant time against `webhooks.secret`. An
unauthenticated caller gets a 401 before the instance is looked up, so it can't
find out which instances exist. The Host allowlist applies, and a body has a
256 KiB limit.

**Only failures are throttled.** After repeated wrong secrets those attempts get a
429, but the right secret always passes, so wrong ones cannot cost you real
events.

**The secret is the exception to two rules.** It's stored in plain text like a
service `api_key` rather than hashed like an MCP token, and the config page
renders it back, masked with CSS and with a button to show it, to a signed-in
user, because it has to be pasted into each service. The management API doesn't
return it. All it can do is add rows to the event log, add or update rows in the
play store, and make arr-mcp read Plex's server id.

**What's stored.** Only named fields: the event, title, internal and external
ids, download id, quality, indexer and delete reason. Paths, URLs, release names
and the instance name are never read, so a credential in one of them doesn't
reach `events.db`. Titles, indexer names and reasons are fenced as upstream
text. The payload doesn't say who deleted something, and so neither does the
log. Events are pruned by age and by row count. A play from Jellyfin or Plex
keeps the item, its titles and numbering, its year and ids, when it was played
and the user's name; nothing about the device or where it played from is read.

## MCP02 Privilege Escalation via Scope Creep

**The risk.** Permissions granted once, broadly, and never narrowed. The agent
ends up able to do more than anyone consciously decided.

**What arr-mcp does.**

- Two ordered tiers, `safe_write` and `destructive`, both defaulting to false,
  on **every service**, including the ones added by hand-editing YAML. See
  [Writes](writes.md#permissions).
- Permissions are **per instance**. `radarr/hd` can be writable while
  `radarr/4k` is not.
- The gate reads configuration and nothing else (`src/core/permissions.ts`), so
  an adapter cannot widen its own permissions.
- The service whose permissions apply is resolved **from the tool arguments,
  before anything else runs** (`src/tools/write.ts`), so the service checked is
  the one the audit row names and the confirm token binds to.
- Jellyfin, Emby and Seerr issue admin-scoped keys, so one key plus a user
  parameter can read anybody's history. `allow_other_users` defaults to false,
  and the gate runs before any network call (`src/core/identity.ts`).

**What it does not solve.** The tiers are coarse on purpose. There is no
per-tool grant, so enabling `destructive` on Radarr enables every destructive
Radarr tool, not just the one you had in mind. If that matters to you, the
finest control available is a second instance entry with its own permissions
block.

## MCP03 Tool Poisoning

**The risk.** Content the server returns is treated by the model as instruction
rather than as data. Prowlarr returns release names from public indexers, so
attacker-controllable strings flow straight into model context.

**What arr-mcp does.** Every piece of free text a service returns is fenced
(`src/core/fence.ts`) before it reaches the model:

- Wrapped in a labelled boundary that names its source.
- The value's own angle brackets are escaped first, so a release name cannot
  close the fence and continue outside it.
- C0 and C1 control characters, zero-width characters, and the bidirectional
  override and isolate ranges are stripped. U+202E, for one, lets a release
  name display as something different from its bytes in an audit log.
- Truncated at 2000 characters, so a single hostile overview cannot crowd out
  everything else in the answer.
- Escaped rather than censored: the words survive verbatim.

Tool definitions themselves are static and registered in-process. Nothing
fetches a tool description from a remote source, so there is no rug-pull surface
where a tool's description changes after you approved it.

**What it does not solve.** Fencing does not make prompt injection impossible.
It makes injected text *visibly* data and removes the characters that let a
string render as something other than what it is. A model that decides to obey
fenced text anyway is not something this server can prevent, which is why the
write path has a second line of defence. See MCP06.

## MCP04 Software Supply Chain and Dependency Tampering

**The risk.** A compromised dependency or a tampered image changes what the
server does without any change to its source.

**What arr-mcp does.**

- Nine runtime dependencies, each added deliberately.
- Dependabot proposes security updates for the npm packages when an advisory
  appears, and updates for the CI actions and the base image on a schedule.
- The image is published only from `main`, after the tests passed on the exact
  build, under a tag that is never reused. Deployments pin its digest.
- `npm ci` from a committed lockfile, everywhere, including inside the image
  build.
- `test/dockerGlibc.test.ts` compares the glibc symbols the shipped
  `better-sqlite3` prebuilds actually import against the Debian suite the
  Dockerfile names, so a prebuild that outgrows the base image fails CI.

**What it does not solve.** There is no dependency pinning by hash beyond the
lockfile, no reproducible-build guarantee, and the image carries no signed
provenance or SBOM. Its digest fixes what runs, not how it was built.

## MCP09 Shadow MCP Servers

**The risk.** Unapproved servers running outside anyone's governance. This is
mostly an organisational problem rather than a property of a server.

What is relevant here: arr-mcp is deliberately **one server for the whole stack**
rather than one per service, so there is less to lose track of. `/healthz`
reports the server's name (`arr-mcp`, kept from the original) and version
without authentication, so you can identify what is actually running on a port.

## MCP10 Context Injection and Over-Sharing

**The risk.** Data from one task, user or session leaking into another, or a
single answer dumping far more than was asked for.

**What arr-mcp does.**

- A fresh MCP server instance is built per request, and configuration is read
  from the runtime per request rather than captured at startup. There is no
  per-caller session state to leak between calls; what does outlive a request is
  impersonal: the response caches, the spent-token set and the audit database.
- The identity gate (see MCP02) covers the user-scoped case, and a refused
  request cannot be influenced by what the service would say.
- Reads are windowed: `limit` defaults to 50 with a hard maximum of 500, paired
  with `offset`.
- Tools return shaped fields chosen per tool rather than raw service payloads,
  which keeps disk paths and internal ids out of answers that had no use for
  them.

**What it does not solve.** Everything the configured token can reach, the model
can read. There is no per-caller data scoping, because there is only one caller.
If you do not want a model to see a library, do not configure that instance.

## What this page does not cover

- **Multi-tenancy.** One `config.yaml`, one permission set. An OAuth token can
  narrow what a caller reaches, but never grant a second set of permissions
  beside it. If different people need different service access, run several
  instances.
- **Internet exposure.** Not designed for, rather than hardened for.
- **The services themselves.** If your Radarr is reachable without an API key,
  nothing here helps.
- **Your client.** arr-mcp cannot tell whether a call originated with a person or
  with an agent acting on a poisoned web page. The permission tiers, the confirm
  handshake and the audit trail assume it never can.

## Sources

- [OWASP MCP Top 10](https://owasp.org/www-project-mcp-top-10/), v0.1 beta
- ["Exposed by Design", arXiv 2608.00150](https://arxiv.org/abs/2608.00150), July 2026
- [The Model Context Protocol reaches a security inflection point](https://forkast.news/the-model-context-protocol-reaches-a-security-inflection-point/), Forkast, August 2026
