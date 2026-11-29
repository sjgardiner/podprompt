#!/bin/sh
# Probe a remote machine for a PodPrompt/Apptainer deployment.
#
#   ./probe-remote.sh [DIR ...]
#
# DIR arguments are the directories you intend to mount read-only — the ones
# holding your compiled binaries. Section 5 is the one that decides the design,
# and it needs them. Everything else runs regardless.
#
# Read-only: looks, runs nothing of yours, writes only under $TMPDIR.
#
# WHAT IT IS FOR. Three decisions depend on facts about the target host that
# cannot be guessed from a laptop:
#
#   1. Can a SIF be built there at all (subuid/fakeroot), or must one be built
#      elsewhere and copied, or a stock image used unmodified?
#   2. Does the agent's model API reach the outside world, or is an internal
#      gateway mandatory?
#   3. DO THE BINARIES ACTUALLY NEED SL7? This is the big one. glibc is
#      backward compatible, so something built on SL7 usually runs on AL9; what
#      breaks is peripheral libraries that AL9 dropped (libcrypt.so.1,
#      libssl.so.10, ncurses5...). If `ldd` resolves everything, the container
#      can be a modern AL9 one and no SL7 is needed anywhere. If it does not,
#      the base has to be SL7. Guessing this wrong costs a rebuild of the
#      entire image.

say() { printf '\n== %s ==\n' "$1"; }
have() { command -v "$1" >/dev/null 2>&1; }

# UPS nests products/<name>/<version>/<qualifier>/bin/<exe> — five levels
# before anything executable — so a shallow search reports "nothing here" about
# a tree full of binaries. Shared by sections 5 and 6 so they cannot disagree
# about what they are looking at; they did once, and section 6 silently skipped
# every run while section 5 printed pages.
find_executables() {
    _dir="$1"; _max="${2:-8}"
    find "$_dir" -maxdepth 6 -type d -name bin 2>/dev/null | head -4 \
        | while read -r _bd; do
              find "$_bd" -maxdepth 1 -type f -perm -u+x 2>/dev/null | head -4
          done | head -"$_max"
}

# ── Run this on the BARE HOST, not inside a container ───────────────────────
# Section 5 asks "do these binaries work OUTSIDE SL7?". Run inside an SL7
# container it answers "everything resolves" — which is true, trivially, and
# the opposite of what was being asked. That is a successful-looking run that
# produces a design-breaking wrong answer, so it is refused rather than
# warned about.
if [ -n "$APPTAINER_CONTAINER$SINGULARITY_CONTAINER" ]; then
    cat >&2 <<EOF
REFUSING TO RUN: this is inside a container.

  container: ${APPTAINER_CONTAINER:-$SINGULARITY_CONTAINER}

Sections 1-4 would describe the container rather than the host, and section 5
would report that your SL7 binaries resolve their libraries — inside SL7. They
do. That is not the question; the question is whether they resolve WITHOUT it.

Exit to the bare AL9 host and run it there. Section 6 enters a container for
you, which is the controlled version of the same comparison.

Override with PROBE_FORCE=1 only if you know why you want the container's view.
EOF
    [ "$PROBE_FORCE" = 1 ] || exit 2
    echo "PROBE_FORCE=1 — continuing inside the container anyway." >&2
fi

say "1. identity and host"
id
echo "HOME=$HOME  (fs type: $(stat -f -c '%T' "$HOME" 2>/dev/null || echo '?'))"
echo "os: $(cat /etc/redhat-release 2>/dev/null || grep -h PRETTY_NAME /etc/os-release 2>/dev/null | cut -d'"' -f2)"
echo "glibc: $(ldd --version 2>/dev/null | head -1)"
echo "other users logged in: $(who 2>/dev/null | awk '{print $1}' | sort -u | tr '\n' ' ')"

say "2. apptainer capability"
if have apptainer || have singularity; then
    APP=$(command -v apptainer || command -v singularity)
    echo "binary: $APP"
    "$APP" --version 2>&1
    ls -l "$(readlink -f "$APP")" 2>/dev/null | awk '{print "perms:", $1, $3, $4}'
    case "$(ls -l "$(readlink -f "$APP")" 2>/dev/null)" in
        *rws*) echo "mode: SETUID install" ;;
        *)     echo "mode: non-setuid (unprivileged/userns)" ;;
    esac
