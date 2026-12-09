# PR Radar

A compact, read-only dashboard for open pull requests across a manually selected set of GitHub repositories.

Source: <https://github.com/insoln/pr-radar> · Image: `ghcr.io/insoln/pr-radar`

## Security boundary

PR Radar has **no built-in authentication** and shows private repository metadata. Whoever can reach the HTTP port can read and change its configuration. Only run it on a trusted network or behind an authenticating reverse proxy (for example an mTLS-verified ingress). Any public deployment must be protected by an authentication gate such as verified client certificates.

## Run

```bash
docker compose up -d --build
```

Open <http://localhost:4177>, choose **Settings**, and save a fine-grained GitHub PAT. Search for repositories and add them from the UI. Settings and cached PR state persist in the `github-dashboard-data` Docker volume.

The PAT should have read access to repository metadata, pull requests, and checks/statuses for only the repositories being monitored. The application never performs GitHub mutations. A token entered in the UI is encrypted with a locally generated key stored in the same protected volume.

In a managed deployment, provide `GITHUB_TOKEN` and a stable `DASHBOARD_SECRET` from a secret store. `GITHUB_TOKEN` takes precedence over a UI token and disables UI token replacement. Never rotate `DASHBOARD_SECRET` independently: existing locally encrypted credentials would become unreadable.

## Status model

- **Red:** failing CI, merge conflict, or changes requested.
- **Purple:** **Needs your review** (`attention`) — your review is directly requested on a non-draft PR with no red blockers.
- **Yellow:** review required, CI pending/expected, GitHub reports blocked/behind/unstable/hooks/unknown, or unresolved current review threads.
- **Green:** no observed blockers and ready to merge.
- **Orange:** green state with no PR activity for 24 hours.
- **Gray:** draft.

GitHub does not expose a canonical list of every merge blocker. The dashboard combines GitHub's aggregate merge state with observed checks, review decision, conflicts, and review threads.

## Development

Requires Node.js 22 and native build prerequisites for `better-sqlite3`.

```bash
npm install
npm test
npm start
```

Environment variables:

| Variable | Default | Purpose |
|---|---:|---|
| `PORT` | `4177` | HTTP port |
| `DATA_DIR` | `./data` | SQLite and encryption key directory |
| `POLL_INTERVAL_MS` | `60000` | GitHub polling interval while at least one SSE client is connected |
| `IDLE_POLL_INTERVAL_MS` | `0` | Background polling interval with no connected SSE clients (`0` pauses polling while idle) |
| `STALE_AFTER_MS` | `POLL_INTERVAL_MS` | Cache age threshold that triggers a background refresh on SSE connect (`0` always refreshes) |
| `DASHBOARD_SECRET` | generated | Stable key material for encrypted local credentials |
| `GITHUB_TOKEN` | — | Deployment-managed GitHub PAT; disables token changes through the UI |

Polling is idle-aware to conserve GitHub GraphQL quota: when no browser client is connected to `GET /api/events`, polling pauses by default (or backs off to `IDLE_POLL_INTERVAL_MS` if set). Opening the dashboard serves the cached SQLite snapshot immediately and triggers a background refresh if the cache is older than `STALE_AFTER_MS`. Manual refreshes (`POST /api/refresh`), token updates, and repository additions always refresh immediately.

Health endpoint: `GET /health` (reports `ok`, `configured`, `lastUpdate`, `refreshing`, `clients`, and `polling`). Live browser updates use server-sent events at `GET /api/events`.

## Kubernetes

Deploy one replica with a persistent `/app/data` volume (PR Radar keeps its repository list and cache in SQLite), and provide two Secret keys — `github-token` and `dashboard-secret` — as `GITHUB_TOKEN` and `DASHBOARD_SECRET`. Put PR Radar behind an authenticating ingress: it has no built-in authentication. An example manifest set for a generic namespace is shown below; adapt names, TLS, and auth to your cluster.

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: pr-radar
spec:
  replicas: 1
  strategy:
    type: Recreate
  selector:
    matchLabels:
      app.kubernetes.io/name: pr-radar
  template:
    metadata:
      labels:
        app.kubernetes.io/name: pr-radar
    spec:
      automountServiceAccountToken: false
      securityContext:
        runAsNonRoot: true
        runAsUser: 1000
        runAsGroup: 1000
        fsGroup: 1000
        seccompProfile:
          type: RuntimeDefault
      containers:
        - name: pr-radar
          image: ghcr.io/insoln/pr-radar:v0.1.0
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities:
              drop: ["ALL"]
          resources:
            requests: { cpu: 50m, memory: 128Mi }
            limits: { cpu: 500m, memory: 256Mi }
          ports:
            - name: http
              containerPort: 4177
          env:
            - name: GITHUB_TOKEN
              valueFrom:
                secretKeyRef:
                  name: pr-radar-secrets
                  key: github-token
            - name: DASHBOARD_SECRET
              valueFrom:
                secretKeyRef:
                  name: pr-radar-secrets
                  key: dashboard-secret
          volumeMounts:
            - name: data
              mountPath: /app/data
            - name: tmp
              mountPath: /tmp
          startupProbe:
            httpGet: { path: /health, port: http }
          readinessProbe:
            httpGet: { path: /health, port: http }
          livenessProbe:
            httpGet: { path: /health, port: http }
      volumes:
        - name: data
          persistentVolumeClaim:
            claimName: pr-radar-data
        - name: tmp
          emptyDir: { sizeLimit: 64Mi }
```

Never commit real Secret values or your cluster-specific TLS/auth configuration.
