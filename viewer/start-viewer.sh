#!/bin/sh
# Entrypoint for --viewer.
#
# Launches, in the background, everything --viewer needs: server.py (the
# browser-facing broadcast relay) and driver.mjs (the multi-session,
# multi-backend bidirectional driver the browser talks to directly). No TUI is
# attached — the browser's input box, session picker, and multi-tab /
# multi-session support are the only interface now.
#
# The headless `opencode serve` instance driver.mjs's opencode backend talks
# to is NOT started here anymore — driver.mjs owns and supervises that child
# process itself (spawn + crash/wedge detection + backoff restart; see the
# opencode process-ownership block in driver.mjs). It is started
# unconditionally at driver startup — the driver registers BOTH backends and
# any session can request either one explicitly (the browser's "+ New chat"
# picker does this), so the opencode backend needs to be reachable
# regardless of which backend is currently preselected there. This used to
# be the missing piece: nothing ever started `opencode serve` inside the
# container, so picking opencode from the new-chat picker assumed a process
# that never existed. Loopback-only (127.0.0.1) and not published to the host —
# driver.mjs is the only thing that talks to it, and they share this
# container's network namespace.
#
# No XDG_*_HOME overrides needed here: podprompt bind-mounts this host's
# own ~/.config/opencode, ~/.local/share/opencode, ~/.local/state/opencode,
# and ~/.cache/opencode directly onto opencode's own real default paths
# inside the container (see `opencode debug paths`), so credentials/config/
# sessions created via `opencode auth login` (either through that serve
# instance, or through `./podprompt --opencode`'s own TUI, which
# gets the identical mounts) persist across container restarts in their own
# standard host locations — independent of Claude Code's own ~/.claude and
# of PodPrompt's own ~/.local/{share,state}/podprompt, not nested inside
# either.
#
# A cold `opencode serve` takes ~4-8s to start serving a full response (its
# HTTP server binds sooner; the model-picker-relevant /config/providers
# endpoint is gated on the litellm plugin's live provider discovery and lags
# further behind). Not specifically waited on here: the driver spawns it and
# every fetch the browser can trigger retries through that window, and the
# very first thing that might race it is the /sessions poll loop, which
# already treats a backend failing to respond as an expected, self-healing,
# log-once condition (see driver.mjs's backendSessionsFailing) rather than a
# fatal error.
#
# The app's own files are found RELATIVE TO THIS SCRIPT, not under $HOME.
#
# They used to be $HOME-relative, which was itself a fix: the path was once
# hardcoded to /home/claude/... and broke silently when the container's OS user
# was renamed. $HOME-relative survived that, but it still assumed the app lives
# inside somebody's home directory. Under Apptainer it does not — the runtime
# prefix is bind-mounted read-only at /opt/podprompt (see
# design/containerization.md) and --no-home means $HOME is not even there.
#
# Self-relative covers both: in the Docker image this script sits in
# $HOME/.local/share/podprompt/viewer/ and resolves to exactly the same place
# it always did, so nothing about that deployment changes.
#
# $HOME is still used below for LOGS and for per-backend state, which really
# are the user's and really are bind-mounted.
# Symlinks are followed first. The runtime prefix links this script into its
# own bin/ (so one directory can be put on PATH), and $0 is then that link —
# dirname of which is bin/, where server.py and driver.mjs are not. Same
# reasoning, and same loop, as bin/podprompt's resolve_self_dir; `readlink -f`
# is avoided because this is /bin/sh and a relative link target has to be
# resolved against the link's own directory, not the caller's cwd.
_self="$0"
while [ -L "$_self" ]; do
    _target="$(readlink "$_self")"
    case "$_target" in
        /*) _self="$_target" ;;
        *)  _self="$(dirname -- "$_self")/$_target" ;;
    esac
done
SELF_DIR="$(CDPATH= cd -- "$(dirname -- "$_self")" && pwd)"

# ── persistent logs ────────────────────────────────────────────────────────
# Until 2026-11-10 both services wrote only to the container's terminal and
# nowhere else, so when something went wrong during an unattended overnight run
# the only record was host scrollback: easy to lose, impossible to grep, and
# gone entirely once the container restarts. Diagnosing the turn-reservation
# race that day had to be done from Claude Code's own transcripts instead,
# which happen to timestamp tool errors — luck, not design.
#
# Both streams are timestamped and tee'd, so the terminal behaves exactly as
# before while a durable copy accumulates. One previous run is kept (.log.1),
# because the failure you want to read about is usually the one that made you
# restart.
# Logging must never be able to take a service down with it. If the directory
# cannot be created or written, `tee` would exit immediately and the service
# would take SIGPIPE on its next line of output — turning a diagnostics problem
# into an outage, which is precisely the wrong trade. So writability is probed
# up front and logging degrades to a plain pass-through if it fails.
PODPROMPT_LOG_DIR="$HOME/.local/state/podprompt/logs"
PODPROMPT_LOGGING=0
if mkdir -p "$PODPROMPT_LOG_DIR" 2>/dev/null \
   && : > "$PODPROMPT_LOG_DIR/.probe" 2>/dev/null; then
    rm -f "$PODPROMPT_LOG_DIR/.probe"
    PODPROMPT_LOGGING=1
    for _f in driver server; do
        if [ -f "$PODPROMPT_LOG_DIR/$_f.log" ]; then
            mv -f "$PODPROMPT_LOG_DIR/$_f.log" "$PODPROMPT_LOG_DIR/$_f.log.1"
        fi
    done
else
    echo "[start-viewer] $PODPROMPT_LOG_DIR is not writable; continuing without file logs" >&2
fi

# ── socket directory (PODPROMPT_LISTEN=unix only) ──────────────────────────
# Resolved HERE, once, and exported to both children, so server.py and
# driver.mjs cannot disagree about where the sockets are. The alternative —
# each resolving independently — is the same rule implemented twice in two
# languages, which is how the guard's default-port handling drifted before a
# shared test table caught it.
#
# NOT $XDG_RUNTIME_DIR unconditionally. systemd-logind deletes /run/user/$UID
# when the user's last login session ends, and on a remote node this runs
# detached under tmux, so logging out is the normal case rather than an exotic
# one. $HOME is no good either: an AF_UNIX socket generally cannot be bound on
# NFS, which is exactly what home is on the clusters this mode exists for. So
# /tmp is the fallback — local, always present, and surviving logout. Its
# world-writability is irrelevant: what matters is the 0700 directory inside
# it, which is checked below.
if [ "${PODPROMPT_LISTEN:-tcp}" = "unix" ]; then
    # $XDG_RUNTIME_DIR only if it will SURVIVE LOGOUT, which is not the same as
    # existing: logind deletes /run/user/$UID at last logout unless lingering
    # is on, and this runs detached under tmux precisely so you can log out.
    # Measured on the target node: present, 0700, correctly owned, Linger=no.
    if [ -n "$PODPROMPT_SOCKET_DIR" ]; then
        _sockdir="$PODPROMPT_SOCKET_DIR"
    elif [ -n "$XDG_RUNTIME_DIR" ] && [ -d "$XDG_RUNTIME_DIR" ] \
         && loginctl show-user "$(id -un)" -p Linger 2>/dev/null | grep -q '=yes'; then
        _sockdir="$XDG_RUNTIME_DIR/podprompt"
    else
        _sockdir="/tmp/podprompt-$(id -u)"
    fi

    if ! mkdir -p "$_sockdir" 2>/dev/null; then
        echo "[start-viewer] cannot create socket directory $_sockdir" >&2
        exit 1
    fi
    chmod 700 "$_sockdir" || exit 1

    # The fallback lives in world-writable /tmp, so a directory that is already
    # there might belong to somebody who got in first — and putting our sockets
    # inside it would hand them the control plane, the exact thing the socket
    # was chosen to prevent. Ownership is the check that matters; mode alone
    # would pass on a 0700 directory owned by another user.
    _sockowner=$(stat -c '%u' "$_sockdir" 2>/dev/null || echo "")
    if [ -n "$_sockowner" ] && [ "$_sockowner" != "$(id -u)" ]; then
        echo "[start-viewer] refusing $_sockdir: owned by uid $_sockowner, not $(id -u)." >&2
        echo "[start-viewer] remove it, or set PODPROMPT_SOCKET_DIR." >&2
        exit 1
    fi

    PODPROMPT_VIEWER_SOCKET="$_sockdir/viewer.sock"
    PODPROMPT_DRIVER_SOCKET="$_sockdir/driver.sock"
    export PODPROMPT_VIEWER_SOCKET PODPROMPT_DRIVER_SOCKET
    # ssh runs on the HOST and can only open a host path. Under Apptainer the
    # socket directory is bound to a fixed container path, so $_sockdir is not
    # what the user must type — the launcher passes the host path here for the
    # hint. Equal to $_sockdir everywhere else, so this costs nothing.
    _hintdir="${PODPROMPT_SOCKET_HINT_DIR:-$_sockdir}"
    echo "[start-viewer] unix sockets in $_sockdir"
    echo "[start-viewer] ssh -N -L ${VIEWER_PORT:-7843}:$_hintdir/viewer.sock -L ${VIEWER_DRIVER_PORT:-7844}:$_hintdir/driver.sock <host>"
    echo "[start-viewer] then open http://localhost:${VIEWER_PORT:-7843}"
fi

# tee to the file when logging is available, otherwise just pass the stream
# through untouched. Keeps the pipeline shape identical either way.
logto() {
    if [ "$PODPROMPT_LOGGING" = 1 ]; then tee -a "$1"; else cat; fi
}

# Prefix every line with a UTC timestamp. python3 is already a hard dependency
# here (it runs server.py), whereas Debian's default awk is mawk, which has no
# strftime() — so this is the portable choice inside this image. -u keeps it
# unbuffered so a crash does not swallow the last few lines.
stamp() {
    python3 -u -c 'import sys,datetime
for line in sys.stdin:
    sys.stdout.write(datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3]+"Z "+line)'
}

python3 "$SELF_DIR/server.py" --port "${VIEWER_PORT:-7843}" --driver-port "${VIEWER_DRIVER_PORT:-7844}" 2>&1 | stamp | logto "$PODPROMPT_LOG_DIR/server.log" &

# driver.mjs no longer takes a pinned session id at all: it creates
# per-session state lazily the first time a prompt actually arrives for a
# given session id (browser-chosen — either freshly minted client-side for
# "new chat" or picked from the sessions panel), so there's nothing to
# pre-seed here, unlike the single-session driver this replaced. That also
# means any --session-id/--resume/--continue/--fork-session/-r/-c passed
# through to this script (from pinning the CONTAINER's own launch, e.g.
# `./podprompt --viewer --resume <id>`) is simply irrelevant now — those
# flags only ever meant anything to the TUI process this script used to
# also launch, which doesn't exist in viewer mode at all anymore.
#
# No --backend flag anymore either: podprompt's own --claude/--opencode
# now only ever select a direct TUI launch (a different, mutually exclusive
# interface from --viewer, which this script is the entrypoint for) — there
# is no more command-line "default backend" for the viewer. driver.mjs
# resolves each session's own real, fixed backend itself (see its
# sessionIdToBackend cache) and remembers whichever backend the new-chat
# picker was last used with for its own pre-selected radio button
# (defaultBackendId(), backed by viewer-last-backend.json) — neither needs
# anything from this launch script.
node "$SELF_DIR/driver.mjs" \
    --port "${VIEWER_DRIVER_PORT:-7844}" \
    --viewer-port "${VIEWER_PORT:-7843}" \
    --cwd "$(pwd)" \
    --opencode-port "${OPENCODE_PORT:-7845}" 2>&1 | stamp | logto "$PODPROMPT_LOG_DIR/driver.log" &

# Foreground is a plain `wait` on both background jobs, so the container's
# lifetime tracks the actual services. (The opencode serve child lives under
# driver.mjs and is killed when the driver exits; driver.mjs itself also
# passes SIGTERM on to it in its own process.on("exit") hook.)
wait
