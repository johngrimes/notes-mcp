# notes-mcp

A remote [MCP](https://modelcontextprotocol.io) server that gives AI clients
(Claude, Hermes agents) access to your Obsidian notes, served at
`https://notes.grimes.id.au/mcp`.

Each user signs in with their own Obsidian account and picks one of their
Obsidian Sync vaults. notes-mcp syncs that vault to the server with Obsidian's
official headless client, keeps it synced, and serves it to the AI clients
the user approves. Every user needs an Obsidian Sync subscription.

## How it works

```
AI client ──OAuth 2.1──▶ notes-mcp ──▶ /data/users/<id>/vault-…  ◀── ob sync --continuous ──▶ Obsidian Sync
  (Claude, Hermes)        (Bun, Hono, SQLite)
```

- **Sign-in.** `/sign-in` asks for the Obsidian email, password and, if the
  account uses it, the two-factor code. notes-mcp checks them by running
  `ob login` in a scratch directory, with the password on stdin. Only emails
  in `NOTES_MCP_ALLOWED_EMAILS` get that far. The password is never stored:
  `ob` keeps only its session token, in the user's own `XDG_CONFIG_HOME`
  (`/data/users/<id>/ob`, mode 0700).
- **Vault.** `/vault` lists the account's remote vaults (`ob sync-list-remote`).
  Connecting one runs `ob sync-setup` into a new directory, asking for the
  end-to-end encryption password only when the vault needs one, then
  `ob sync-config` (notes, images and PDFs; no Obsidian settings; device name
  `notes-mcp`). One `ob sync --continuous` process per user keeps the copy in
  two-way sync. It is restarted with back-off if it exits, stopped when the
  Obsidian session expires (the account page asks the user to sign in again)
  and stopped when the user's directory exceeds the quota (5 GiB by default).
- **Authorization.** notes-mcp is its own OAuth 2.1 authorization server. MCP
  clients find it through the `401` from `/mcp`, which points at the
  [RFC 9728](https://www.rfc-editor.org/rfc/rfc9728) metadata, register
  themselves ([RFC 7591](https://www.rfc-editor.org/rfc/rfc7591), public or
  confidential), and send the user to `/oauth/authorize` with PKCE S256 and
  `resource=https://notes.grimes.id.au/mcp`. The user approves each
  connection on a consent page, choosing read-only or read and write.
- **MCP.** `/mcp` is stateless Streamable HTTP: one JSON-RPC message per
  `POST`, JSON responses, no SSE, no sessions.
- **Account.** `/account` shows the vault, its sync state and disk use, and
  the connected apps, each of which can be revoked. "Delete account" stops
  sync, signs out the Obsidian session, deletes the server's copy and every
  token. The vault in Obsidian Sync is untouched.

## MCP tools

| Tool              | Scope         | What it does                                                                             |
| ----------------- | ------------- | ---------------------------------------------------------------------------------------- |
| `list_folder`     | `notes.read`  | Subfolders, notes and attachments in a folder                                            |
| `read_note`       | `notes.read`  | A note's markdown (paged), with its content hash; accepts a path or a bare note name     |
| `search_notes`    | `notes.read`  | Case-insensitive terms and `"phrases"`, all must match; folder and tag filters; snippets |
| `recent_notes`    | `notes.read`  | Notes by last modified                                                                   |
| `get_backlinks`   | `notes.read`  | Notes linking to a note (`[[wikilinks]]`, embeds, markdown links)                        |
| `read_attachment` | `notes.read`  | Images (up to 5 MiB) as image content; PDFs as extracted text                            |
| `create_note`     | `notes.write` | Create a new note; never replaces an existing file                                       |
| `append_to_note`  | `notes.write` | Append to a note; needs the hash from the last read                                      |
| `edit_note`       | `notes.write` | Exact find-and-replace in a note; needs the hash from the last read                      |

Nothing deletes, renames, moves or overwrites a whole note. Dot-paths
(`.obsidian`, `.trash`) and files other than notes, images and PDFs are
invisible. Writes go to a hidden temporary file and are renamed into place;
an edit is refused if the note changed since it was read. Search scans the
vault on every query, so it is always as fresh as the sync.

A token without `notes.write` doesn't see the write tools, and calling one
anyway is a `403` with `error="insufficient_scope"`.

## OAuth endpoints

| Endpoint                                      | Purpose                                                                          |
| --------------------------------------------- | -------------------------------------------------------------------------------- |
| `/.well-known/oauth-protected-resource[/mcp]` | Protected resource metadata (RFC 9728)                                           |
| `/.well-known/oauth-authorization-server`     | Authorization server metadata (RFC 8414)                                         |
| `POST /oauth/register`                        | Dynamic client registration: https or loopback redirect URIs                     |
| `GET /oauth/authorize`                        | Authorization code with PKCE S256; `resource` required                           |
| `POST /oauth/token`                           | Code exchange and refresh: access tokens 1 hour, refresh tokens 30 days, rotated |
| `POST /oauth/revoke`                          | Token revocation (RFC 7009); revokes the whole grant                             |

Codes and tokens are opaque random strings stored only as SHA-256 hashes.
Codes live 60 seconds and are single use. Reusing a code or a rotated refresh
token revokes the grant.

## Configuration

| Variable                        | Default                              | Meaning                                                               |
| ------------------------------- | ------------------------------------ | --------------------------------------------------------------------- |
| `NOTES_MCP_PUBLIC_ORIGIN`       | (required)                           | Public origin, e.g. `https://notes.grimes.id.au`; https in production |
| `NOTES_MCP_ALLOWED_EMAILS`      | (required)                           | Comma-separated Obsidian account emails allowed to sign in            |
| `NOTES_MCP_PORT`                | `3000`                               | Listening port                                                        |
| `NOTES_MCP_DATA_DIR`            | `/data`                              | Database, users' vault copies and `ob` state                          |
| `NOTES_MCP_OB_COMMAND`          | `<data dir>/ob/node_modules/.bin/ob` | The `ob` executable                                                   |
| `NOTES_MCP_DEVICE_NAME`         | `notes-mcp`                          | Device name in Obsidian Sync's version history                        |
| `NOTES_MCP_USER_QUOTA_BYTES`    | `5368709120` (5 GiB)                 | Most a user's directory may hold before sync stops                    |
| `NOTES_MCP_QUOTA_CHECK_SECONDS` | `60`                                 | How often a syncing user's disk use is measured                       |
| `NOTES_MCP_SESSION_TTL_DAYS`    | `30`                                 | Web session lifetime                                                  |
| `NOTES_MCP_TRUST_PROXY`         | `false`                              | Use `X-Forwarded-For` for rate limiting (true behind the ingress)     |

## Security notes

- The Obsidian password is piped to `ob` on stdin and never stored, logged or
  passed on a command line. Between the password and two-factor steps it is
  held in memory for at most five minutes.
- `ob` stores its session token and the key derived from an end-to-end
  encryption password as plain files. notes-mcp can't encrypt them without
  breaking `ob`, so they rely on file modes (0700 directories, 0600 token)
  and on the volume living on a single host the operator controls.
- Pages carry a strict Content Security Policy (no scripts), every form has a
  CSRF token, and every `POST` must come from the app's own origin.
- The audit log (one JSON line per event on stdout) records sign-ins, vault
  connections, client registrations, consents, token issue and revocation,
  tool calls (user, client, tool, paths, outcome) and account deletions. It
  never records note content, search queries, passwords, codes or tokens.

## Development

Requires [Bun](https://bun.sh) 1.3 and, to sync real vaults, Node 22 with
`obsidian-headless` installed (`npm install --prefix .data/ob obsidian-headless@0.0.14`).

```bash
bun install
NOTES_MCP_PUBLIC_ORIGIN=http://localhost:3000 \
NOTES_MCP_ALLOWED_EMAILS=you@example.com \
NOTES_MCP_DATA_DIR=.data \
bun run dev
```

To try it without an Obsidian account, point `NOTES_MCP_OB_COMMAND` at the
fake `ob` used by the tests: `createFakeOb(dir, scenario)` in
`tests/fixtures/fake-ob.ts` writes a wrapper script and a scenario file
(accounts, vaults and their files).

The quality gate, run before every commit:

```bash
bun run check   # bun test, tsc --noEmit, eslint, prettier --check
```

## Deployment

`docker/Dockerfile` builds the image (Debian Node 22 with Bun added). It
contains no obsidian-headless code, because that package has no licence: the
Helm chart in [`deploy/helm/notes-mcp`](deploy/helm/notes-mcp/README.md)
installs the pinned version into the data volume from an init container at
pod start, and runs one replica with a 20 GiB local-path volume at `/data`.

## Licence

Apache 2.0. The Recursive font (`public/design-system/fonts/`) is under the
SIL Open Font License; the Lucide icons are under the ISC licence.
