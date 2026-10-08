# FlowMind sandbox worker

This is a dedicated worker image source, not an application image. The API
must execute only an immutable local image ID that has been built and inspected
by an operator. A mutable tag, automatic pull, application image, host socket,
host directory, secret environment variable, or tenant-selected Docker option
is invalid.

## Build requirements

The base reference must be a reviewed digest-pinned Python image available in
the local Docker cache. The build intentionally has no default so an unpinned
or network-triggering build cannot succeed accidentally:

```sh
docker build --pull=false \
  --build-arg PYTHON_BASE_IMAGE='python:3.12.X-slim-bookworm@sha256:<reviewed-digest>' \
  -f infra/sandbox/Dockerfile \
  -t flowmind/sandbox-worker:local \
  infra/sandbox
```

Before configuration, inspect the resulting local image and record its exact
`Id` (`sha256:<64 lowercase hex characters>`) in the restricted API runtime as
`FLOWMIND_SANDBOX_IMAGE_ID`. The runner verifies that local ID before every
dispatch and uses `--pull=never`.

The digest and resulting image ID are deliberately not used as mutable runtime
configuration in source control. The approved local verification used the
official amd64 base manifest
`sha256:2ed6491b93cd49272ee6de2b5a38440c3448360322c089fc23e370722d74179d`
and produced a local worker image ID
`sha256:e9e359df1748a51285ed1ff5e94c299e8467b747b444d974d642e9d77464d5c4`.
Those values are evidence for this disposable checkout, not a deployment
default. Native execution remains unavailable until a supported host passes
the real worker and adversarial containment evidence in the approved
workspace-isolation plan.

## Worker contract

The fixed worker command reads one bounded JSON request from stdin and emits one
bounded JSON response on stdout. The initial installed profile is Python only.
Input files and source are copied into a private container `/tmp` directory;
the host sends no bind mount, socket, environment secret, or arbitrary command.
Changed regular files and deletions are returned as bounded opaque relative
paths/content for a later authorized writeback service. The worker itself does
not authorize or persist tenant changes. The current protocol bounds staged
input and changed-file writeback to 512 KiB each, with 128 files and 512 KiB
per file; the API must still enforce the same limits before dispatch.

## Runtime verification blocker

On 2026-10-07, the approved local image was tested with Docker Engine 29.8.0
(Docker snap 3613), containerd 2.3.4, runc 1.5.1, Ubuntu Core 24 and kernel
7.0.0-34-generic. `docker create` and inspection succeed with the fixed
profile. `docker start --attach --interactive` fails before the worker starts:
the init profile reports `exec /sbin/docker-init: operation not permitted`,
and the same profile without `--init` reports
`exec /usr/local/bin/python3: operation not permitted`.

A disposable `/bin/true` probe using the same settings fails in the same way.
A diagnostic control that changes only `no-new-privileges=true` to false starts,
which identifies the host/runtime interaction; it is not the approved profile
and is not containment evidence. The runner never removes this control. The
recognized Docker start error is reported as `CONFIGURATION_UNAVAILABLE`, and
native execution remains fail-closed until a supported runtime starts the
unchanged profile and passes the adversarial probes.
