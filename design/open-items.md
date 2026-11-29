# Open items

Things deliberately left undone, with enough context to pick each one up cold.
Not a backlog of ideas — only commitments already made and verification already
known to be owed.

## Owed verification

**The OpenCode plugin's socket path has no test.** `opencode-plugin.ts` dials
the driver with Bun's `fetch(…, { unix })` when `PODPROMPT_DRIVER_SOCKET` is
set. OpenCode 2.2.7 runs Bun 1.4.4, which supports the option, but that code
executes inside OpenCode's runtime and cannot be exercised without a live
OpenCode session in socket mode. It is gated on the env var, so tcp mode cannot
be affected either way. **Confirm with a real OpenCode session once socket mode
runs somewhere.** If it ever fails, the fallback is NOT a token-protected TCP
port (exposed to exactly the user we are defending against) — it is routing
plugin traffic through the in-process path Claude Code's tools already use,
`driver.mjs`'s `deliver()`.

**`bin/podprompt` cannot select socket mode.** Nothing sets
`PODPROMPT_LISTEN=unix`; the only entry point is `start-viewer.sh` with the
environment already set. Deliberate: the only runtime that needs it is
Apptainer, and threading it through `docker run` would be wrong, since a socket
inside a Docker container has no ssh hop to reach it. Lands with the Apptainer
runtime.

## Standing invariants

**A GET route must never have a side effect.** The guard allows requests with no
`Origin`, because a browser cannot suppress that header and a hostile page is
cross-origin by definition. But subresource loads — `<img src>`, `<script src>`,
`<iframe>` — are GETs that carry no Origin, so a hostile page *can* cause a
no-Origin GET. It cannot read the response, so this is not a disclosure, and it
is safe only because our GETs are reads. Put side effects on POST, where a
cross-origin request is forced to carry an Origin and is rejected.
`PODPROMPT_LISTEN=unix` closes this independently, but tcp mode depends on the
invariant holding. See `origin-guard.mjs`.

**origin-guard.mjs and server.py's mirror must agree.** The decision table is
`origin-guard-cases.json`, run by both `origin-guard.test.mjs` and
`origin_guard_test.py`. Add cases there, not to either test. This already caught
one real divergence (Python kept `:80` in an origin where the WHATWG URL
semantics JS gets for free drop it).

## Out of scope by decision, not by oversight

**Principal 3 — the agent itself.** Agent Bash runs as the driver's own uid and
reads any secret from `/proc`. No header check, and no token, restrains it. A
real boundary needs uid separation. PD10 said this and it is still true; the
control-plane guard does not change it.

**Cross-realm peer authentication.** `authorizeDelivery` refuses unless both
ends are `LOCAL_REALM`. A `peer` principal needs an identity carried in the
message ENVELOPE, not on the listener — a socket proves "uid 1000 on this box",
which says nothing about "agent X in realm Y". Separate design, needed whether
or not any of the above had landed.

## Unresolved, pending the remote machine

**The probe has not been run.** Three facts about the target node decide the
container design and are not knowable from here:

  - `grep "^$USER:" /etc/subuid` — can a SIF be built there at all, or must one
    be built elsewhere and copied / a stock image be used unmodified?
  - `/proc/sys/user/max_user_namespaces` + `/dev/fuse` — is nested Apptainer
    even possible? (Assume not; design for it being impossible.)
  - Egress to `api.anthropic.com` — direct, or is the internal LiteLLM
    mandatory?

**The base is SL7 — settled by what gets mounted.** `/cvmfs` is the mount that
matters, and the binaries are ROOT and LArSoft UPS products built for SL7.
That is the canonical case for needing an SL7 userspace rather than a marginal
one: it is why Fermilab ships `fnal-wn-sl7` at all, and why the AL9 + Spack
migration exists as a project. If those builds ran on AL9, that migration would
not be needed.

The "SL7 is ancient" objection is answered by scope, not by refusing SL7: the
SL7 base supplies ONLY libc and the system libraries ROOT/LArSoft link against.
Every tool the agent itself touches — node, git, ripgrep, python — comes from a
bound runtime prefix and is current.

**And the prefix is migration-proof, which is the point.** Everything in it
targets glibc >= 2.17, satisfied by SL7 (2.17) and AL9 (2.34) alike (measured:
micromamba's own max symbol is GLIBC_2.17; conda-forge git 2.56.1, ripgrep
16.0.0 and python 3.15.2 all declare `__glibc >=2.17`; node has glibc-217
builds through v26; opencode's binary tops out at GLIBC_2.17 and ships a musl
variant besides). So when AL9 + Spack lands, the same prefix runs natively or
in an AL9 container — swapping the base image, not rebuilding the toolchain.

Probe section 6 (the same binaries inside stock AL9) therefore stops being a
base-image decision and becomes a MIGRATION-READINESS check: run it again
later and it tells you when SL7 can be dropped.
