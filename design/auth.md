# Authenticating the control plane

Status: **proposed**, pending approval.
Scope: `viewer/driver.mjs`, `viewer/server.py`, `bin/podprompt`. No `viewer.html` changes.

This supersedes nothing. It *discharges* PD10, which `driver.mjs:4267` deferred
against a named condition, and it implements the shape `driver.mjs:5461` already
promised: `authenticate(request) -> principal`.

---

## 1. Why now

PD10's deferral was correct and its reasoning should be preserved:

> There is exactly one principal today, so authenticating would be
> distinguishing nothing from nothing.
> — `driver.mjs:4272`

That is true of Docker-on-a-laptop. It stops being true in two ways, one of
which is already live:

1. **A web page in your browser is a second principal, today, with no remote
   deployment at all.** `ACAO: *` plus no `Origin` check means any page you have
   open can `POST /prompt`. The `Allow-Headers: Content-Type` restriction does
   not help: a cross-origin POST with `Content-Type: text/plain` is a *simple*
   request that never preflights, and `readBody()` (`driver.mjs:4252`) parses the
   body without consulting the content type.

2. **Deploying to a shared login node adds a third.** Under Apptainer there is no
   network namespace, so the listeners land on the host's own stack, and
   `127.0.0.1` on a multi-user node is reachable by every other user on it.

The condition PD10 named was "the first non-local realm." It has effectively
fired via a door the comment did not anticipate: not a non-local *realm*, but a
non-local *client*.

---

## 2. Threat model

Three principals, three different answers. They are not substitutes, and
conflating them is the usual way this goes wrong.

| # | Adversary | Reads `/proc/<pid>/environ`? | Defeated by |
|---|---|---|---|
| 1 | A web page in the user's browser | No | Origin/Host validation. A token in a cookie does **not** fix this. |
| 2 | Another unix user on the host | No (`environ` is 0400, owner-only) | Unix socket, or a bearer token. Origin checks do **nothing** — a non-browser client omits the header. |
| 3 | The agent itself, same uid | **Yes** | Nothing short of uid separation. **Out of scope.** |

Principal 3 is why PD10 says a token "raises the bar against a confused agent and
does nothing against a determined one." That remains true and this design does
not change it. Nothing here should be read as containing the agent.

What *is* new: principals 1 and 2 cannot read our memory or environment, so a
credential is meaningful against them.

---

## 3. Current state, measured

```
driver.mjs      27 POST routes
                 7 routed through requireControl()   (the §9/§10 additions)
                20 not routed through it at all
```

The 20 unguarded include `/prompt`, `/permission-response`, `/auto-approve`,
`/delegate`, `/delete-session`, `/dirs`, `/abort`, `/deliver`. The 7 guarded are
`/keep-session`, `/detach-session`, `/auto-deliver`, `/autonomy`, `/viewing`,
`/autonomy-cap`, `/stop-all`, `/stop-subtree`.

So PD10's promise — *"a change in this one function instead of an audit of
thirty"* — is about a quarter delivered. The audit is still owed. This is the
single most important correction to the existing plan.

