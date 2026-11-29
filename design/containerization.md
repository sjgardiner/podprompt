# Running PodPrompt under Apptainer on a shared AL9 node

Status: **proposed**, pending approval.
Companion to `design/auth.md` (which is implemented) and `design/open-items.md`.

Target: a Fermilab AL9 login node. No Docker, no root, no admin. `/cvmfs`
mounted read-only for ROOT and LArSoft, which are UPS products built for SL7.
Multiple users share the node. The viewer is driven from a laptop over ssh.

---

## 1. The base is SL7, and that is not a concession

SL7-built ROOT and LArSoft from `/cvmfs` are the canonical reason SL7 containers
exist on AL9 — it is why `fnal-wn-sl7` is published at all, and why the AL9 +
Spack migration is a funded project rather than an afternoon. If those builds
ran on AL9, that migration would not be needed. So the base image is SL7, and
no probe is required to decide it.

The objection this has to answer is "everything in SL7 is ancient". It is
answered by SCOPE:

> The SL7 base supplies **only** libc and the system libraries ROOT and LArSoft
> link against. Every tool the agent itself touches — node, git, ripgrep,
> python — comes from a bound runtime prefix and is current.

Nothing from SL7's own package set is on the agent's `PATH`.

## 2. No image is built

Use the stock `fnal-wn-sl7` from `/cvmfs` **unchanged** and bind a runtime
prefix into it. This is not merely convenient:

- `apptainer build` from a definition file needs root or `--fakeroot`, and
  `--fakeroot` needs subuid mappings an admin has to configure. On a no-admin
  shared node that is very likely unavailable, so any design requiring a build
  may be undeliverable.
- Nothing to copy. A SIF built elsewhere is a multi-GB artifact to move and to
  rebuild on every toolchain change.
- One container, so **no nesting**. The agent's own shell IS SL7 and
  `setup larsoft ...` works directly. Nested unprivileged Apptainer is
  unreliable and site-dependent; this never needs it.

## 3. The runtime prefix

A directory assembled once, on the node, with no root. Everything in it was
checked against glibc 2.17 rather than assumed:

| Component | Requirement | Source |
|---|---|---|
| micromamba | max symbol `GLIBC_2.17` | one ~19 MB binary |
| git 2.56.1 | `__glibc >=2.17` | conda-forge |
| ripgrep 16.0.0 | `__glibc >=2.17` | conda-forge |
| python 3.15.2 | `__glibc >=2.17` | conda-forge |
| node v20.20.2 | `linux-x64-glibc-217` tarball (HTTP 200) | unofficial-builds.nodejs.org |
| opencode | binary max symbol `GLIBC_2.17`; musl variant also published | npm |
| claude-code | pure JS, no native addons | npm |

Two notes on the table. **Python is the component that actually forced this**:
`server.py` uses PEP 604 annotations (`int | None`) at module level with no
`from __future__ import annotations`, so they are evaluated at runtime and it
needs Python 3.10+. SL7 ships 3.6. And **node is pinned to v20.20.2** —
the version the Dockerfile already uses — so the Apptainer deployment and the
Docker one run identical runtimes rather than merely similar ones.

conda-forge's newest node (26.x) requires `__glibc >=2.28` and is NOT usable;
22.6.0 is the newest conda-forge node still at 2.17. The unofficial-builds
tarball is preferred anyway for the version-parity reason above.

## 4. Sandboxing — the part that needs the most care

### 4.1 Apptainer's defaults are the opposite of Docker's

This is the single most important fact in this document. A naive port of the
`docker run` line would be **far more permissive** than what PodPrompt does
today, silently.

| | Docker today | Apptainer default |
|---|---|---|
| `$HOME` | not mounted (only `~/.claude` + 4 opencode dirs) | **mounted** |
| `/tmp` | container's own | **host's, shared** |
| cwd | explicit `-v $PWD:/workspace` | **mounted automatically** |
| PID namespace | private | **shared with the host** |
| Env | only what `-e` passes | **inherited wholesale** |

On a lab node the `$HOME` row is the dangerous one: it would hand the agent
`~/.ssh`, `~/.globus`, and any stored credentials. The `/tmp` row is next,
because that is where the Kerberos ticket cache usually lives
(`/tmp/krb5cc_<uid>`) — enough to authenticate as you to other hosts and to
dCache.

So the Apptainer invocation must **close all of that explicitly** and rebuild
the Docker model by hand. Default-deny, opt-in widening — the same contract
PodPrompt already has.

### 4.2 What a container can and cannot buy here

Worth being blunt, because it bounds what is worth engineering:

**It cannot stop the agent acting as you.** It runs with your uid, so anything
you can write, it can write; any host you can ssh to with a live ticket, it can
reach. There is no network namespace available unprivileged (`--net` needs
setuid Apptainer), so outbound network access is unrestricted.

**Other users are not at risk from your agent in the way the phrase "multi-user
system" suggests.** Unix permissions still apply and the agent holds no
privilege you lack. The exposure is to *your own* files and credentials, and to
shared group-writable areas — experiment directories, `/pnfs`, grid submission
under your identity. Those are real, and they are what the mount policy below
is actually protecting.

**It can meaningfully limit reach**: no `$HOME` means no ssh keys; a private
`/tmp` means no Kerberos ticket; a PID namespace means the agent cannot see or
signal your other processes; an explicit bind list means a mistake is confined
to the workspace.

### 4.3 The mount policy

Bound by default — the minimum for PodPrompt to function, mirroring Docker:

- the workspace (cwd), read-write
- `~/.claude`, read-write — OAuth credentials and transcripts
- the four opencode XDG dirs, read-write
- `$PODPROMPT_STATE_DIR`, read-write
- the runtime prefix, **read-only**
- the socket directory (see `auth.md` §4.6), read-write

