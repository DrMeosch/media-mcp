# Third-party software and content

This repository is a copy of [arr-mcp](https://github.com/bardesss/arr-mcp), Copyright (c) 2026 bardesss and its
contributors, under the [MIT licence](LICENSE). The licence text and this file are in every image under
`/usr/share/doc/media-mcp/`.

## npm packages in the image

The versions are those of [package-lock.json](package-lock.json). Each package's own files, with its licence, are in
`/app/node_modules/` inside the image.

| Package | Licence |
|---|---|
| @hono/node-server | MIT |
| @modelcontextprotocol/core | Apache-2.0 |
| @modelcontextprotocol/hono | Apache-2.0 |
| @modelcontextprotocol/server | Apache-2.0 |
| @pinojs/redact | MIT |
| atomic-sleep | MIT |
| better-sqlite3 | MIT |
| hono | MIT |
| jose | MIT |
| node-addon-api | MIT |
| on-exit-leak-free | MIT |
| pino | MIT |
| pino-abstract-transport | MIT |
| pino-std-serializers | MIT |
| process-warning | MIT |
| quick-format-unescaped | MIT |
| real-require | MIT |
| safe-stable-stringify | MIT |
| sonic-boom | MIT |
| split2 | ISC |
| thread-stream | MIT |
| yaml | ISC |
| zod | MIT |

The prebuilt addon of `better-sqlite3` contains [SQLite](https://sqlite.org/copyright.html), which is in the public
domain.

## Base image

- [`node:24-trixie-slim`](https://hub.docker.com/_/node), pinned by digest in the [Dockerfile](Dockerfile): Node.js
  (MIT, `/usr/local/LICENSE`) on Debian 13.
- The image adds the Debian packages `gosu` and `wget`.
- The licence of every Debian package is in `/usr/share/doc/<package>/copyright` inside the image; Debian publishes the
  source of every package.

## Content of the repository that is not in the image

- [`specs/`](specs/) holds the OpenAPI documents that other projects publish about their programs, among them programs
  under the GPL and the AGPL. They belong to those projects. The TypeScript types in `src/services/generated/` are
  generated from them.
- [`test/fixtures/`](test/fixtures/) holds answers recorded from those programs.

## Optional data

The [IMDb datasets](docs/imdb.md), used only when you switch them on, are for personal and non-commercial use.
Information courtesy of [IMDb](https://www.imdb.com), used with permission.

The names of the supported services are trademarks of their owners. This project is not affiliated with or endorsed by
them.