`server.py` has no equivalent hook at all: `ACAO: *` at line 339, and no check on
`/events` (streams every session's full content), `/message`, `/reseed`, or
`/status`.

Built and unused: `PODPROMPT_TOKEN` is minted per driver start
(`driver.mjs:3174`), injected into `opencode serve`'s env (`:3280`), and sent by
the plugin as `X-PodPrompt-Token` (`opencode-plugin.ts:53`). **The driver never
verifies it** — those are its only two occurrences. §4.1 deletes it rather than
completing it; the reasoning there is the substance of this design.

---

## 4. Design

### 4.1 `authenticate(req) -> principal`

Replace `requireControl(req) -> bool` with the shape `driver.mjs:5461` already
names. `requireControl`'s signature is wrong in a way that matters: call sites
invoke it as a bare statement and discard the result, so "turning it on" is not
in fact a one-function change.

```
principal := { kind: "local" } | null   // null = reject
```

**There is exactly one principal kind, and no bearer token anywhere.** A caller
is `local` if it arrived on the trusted transport (§4.4) and, when it presents
an `Origin`, that origin is allowlisted (§4.3).

This was initially drafted with `browser` / `plugin` / `adapter` kinds separated
by a token. That was wrong, and the reasoning is worth recording because it is
the same trap PD10 identified:

Everyone who can reach the socket is uid=you — the browser via SSH, the OpenCode
plugin, any adapter, **and the agent's Bash tool**. A token cannot separate the
last from the others: the agent reads it out of `/proc/<opencode-pid>/environ` at
the same uid. So a listener token distinguishes nothing the transport does not
already distinguish, against nobody the transport does not already stop. It
would add key material, rotation, and a second code path, to buy zero.

Accordingly `PODPROMPT_TOKEN` (`driver.mjs:3174`) is **deleted**, along with its
injection at `:3280` and the `X-PodPrompt-Token` header in
`opencode-plugin.ts:53`. It is minted and sent today but never verified, and its
comment at `:3170` claims it identifies the plugin "as a local-realm caller"
against agents "those routes are meant to restrain" — which it cannot do, as
`:4282` concedes. A minted-but-unchecked credential is worse than none: it reads
like a boundary to the next person.

A `peer` kind remains the extension point for cross-realm messaging, and will
need a real credential — but one carried in the *message envelope*, not on the
listener. See §9.

### 4.2 Invert the default: guard centrally, exempt explicitly

Do **not** finish the per-route audit. Check once at the top of `createServer`'s
handler, against a short allowlist of exempt paths:

```
EXEMPT = { GET /health, GET /config, OPTIONS * }
```

Everything else requires a principal. Three reasons this beats finishing the
audit:

- It closes all 20 unguarded routes in one edit instead of twenty.
- **New routes are guarded by default.** The current shape fails *open* when an
  author forgets — which is precisely what happened to 20 of 27 routes. A
  scheme whose failure mode is "silently unauthenticated" will fail that way
  again.
- The exemption list becomes a short reviewable artifact naming what is
  deliberately public.

Same inversion in `server.py`'s `do_GET`/`do_POST` dispatch. Exempt there:
`GET /` (the page itself) and `GET /config` (the browser needs `driverPort`
before it can talk to anything).

### 4.3 Layer 1 — Origin/Host validation

Independent of everything else, and worth shipping on its own:

- Drop `ACAO: *`. Reflect an allowlisted origin or send no CORS header.
- Validate the `Host` header against the expected host:port (anti-DNS-rebinding).
- Reject non-allowlisted `Origin` on **all** non-exempt routes, checked on the
  actual request — *not* on preflight, which simple requests skip entirely.
- Require a custom header (`X-PodPrompt-Client`) on mutating routes. This forces
  a preflight, making CORS enforcement actually apply. Cheap, and it closes the
  `text/plain` simple-request hole directly.

Allowlist is derived from the configured ports: `http://localhost:<port>` and
`http://127.0.0.1:<port>`.

### 4.4 Layer 2 — transport

The transport boundary differs by environment because the *environment* differs,
not because there are two auth designs. Origin/Host checks (§4.3) are identical
in both.

**A TCP port has no owner and no permission bits.** There is no such thing as
"port 7844 belongs to uid 1000": `connect()` to `127.0.0.1:7844` performs no
access check whatsoever. Binding to `127.0.0.1` restricts which *interface*, not
which *user*, and every user on a host shares one loopback. So on a shared node:

```
bob@node$ curl http://127.0.0.1:7844/sessions          # reads every transcript
bob@node$ curl -X POST http://127.0.0.1:7844/prompt …  # drives the agents
```

**A Unix socket is a file.** `connect()` runs the same permission check as
opening one: write permission on the socket, and search (`x`) on every directory
in its path. Inside a 0700 directory the caller is refused by the kernel, before
reaching our process at all:

```
bob@node$ curl --unix-socket …/driver.sock http://x/sessions
curl: (7) Couldn't connect … Permission denied
```

| | Local (Docker) | Shared node (Apptainer) |
|---|---|---|
| `PODPROMPT_LISTEN` | `tcp` | `unix` |
| Boundary | `-p 127.0.0.1:` publish from a private netns | socket in a 0700 dir (§4.6) |
| Sound because | **you are the only user on the laptop** | kernel-enforced file permissions |

Be precise about what the namespace buys, because an earlier draft of this
document overstated it. The container binds `0.0.0.0` inside *its own* netns — a
different loopback from the host's — and only the explicit `-p 127.0.0.1:`
publish crosses over. **That buys LAN isolation, not user isolation.** The host
port it publishes still has no owner, so another local user on the laptop could
reach it. What makes local use safe is that there is no such user — a property
of the situation, not of the technology. This is exactly why a shared node
changes the answer, and the document should not imply the namespace is doing
work it is not.

Node supports `server.listen(path)` natively. Python needs an `HTTPServer`
subclass setting `address_family = AF_UNIX` — roughly 15 lines.

**Safety property — fail closed:** refuse to start in `tcp` mode when the
process is not in a private network namespace. That is the actual dangerous
configuration, and it should be unreachable by accident rather than a footgun
the operator must remember not to fire.

### 4.5 Socket mode has four HTTP clients to convert

This is the real cost of the design and the main implementation risk.

**A browser cannot dial a Unix socket, and this is not something we can code
around.** A browser's only way to express a destination is a URL, whose
authority component encodes a host and a port; there is no grammar for a
filesystem path, no `http+unix://` scheme, and no API to supply one
out-of-band. `curl --unix-socket` and Bun's `fetch(url, {unix})` exist because
those are libraries that can take the path as a separate argument. A browser
has no such channel.

That is the whole reason `tcp` mode must remain for local use: remotely, SSH
sits in the path and performs the TCP→`AF_UNIX` translation (§5); locally,
nothing does.

| Client | Call sites | Conversion |
|---|---|---|
| `driver.mjs` → `server.py` | `VIEWER_MESSAGE_URL`, `VIEWER_STATUS_URL`, `/reseed` | `http.request({ socketPath })` is built into Node. Easy. |
| `server.py` → driver | `/session-history` via `urllib.request.urlopen` (`server.py:301`) | Needs a small `AF_UNIX` `HTTPConnection`/opener. **This one was missed in the first draft of this table** — it is the seeding path, so losing it would not break a turn, it would silently stop transcripts from loading. |
| `opencode-plugin.ts` → driver | `fetch()` at `:54` | Bun's `fetch` takes a `unix` option (OpenCode 2.2.7 runs Bun 1.4.4, which has it). Gated on an env var so tcp mode is byte-for-byte unchanged. **Cannot be exercised without a live OpenCode session — the one item here not covered by a test.** |
| Browser → both | `viewer.html` | None. Reaches TCP locally, or the SSH forward remotely. `viewer.html` is untouched either way. |

A fifth client deliberately **stays on TCP**: `driver.mjs` → `opencode serve` on
`127.0.0.1:<opencodePort>`. On a shared node that port is reachable by other
local users, exactly like the driver's own would be — but unlike the driver's,
it is protected by `OPENCODE_SERVER_PASSWORD`, which OpenCode actually checks
on every request. That is a real credential guarding a loopback port, and it is
why that password survived the deletion of `PODPROMPT_TOKEN`: the difference
between the two is whether anybody verifies them.

If the plugin conversion proves unworkable on some OpenCode version, the
fallback is **not** a token-protected TCP port — under Apptainer the plugin and
any other local user share one network namespace, so such a port is exposed to
exactly the principal we are defending against. The fallback is to route plugin
traffic through the driver's existing in-process path, as Claude Code's tools
already do (`driver.mjs:5456`).

### 4.6 Where the socket lives

Not `/run/user/$UID` unconditionally. Three environment facts rule that out as
a hardcoded path:

1. **`/run/user/$UID` is created by `systemd-logind` and destroyed when the
   user's last login session ends.** PodPrompt on a remote node runs detached
   under `tmux`, so logging out is the *normal* case — the socket directory
   would be removed from under a running session. `loginctl enable-linger`
   prevents this, but it is a site/admin-dependent setting we cannot assume.
2. **An `AF_UNIX` socket generally cannot be bound on NFS.** Fermilab home
   directories are NFS, so `$HOME/.podprompt/sock` is not a safe fallback — it
   may fail outright at `bind()`.
3. It is simply absent in some containers — verified in the current PodPrompt
   image, where `XDG_RUNTIME_DIR` is unset and `/run/user` does not exist.

Resolution order for the socket directory:

| Order | Path | Condition |
|---|---|---|
| 1 | `$PODPROMPT_SOCKET_DIR` | explicit override, always wins |
| 2 | `$XDG_RUNTIME_DIR/podprompt` | only if the variable is set *and* the directory exists |
| 3 | `/tmp/podprompt-$UID` | fallback; local disk or tmpfs, survives logout |

Create it 0700 and **verify mode and ownership after creation, failing closed if
either is wrong.** A pre-existing directory planted by another user is the
obvious attack on option 3, and it is the one case where the fallback could
silently hand the socket to someone else.

A 0700 directory you own inside sticky-bit `/tmp` is exactly as sound as one in
`/run/user`: the permission check that matters is on the directory itself, not
on its parent.

Under Apptainer this path must be bound into the container explicitly — it is
not mounted by default.

---

## 5. SSH access

SSH is what makes socket mode usable from a browser at all. It performs the
TCP→`AF_UNIX` translation that the browser cannot:

```
  LAPTOP                                    SHARED NODE

  browser ──TCP──> localhost:7843
                   (ssh client listens)
                          │
                          └──encrypted channel──> sshd  (running as YOU)
                                                    │
                                                    └─AF_UNIX connect()─> viewer.sock
                                                                          (0700 dir)
```

**The browser never dials the socket — `sshd` does**, as your uid, so the
permission check passes. The browser speaks plain TCP to `localhost:7843` on
your laptop, where you are the only user.

```
Host ppnode
  HostName <node>
  LocalForward 7843 <PODPROMPT_SOCKET_DIR>/viewer.sock
  LocalForward 7844 <PODPROMPT_SOCKET_DIR>/driver.sock
  ExitOnForwardFailure yes
  ServerAliveInterval 30
```

(`<PODPROMPT_SOCKET_DIR>` resolved per §4.6 — the launcher should print the
resolved paths at startup so this stanza can be copied without guessing.)

Both ports must be forwarded, to the same local numbers: `viewer.html:5576`
derives the driver's address as
`${location.protocol}//${location.hostname}:${cfg.driverPort}`. A single-port
reverse proxy cannot work without patching that line.

The property that makes this design cheap: over the tunnel the browser sees
`localhost:7843` and `localhost:7844`, so **the Layer 1 allowlist works remotely
with no remote-specific case.** One trust model, not two.

`ServerAliveInterval` matters more than usual — the viewer holds long-lived SSE
connections, and an idle-timing-out tunnel presents as a frozen UI.

---

## 6. Remote control: adapters, not listeners

Design constraint for future remote-control channels (Telegram, cloud relay,
mobile): **the driver stays socket-only; each channel is a separate local
process that connects outbound and injects over the socket.**

```
Telegram    --outbound poll-->  adapter  --unix socket-->  driver
cloud relay --outbound ws---->  adapter  --unix socket-->  driver
laptop      --ssh tunnel------------------------------->  driver
```

- The driver's attack surface stays at zero regardless of how many channels
  exist. A new channel is a new process, not a new hole in the control plane.
- Each channel uses its protocol's native auth, rather than a PodPrompt token
  that would have to be strong enough for the open internet.
- Outbound traversal: on a lab node an inbound endpoint is likely unreachable
  from outside the site network anyway. For that environment this is closer to
  mandatory than tidy.

**Note for whoever builds the first adapter:** its own allowlist (e.g. Telegram
chat ID) becomes the real authentication boundary. Whoever can message the bot
drives the agents. That is where this class of tool is usually breached.

---

## 7. Rollout

Two commits, independently useful, in this order.

**Commit 1 — Origin/Host validation + central guard inversion.** Fixes a live
exposure on a laptop today. No new configuration, no transport change, no
behaviour change for a correctly-behaving browser. Lands `authenticate()`
returning `local` on transport+Origin, and deletes `PODPROMPT_TOKEN` and the
plugin's `X-PodPrompt-Token` header as unverified dead weight.

**Commit 2 — Unix socket listen mode.** `PODPROMPT_LISTEN`, the `AF_UNIX`
subclass in `server.py`, the client conversions in §4.5, socket-directory
resolution and ownership checks in §4.6, fail-closed check.

Commit 1 is worth shipping even if the Apptainer deployment never happens.

**Not in either commit: `bin/podprompt` wiring.** No launcher path sets
`PODPROMPT_LISTEN=unix` yet, because the only runtime that needs it is
Apptainer and that work is deferred. Threading it through `docker run` would be
wrong on its own terms — a socket inside a Docker container is not reachable by
a browser on the host, since there is no ssh hop to translate TCP to
`AF_UNIX`. So socket mode currently has exactly one entry point,
`start-viewer.sh` with the environment set, which is what the Apptainer runtime
will use. The capability is complete and tested; what is missing is a caller.

---

## 8. Test plan

Against `node --test` convention alongside the existing `*.test.mjs`:

- A cross-origin `POST /prompt` with `Content-Type: text/plain` is **rejected**
  (the simple-request bypass — the specific hole being closed).
- A request with no `Origin` is rejected on every non-exempt route.
- Enumerate routes and assert each is either guarded or in `EXEMPT`. **This is
  the regression test that matters**: it is what prevents a repeat of 20-of-27,
  and it fails loudly when a new route is added without classification.
- Mismatched `Host` is rejected (rebinding).
- Socket mode: server comes up on the path, directory is 0700, and **no TCP port
  is listening** — assert the negative, since a stray TCP bind is the failure
  that would silently undo the whole design.
- Socket mode round-trips `driver.mjs` → `server.py` and plugin → driver (§4.5).
- Socket directory resolution (§4.6) picks each of the three options under the
  right conditions, including skipping `$XDG_RUNTIME_DIR` when it is set but the
  directory does not exist.
- **Startup fails closed when the socket directory already exists with the wrong
  mode or a different owner** — the planted-directory attack on the `/tmp`
  fallback, and the one case where a bad fallback silently hands the socket to
  another user.
- Fail-closed: `PODPROMPT_LISTEN=tcp` outside a private netns exits non-zero.
- No occurrence of `PODPROMPT_TOKEN` or `X-PodPrompt-Token` remains in the tree.

---

## 9. Explicitly out of scope

- **Principal 3.** The agent runs as the same uid and reads any secret from
  `/proc`. A real boundary needs uid separation. PD10's analysis stands.
- **Cross-realm peer auth.** `authorizeDelivery` (`driver.mjs:1609`) refuses
  unless both ends are `LOCAL_REALM`. A `peer` principal needs an identity
  carried in the message envelope, not a listener credential — a socket proves
  "uid 1000 on this box," which says nothing about "agent X in realm Y." That is
  a separate design, and it is needed whether or not this one lands.
- **TLS.** SSH provides the encrypted channel. Adding TLS would mean certificate
  management for no gain over the tunnel.
- **Containerization / Apptainer / SL7.** Deferred by agreement; tracked
  separately. Nothing here depends on it, and §4.4's `tcp` mode keeps the
  existing Docker path working unchanged.
