# notes-mcp

A remote MCP server that gives AI clients (Claude, Hermes agents) access to a
user's Obsidian notes. Each user signs in with their own Obsidian account;
notes-mcp keeps their chosen remote vault synced with Obsidian Sync through
the official headless client (`ob`, obsidian-headless) and serves it at
`/mcp` to OAuth clients the user has approved. Production:
`https://notes.grimes.id.au/mcp`.

## Constitution

### Core Principles

#### I. Test-First (NON-NEGOTIABLE)

Test-driven development is mandatory. Every behaviour is defined by tests
written first and confirmed failing before any implementation exists. A task
is not complete until its tests pass and the full suite is green.

#### II. Simplicity

One container, one Bun process serving the pages, the authorization server
and `/mcp`; one SQLite database; one `ob sync --continuous` child process per
user. No ORM, no MCP SDK, no client-side JavaScript, no search index (search
scans the vault per query). Every dependency must earn its place; adding one
is a review flag that demands justification.

#### III. Functional TypeScript

All code is functional TypeScript: no classes, no inheritance. Behaviour lives
in plain functions operating on plain data, with composition over inheritance.
Every exported function, type and constant has a JSDoc comment describing its
contract.

#### IV. Vault Containment

Every MCP tool operates only inside the token owner's own synced vault. Paths
are vault-relative, validated before any filesystem call, and resolved
through symlinks to confirm they stay inside the vault. Dot-paths
(`.obsidian`, `.trash`, temporary files) and file types other than notes
(`.md`), images and PDFs are invisible. A user never sees another user's
vault, `ob` state or session.

#### V. Respect the Sync

The synced folder is the source of truth and Obsidian Sync owns it.
notes-mcp never deletes, renames or overwrites whole notes, never creates
lock files, and touches only the file it means to change. Edits and appends
require the content hash from the caller's last read and are refused if the
note changed since. Writes go to a hidden temporary file in the same folder
and are renamed into place atomically (`ob` ignores dot-files); creating a
note never replaces an existing file.

#### VI. Quality Gate (NON-NEGOTIABLE)

Before every commit, the full local quality gate MUST pass against the exact
code being committed: `bun test`, `tsc --noEmit`, `eslint .` and
`prettier --check .` (all four: `bun run check`). Formatting is applied
(`bun run format`), not skipped, whenever the check flags a touched file.

### Security Requirements

- Sign-in is with the user's own Obsidian account (email, password and
  two-factor code), checked by `ob login`. Only emails in
  `NOTES_MCP_ALLOWED_EMAILS` may sign in; the allowlist is checked before `ob`
  runs and again on every MCP request.
- The Obsidian password is never stored: it is piped to `ob` on stdin, never
  passed in argv, written to disk or logged. Between the password and
  two-factor steps it is held in process memory for at most five minutes.
  `ob` keeps only its session token, in a per-user `XDG_CONFIG_HOME`
  (`/data/users/<id>/ob`, mode 0700). The end-to-end encryption password is
  likewise piped to `ob sync-setup` and discarded; `ob` stores only the key
  derived from it.
- notes-mcp is its own OAuth 2.1 authorization server for MCP clients: open
  dynamic client registration (RFC 7591; https or loopback redirect URIs
  only), authorization code with PKCE S256 required, the RFC 8707 `resource`
  equal to the `/mcp` URL, a consent screen on every authorization, refresh
  tokens rotated on use (reuse revokes the grant). RFC 8414 and RFC 9728
  metadata are served under `/.well-known/`.
- Scopes: `notes.read` is needed for every tool; `notes.write` additionally
  for the tools that create or change notes. Tools a token cannot call are not
  listed; calling one anyway is a 403 `insufficient_scope`.
- Codes and tokens are opaque random strings stored only as SHA-256 hashes:
  codes live 60 seconds and are single-use, access tokens one hour, refresh
  tokens 30 days.
- Web sessions are opaque tokens in httpOnly, Secure, SameSite=Lax cookies
  lasting 30 days; every form carries a CSRF token and every POST must come
  from the app's own origin.
- The audit log (one JSON line per event on stdout) records identifiers, tool
  names, paths and outcomes, never note content, search queries, passwords,
  codes, tokens or secrets.

### User Interface

- Every page (sign-in, two-factor code, vault picker, consent, account) is
  server-rendered HTML built with Gambol (`~/.agents/skills/gambol`): its
  `tokens.css`, `components.css` and fonts are copied byte-identical into
  `public/design-system/`, and project CSS uses tokens only.
- Words follow Gambol's content guide: Australian English, sentence case,
  verb-first buttons, feedback for every action.

### Deployment

- One container image (`docker/Dockerfile`, Debian Node 22 with Bun added):
  the server runs on Bun, `ob` on Node. The image contains no
  obsidian-headless code (it has no licence): an init container installs the
  pinned `obsidian-headless` version from npm into the data volume at pod
  start.
- The Helm chart in `deploy/helm/notes-mcp/` runs one replica with a Recreate
  strategy and one local-path PVC mounted at `/data` holding the database,
  every user's vault copy and `ob` state.
- Tests never contact Obsidian: the `ob` integration is exercised with a fake
  `ob` executable (`tests/fixtures/fake-ob.ts`).

## Commands

```bash
bun install          # dependencies
bun run dev          # run locally (see README for the environment)
bun test             # tests
bun run check        # the full quality gate
bun run format       # apply formatting
```

## Commits

Conventional commit messages (`feat:`, `fix:`, `test:`, `docs:`, `chore:`,
`build:`). Commits are GPG-signed.