else
    echo "NO apptainer/singularity on PATH — everything below in this section is moot"
fi
echo "user namespaces allowed: $(cat /proc/sys/user/max_user_namespaces 2>/dev/null || echo '?')"
if grep -q "^$(id -un):" /etc/subuid 2>/dev/null; then
    echo "subuid: present -> --fakeroot builds MAY work"
else
    echo "subuid: ABSENT -> cannot build a SIF here; build elsewhere and copy, or use a stock image"
fi
echo "/dev/fuse: $(ls -l /dev/fuse 2>/dev/null || echo 'absent')"
echo "squashfuse: $(command -v squashfuse || echo 'absent')"

say "3. egress"
# api.anthropic.com decides whether the internal LiteLLM gateway is optional or
# mandatory. The registry URLs decide whether section 6 can pull an image and
# whether the image can be BUILT anywhere with a network, as opposed to
# assembled from local parts. 405 from the Anthropic endpoint is a PASS — it
# means we reached it and it rejected an unauthenticated GET, which is correct.
for url in https://api.anthropic.com/v1/messages \
           https://registry-1.docker.io/v2/ \
           https://registry.npmjs.org/ \
           https://unofficial-builds.nodejs.org/; do
    printf '  %-42s %s\n' "$url" \
        "$(curl -sS -o /dev/null -m 10 -w '%{http_code}' "$url" 2>&1 || echo FAILED)"
done
echo "  (000/FAILED = blocked. 2xx/3xx/4xx = reachable.)"

say "4. runtime bits"
echo "XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-(unset)}"
ls -ld "/run/user/$(id -u)" 2>&1
echo "lingering (survives logout): $(loginctl show-user "$(id -un)" -p Linger 2>/dev/null || echo '?')"
echo "tmux: $(command -v tmux || echo absent)   screen: $(command -v screen || echo absent)"
# grep -c exits 1 when it counts zero, which would fire a `||` fallback on the
# perfectly good answer "none".
echo "ports 7840-7849 in use: $( { ss -ltn 2>/dev/null || true; } | grep -cE ':784[0-9]' || true)"
echo "cvmfs: $( { ls /cvmfs 2>/dev/null || true; } | head -3 | tr '\n' ' ')"

say "5. BINARY COMPATIBILITY — does anything actually need SL7?"
if [ "$#" -eq 0 ]; then
    echo "No directories given. Re-run as:  $0 /path/to/bin [/another/path ...]"
else
    for d in "$@"; do
        echo "--- $d ---"
        if [ ! -d "$d" ]; then echo "  not a directory"; continue; fi

        # UPS nests deeply — products/<name>/<version>/<qualifier>/bin/<exe> is
        # five levels before you reach anything executable — so a shallow
        # search reports "nothing here" about a tree full of binaries. Look for
        # bin/ directories first, which is both faster and more accurate than
        # walking every file under a CVMFS repo.
        bins=$(find_executables "$d" 8)
        if [ -z "$bins" ]; then
            echo "  no executables found under $d (searched 7 levels)"
            echo "  is the repo actually mounted? autofs only shows what has been touched:"
            echo "    ls $d  >/dev/null  then re-run"
            continue
        fi

        for b in $bins; do
            case "$(head -c 4 "$b" 2>/dev/null)" in
                *ELF*) ;;
                *) continue ;;                 # scripts tell us nothing here
            esac
            maxglibc=$( { readelf -V "$b" 2>/dev/null || objdump -T "$b" 2>/dev/null; } \
                | grep -oE 'GLIBC_[0-9]+\.[0-9]+(\.[0-9]+)?' | sort -u -V | tail -1 )
            missing=$(ldd "$b" 2>/dev/null | grep 'not found' | awk '{print $1}' | tr '\n' ' ')
            printf '  %-34s needs %-12s %s\n' \
                "$(basename "$b")" "${maxglibc:-?}" \
                "${missing:+MISSING: $missing}"
        done
    done
    echo
    echo "  READING THIS — and the UPS caveat matters more than the numbers:"
    echo
    echo "  If the MISSING list is full of PRODUCT libraries — libart_*, libCore.so,"
    echo "  libRIO.so, libboost_*.so.1.5x, libCLHEP*, libcetlib, libfhiclcpp — then this"
    echo "  section has told you NOTHING about AL9. UPS products resolve those only"
    echo "  after \`setup\` puts them on LD_LIBRARY_PATH, so a bare ldd shows them"
    echo "  missing on SL7 too. Same for \"needs GLIBC_2.2.5\": those are thin launcher"
    echo "  executables that barely touch glibc."
    echo
    echo "  The real test for a UPS product is FUNCTIONAL, inside a container:"
    echo "    apptainer exec -B /cvmfs <image> bash -lc \\"
    echo "      'source /cvmfs/<exp>.opensciencegrid.org/products/setups; setup <prod> <ver> -q <qual>; <exe> --version'"
    echo
    echo "  Only when the MISSING list is SYSTEM libraries (libcrypt.so.1, libssl.so.10,"
    echo "  libtinfo.so.5, libtiff.so.5) does the base-image question turn on it:"
    echo "   - nothing missing, needs <= host glibc -> AL9 is enough, no SL7 anywhere."
    echo "   - a short system-library list          -> AL9 + compat packages."
    echo "   - long or exotic, or needs > host      -> the base has to be SL7."
