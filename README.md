<div align="center">

<img src="assets/logo.svg" alt="" width="64" height="64">

# media-mcp

### One MCP server for a home media stack

**Radarr · Sonarr · Whisparr · Lidarr · Prowlarr · Bazarr · Jellyfin · Emby · Plex · Seerr · SABnzbd · NZBGet · Transmission · qBittorrent · Deluge · Profilarr · Cleanuparr · Reclaimerr · Maintainerr · Dispatcharr · Shelfmark · Grimmory · SuggestArr · Tracearr · PodFetch**

</div>

## An independent copy of arr-mcp

media-mcp is an independent copy of **[arr-mcp](https://github.com/bardesss/arr-mcp)** by
[bardesss](https://github.com/bardesss) and its contributors, with their full git history. The program is their work:
thank you. It is not a GitHub fork, and they neither maintain nor support this copy. Please report problems with media-mcp
[here](https://github.com/DrMeosch/media-mcp/issues/new/choose), not to them.

> [!NOTE]
> Until December 2026 the name `media-mcp` belonged to an image and video server. That program is now
> **[bottega-mcp](https://github.com/DrMeosch/bottega-mcp)**.

It starts from arr-mcp 2.11.1. All its 44 tools and 24 services are here, and so are the
configuration file, the `ARR_MCP_*` variables, the port and the server name shown to clients.

### Differences

| | media-mcp | arr-mcp |
| --- | --- | --- |
| Name on the web page, and where its links lead | media-mcp, this repository | arr-mcp, the original |
| Image | `ghcr.io/drmeosch/media-mcp`, `linux/amd64` | `ghcr.io/bardesss/arr-mcp`, amd64 and arm64 |
| Tags | `<arr-mcp version>-<commit>`, never reused | also `latest`, `2`, `2.11`, `main` |
| Licence texts in the image | yes, in `/usr/share/doc/media-mcp/` | no |
| GitHub releases, own version numbers | no | yes |
| Unraid template, Proxmox scripts, MCP Registry and Glama entries, screenshots | no | yes |
| Signed build record and SBOM of the image | no | yes |

## What it does

An MCP client asks a question, and the server answers it from all the services at once. *"Why isn't the film I requested
on Tuesday showing up in Jellyfin?"* spans Seerr, Radarr, Prowlarr, SABnzbd and Jellyfin; `diagnose_media` walks that
chain and names the first thing that explains it.

- **API keys stay on the server.** The client gets one MCP token, with its own tier and expiry.
- **Writes are off until you allow them** per service, are previewed before they act, and are recorded.
- **Text from services is fenced** as data, never as instruction.
- **The tool list only holds what your stack can use.** [What a session costs](docs/tools.md#what-a-session-costs) has
  the figures.

## Setup

### The image

There is no `latest` tag. Each publishing run of the
[Image workflow](https://github.com/DrMeosch/media-mcp/actions/workflows/image.yml) prints the reference to use in its
summary:

```text
ghcr.io/drmeosch/media-mcp:<version>-<commit>@sha256:<digest>
```

Put it into [`docker-compose.example.yml`](docker-compose.example.yml) and start it with `docker compose up -d`.
`/config` holds `config.yaml`, the hashed tokens and the databases; `PUID`, `PGID` and `TZ` work as usual.

### In the browser

1. Open `http://<host>:6060` and choose a username and a password of at least 12 characters. The example publishes the
   port on loopback only: whoever loads that page first owns the instance, so claim it before you change that.
2. **Add a service** for each program you run, with its URL and API key (for Plex its `X-Plex-Token`; for NZBGet,
   Transmission, qBittorrent and Grimmory a username and password; for Deluge its Web UI password). Saving applies at
   once.
3. On the **Access** page, create an MCP token and copy the client configuration. The client connects to
   `http://<host>:6060/mcp`.

### Or from a file, locked

For a deployment that nobody should configure in the browser, mount a complete `/config/config.yaml` with
`auth.password_hash: disabled`, which nobody can sign in with, and the hashes of the tokens:

```yaml
services:
  radarr:
    url: http://radarr:7878
    api_key: ${RADARR_API_KEY}
auth:
  password_hash: disabled
  tokens:
    - name: current
      tier: write
      hash: sha256:<sha256 of the token>
```

Without a config file the server starts unclaimed and offers the setup page to whoever reaches it. Where that must not
happen, check for the file in the start command:

```yaml
entrypoint:
  - /bin/sh
  - -c
  - "grep -qx '  password_hash: disabled' /config/config.yaml && exec /usr/local/bin/docker-entrypoint.sh node dist/src/index.js"
```

See [Configuration](docs/configuration.md) for every setting.

## Documentation

| | |
| --- | --- |
| [Tools](docs/tools.md) | All 46, and what each answers |
| [Writes](docs/writes.md) | Turning them on, the two tiers, preview and confirm |
| [Configuration](docs/configuration.md) | `config.yaml`, tokens, OAuth, several instances |
| [Config UI](docs/config-ui.md) | The pages of the web interface |
| [Management API](docs/api.md) | JSON API for companion apps |
| [IMDb ratings](docs/imdb.md) | The optional IMDb dataset and its terms |
| [Security](docs/security.md) | The threat model, including what it does not solve |
| [Contributing](CONTRIBUTING.md) | Running the tests, and taking over a new version of the original |

## Requirements

- At least one supported service, reachable over the network: Radarr 4.0+, Sonarr 4.0+, Whisparr 2.x (V2 only), Lidarr
  2.1.3+, Prowlarr 1.0+, Bazarr 1.4+, Jellyfin 10.9+, Emby 4.9.1.80+, Plex Media Server, Seerr 1.0+, SABnzbd 3.0+,
  NZBGet 21.0+, Transmission 3.0+, qBittorrent 4.1+, Deluge 2.0.3+, Profilarr 2.2.0+, Cleanuparr 2.10.0+, Reclaimerr
  0.6.0+, Maintainerr 3.33.0+, Dispatcharr 0.33.0+, Shelfmark 1.5.0+, Grimmory 3.5.0+, SuggestArr 2.11.0+, Tracearr
  2.7.0+, PodFetch 6.1.0+
- Docker on amd64, or Node 24+ to run from source
- An MCP client

## Security

The server is **not designed to be exposed to the internet**. It holds the credentials of every service you configure.
Keep it on your network, or put it behind a reverse proxy with TLS and pin `allowed_hosts`. Report vulnerabilities as
[SECURITY.md](SECURITY.md) describes.

## Thanks

To [bardesss](https://github.com/bardesss) and
[everyone who contributed to arr-mcp](https://github.com/bardesss/arr-mcp/graphs/contributors), to the authors of the
services it speaks to, and to those of the libraries it is built on ([THIRD-PARTY.md](THIRD-PARTY.md)). If you find it
useful, consider supporting them.

[CHANGELOG.md](CHANGELOG.md) is the original's record of its versions.

## Licence

[MIT](LICENSE), as the original. Copyright (c) 2026 bardesss and contributors.
