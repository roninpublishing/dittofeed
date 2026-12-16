# Manual app-only deployment

GitHub Actions: **Deploy Dittofeed**, `.github/workflows/deploy.yaml`.
Select **Run workflow** on `main`; optional `revision` is `main` or a full 40-character
SHA reachable from `main` (default `main`). Branches, tags and pull-request refs are
rejected, and the `CI` workflow must have succeeded for the exact resolved SHA.
**Deploy** defaults to enabled; disable it for a build-only
verification that publishes the image without activating production.
Pushes and releases do not trigger this workflow. The job runs in the `production`
environment, whose protection rules gate it. One concurrency group serializes app deployments without cancellation.

CLI (always name the fork explicitly; `gh` can otherwise select upstream):

```bash
# Build/publish and activate the selected commit.
gh workflow run deploy.yaml --repo roninpublishing/dittofeed --ref main -f revision=<full-SHA> -f deploy=true
# Build/publish without touching the running application.
gh workflow run deploy.yaml --repo roninpublishing/dittofeed --ref main -f revision=<full-SHA> -f deploy=false
```

For a deployment, the runner checks restricted SSH access before starting the
expensive build. It builds **only** `packages/lite/Dockerfile` for linux/amd64
with `APP_VERSION=<resolved SHA>`, labels its source SHA, pushes
`ghcr.io/roninpublishing/dittofeed-lite:sha-<SHA>`, and deploys the returned immutable
**digest**, never a moving tag. SHA tags are discovery aliases; the digest is the
authoritative immutable image identity. Existing upstream publishing is untouched.

Builds run on GitHub-hosted runners, not the production droplet. A persistent
GitHub Actions layer cache (`lite-amd64`, `mode=max`) retains intermediate builds.
Release metadata is applied after compilation; changing the source SHA alone does
not reinstall or recompile everything. Backend builds precede dashboard inputs;
static public files are copied after all compilation. Lite uses embedded Next,
so its image omits unused standalone output and Next's compiler cache.

The first optimized build seeds the cache and remains a cold build. Subsequent
builds reuse layers only when their actual inputs match; changing shared code,
dependencies or build configuration legitimately rebuilds dependent layers.

## Fork-level Actions pause

GitHub can pause fork workflows for usage volume while the permissions API still
reports `enabled: true` and individual workflows report `active`. On the Actions
page this appears as “Workflows are not currently being run on this fork due to
the scale of GitHub Actions usage.” A signed-in repository maintainer must use
the re-enable control on that page; the ordinary enable APIs may not clear it.
Do not change billing, visibility or fork relationships to work around this.
If the pause returns, retain the banner/API evidence for GitHub Support.

If dispatch is rejected, report that blocker immediately. Do not silently start
a full build on the production droplet. Production activation still uses the
restricted endpoint below; its image comes from the hosted build.

## Access and preserved state

`production` environment secrets:

- `DITTOFEED_DEPLOY_SSH_KEY`: dedicated Ed25519 identity, not an operator/master key.
- `DITTOFEED_DEPLOY_KNOWN_HOSTS`: existing verified host pin, not `ssh-keyscan` output.

The SSH host is Reserved IP `129.212.198.152`, with strict host alias
`159.203.185.52`. Its root-owned `/usr/local/libexec/dittofeed-deploy.py` endpoint
is enforced by a `restrict,command=...` authorized_keys entry: no arbitrary shell,
PTY, agent, X11 or port forwarding. It ignores the requested SSH command. Root
is needed for Docker, but this key does not provide a general root login. The
installed helper is administrator-managed; editing its repository copy does not
silently replace the protected host copy.

Registry access does **not** assume a public package. The same job-scoped
`GITHUB_TOKEN` (`packages: write`, `contents: read`) that publishes the package is
sent via encrypted SSH stdin for `docker login --password-stdin` and digest pull.
The host uses a temporary `DOCKER_CONFIG`, deleted after pull. No permanent
registry credential is installed. A new package must allow repository Actions
access (normally inherited from the source repository label on initial Actions
publication); if organization policy denies creation/access, the build/pull fails
before app activation. Do not weaken visibility to work around a denied token.

The endpoint copies the actually active app-only Compose contract, changing only
`services.lite.image`; it preserves `/etc/dittofeed/runtime.env`, CA read-only
mount, ports, 2 GiB/2 CPU limits and the external network. It requires both
`BOOTSTRAP=false` and `BOOTSTRAP_EVENTS=false`. It only executes:

```
docker compose -p dittofeed-production -f <release-file> up -d --no-deps lite
```

No ClickHouse recreation, Neon/Temporal configuration changes, teardown, prune,
volume deletion, explicit migration, bootstrap or email test is included. A failed
activation or `/api/` version check restores the **previous running image ID**
and Compose contract, then checks its previous revision. Rollback failure is
reported distinctly, requiring an operator. After a successful activation the newest
10 release directories are kept (always including the active and rollback releases)
and older ones are removed, together with their images when no container uses them.
An in-host lock also prevents concurrent endpoint invocations.

## Migration and health boundaries

At the setup baseline `3fd5450f6b31874d6cf3667a270c814429740529`, traced startup is
`packages/lite/scripts/startLite.ts` -> API `buildApp` / `registerApp` and worker
`buildWorker`. Neither builder calls migration/bootstrap dependencies. Lite calls
`startBootstrapWorkflow` only inside the bootstrap condition. PostgreSQL
`drizzleMigrate` is called by `bootstrapDependencies` (and test global setup), not
unconditionally by those startup builders. With the preserved bootstrap flags,
this pathway does not request a schema migration. This is not a promise for an
arbitrary future selected revision. Confirm schema compatibility separately
before choosing a revision; this workflow does not apply migrations or make an
incompatible schema reversible. Running the app resumes worker activity only if
the preserved runtime enables workers. This rollout keeps `ENABLE_WORKER=false`;
no send/test-send operation or worker re-enablement is part of the pipeline.

Health acceptance is the loopback `/api/` response carrying the exact new
`APP_VERSION`, after Lite startup. With workers disabled, a healthy response does
not prove a running worker. It is **not** an authenticated UI, protected-API,
email-delivery, or complete Temporal workflow acceptance test.
An app restart can briefly interrupt service; no zero-downtime guarantee is made.

## Focused tests

```
python3 -m unittest discover -s scripts/deploy -p 'test_*.py' -v
actionlint .github/workflows/deploy.yaml
```

Fixtures are hermetic: success, failed activation, failed health/rollback,
registry failure, exact-revision health, malformed health responses, release pruning,
same-SHA repeat releases, input validation,
pinned SSH and preservation of the prior contract/runtime/data.

The first live manual workflow succeeded in run `45500318016`, deploying full
revision `3b8a361a51269139fb279ad0d073edb326f02014` through build, registry publish,
restricted SSH activation and exact-revision health acceptance. Production Google
owner sign-in and preserved-contact UI acceptance were verified separately.
Workers stayed disabled; PostgreSQL backup and seven additive migrations were
performed separately before deployment. See `FORK_PLAN.md` for the release record,
active logging contract and remaining explicitly gated operations.
