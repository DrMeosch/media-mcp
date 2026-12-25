# Security policy

## Reporting a vulnerability

Please report security issues privately through GitHub's private vulnerability reporting: open the
[Security tab](https://github.com/DrMeosch/media-mcp/security) of this repository and choose
**Report a vulnerability**. Do not open a public issue or pull request for a vulnerability.

Include the image tag or digest, how it is configured, and the smallest sequence of calls that shows the problem. Keep
your own tokens and API keys out of it. You will get an answer in the advisory, and a fix is published as a new image.

This repository is a copy of [arr-mcp](https://github.com/bardesss/arr-mcp). A vulnerability in the program itself is
likely to be in the original too; say in your report if you have told its author.

## Supported versions

Only the latest published image gets fixes.

## Scope

Things worth reporting:

- Reaching `/mcp` or the config UI without valid credentials, or any bypass of `allowed_hosts`.
- Any way to read a service API key, an MCP token, or the config UI password hash out of a tool response, a log line, an
  error message or the audit trail.
- Any way to make a write happen without passing the permission tier, or with a confirmation token that was not issued
  for that exact operation and target.
- Content from a configured service escaping its fence and reaching the model as instruction rather than as data.
- Anything wrong with the published image or the workflow that builds it.

Known and documented, so not vulnerabilities by themselves:

- **OAuth tokens are not revocable before they expire.** See
  [MCP07](docs/security.md#mcp07-insufficient-authentication-and-authorization).
- **Binding `0.0.0.0`.** The container has to be reachable across the network. It is
  [not designed to be internet-facing](README.md#security).
- **`config.yaml` is plaintext.** Filesystem permissions on the config volume are the boundary.
- **A model that confirms its own preview.** The handshake guarantees that the first call cannot change anything, not
  that a caller cannot call twice. See [MCP06](docs/security.md#mcp06-intent-flow-subversion).
- **Vulnerabilities in Radarr, Sonarr, Jellyfin and the rest.** Report those to the projects themselves, unless this
  server makes one materially easier to reach.

## Threat model

[docs/security.md](docs/security.md) sets out what the server defends against, how, and what it deliberately does not
solve, walked against the OWASP MCP Top 10.
