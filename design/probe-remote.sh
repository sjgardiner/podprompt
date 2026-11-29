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

say "3. egress (does the agent reach a model API?)"
for url in https://api.anthropic.com/v1/messages https://registry.npmjs.org/ https://unofficial-builds.nodejs.org/; do
    printf '  %-45s %s\n' "$url" \
        "$(curl -sS -o /dev/null -m 10 -w '%{http_code}' "$url" 2>&1 || echo FAILED)"
done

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

        # Cap the survey: a handful of binaries answer the question, and a
        # bin/ with 400 entries would bury it.
        bins=$(find "$d" -maxdepth 2 -type f -perm -u+x 2>/dev/null | head -12)
        if [ -z "$bins" ]; then echo "  no executables found"; continue; fi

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
    echo "  READING THIS:"
    echo "   - nothing MISSING, and 'needs' <= this host's glibc  -> AL9 base is enough; no SL7 anywhere."
    echo "   - MISSING libs (libcrypt.so.1, libssl.so.10, ncurses5...) -> try AL9 + compat packages first."
    echo "   - still missing, or needs > host glibc               -> the image base has to be SL7."
fi

say "6. the same binaries inside a stock AL9 container"
# The decisive test, and only possible where apptainer can pull. If they run
# here, an AL9-based PodPrompt image runs them too, and the whole SL7 question
# goes away.
if [ "$#" -eq 0 ]; then
    echo "skipped (no directories given)"
elif ! have apptainer && ! have singularity; then
    echo "skipped (no apptainer)"
else
    APP=$(command -v apptainer || command -v singularity)
    binds=""
    for d in "$@"; do [ -d "$d" ] && binds="$binds -B $d:$d:ro"; done
    first=$(find "$1" -maxdepth 2 -type f -perm -u+x 2>/dev/null | head -1)
    if [ -z "$first" ]; then
        echo "skipped (no executable found to test)"
    else
        echo "testing: ldd $first  inside docker://almalinux:9"
        # shellcheck disable=SC2086
        "$APP" exec $binds docker://almalinux:9 ldd "$first" 2>&1 | grep -E 'not found|=>' | head -12
        echo "(any 'not found' above is what an AL9 image would need compat packages for)"
    fi
fi

printf '\nDone. Sections 2 (subuid), 3 (egress) and 5/6 (binaries) are the ones that decide the design.\n'
