# notes-mcp

## Introduction

The `notes-mcp` chart deploys [notes-mcp](https://github.com/johngrimes/notes-mcp),
a remote MCP server that gives AI clients (Claude, Hermes agents) access to a
user's Obsidian vault. Users sign in with their own Obsidian account; notes-mcp
keeps their chosen remote vault synced with Obsidian Sync through the official
headless client (`ob`, npm `obsidian-headless`) and serves it at `/mcp` to the
OAuth clients the user has approved. One container serves the sign-in pages,
the OAuth authorization server and `/mcp`; it stores its SQLite database, every
user's synced vault copy and `ob` state on a persistent volume.

## Features

- Single-replica deployment with a `Recreate` strategy (SQLite is
  single-writer, and each vault copy has exactly one `ob sync` process).
- An init container that installs the pinned `obsidian-headless` version from
  npm into the data volume at pod start (see
  [Why `ob` is installed at pod start](#why-ob-is-installed-at-pod-start)).
- Persistent volume on by default (k3s `local-path`, 20 GiB), annotated
  `helm.sh/resource-policy: keep` so `helm uninstall` never deletes the vault
  copies.
- Health probes: startup (generous), liveness and readiness, all against
  `/healthcheck`.
- Configuration passed via a ConfigMap. notes-mcp has no secrets in its
  configuration (users' Obsidian credentials are never stored), so the chart
  creates no Secret.
- Optional Ingress (ingress-nginx and cert-manager in production).
- Runs as a non-root user (the image's `node` user, UID 1000) with hardened
  container defaults (see [Security hardening](#security-hardening)).

## Prerequisites

- Kubernetes 1.23+ (the deployment uses `apps/v1`, PVCs, `fsGroupChangePolicy`
  and standard probe fields). Production is single-node k3s.
- Helm 3.x.
- A container image of the notes-mcp server (see
  [Installation](#installation)).
- A storage class for the data volume. The default, `local-path`, is k3s's
  built-in provisioner.
- Outbound access from the pod to the npm registry (the init container installs
  `obsidian-headless`) and to Obsidian's servers (sign-in and sync).
- A domain whose TLS is terminated in front of the service (in production,
  ingress-nginx with a cert-manager `letsencrypt-prod` ClusterIssuer). The app
  must be reachable at `notesMcp.config.NOTES_MCP_PUBLIC_ORIGIN` (required, no
  default).

## Installation

### 1. Build and publish the image

Build from the repository root and push it where the cluster can pull it:

```bash
docker build -f docker/Dockerfile -t ghcr.io/johngrimes/notes-mcp:0.1.0 .
docker push ghcr.io/johngrimes/notes-mcp:0.1.0
```

The image tag defaults to the chart's `appVersion`; set
`notesMcp.image.tag` to deploy another one. When the image lives in a private
registry, create a pull secret and reference it with
`notesMcp.image.pullSecret`:

```bash
kubectl create secret docker-registry ghcr-pull \
  --namespace notes-mcp \
  --docker-server=ghcr.io \
  --docker-username="<github-user>" \
  --docker-password="<classic PAT with read:packages>"
```

Use a classic PAT: GitHub Packages authentication only supports classic
personal access tokens.

### 2. Install the chart

Two values are required, the public origin and the allowed Obsidian account
emails; rendering fails without them:

```bash
helm install notes-mcp deploy/helm/notes-mcp \
  --namespace notes-mcp --create-namespace \
  --set notesMcp.config.NOTES_MCP_PUBLIC_ORIGIN="https://notes.example.com" \
  --set notesMcp.config.NOTES_MCP_ALLOWED_EMAILS="someone@example.com"
```

or with a values file (recommended; see [Examples](#examples)):

```bash
helm install notes-mcp deploy/helm/notes-mcp \
  --namespace notes-mcp --create-namespace \
  --values /path/to/my-values.yaml
```

### 3. First sign-in

Open the public origin and sign in with an allowed Obsidian account (email,
password and two-factor code), then choose the remote vault to sync. The first
sync downloads the whole vault onto the volume. MCP clients connect to
`<origin>/mcp` and are sent through the consent page on every authorisation.

## Configuration

All values live under the `notesMcp` top-level key. `config` is rendered into
a ConfigMap and read by the server via `envFrom`.

### Configuration table

| Parameter                                           | Description                                                                                                                 | Default                        |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| `notesMcp.image.repository`                         | Container image repository                                                                                                  | `ghcr.io/johngrimes/notes-mcp` |
| `notesMcp.image.tag`                                | Container image tag; empty means the chart's `appVersion`                                                                   | `""` (`0.1.0`)                 |
| `notesMcp.image.pullPolicy`                         | Image pull policy                                                                                                           | `IfNotPresent`                 |
| `notesMcp.image.pullSecret`                         | Name of an existing `kubernetes.io/dockerconfigjson` Secret for pulling the image from a private registry; empty means none | `""` (none)                    |
| `notesMcp.replicas`                                 | Number of replicas; keep at `1` (SQLite and one `ob sync` per vault)                                                        | `1`                            |
| `notesMcp.resources.requests.cpu`                   | CPU request for the server container                                                                                        | `100m`                         |
| `notesMcp.resources.requests.memory`                | Memory request for the server container                                                                                     | `256Mi`                        |
| `notesMcp.resources.limits.cpu`                     | CPU limit for the server container                                                                                          | `2`                            |
| `notesMcp.resources.limits.memory`                  | Memory limit for the server container; every syncing user adds one Node process                                             | `2Gi`                          |
| `notesMcp.obsidianHeadless.version`                 | Exact `obsidian-headless` version the init container installs                                                               | `0.0.14`                       |
| `notesMcp.obsidianHeadless.prefix`                  | Install prefix on the data volume; `ob` is `<prefix>/node_modules/.bin/ob` and must equal `NOTES_MCP_OB_COMMAND`            | `/data/ob`                     |
| `notesMcp.obsidianHeadless.installImage.repository` | Init container image; needs npm and the runtime image's Node major and Debian release                                       | `node`                         |
| `notesMcp.obsidianHeadless.installImage.tag`        | Init container image tag                                                                                                    | `22-bookworm`                  |
| `notesMcp.obsidianHeadless.installImage.pullPolicy` | Init container image pull policy                                                                                            | `IfNotPresent`                 |
| `notesMcp.obsidianHeadless.resources`               | Init container requests and limits                                                                                          | `100m`/`256Mi`, `2`/`1Gi`      |
| `notesMcp.nodeSelector`                             | Node selector for pod scheduling                                                                                            | `{}`                           |
| `notesMcp.tolerations`                              | Tolerations for pod scheduling                                                                                              | `[]`                           |
| `notesMcp.affinity`                                 | Affinity rules for pod scheduling                                                                                           | `{}`                           |
| `notesMcp.config`                                   | Map of `NOTES_MCP_*` environment variables                                                                                  | see below                      |
| `notesMcp.service.type`                             | Kubernetes Service type                                                                                                     | `ClusterIP`                    |
| `notesMcp.service.port`                             | Service port (targets the container's `http` port, 3000)                                                                    | `80`                           |
| `notesMcp.ingress.enabled`                          | Create an Ingress                                                                                                           | `false`                        |
| `notesMcp.ingress.className`                        | Ingress class name                                                                                                          | `""`                           |
| `notesMcp.ingress.annotations`                      | Ingress annotations                                                                                                         | `{}`                           |
| `notesMcp.ingress.hosts`                            | Ingress hosts and paths                                                                                                     | `[]`                           |
| `notesMcp.ingress.tls`                              | Ingress TLS secrets and hosts                                                                                               | `[]`                           |
| `notesMcp.persistence.enabled`                      | Mount a PVC at `mountPath`; when `false`, an `emptyDir` (everything is lost when the pod is recreated)                      | `true`                         |
| `notesMcp.persistence.size`                         | PVC size                                                                                                                    | `20Gi`                         |
| `notesMcp.persistence.mountPath`                    | Mount path for the data volume; keep it equal to `NOTES_MCP_DATA_DIR`                                                       | `/data`                        |
| `notesMcp.persistence.storageClassName`             | Storage class for the PVC; empty means the cluster default                                                                  | `local-path`                   |

### Environment variables

The server reads these `NOTES_MCP_*` variables (`src/config.ts`); `NODE_ENV` is
`production` in the image.

| Variable                        | Description                                                                                                                                                 | Chart default                   |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| `NOTES_MCP_PORT`                | HTTP port; must match the container port `3000` in the deployment template                                                                                  | `3000`                          |
| `NOTES_MCP_PUBLIC_ORIGIN`       | The app's public origin, e.g. `https://notes.grimes.id.au` (https in production). It is the OAuth issuer, and the MCP resource is `<origin>/mcp` (required) | none                            |
| `NOTES_MCP_ALLOWED_EMAILS`      | Comma-separated Obsidian account emails allowed to sign in (required)                                                                                       | none                            |
| `NOTES_MCP_DATA_DIR`            | Root of all state: `notes-mcp.db`, `users/<id>/` (vault copy and `ob` state) and `tmp/`; keep it equal to `persistence.mountPath`                           | `/data`                         |
| `NOTES_MCP_OB_COMMAND`          | The `ob` executable installed by the init container                                                                                                         | `/data/ob/node_modules/.bin/ob` |
| `NOTES_MCP_DEVICE_NAME`         | Device name shown in Obsidian Sync's version history                                                                                                        | `notes-mcp`                     |
| `NOTES_MCP_USER_QUOTA_BYTES`    | Most bytes one user's directory (vault plus `ob` state) may hold                                                                                            | `5368709120` (5 GiB)            |
| `NOTES_MCP_QUOTA_CHECK_SECONDS` | Seconds between disk-usage checks of each syncing user                                                                                                      | `60`                            |
| `NOTES_MCP_SESSION_TTL_DAYS`    | Web session lifetime in days                                                                                                                                | `30`                            |
| `NOTES_MCP_TRUST_PROXY`         | Trust the ingress's `X-Forwarded-For` for rate-limit client identity (the server itself defaults to `false`)                                                | `true` (chart)                  |

The server refuses to start when a variable is missing or invalid.

### Why `ob` is installed at pod start

`obsidian-headless` is published on npm without a licence, so notes-mcp does
not redistribute it: the image contains none of its code, and notes-mcp only
runs it as a separate program. Instead, the `install-ob` init container runs
`files/install-ob.sh` (mounted from a ConfigMap) before the server starts:

- It installs `obsidian-headless@<obsidianHeadless.version>` with npm into
  `<obsidianHeadless.prefix>` on the data volume (`--omit=dev`, no audit or
  fund requests, npm's cache and `HOME` under `/tmp`).
- When that exact version is already installed and `ob --version` runs, it
  does nothing, so ordinary restarts do not touch npm.
- Each install goes into its own directory under `<prefix>.releases/` and is
  verified (`ob --version`) before `<prefix>`, a symlink, is switched to it
  with one atomic rename. A failed or interrupted install leaves the previous
  `ob` in place; older releases are removed after a successful switch.
- The init image defaults to `node:22-bookworm`: the same Node major and
  Debian release as the runtime image (`node:22-bookworm-slim`), so the native
  `better-sqlite3` module it installs loads in the server container, with
  build tools in case `better-sqlite3` has to compile from source.

`ob` itself runs on Node inside the server container, which is why the image
is Node with Bun added rather than Bun alone.

### Storage and sizing

Everything lives on one `ReadWriteOnce` PVC mounted at `/data`: the SQLite
database, each user's synced vault copy and `ob` state, scratch space for
sign-ins and the installed `ob`. The default `local-path` storage class keeps
the volume on the k3s node's disk.

Each user's directory may hold up to `NOTES_MCP_USER_QUOTA_BYTES` (5 GiB by
default); a user who exceeds it has their sync stopped. The default 20 GiB
volume therefore fits three users at full quota with room for the database
and `ob`. Size `persistence.size` as roughly 5 GiB per user plus a few GiB of
headroom; with `local-path`, the requested size is not enforced, so also
check the node has the space.

### Security hardening

- `readOnlyRootFilesystem: true` on both containers. The server writes only
  to `/data` and an `emptyDir` at `/tmp`; the init container writes only to
  `/data` and its own `/tmp` `emptyDir`.
- `allowPrivilegeEscalation: false`, all capabilities dropped and seccomp
  `RuntimeDefault` on both containers.
- The pod runs as UID/GID 1000 (`runAsNonRoot: true`) with `fsGroup: 1000`
  and `fsGroupChangePolicy: OnRootMismatch`, so restarts do not re-chown every
  vault file.
- `terminationGracePeriodSeconds: 30`: on SIGTERM the server stops every
  user's `ob sync` before exiting.
- Default resource requests (`100m` CPU, `256Mi` memory) and limits (`2` CPU,
  `2Gi` memory). Each syncing user runs one Node process, so raise the limits
  with the number of users.

## Examples

### Production: notes.grimes.id.au

```yaml
notesMcp:
  config:
    NOTES_MCP_PUBLIC_ORIGIN: "https://notes.grimes.id.au"
    NOTES_MCP_ALLOWED_EMAILS: "john@grimes.id.au"

  ingress:
    enabled: true
    className: "nginx"
    annotations:
      cert-manager.io/cluster-issuer: "letsencrypt-prod"
      # MCP request bodies are up to 8 MiB.
      nginx.ingress.kubernetes.io/proxy-body-size: "10m"
      # Connecting a vault runs `ob sync-setup`, which can take a while.
      nginx.ingress.kubernetes.io/proxy-read-timeout: "180"
    hosts:
      - host: notes.grimes.id.au
        paths:
          - path: /
            pathType: Prefix
    tls:
      - secretName: notes-mcp-tls
        hosts:
          - notes.grimes.id.au
```

Install with:

```bash
helm install notes-mcp deploy/helm/notes-mcp \
  --namespace notes-mcp --create-namespace --values prod-values.yaml
```

### Ephemeral: local cluster demo without a PVC

```yaml
notesMcp:
  config:
    NOTES_MCP_PUBLIC_ORIGIN: "https://notes.localtest.me"
    NOTES_MCP_ALLOWED_EMAILS: "someone@example.com"
  persistence:
    enabled: false
```

## Upgrading

The chart uses the `Recreate` strategy: an upgrade terminates the old pod
(stopping every `ob sync`) before starting the new one. Migrations run
automatically at startup.

### Upgrading obsidian-headless

Set `notesMcp.obsidianHeadless.version` to the new exact version and upgrade
the release:

```bash
helm upgrade notes-mcp deploy/helm/notes-mcp \
  --namespace notes-mcp --reuse-values \
  --set notesMcp.obsidianHeadless.version="0.0.15"
```

The changed init container environment rolls the pod; the init container
installs and verifies the new version, then switches `ob` to it. If the
install fails, the init container fails and the pod does not start (the
previous `ob` is still on the volume), so roll back by setting the previous
version. Check the new version's release notes first: `ob` keeps per-user
state under `/data/users/<id>/ob`, and the server's use of `ob login`,
`ob sync-setup` and `ob sync --continuous` is tested only against the pinned
version.

## Backup

The volume holds sync state and working copies, not the only copy of anyone's
notes: Obsidian Sync remains the source of truth for every vault. Losing the
volume loses notes-mcp's own data (users, OAuth clients, grants and tokens,
sessions) and each user's `ob` sign-in and sync setup; users then sign in
again, reconnect their vault (which downloads it again) and re-authorise
their MCP clients. Back up `/data/notes-mcp.db` if that state matters to you;
the vault copies need no backup of their own.

## Uninstalling

```bash
helm uninstall notes-mcp --namespace notes-mcp
```

The PVC is annotated `helm.sh/resource-policy: keep`, so it survives
uninstalling. Reinstalling with the same release name and namespace adopts it
again. Delete it explicitly when the data is no longer needed:

```bash
kubectl delete pvc notes-mcp-pvc --namespace notes-mcp
```
