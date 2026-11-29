// Where the two servers listen, and who can reach them.
//
// WHY THIS EXISTS. A TCP port has no owner and no permission bits: connect()
// to 127.0.0.1:7844 performs no access check at all. Binding to loopback
// restricts which INTERFACE, not which USER, and every user on a host shares
// one loopback. Under Docker that is survivable — the container has its own
// network namespace, the publish is scoped to 127.0.0.1, and you are the only
// user on your laptop. Under Apptainer on a shared login node none of that
// holds: there is no network namespace, so the listener lands on the host's
// own stack, where any other logged-in user can drive it.
//
// A Unix socket is a file. connect() runs the same permission check as opening
// one, so a socket inside a 0700 directory is refused by the KERNEL, before
// reaching our process. Nothing to mint, rotate, leak into a log, or commit.
//
// See design/auth.md §4.4–4.6. origin-guard.mjs is the other half: this module
// decides who can reach the servers, that one decides who may drive them.

import { chmodSync, existsSync, mkdirSync, statSync, unlinkSync } from "node:fs";
import nodePath from "node:path";

export const SOCKET_NAMES = { viewer: "viewer.sock", driver: "driver.sock" };

// Set by Apptainer/Singularity in every container they start. Used as the
// signal for "this process shares the host's network namespace", because that
// is precisely the situation the launcher cannot paper over: under Apptainer a
// tcp listener is on the host's own stack, reachable by every other user.
//
// Deliberately an environment signal rather than a heuristic sniff of
// /proc/self/cgroup or /.dockerenv. Those guess; this is the runtime stating
// what it is.
const SHARED_NETNS_VARS = ["APPTAINER_CONTAINER", "SINGULARITY_CONTAINER"];

export function listenMode(env = process.env) {
  const raw = String(env.PODPROMPT_LISTEN || "tcp").trim().toLowerCase();
  if (raw !== "tcp" && raw !== "unix") {
    throw new Error(`PODPROMPT_LISTEN must be "tcp" or "unix", got ${JSON.stringify(raw)}`);
  }
  return raw;
}

export function sharesHostNetwork(env = process.env) {
  return SHARED_NETNS_VARS.some((name) => Boolean(env[name]));
}

// Fail closed. The dangerous configuration is tcp mode with no network
// namespace to scope it, and it should be unreachable by accident rather than
// a footgun the operator must remember not to fire. The override exists
// because a single-user node is a real case and refusing it outright would be
// us overruling someone who knows more about their host than we do — but it
// has to be typed.
export function assertListenModeIsSafe(env = process.env) {
  if (listenMode(env) !== "tcp") return;
  if (!sharesHostNetwork(env)) return;
  if (String(env.PODPROMPT_ALLOW_UNSAFE_TCP || "") === "1") return;
  throw new Error(
    "Refusing to start: PODPROMPT_LISTEN=tcp inside Apptainer/Singularity.\n" +
    "There is no network namespace here, so the control plane would listen on\n" +
    "the host's own stack with no authentication — any other user on this node\n" +
    "could read every transcript and drive the agents.\n" +
    "Use PODPROMPT_LISTEN=unix (see design/auth.md), or set\n" +
    "PODPROMPT_ALLOW_UNSAFE_TCP=1 if you are genuinely the only user here.",
  );
}

// §4.6. NOT /run/user/$UID unconditionally:
//
//   - systemd-logind DESTROYS /run/user/$UID when the user's last login
//     session ends. PodPrompt on a remote node runs detached under tmux, so
//     logging out is the normal case, and the directory would go with it.
//     `loginctl enable-linger` prevents that but is not ours to assume.
//   - An AF_UNIX socket generally cannot be bound on NFS, which rules out
//     $HOME on exactly the clusters this is for.
//   - It does not exist at all in some containers, including PodPrompt's own
//     image, where XDG_RUNTIME_DIR is unset and /run/user is absent.
//
// /tmp is the fallback precisely because it is none of those things: local,
// always present, and surviving logout. Its world-writability is irrelevant —
// what is checked is the 0700 directory inside it, not its parent.
export function resolveSocketDir({ env = process.env, uid } = {}) {
  const explicit = env.PODPROMPT_SOCKET_DIR;
  if (explicit) return { dir: explicit, source: "PODPROMPT_SOCKET_DIR" };

  // $XDG_RUNTIME_DIR is deliberately NOT consulted here, even though it exists
  // and is correctly permissioned on exactly the hosts this runs on.
  //
  // logind deletes /run/user/$UID when the user's last login session ends
  // unless lingering is enabled, and PodPrompt runs detached under tmux
  // precisely so the user CAN log out — so on a Linger=no host the sockets
  // would be deleted from under a live session. Measured on the target node:
  // the directory is present, 0700, correctly owned, and Linger=no. Existence
  // is the wrong test; persistence is the question.
  //
  // Answering it needs `loginctl`, which the shell callers (bin/podprompt and
  // start-viewer.sh) run before this is ever reached — they pass the resolved
  // path in. This function is the fallback for running driver.mjs by hand, so
  // it takes the durable option rather than shelling out to re-derive one.
  // Pass PODPROMPT_SOCKET_DIR to override.
  return { dir: `/tmp/podprompt-${uid}`, source: "fallback" };
}

// Create 0700 and VERIFY, because the fallback is in a world-writable
// directory: another user who got there first could have planted a directory
// we would otherwise happily put our sockets in. Ownership is the check that
// matters — mode alone would pass on a 0700 directory owned by someone else.
export function prepareSocketDir(dir, { uid } = {}) {
  // Checked before mkdir so a file sitting where the directory belongs reports
  // itself as that, rather than as mkdir's bare EEXIST — which says a name is
  // taken without saying by what, and sent an earlier version of this looking
  // in the wrong place.
  if (existsSync(dir) && !statSync(dir).isDirectory()) {
    throw new Error(`socket directory ${dir} exists but is not a directory`);
  }

  mkdirSync(dir, { recursive: true, mode: 0o700 });

  // mkdir's mode argument is masked by umask, so it cannot be trusted to have
  // produced 0700. Set it explicitly, then read back what the filesystem
  // actually did rather than what we asked for.
  chmodSync(dir, 0o700);

  const st = statSync(dir);
  if (!st.isDirectory()) {
    throw new Error(`socket directory ${dir} exists but is not a directory`);
  }
  if (uid !== undefined && st.uid !== uid) {
    throw new Error(
      `Refusing to use socket directory ${dir}: owned by uid ${st.uid}, not ${uid}.\n` +
      "Another user created it first. Remove it, or set PODPROMPT_SOCKET_DIR.",
    );
  }
  const mode = st.mode & 0o777;
  if (mode !== 0o700) {
    throw new Error(
      `Refusing to use socket directory ${dir}: mode is ${mode.toString(8)}, not 700.`,
    );
  }
  return dir;
}

// A socket file left by a process that did not exit cleanly makes bind() fail
// with EADDRINUSE even though nothing is listening. Removing it is safe only
// because prepareSocketDir has already established that the directory is ours.
export function clearStaleSocket(socketPath) {
  if (!existsSync(socketPath)) return false;
  unlinkSync(socketPath);
  return true;
}

export function socketPathFor(dir, which) {
  const name = SOCKET_NAMES[which];
  if (!name) throw new Error(`unknown socket ${JSON.stringify(which)}`);
  return nodePath.join(dir, name);
}