fi

say "6. the same binaries inside a stock AL9 container"
# The decisive test: if they run in a plain AL9 container, an AL9-based
# PodPrompt image runs them too and the SL7 question goes away entirely.
#
# NOTE ON "docker://". That is a REGISTRY URI, not a dependency. Apptainer
# speaks the OCI registry protocol itself: it fetches the layers and converts
# them to a SIF in userspace. No Docker daemon, no root, nothing to install.
# It does need egress to a registry, which is what section 3 checks — and
# where that is blocked, an already-unpacked CVMFS image works with no network
# at all, which is the usual arrangement on a lab cluster.
#
# Override the image with:  PROBE_AL9_IMAGE=/cvmfs/.../el9-image ./probe-remote.sh ...
if [ "$#" -eq 0 ]; then
    echo "skipped (no directories given)"
elif ! have apptainer && ! have singularity; then
    echo "skipped (no apptainer)"
else
    APP=$(command -v apptainer || command -v singularity)

    img="$PROBE_AL9_IMAGE"
    if [ -z "$img" ]; then
        # Prefer a local unpacked image over anything needing the network.
        for cand in \
            /cvmfs/singularity.opensciencegrid.org/fermilab/fnal-wn-el9:latest \
            /cvmfs/singularity.opensciencegrid.org/almalinux/almalinux:9 \
            /cvmfs/unpacked.cern.ch/registry.hub.docker.com/almalinux:9
        do
            [ -e "$cand" ] && { img="$cand"; break; }
        done
    fi
    [ -z "$img" ] && img="docker://almalinux:9"
    echo "image: $img"
    case "$img" in
        docker://*) echo "  (pulled by apptainer itself — no Docker, no root)" ;;
        *)          echo "  (local unpacked image — no network needed)" ;;
    esac

    binds=""
    for d in "$@"; do [ -d "$d" ] && binds="$binds -B $d:$d:ro"; done
    first=$(find_executables "$1" 1)
    if [ -z "$first" ]; then
        echo "skipped (no executable found to test)"
    else
        echo "testing: ldd $first"
        # shellcheck disable=SC2086
        if ! "$APP" exec $binds "$img" ldd "$first" 2>&1 | grep -E 'not found|=>' | head -14; then
            echo "  (could not run — see the error above; if it is a pull failure,"
            echo "   re-run with PROBE_AL9_IMAGE pointing at a local image)"
        fi
        echo
        echo "  Any 'not found' is a library an AL9-based image would have to supply."
        echo "  Usually fixable: libcrypt.so.1 -> libxcrypt-compat, libssl.so.10 ->"
        echo "  compat-openssl11, libtinfo.so.5 -> ncurses-compat-libs. If the list is"
        echo "  short and all compat-shaped, AL9 wins. If it is long or exotic, SL7."
    fi
fi

printf '\nDone. Sections 2 (subuid), 3 (egress) and 5/6 (binaries) are the ones that decide the design.\n'