Not bound unless asked — each requires an explicit `--mount`:

- `/cvmfs` — read-only. Needed for ROOT/LArSoft, but still opt-in, because a
  session that is not doing physics has no business seeing it.
- `/pnfs`, `/exp`, group areas — read-write is a deliberate decision each time.
- `$HOME` itself — never, as a unit.

`--mount HOST[:CONTAINER][:ro]`, repeatable, defaulting to **read-only** when
no mode is given. That default is the opposite of Docker's `-v` and is chosen
deliberately: on this host the expensive mistake is an unintended write.

**Identity path mapping.** Unlike the Docker design, which remaps `$PWD` to
`/workspace`, mounts here keep the same path inside and out. UPS products and
`setup` scripts hardcode absolute paths like `/cvmfs/...`; remapping them
breaks the software this deployment exists to run.

### 4.4 The invocation

```sh
apptainer exec \
  --containall \                      # private /tmp, PID + IPC ns, clean env
  --no-home \                         # $HOME is NOT the agent's to roam
  --pwd "$WORKSPACE" \
  -B "$WORKSPACE" \
  -B "$HOME/.claude" \
  -B "$HOME/.config/opencode" -B "$HOME/.local/share/opencode" \
  -B "$HOME/.local/state/opencode" -B "$HOME/.cache/opencode" \
  -B "$PODPROMPT_STATE_DIR" \
  -B "$SOCKET_DIR" \
  -B "$RUNTIME:/opt/podprompt:ro" \
  [ -B /cvmfs:/cvmfs:ro ]             # only when --mount /cvmfs was given
  --env PODPROMPT_LISTEN=unix \
  --env PODPROMPT_VIEWER_SOCKET="$SOCKET_DIR/viewer.sock" \
  --env PODPROMPT_DRIVER_SOCKET="$SOCKET_DIR/driver.sock" \
  --env HOME="$HOME" \
  "$SL7_IMAGE" \
  /opt/podprompt/bin/start-viewer.sh
```

`--containall` strips the environment, so every variable PodPrompt needs must
be passed explicitly — which is the correct direction for a shared host, and
also means a stray `LD_LIBRARY_PATH` from the parent shell cannot leak in.

### 4.5 Why socket mode is mandatory here, not optional

`--net` is unavailable unprivileged, so the container shares the host's network
namespace: a TCP listener lands on the host's own stack where every other user
on the node can reach it, with no authentication. This is exactly the case
`auth.md` §4.4 was built for, and `listen.mjs` already refuses to start in tcp
mode when `APPTAINER_CONTAINER` is set.

## 5. Migration to AL9 + Spack

Every component of the runtime prefix targets glibc >= 2.17, which SL7 (2.17)
and AL9 (2.34) both satisfy. **The same prefix runs in both.** When native AL9
builds land, drop the SL7 image and run the identical prefix natively or under
an AL9 container: a change of base, not a rebuild of the toolchain.

Building the toolchain out of SL7's own packages is precisely what would make
that migration expensive. This does not.

`probe-remote.sh` section 6 becomes the readiness check — re-run it as Spack
builds land and it reports when SL7 can be dropped.

## 6. Risks

**`LD_LIBRARY_PATH` bleed — smaller than it first appeared, and the obvious fix
is wrong.** The worry was that once a session runs `setup root`, UPS prepends
its library paths and the prefix's `git`/`node` resolve ROOT's libraries
instead of their own. An earlier draft of §7 called for wrapping those binaries
to strip the variable.

Measured, that fix costs function and buys nothing:

- `node`'s environment is inherited by every Bash tool child (verified:
  `LD_LIBRARY_PATH` set on `node` appears in the `bash` it spawns). Stripping
  it at the wrapper removes it from the agent's own shells, breaking the very
  `setup root` the agent exists to run.
- `--containall` implies `--cleanenv`, so the container already starts with an
  empty environment. There is nothing to strip at startup.
- UPS sets `LD_LIBRARY_PATH` inside the child shell that ran `setup`. That
  shell's siblings and its parent are unaffected.

So: no wrappers. The residual risk is a persistent Bash session that runs
`setup` and then invokes the prefix's `git` from the same shell, which is
narrow and would show up immediately rather than subtly.

**`opencode` on real SL7 is verified by symbol inspection, not execution.** The
symbols are unambiguous (max `GLIBC_2.17`) but that is not the same as having
run it. The musl variant is the fallback.

**`/cvmfs` is autofs.** Apptainer binds the already-mounted tree, so repos not
yet triggered on the host will not appear inside. Either touch each repo before
launching, or bind each one explicitly.

**The image path is assumed.**
`/cvmfs/singularity.opensciencegrid.org/fermilab/fnal-wn-sl7:latest` is the
conventional location; `probe-remote.sh` confirms it.

**A read-only SIF needs writes to land somewhere.** Everything PodPrompt writes
should fall inside a bind mount; `--writable-tmpfs` is the fallback if anything
is found writing elsewhere.

## 7. Implementation

1. `tools/podprompt-runtime` — assembles the prefix: micromamba, conda-forge
   git/ripgrep/python, the pinned node tarball, then `npm install` of
   claude-code and opencode into it. Idempotent, no root. Prefers local disk
   over NFS `$HOME` (npm on NFS is slow and lock-prone).
2. `--runtime apptainer` in `bin/podprompt`: the invocation above, the
   `--mount` flag, `PODPROMPT_LISTEN=unix` wiring, and the socket-directory
   resolution that `auth.md` §4.6 left to the launcher.
3. Wrappers in the prefix that sanitise `LD_LIBRARY_PATH` for node/git/python.

Step 2 also discharges the "bin/podprompt cannot select socket mode" item in
`open-items.md`.
