# Contributing

This repository is an independent copy of [arr-mcp](https://github.com/bardesss/arr-mcp). It takes over the original's
new versions, so keep changes of its own few and small: every line that differs can conflict with the next version.
Features and new services are best built in the original. Issues and pull requests about this copy go
[here](https://github.com/DrMeosch/media-mcp/issues).

## You do not need a media stack

Every test runs against injected `fetch` mocks and recorded fixtures. CI never
touches a live service, and neither do you for normal development:

```bash
npm install
npm test
```

Maintainers with a real stack refresh the recorded fixtures with
`npm run capture`; see below. `npm run integration` goes the other way: it
*exercises* a live stack, calling every tool and reporting pass or fail per
tool, without recording anything.

## Taking over a new version of the original

A weekly check keeps an issue open while the original has a newer release.

```bash
git remote add original https://github.com/bardesss/arr-mcp.git   # once
git fetch --no-tags original tag v<version>
git merge v<version>
```

- Merge the pull request with a **merge commit**. A squash or rebase cuts the link to the original's history, and every
  later version would conflict everywhere.
- Do not push the original's tags.
- Never write its issues or pull requests as links or as `owner/repo#number` in a commit, issue or pull request, and do
  not copy its release notes: GitHub shows such a mention on the original's pages.
- Keep this copy's README, packaging and workflows; delete files of theirs that this copy left out if the merge brings
  them back. Check new text in the web page for the old name in headers, titles and links.
- List new npm packages in [THIRD-PARTY.md](THIRD-PARTY.md); a test fails otherwise.

## The three gates

CI runs exactly what you can run locally. Please make all three pass before
opening a PR:

```bash
npm run lint       # eslint
npm run typecheck  # tsc --noEmit
npm test           # vitest
```

It also builds the image and tests it, which you can do too:

```bash
docker build --build-arg ARR_MCP_VERSION=local -t media-mcp:local .
test/image/image-test.sh media-mcp:local local
```

## If you are working with a coding agent

Welcome, and held to the same bar. arr-mcp is itself built with one. There is
no separate review track and nothing to disclose beyond being straight about
what was actually verified.

This file is written to be read by an agent, and everything in it applies. Four
rules matter more than the rest, because breaking them produces a pull request
that *looks* finished:

- **Never write a fixture by hand.** A plausible fixture is worse than none: the
  test passes, the adapter ships, and the shape was never the service's.
  Capture with `npm run capture` against a live instance, or say in the PR that
  the fixture is missing.
- **Run the three gates and paste what they printed.** "Should pass" is not a
  result.
- **Say what a *human* exercised.** An agent cannot run your Lidarr. An adapter
  that has never touched a live service is still worth opening; one described as
  tested when nobody tested it is not, because a reviewer cannot check that
  claim for a service they do not run.
- **A typecheck failure against `src/services/generated/` is the codegen doing
  its job.** Fix the mapper; do not widen it with a cast.

## Writing

Everything a person or a client reads should sound like a person wrote it:
tool output, remedies and errors, tool and parameter descriptions, the config
UI, the docs, commit messages and pull requests. Two rules:

- **No em dashes**, and no en dash or `--` standing in for one. Pick the
  punctuation that says how the two parts relate: a period, comma, colon,
  semicolon or parentheses. `test/writingStyle.test.ts` fails on an em or en
  dash anywhere in `src/`, `test/`, `scripts/`, the docs or the config files.
  `CHANGELOG.md` is exempt because it is the original's record, and
  `test/fixtures/` because it holds what the services really answered.
- **No other AI writing patterns.** Look for a contrast that only adds weight
  ("not just X, but Y"), a one-line closer that repeats the paragraph, an
  opener that announces the point instead of making it, three items where the
  meaning has two, and stock words like *delve*, *crucial*, *seamless* or
  *robust* used figuratively. Leave out sales language and chat leftovers.
  A contrast that tells a model something ("refused, not ignored") is
  information, so keep it.

The test checks only the dashes; reviewers check the rest.

## Dependencies

The npm packages come with the original's versions; Dependabot adds only security updates for them. It proposes updates
of the CI actions weekly and of the pinned base image monthly. Node majors are a change of the original: they touch the
Dockerfile, the workflow and `engines` together. TypeScript is pinned with `~` because `typescript-eslint` declares a
peer range it has to stay inside.

## Commit messages

[Conventional Commits](https://www.conventionalcommits.org/), as in the original. Pull requests are merged with a merge
commit. A change to the port, paths, start command, settings, limits or tool names breaks deployments: say so in the
pull request.

## The tool surface is the public API

Renaming a tool or removing a parameter breaks every user's saved prompts and
agent configuration, and it breaks **silently**: the model stops finding the
tool rather than raising an error. Changes to tool names or parameters therefore
get stricter review than ordinary refactors. A renamed tool keeps its old name
as an alias for at least one full minor, with the deprecation stated in the
tool's own description text and an entry in `DEPRECATIONS`
(`src/tools/deprecations.ts`); only the next major removes it, as 2.0.0 did.
A new write tool needs a `TOOL_SERVICES` entry and a `WRITE_TOOLS` entry, or it
is listed on every stack.

Fewer tools is better, and the bar for adding one is high. Every tool's name,
description and schema is sent on every request a client makes, so each tool is
a standing cost on the context of everyone using the server, and model accuracy
degrades measurably past roughly 40 tools. There are 46 now, so the ceiling is
passed and `test/app.test.ts` fails on a forty-seventh. Descriptions are capped
there too, 1,000 characters each and 30,500 together, so new text needs a
matching trim somewhere else.

New capability extends an existing tool wherever it can: another parameter or
mode on a tool a client already knows costs far less than another entry point.
Two tools that overlap enough to merge, and a tool nothing needs, are worth a
pull request of their own. Where a capability genuinely cannot live on an
existing tool, a new tool is possible, but it has to make its case: the pull
request says why no existing tool can carry it and why it is worth the cost to
every other tool, and it raises the limit in that test as a visible part of the
change. Room under a raised ceiling is not itself a reason.

**Prompt names are public surface too.** A client that has surfaced
`whats_wrong` as a slash command breaks when it is renamed, exactly as a saved
prompt breaks when a tool is. They are frozen at 1.0 on the same terms, and
`test/mcpPrompts.test.ts` asserts that no prompt names a tool that does not
exist, so a rename fails there rather than silently in someone's client.

**A resource must mirror a tool, never originate.** Client support for
resources is uneven and arr-mcp has to work on all of them, so anything only a
resource could answer would be unreachable wherever they are not surfaced. When
a resource needs a fact no tool reports, the fix is to extend the tool: that is
why `get_stack_health` reports per-instance permissions.

## Adding a service adapter

The highest-value contribution, and deliberately self-contained. Ten steps,
each with a worked example already in the tree.

A new adapter is best proposed to the original, whose
[contributing guide](https://github.com/bardesss/arr-mcp/blob/main/CONTRIBUTING.md) says which services qualify; it
arrives here with its next version. The steps, for reading the code:

1. **Add the service id** to `ServiceIdSchema` in `src/config/schema.ts`, its
   row in `SERVICES`, and its entry in `ConfigByService`. Reuse
   `KeyedServiceSchema` unless the service authenticates differently. The row
   says the rest: `multi(...)` for a service that can be configured twice,
   `single(...)` for one that cannot, and `readOnly(...)` for one arr-mcp never
   writes to, which forces its write permissions off, as Cleanuparr, Reclaimerr
   and Dispatcharr do. The config UI and the management API read which fields a
   service has, and which it needs, off that row's schema. `test/config.test.ts`
   is where the config cases go.
2. **Set its minimum version** in `MINIMUM_VERSIONS` in
   `src/services/versions.ts`, with a comment saying what the floor rests on.
   It is a `Record<ServiceId, …>`, so a missing entry is a compile error rather
   than a silent gap; `test/versions.test.ts` covers it.
3. **Pick or write an auth strategy** in `src/core/auth.ts`. The existing shapes
   cover most services; write a new one only if the service does something
   genuinely different, as Transmission's session handshake and qBittorrent's
   cookie login do.
4. **Add its endpoints** to `ENDPOINTS` in `scripts/capture-fixtures.ts` and run
   `npm run capture -- <your-service>` against a live instance. Name the service:
   the bare command rewrites every fixture your config can reach. Review the diff.
5. **Write the adapter** in `src/services/<id>.ts`, implementing `ServiceAdapter`
   plus whichever capability interfaces the service actually supports. A
   capability no existing service has gets its interface and type guard in
   `src/services/types.ts`, and the tools that should use it (usually
   `get_stack_health` and `diagnose_media`'s `chain.ts` and `evidence.ts`) read it
   through that guard.
   `src/services/sonarr.ts` is the simplest example; `src/services/transmission.ts`
   and `src/services/qbittorrent.ts` are the most unusual.
   A media server implements `PlaybackCapable`, `UserLibraryCapable` and
   `UserDirectoryCapable` (together `MediaServerAdapter`). At most two may be
   configured, and with two `primary_media_server` names the one
   `get_library`'s `presence` join reads, because that join needs a single
   counterparty.
6. **Decide whether it can be configured twice**, and say so in the adapter.
   Eleven of the twenty-five services can be. Copying `plex.ts` gets you
   `readonly id: string = '<type>'`, the *single*-instance shape, which fails
   closed if wrong. Making it multi-instance is four moves:

   - accept its entry from `ConfigByService` in `src/config/schema.ts`: that
     entry carries a phantom `__service` tag, so taking the bare config type
     instead silently gives up the check that stops your adapter being handed
     another service's config,
   - set `readonly instance` from `config.name`,
   - derive `readonly id` with `instanceId()` rather than a type literal,
   - **pass `this.id` into `ServiceHttp`, not the type literal.**

   That last one is the trap. `ServiceHttp` puts the id it was given into every
   error it raises, so a hardcoded literal there produces errors blaming
   `qbittorrent` when the failure was `qbittorrent/vpn`. A service that
   authenticates *outside* `ServiceHttp`, as qBittorrent does, needs the same
   care in its own login path.

7. **Declare its contract** in `test/contract.test.ts`: the response fields your
   adapter reads. Omit the `spec` when the service publishes no OpenAPI document.
8. **Register it** in `src/services/registry.ts`, and add cases for what it
   serves to `scripts/integration.ts` so a live run exercises it.
9. **Draw it an icon** in `src/web/icons.ts`: stroke-only, `currentColor`, on
   the same 24×24 grid as the rest, saying what kind of thing the service is
   rather than which one. The UI uses one drawn set rather than per-service
   artwork, so a new icon is drawn to match the others instead of sourced. A
   test fails if a service id has no icon.
10. **Document it** in `docs/configuration.md` (its config block) and
    `docs/tools.md` (what each tool now says about it), and add it to the
    service line and requirements in the README.

An adapter must:

- return a `ConnectionDiagnosis` from `testConnection`, **never a boolean** and
  **never a thrown error**: use `diagnoseConnection`, which every adapter shares
- accept an injectable `fetch` so it is testable without the service
- **not implement a capability it has no fixture for.** Prowlarr is not
  `DiskSpaceCapable` because its diskspace endpoint 404s. A method nothing has
  tested is a method `get_stack_health` will call in production

Transport concerns (timeouts, retries, the circuit breaker, error
classification) belong to `ServiceHttp` and must not be reimplemented in an
adapter. If a service needs behaviour `ServiceHttp` does not have, that is a
change to `ServiceHttp`, so every service gets it.

### If your service returns free text

Release names, overviews, file paths and user notes must be passed through
`fenceText` **in the adapter**, at the point the value enters our types, not in
a tool, where one forgotten field is a silent hole. `test/injection.test.ts`
asserts the fence holds; add a case there if your service can return something
the existing ones do not cover.

**Match on stable identifiers, not on display strings.** Radarr runs three
tasks whose names contain "Refresh", only one of which is the library scan, and
Jellyfin's task names are localised (a Dutch server returns "Mediabibliotheek
scannen").

Nine of the twenty-five services publish no usable OpenAPI spec, and seven more
have hand-written adapters anyway, so the adapter interface is defined by us and
must stay hand-writable. Code generation is an implementation detail inside an
adapter, never the shape of the contract.

A spec-less service's
contract is the fields declared in `test/contract.test.ts`, checked against
committed fixtures. That catches us breaking our own adapter, not the service
changing underneath it; only recapturing fixtures against a live instance does
that.

## Adding a write tool

Write tools are **not** registered like read tools. Use `registerWriteTool`
(`src/tools/write.ts`) and supply only two callbacks:

- `plan(args)`: resolves the arguments into a `WritePlan`: the concrete
  `target` id, a one-sentence `summary`, and an itemised `effects` list. It must
  not mutate anything. Set `noop: true` when there is nothing to do, and the
  harness skips the confirmation rather than asking the user to approve a
  no-op.
- `apply(plan, args)`: performs the write. It is reached only after the
  permission tier passed, a valid single-use confirmation token was presented,
  and an audit row was opened.

The four §10 guarantees (the tier check, `dry_run`, the audit trail, the
confirmation handshake) are properties of the harness, not of your tool. Do not
reimplement any of them, and do not call an adapter's write method from `plan`:
the preview phase must be incapable of mutating.

`src/tools/triggerSearch.ts` is the worked example. Note two things it does that
yours should:

- **`service` is derived from the arguments**, not fixed, for a tool spanning
  more than one service. A fixed id would check Sonarr writes against Radarr's
  `permissions` block.
- **It takes `service` + `id`, never a title.** Fuzzy title resolution is fine
  when a wrong match costs a wrong answer; it is not fine when it costs an
  action against the wrong item.

Pick the tier by what an undo costs. `safe` is anything the service can reverse:
monitor, unmonitor, trigger a search. `destructive` is anything that loses
data: files on disk, a request's history, a blocklist entry. When unsure, it is
`destructive`; the cost of over-classifying is one config flag, and the cost of
under-classifying is someone's library.

## Working on the config UI

Server rendered from `src/web/`, no build step and no framework. `tsc` does not
emit non-TypeScript files, so **assets live in modules, not in a `public/`
directory**: a static file would work in development and be silently missing
from the Docker image.

Three rules, each of which exists because breaking it is quiet rather than
loud:

- **Every interpolation goes through `html`/`esc`.** Release names from public
  indexers reach the log table and the audit view, and they are the most
  attacker-controllable strings in the system (§11). `raw()` is the only escape
  hatch and has to be written on purpose.
- **The live log stream is JSON, and the client builds rows with
  `textContent`.** Not `innerHTML`: that surface carries indexer text on a
  timer, and building nodes makes an XSS impossible. The default-user suggestions work the
  same way: they arrive from `/ui/config/users.json` as JSON and are built with
  `option.value` and `textContent`, and the field works unscripted. So does the
  dashboard: each service row is filled from `/ui/health.json?instance=<id>`
  after the page loads, and every string it shows was built by `healthRowView`
  on the server, so the table the server renders and the one the script fills
  cannot drift apart. A test asserts the script assigns no `innerHTML`.
- **A secret is never rendered back.** API keys, the NZBGet and torrent-client
  passwords and the UI password all render as empty fields meaning *unchanged*. That is also
  why an empty field can never mean "clear this": clearing is expressed by
  switching the service off.

Anything a config change can invalidate belongs in `core/runtime.ts`, behind
the snapshot swap, and is read **per request** rather than captured when the
app is built. Two things
deliberately live outside the snapshot and survive a reload: confirmation
tokens, because a write handshake spans two calls, and sessions, because a
config edit must not log you out of the page you are editing from.

A new config key needs a place in the [management API](docs/api.md) too, or a
reason it stays on the page. `test/apiParity.test.ts` lists every key, service
fields included, and fails on one it has not placed.

## Vendored API specs

`specs/*.json` are upstream OpenAPI documents, refreshed by `npm run specs:fetch`
and regenerated into `src/services/generated/` by `npm run codegen`. Both are
committed, and they move together. They arrive with the original's versions;
the generated files are output, not meant to be read by hand.

Radarr, Sonarr, Whisparr, Lidarr, Prowlarr, Jellyfin, Seerr, Profilarr and Grimmory are generated.
Bazarr, SABnzbd, NZBGet, Transmission, qBittorrent, Deluge, Plex and Cleanuparr
publish no usable spec and are hand-written against recorded fixtures.
Reclaimerr publishes OpenAPI at `/api/v1/openapi.json`, but its adapter reads
seven endpoints and is hand-written too, against fixtures captured from 0.6.5.
Dispatcharr serves OpenAPI only at runtime (`/api/swagger.json`), with nothing
committed to fetch, so its adapter is hand-written against
fixtures captured from 0.33.0 and pins the minor it was written for instead.
Shelfmark publishes no spec, only a written API page, and is hand-written
against fixtures captured from v1.6.1. SuggestArr serves OpenAPI at runtime on
its public `/api/v1`, and its adapter reads few enough fields that it is not
vendored either, against fixtures captured from v3.5.0. Tracearr serves OpenAPI
at runtime too, behind its API key, and its adapter reads four routes. PodFetch serves
OpenAPI at runtime as well, without most of the answers its adapter reads, so that one is
hand-written against fixtures captured from 6.1.0. Maintainerr serves
OpenAPI only at
runtime (`/api/swagger-json`), so its adapter is hand-written against fixtures
captured from 3.33.0. Emby serves its swagger only from the running server, so
its dialect of the Jellyfin adapter is contracted against fixtures captured
from 4.10.2.0.

Two things worth knowing before you touch this:

- **The generator runs through `npx` at a pinned version, not as a
  devDependency.** `openapi-typescript` requires `typescript@^5.x` and this
  project is pinned to TypeScript 6, so a local install cannot resolve.
- **The generated types are nullable where the spec says nullable.** If a mapper
  fails to typecheck against them, fix the mapper; do not widen it with a cast.

## Recorded fixtures

Adapter tests run against real responses captured once from a live stack, so
neither CI nor a contributor needs one. Maintainers refresh them with:

```bash
npm run capture            # reads ./config/config.yaml, never prints credentials
npm run capture -- plex    # only that service, leaving every other fixture alone
```

Set `ARR_MCP_CAPTURE_CONFIG` to read credentials from outside the repo.

**Name the service unless you mean to refresh all of them.** The bare command
captures every service your config holds, rewriting fixtures for services
nobody asked about with your data. An unknown name is refused rather than
silently capturing nothing.

**Naming it does not narrow it to one endpoint.** `-- plex` still rewrites every
Plex fixture with your own server's data, and the adapter tests fail on the
drift. Keep the file you were asked for and `git checkout` the rest.

**A path with no live capture says so.** A read or write whose response was
never recorded from, or confirmed against, a real service gets a row in the
table in `docs/writes.md` ("Not yet run against a live service"), and an
`**Unverified live** (<service>): <what>.` line in its tool's section of
`docs/tools.md` when the tool has one. `test/unverifiedLive.test.ts` keeps the
two in step. Removing the row and the line is part of the pull request that
adds the capture or confirms the run.

**A claim without a capture is allowed only when the spec says it is the same.**
Whisparr is a Sonarr fork, so it reads logs, history, download traces and
running commands through Sonarr's helpers on Sonarr's captures. That holds only
while `specs/whisparr.json` and `specs/sonarr.json` agree on every schema and
path those helpers read, which `test/whisparrInherited.test.ts` checks. When it
fails, capture Whisparr or unclaim the capability. Each such claim also keeps
its `**Unverified live**` line and table row.

### Webhook payloads

An *arr sends these rather than answering a request, so they have their own script:

```bash
npm run capture:webhooks          # port 9099, or pass another
```

It prints a URL per service and a password that exists only for that run. Add a
Webhook connection in the *arr with those, press Test, then cause the real events.
Each event type keeps one file in `test/fixtures/webhooks/<service>/`, and a repeat
overwrites it. Radarr, Sonarr and Lidarr only: Whisparr is refused because titles
are kept, and on Whisparr the titles are the sensitive part.

**Read every file before committing it.** Paths, release names, indexers and
download ids are replaced by field name, so a field nobody has seen yet can get
through. Re-adding a series you deleted may start a search and real downloads, so
leave that option off if you don't want them.

The script scrubs two different things, and the distinction matters:

- **Credentials**: every configured API key and password, plus any
  secret-named field. It then **refuses to write the file** if one survived.
- **Identity**: account names, email addresses, avatar URLs (a gravatar URL
  embeds a hash of the email), indexer names and URLs, every configured host,
  and private IPv4 literals. None of these is a secret; all of them are
  permanent once committed to a public repository.

Identity scrubbing is declared **per endpoint**, not by key name, and that is
deliberate: `Name` is an account on Jellyfin's `/Users` and a scheduled task on
`/ScheduledTasks`. A blanket rule on the key would destroy the fixture that
tells us which task scans the library.

Real film and series titles are kept: they are not sensitive and they keep the
fixtures realistic.

`test/fixtures.test.ts` re-checks every committed fixture on every PR, on key
names and value shape, since CI does not have the secrets themselves.

Review `git diff test/fixtures/` before committing regardless.

## Reporting a bug

Please include service versions, your media-mcp version, and redacted logs.
Redact API keys and MCP tokens.
