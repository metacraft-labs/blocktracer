// egress-proxy.mjs — the one way the Sui source tooling reaches the network.
//
// ── WHAT IT IS ────────────────────────────────────────────────────────────────────────
//
// The source tooling fetches third-party bytes: files from raw.githubusercontent.com, answers
// from the Move Registry, and git tree listings from github.com. Every one of those transfers
// is made by a CLIENT that runs inside a bubblewrap sandbox (`sandbox.mjs`) whose network
// namespace is new — it holds only its own loopback interface, so there is no route to any
// address outside it — and the one thing bound into that sandbox that leads out is the UNIX
// socket of the proxy in this module. So what the proxy allows is everything the clients can
// reach, whatever the client code does: a client that ignored its proxy setting, resolved a
// name itself or followed a redirect would find no route, not a different host.
//
// The proxy:
//
//   - listens on a UNIX socket only, `egress.sock` in a fresh private directory it makes for
//     itself (`egressSocketDir`: `mkdtemp`, owned by the user, mode 0700, under a parent only
//     root or the user can add to) and removes when it stops, never on a TCP port of the
//     host, so no other process on the host can use it. The directory is made under the
//     temporary directory when the socket's path fits there and under `/tmp` when it does
//     not: a UNIX socket path has a hard length limit, and a deep TMPDIR (a CI runner's
//     work directory, say) would otherwise leave no room for it;
//   - accepts HTTP CONNECT only (RFC 9110 §9.3.6,
//     https://www.rfc-editor.org/rfc/rfc9110#section-9.3.6): TLS runs end to end between the
//     client and the origin inside the tunnel, so the proxy sees ciphertext, holds no key and
//     no credential, and adds nothing to the tunnel — the headers of a CONNECT request, a
//     `Proxy-Authorization` among them, are read and dropped, never forwarded;
//   - allows only the hosts of `EGRESS_HOSTS`, by name, on port 443;
//   - resolves the name itself, ONCE, refuses it when any address it answers is not globally
//     reachable unicast (`validatedAddress`, `isNonPublicAddress`: loopback, RFC 1918, link-local
//     and the 169.254.169.254 metadata address, CGN, ULA, the documentation and benchmarking
//     ranges, multicast, and the IPv6 forms that carry such an IPv4 address), and connects to
//     the address it checked and to no other, so a name whose answer changes between the check
//     and the connection cannot move it;
//   - caps every tunnel's bytes, both directions together, and its duration from the moment
//     it was accepted (`EGRESS_LIMITS`), cutting it off when either is passed;
//   - answers a refusal `403` with its reason in an `x-egress-refusal` header, and logs every
//     refusal and every cut with its reason.
//
// Redirects are the clients' to refuse, and they do: the proxy is a tunnel and never sees the
// HTTP inside it (`fetchLimited` refuses a 3xx; git runs with `http.followRedirects=false`).
//
// ── WHY THIS SHAPE ────────────────────────────────────────────────────────────────────
//
// Two clients have to be confined: Node's HTTPS client (`fetchLimited`) and git (its HTTP
// client is libcurl). Node can speak CONNECT over a UNIX socket itself, so the fetch child
// (`egress-child.mjs`, mode `fetch`) dials the socket directly. libcurl takes an HTTP proxy as a
// host and port (https://curl.se/libcurl/c/CURLOPT_PROXY.html) and reaches a UNIX socket only
// as a SOCKS proxy, a second protocol the proxy would then have to speak, and only from the
// git and curl releases that pass that form through. Instead, the same child
// (mode `git`) listens on 127.0.0.1:`BRIDGE_PORT` INSIDE the sandbox — the new namespace's own
// loopback, unreachable from the host — splices each connection onto the proxy's socket, and
// runs git there with `http.proxy` naming that port. The bridge adds no route: from inside the
// namespace it leads only to the proxy, so one proxy, one protocol, decides every connection.
// With a proxy in front, libcurl never resolves github.com itself, so pinning its address
// (`http.curloptResolve`) would pin nothing, and is not done.
//
// Only invocations that transfer (`network: true` in `pinnedGit`) run in the sandbox; git's
// local reads of a tree cache run on the host with every transport refused to them.
//
// A host where the sandbox cannot be made — not Linux, no bubblewrap at the pinned absolute
// path (`SUI_SANDBOX_BWRAP`), a Node or git outside the Nix store (whose runtime closure is
// what is bound into the sandbox), user or network namespaces unavailable — REFUSES the fetch
// with the reason. There is no direct path to fall back to.
//
// bubblewrap: https://github.com/containers/bubblewrap (`--unshare-net`, part of the
// `--unshare-all` every sandbox here starts with).

import { spawn } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { chmodSync, lstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { connect as netConnect, createServer, isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve as resolvePath, sep } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { BRIDGE_PORT } from './egress-child.mjs';
import { pinnedExecutable, sandboxArgv, storeClosure } from './sandbox.mjs';

export { BRIDGE_PORT };

/** The only hosts the proxy opens a tunnel to, and the only port. */
export const EGRESS_HOSTS = Object.freeze(['raw.githubusercontent.com', 'mainnet.mvr.mystenlabs.com', 'github.com']);
export const EGRESS_PORT = 443;

/**
 * The proxy's limits: the bytes one tunnel may carry (both directions together; a tree-only
 * shallow fetch of Sui's own repository is the largest transfer), how long one tunnel may live
 * from the moment it was accepted, and how long a CONNECT request's head may be.
 */
export const EGRESS_LIMITS = Object.freeze({
  maxTunnelBytes: 256 << 20,
  tunnelTimeoutMs: 120_000,
  maxRequestHeadBytes: 8192,
});

/** The file the sandboxed clients run (`egress-child.mjs`), bound into the sandbox read-only. */
export const CHILD_SCRIPT = fileURLToPath(new URL('./egress-child.mjs', import.meta.url));

// ── THE ADDRESS RULE ──────────────────────────────────────────────────────────────────

// The IPv4 ranges that are not globally reachable unicast, as `[base, prefix length]`: the
// IANA IPv4 Special-Purpose Address Registry's entries that are not globally reachable
// (https://www.iana.org/assignments/iana-ipv4-special-registry/), 6to4 relay anycast
// 192.88.99.0/24 (deprecated by RFC 7526), multicast 224.0.0.0/4 and 240.0.0.0/4, which
// together are 224.0.0.0/3 and hold the limited broadcast 255.255.255.255.
const V4_NON_PUBLIC = [
  [0x00000000, 8],   // 0.0.0.0/8       "this network"
  [0x0a000000, 8],   // 10.0.0.0/8      private
  [0x64400000, 10],  // 100.64.0.0/10   shared address space (CGN)
  [0x7f000000, 8],   // 127.0.0.0/8     loopback
  [0xa9fe0000, 16],  // 169.254.0.0/16  link-local
  [0xac100000, 12],  // 172.16.0.0/12   private
  [0xc0000000, 24],  // 192.0.0.0/24    IETF protocol assignments
  [0xc0000200, 24],  // 192.0.2.0/24    documentation (TEST-NET-1)
  [0xc0586300, 24],  // 192.88.99.0/24  6to4 relay anycast
  [0xc0a80000, 16],  // 192.168.0.0/16  private
  [0xc6120000, 15],  // 198.18.0.0/15   benchmarking
  [0xc6336400, 24],  // 198.51.100.0/24 documentation (TEST-NET-2)
  [0xcb007100, 24],  // 203.0.113.0/24  documentation (TEST-NET-3)
  [0xe0000000, 3],   // 224.0.0.0/3     multicast, reserved, limited broadcast
];

const v4NonPublic = (n) => V4_NON_PUBLIC.some(([base, bits]) =>
  Math.floor(n / 2 ** (32 - bits)) === Math.floor(base / 2 ** (32 - bits)));

/**
 * The eight 16-bit groups of an IPv6 address in any RFC 4291 §2.2 spelling
 * (https://www.rfc-editor.org/rfc/rfc4291#section-2.2): `::` compression, leading zeros, a
 * dotted IPv4 tail. The caller has checked `isIP(addr) === 6` and removed any zone id.
 */
function v6Groups(addr) {
  let text = addr.toLowerCase();
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (tail) {
    const [a, b, c, d] = tail[1].split('.').map(Number);
    text = `${text.slice(0, tail.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, rest] = text.split('::');
  const part = (t) => (t ? t.split(':').map((g) => parseInt(g, 16)) : []);
  const hi = part(head);
  const lo = rest === undefined ? [] : part(rest);
  return [...hi, ...Array(8 - hi.length - lo.length).fill(0), ...lo];
}

/**
 * Whether `addr` must not be connected to: anything that is not an IP address, and every
 * address that is not globally reachable unicast. IPv4 is judged by `V4_NON_PUBLIC`. IPv6
 * refuses ::/96 (the unspecified address, loopback and the deprecated IPv4-compatible
 * form), 64:ff9b:1::/48 (local-use IPv4/IPv6 translation, RFC 8215), 100::/64 (discard),
 * 100:0:0:1::/64 (dummy prefix, RFC 9780), 2001::/23 (IETF protocol assignments),
 * 2001:db8::/32 and 3fff::/20 (documentation, RFC 3849 and RFC 9637), 5f00::/16 (SRv6
 * SIDs, RFC 9602), fc00::/7 (unique local), fe80::/10 (link-local) and ff00::/8 (multicast),
 * per the IANA IPv6 Special-Purpose Address Registry
 * (https://www.iana.org/assignments/iana-ipv6-special-registry/). The forms that carry an
 * IPv4 address are judged by that address: ::ffff:0:0/96 (IPv4-mapped), 64:ff9b::/96
 * (NAT64, RFC 6052) and 2002::/16 (6to4, RFC 3056, the address in bits 16-47).
 */
export function isNonPublicAddress(addr) {
  const a = String(addr).replace(/%.*$/, '');
  const kind = isIP(a);
  if (kind === 4) return v4NonPublic(a.split('.').reduce((n, o) => n * 256 + Number(o), 0));
  if (kind !== 6) return true;
  const g = v6Groups(a);
  const v4At = (i) => g[i] * 65536 + g[i + 1];
  const zero = (from, to) => g.slice(from, to).every((x) => x === 0);
  if (zero(0, 6)) return true;
  if (zero(0, 5) && g[5] === 0xffff) return v4NonPublic(v4At(6));
  if (g[0] === 0x64 && g[1] === 0xff9b && zero(2, 6)) return v4NonPublic(v4At(6));
  if (g[0] === 0x2002) return v4NonPublic(v4At(1));
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1) return true;          // 64:ff9b:1::/48
  if (g[0] === 0x100 && zero(1, 3) && g[3] <= 1) return true;               // 100::/64, 100:0:0:1::/64
  if (g[0] === 0x2001 && (g[1] < 0x200 || g[1] === 0xdb8)) return true;     // 2001::/23, 2001:db8::/32
  if (g[0] === 0x3fff && (g[1] & 0xf000) === 0) return true;                // 3fff::/20
  if (g[0] === 0x5f00) return true;                                         // 5f00::/16
  return (g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xff00) === 0xff00;
}

/**
 * The one address `name` may be connected to: `resolve(name)` is asked ONCE, every address it
 * answers must pass `addressAllowed`, and the first is returned as `{ address, family }`.
 * Every tunnel the proxy opens goes to the address this returns and to no other, so a name
 * whose answer changes after the check cannot redirect the connection.
 */
export async function validatedAddress(name, {
  resolve = (h) => lookup(h, { all: true }), addressAllowed = (a) => !isNonPublicAddress(a),
} = {}) {
  const addrs = await resolve(name);
  if (!Array.isArray(addrs) || !addrs.length
      || addrs.some((a) => isIP(String(a?.address)) === 0 || !addressAllowed(a.address))) {
    throw new Error(`fetch refused: ${name} resolves to a non-public address`);
  }
  const { address } = addrs[0];
  return { address, family: isIP(address) };
}


// ── THE PROXY ─────────────────────────────────────────────────────────────────────────

/**
 * The longest UNIX socket path the proxy listens on, in bytes. `sun_path` holds 108 bytes on
 * Linux and 104 on macOS and the BSDs, the terminating NUL included (unix(7),
 * https://man7.org/linux/man-pages/man7/unix.7.html; <sys/un.h> on macOS); the smaller bound
 * holds on both. A longer path is refused with its length, never truncated: a truncated path
 * names another file.
 */
export const MAX_SOCKET_PATH = 103;
const SOCKET_NAME = 'egress.sock';
/** The socket directory's name: this prefix and the six characters `mkdtemp` appends. */
const SOCKET_DIR_PREFIX = 'egress-';

const defaultLog = (line) => process.stderr.write(`${line}\n`);
const currentUid = () => (typeof process.getuid === 'function' ? process.getuid() : -1);

/**
 * Why `base` may not hold the socket directory, or null when it may. `base` is a real path
 * (no symbolic link in it); every component must be owned by root or the user and, when
 * writable by its group or others, carry the sticky bit — as `/tmp` does — so nobody else can
 * rename or remove what the user makes in it. `mkdtemp` then makes a name nobody can have made
 * first, and only this user can change or replace it.
 */
function baseRefusal(base, uid) {
  let cur = sep;
  for (const part of ['', ...base.split(sep).filter(Boolean)]) {
    cur = part === '' ? sep : join(cur, part);
    let st;
    try { st = lstatSync(cur); } catch (e) { return `'${cur}': ${e.code ?? e.message}`; }
    if (!st.isDirectory() || st.isSymbolicLink()) return `'${cur}' is not a directory`;
    if (st.uid !== 0 && st.uid !== uid) return `'${cur}' is owned by another user (uid ${st.uid})`;
    if ((st.mode & 0o022) && !(st.mode & 0o1000)) return `'${cur}' is writable by its group or by others without the sticky bit`;
  }
  return null;
}

/**
 * Checks `dir` is a directory of this user's, not a symbolic link, with no group or other
 * permission bit (0700). Returns it, or throws.
 */
function privateSocketDir(dir, uid) {
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== uid || (st.mode & 0o077)) {
    throw new Error(`egress proxy refused: '${dir}' is not a private (0700, this user's) directory`);
  }
  return dir;
}

/** The temporary directory, then `/tmp`: where the socket directory is made, first that fits. */
export const defaultSocketBases = () => [tmpdir(), '/tmp'];

/**
 * Makes the proxy's socket directory: a fresh `<base>/egress-XXXXXX` (`mkdtemp`, mode 0700),
 * in the first of `bases` whose real path is absolute, keeps `<dir>/egress.sock` within
 * `MAX_SOCKET_PATH` bytes and passes `baseRefusal`. Returns `{ dir, socketPath }`; the caller
 * removes `dir`. When no base qualifies it throws, naming each base and why — for a long one,
 * the socket path it would have given and that path's length.
 */
export function egressSocketDir({ bases = defaultSocketBases(), uid = currentUid() } = {}) {
  const tried = [];
  for (const given of bases) {
    if (typeof given !== 'string' || !isAbsolute(given)) { tried.push(`'${given}' is not an absolute path`); continue; }
    let base;
    try { base = realpathSync(resolvePath(given)); } catch (e) { tried.push(`'${given}': ${e.code ?? e.message}`); continue; }
    const planned = join(base, `${SOCKET_DIR_PREFIX}XXXXXX`, SOCKET_NAME);
    const length = Buffer.byteLength(planned);
    if (length > MAX_SOCKET_PATH) {
      tried.push(`under '${given}' the socket path would be '${planned}', ${length} bytes`);
      continue;
    }
    const why = baseRefusal(base, uid);
    if (why !== null) { tried.push(`'${given}' may not hold it: ${why}`); continue; }
    const dir = mkdtempSync(join(base, SOCKET_DIR_PREFIX));
    try {
      privateSocketDir(dir, uid);
      const socketPath = join(dir, SOCKET_NAME);
      // The planned length is the made one (mkdtemp appends exactly six characters); checked
      // again on the real name all the same, because a socket at a longer path cannot exist.
      if (Buffer.byteLength(socketPath) > MAX_SOCKET_PATH) {
        throw new Error(`egress proxy refused: the socket path '${socketPath}' is ${Buffer.byteLength(socketPath)} bytes, `
          + `over the ${MAX_SOCKET_PATH} a UNIX socket path may hold`);
      }
      return { dir, socketPath };
    } catch (e) {
      throw keepingOriginal(e, removeSocketDir(dir, uid));
    }
  }
  throw new Error(`egress proxy refused: no directory may hold its socket (${tried.join('; ')}); a UNIX socket path `
    + `holds at most ${MAX_SOCKET_PATH} bytes, so where the temporary directory is too deep, set TMPDIR to a shorter one`);
}

/**
 * Removes a socket directory `egressSocketDir` made, and returns the error that stopped it, or
 * null: it never throws, so a failed cleanup can never take the place of the error that led to
 * it. The directory is opened back up to 0700 first, because a directory without its owner's
 * write and search bits (an umask that masks them, or a mode changed while it ran) cannot be
 * emptied. Only that one directory is touched: it must still be a directory of this user's
 * and not a symbolic link (`lstat`), so no link is followed and nothing outside it is changed;
 * what it holds is the proxy's socket.
 */
function removeSocketDir(dir, uid = currentUid()) {
  liveSocketDirs.delete(dir);
  try {
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== uid) {
      return new Error(`'${dir}' is no longer this user's directory, so it was left as it is`);
    }
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
    return null;
  } catch (e) {
    return e?.code === 'ENOENT' ? null : e;
  }
}

/**
 * `original`, with `cleanup` (an error from `removeSocketDir`, or null) attached to it as
 * `cleanupError` where it can carry one: the error a caller sees is always the original.
 */
function keepingOriginal(original, cleanup) {
  if (cleanup !== null && original !== null && typeof original === 'object' && !('cleanupError' in original)) {
    try { original.cleanupError = cleanup; } catch { /* a frozen error keeps its own shape */ }
  }
  return original;
}

const cleanupLine = (dir, e) => `egress proxy could not remove its socket directory '${dir}': ${e?.message ?? e}`;

// The socket directories of the proxies still running, removed when the process exits, so a
// process that never stops its proxy leaves none behind. One `exit` listener for all of them;
// a directory it cannot remove is reported and does not stop the others.
const liveSocketDirs = new Set();
let exitHook = false;
const removeAtExit = (dir) => {
  liveSocketDirs.add(dir);
  if (!exitHook) {
    exitHook = true;
    process.once('exit', () => {
      for (const d of [...liveSocketDirs]) {
        const e = removeSocketDir(d);
        if (e !== null) defaultLog(cleanupLine(d, e));
      }
    });
  }
};

/**
 * Starts the egress proxy on `<dir>/egress.sock`, `dir` a fresh private directory it makes for
 * itself (`egressSocketDir`, in the first of `socketBases` that fits), and resolves with
 * `{ socketPath, dir, refusals, cuts, tunnels, close }`: `refusals` and `cuts` are
 * `{ authority, reason }` records of what it refused and cut off (each also logged through
 * `log`), `tunnels` the `{ host, address, bytes }` of each tunnel it opened, and `close()` stops
 * it and removes the socket and its directory. A proxy that fails to start removes the
 * directory before it rejects, and one never stopped has it removed when the process exits.
 *
 * The production rule is the defaults. The seams, each for the selftest's own servers on the
 * host's loopback: `hosts` (the allow-list), `resolve` (the name lookup), `addressAllowed` (the
 * address rule), and `upstreamPort`, the port the proxy connects to in place of 443 while the
 * CONNECT request must still name 443 (an unprivileged test server cannot listen on 443).
 * `socketBases` is the seam of where the socket directory may be made (`defaultSocketBases`),
 * and `afterListen({ dir, socketPath })` runs once the socket exists and before it is made
 * 0600, so the selftest can fail a start at that point (never set otherwise).
 */
export async function startEgressProxy({
  socketBases = defaultSocketBases(), hosts = EGRESS_HOSTS, resolve, addressAllowed, upstreamPort = EGRESS_PORT,
  maxTunnelBytes = EGRESS_LIMITS.maxTunnelBytes, tunnelTimeoutMs = EGRESS_LIMITS.tunnelTimeoutMs, log = defaultLog,
  afterListen,
} = {}) {
  const { dir, socketPath } = egressSocketDir({ bases: socketBases });
  removeAtExit(dir);
  const refusals = [];
  const cuts = [];
  const tunnels = [];
  const live = new Set();
  const lookupOpts = { ...(resolve ? { resolve } : {}), ...(addressAllowed ? { addressAllowed } : {}) };

  const handle = (client) => {
    live.add(client);
    let upstream = null;
    let authority = '?';
    let total = 0;
    let done = false;
    const end = () => {
      done = true;
      clearTimeout(timer);
      client.destroy();
      upstream?.destroy();
      live.delete(client);
    };
    const refuse = (reason) => {
      if (done) return;
      refusals.push({ authority, reason });
      log(`egress proxy refused CONNECT ${authority}: ${reason}`);
      client.end(`HTTP/1.1 403 Forbidden\r\nx-egress-refusal: ${reason.replace(/[\r\n]/g, ' ')}\r\n`
        + 'content-length: 0\r\nconnection: close\r\n\r\n');
      done = true;
      clearTimeout(timer);
      live.delete(client);
    };
    const cut = (reason) => {
      if (done) return;
      cuts.push({ authority, reason });
      log(`egress proxy cut the tunnel to ${authority}: ${reason}`);
      end();
    };
    // The deadline runs from the moment the connection was accepted: a client that never sends
    // its request, and a tunnel that never ends, are both cut off at it.
    const timer = setTimeout(() => {
      if (upstream !== null) cut(`open for ${tunnelTimeoutMs} ms, the time cap`);
      else refuse(authority === '?' ? 'no CONNECT request before the deadline' : 'no tunnel open before the deadline');
    }, tunnelTimeoutMs);
    client.on('error', end);
    client.on('close', () => { if (!done) end(); });

    let head = Buffer.alloc(0);
    const onHead = (chunk) => {
      head = Buffer.concat([head, chunk]);
      const stop = head.indexOf('\r\n\r\n');
      if (stop < 0) {
        if (head.length > EGRESS_LIMITS.maxRequestHeadBytes) { client.off('data', onHead); refuse('a request head over the limit'); }
        return;
      }
      client.off('data', onHead);
      client.pause();
      const early = head.subarray(stop + 4);
      // Only the request line is read; every header after it, credentials included, is dropped.
      const line = head.subarray(0, stop).toString('latin1').split('\r\n')[0];
      const m = /^CONNECT ([^\s:]+):(\d{1,5}) HTTP\/1\.[01]$/.exec(line);
      if (m === null) { refuse(`'${line.slice(0, 80)}' is not a CONNECT to a name and a port`); return; }
      const host = m[1].toLowerCase();
      const port = Number(m[2]);
      authority = `${host}:${port}`;
      if (!hosts.includes(host)) { refuse(`host '${host}' is not on the allow-list`); return; }
      if (port !== EGRESS_PORT) { refuse(`port ${port} is not ${EGRESS_PORT}`); return; }
      validatedAddress(host, lookupOpts).then(({ address, family }) => {
        if (done) return;
        const record = { host, address, bytes: 0 };
        tunnels.push(record);
        upstream = netConnect({ host: address, port: upstreamPort, family });
        let established = false;
        upstream.on('error', (e) => (established ? end() : refuse(`connecting to ${address} failed (${e.code ?? e.message})`)));
        upstream.once('connect', () => {
          if (done) return;
          established = true;
          client.write('HTTP/1.1 200 Connection established\r\n\r\n');
          const relay = (from, to) => {
            from.on('data', (c) => {
              total += c.length;
              record.bytes = total;
              if (total > maxTunnelBytes) { cut(`passed ${maxTunnelBytes} bytes, the byte cap`); return; }
              if (!to.write(c)) { from.pause(); to.once('drain', () => from.resume()); }
            });
            from.on('end', () => to.end());
          };
          relay(client, upstream);
          relay(upstream, client);
          upstream.on('close', () => { if (!done) end(); });
          if (early.length) client.emit('data', early);
          client.resume();
        });
      }, (e) => refuse(e.message));
    };
    client.on('data', onHead);
  };

  const server = createServer(handle);
  try {
    await new Promise((ok, bad) => { server.once('error', bad); server.listen(socketPath, ok); });
    if (afterListen !== undefined) await afterListen({ dir, socketPath });
    chmodSync(socketPath, 0o600);
  } catch (e) {
    server.close();
    const cleanup = removeSocketDir(dir);
    if (cleanup !== null) log(cleanupLine(dir, cleanup));
    throw keepingOriginal(e, cleanup);
  }
  // The proxy keeps no process alive by itself: a client it serves does, while it runs.
  server.unref();
  const close = () => new Promise((ok) => {
    for (const s of live) s.destroy();
    server.close(() => {
      const cleanup = removeSocketDir(dir);
      if (cleanup !== null) log(cleanupLine(dir, cleanup));
      ok();
    });
  });
  return { socketPath, dir, refusals, cuts, tunnels, close };
}

// ── THE SANDBOX THE CLIENTS RUN IN ────────────────────────────────────────────────────

/** Whether `bwrap` can make the sandbox here: Node's `-e 0` inside it exits 0. */
function probeEgressSandbox({ bwrap, closure, node }) {
  return new Promise((ok) => {
    const child = spawn(bwrap, sandboxArgv({ closure, argv: [node, '-e', '0'] }),
      { env: {}, stdio: ['ignore', 'ignore', 'pipe'], timeout: 30_000 });
    let err = '';
    child.stderr.on('data', (c) => { err += c; });
    child.on('error', (e) => ok(e.message));
    child.on('close', (code) => ok(code === 0 ? true : (err.trim().split('\n').pop() || `exit ${code}`)));
  });
}

/**
 * How the clients are sandboxed on this host: `{ bwrap, node, closure, closureOf }`, or
 * `{ refusal }` when they cannot be — not Linux; bubblewrap not named (`SUI_SANDBOX_BWRAP`) or
 * not an executable only root can change; Node outside the Nix store (`SUI_EGRESS_NODE`, else
 * this process's own `node`); bubblewrap unable to make the namespaces. `platform`,
 * `closureOf` and `probe` are the seams.
 */
export async function egressSandbox({
  platform = process.platform, bwrap = process.env.SUI_SANDBOX_BWRAP,
  node = process.env.SUI_EGRESS_NODE || process.execPath, nixStore, closureOf = storeClosure, probe = probeEgressSandbox,
} = {}) {
  const no = (why) => ({ refusal: `the fetch clients cannot be sandboxed${why}` });
  if (platform !== 'linux') return no(` on ${platform}: bubblewrap needs Linux namespaces`);
  const b = pinnedExecutable(bwrap, 'bubblewrap (SUI_SANDBOX_BWRAP)');
  if (b.refusal) return no(`: ${b.refusal}`);
  const closureWith = (exe) => closureOf(exe, nixStore === undefined ? {} : { nixStore });
  const n = closureWith(node);
  if (n.refusal) return no(`: node (SUI_EGRESS_NODE): ${n.refusal}`);
  const ok = await probe({ bwrap: b.path, closure: n.closure, node: n.executable });
  if (ok !== true) return no(`: bubblewrap could not make the namespaces on this host (${ok})`);
  return { bwrap: b.path, node: n.executable, closure: n.closure, closureOf: closureWith };
}

/**
 * The bubblewrap argument list a client runs with: `sandboxArgv` (every namespace new, the
 * network one among them; a root holding only `closure`, the client script and what is named),
 * with the proxy's socket directory bound read-only at its own path, as the one way out.
 */
export function egressArgv({ closure, socketDir, ro = [], roAt = [], rw = [], env = {}, cwd, argv }) {
  return sandboxArgv({ closure, ro: [CHILD_SCRIPT, socketDir, ...ro], roAt, rw, env, cwd, argv });
}

/** The Response a fetch child's answer is: its status and headers, its body a stream. */
function toResponse({ status, headers }, body, method) {
  const h = new Headers();
  for (const [k, v] of headers) h.append(k, String(v));
  const noBody = [204, 205, 304].includes(status) || method === 'HEAD';
  if (noBody) body.resume();
  return new Response(noBody ? null : Readable.toWeb(body), { status, headers: h });
}

/**
 * An egress session: the proxy (started on first use, its socket in a directory of its own) and
 * the sandbox (checked on first use), and the two clients that use them:
 *
 *   transport(u, { method, headers, body, signal })
 *       one HTTPS request through the proxy by a Node child in the sandbox, as a `Response`
 *       whose body streams; the shape of `fetchLimited`'s transport seam. `signal` and a
 *       cancelled body end the child.
 *   git(gitPath, args, { env, encoding, timeout, maxBuffer })
 *       one git invocation in the sandbox, git's own runtime closure bound with Node's, the
 *       proxy reached through the bridge; resolves `{ stdout, stderr }` and rejects as
 *       `execFile` does (`code`, `stderr`). The directory named by `-C` and `env.HOME` are
 *       bound read-write, and the certificate bundle named by `http.sslCAInfo` read-only at
 *       that name.
 *
 * Both refuse, before anything starts, when the sandbox cannot be made: there is no other path.
 * `sandbox` is `egressSandbox`'s options, `proxy` `startEgressProxy`'s; `trustPem` replaces the
 * fetch child's certificate authorities with one PEM (the selftest's own; never set otherwise).
 */
export function openEgress({ sandbox: sandboxOpts = {}, proxy: proxyOpts = {}, trustPem } = {}) {
  let sandbox = null;
  let proxy = null;
  const ready = async () => {
    const sb = await (sandbox ??= egressSandbox(sandboxOpts));
    if (sb.refusal) throw new Error(`fetch refused: ${sb.refusal}; there is no other way out`);
    const px = await (proxy ??= (async () => startEgressProxy(proxyOpts))());
    return { sb, px };
  };

  const transport = async (u, { method = 'GET', headers = {}, body, signal } = {}) => {
    const { sb, px } = await ready();
    signal?.throwIfAborted();
    const child = spawn(sb.bwrap, egressArgv({ closure: sb.closure, socketDir: px.dir,
      argv: [sb.node, CHILD_SCRIPT, 'fetch', px.socketPath] }), { env: {}, stdio: ['pipe', 'pipe', 'pipe'] });
    const kill = () => child.kill('SIGKILL');
    signal?.addEventListener('abort', kill, { once: true });
    child.stdin.end(JSON.stringify({ url: u.href, method, headers, trustPem,
      body: body === undefined ? undefined : Buffer.from(body).toString('base64') }));
    let stderr = '';
    child.stderr.on('data', (c) => { if (stderr.length < 65536) stderr += c; });
    const exited = new Promise((ok) => child.on('close', (code, sig) => ok({ code, sig })));
    exited.then(() => signal?.removeEventListener('abort', kill));
    return new Promise((resolveP, reject) => {
      let got = Buffer.alloc(0);
      const failed = async () => {
        const { code, sig } = await exited;
        return new Error(signal?.aborted ? `fetch of ${u.href} cut off: ${signal.reason?.message ?? 'aborted'}`
          : `fetch refused: ${stderr.trim().split('\n').pop() || `the fetch client ended (${sig ?? code})`}`);
      };
      const onData = (c) => {
        got = Buffer.concat([got, c]);
        const nl = got.indexOf(0x0a);
        if (nl < 0) { if (got.length > 1 << 20) { kill(); } return; }
        child.stdout.off('data', onData);
        child.stdout.off('end', onEnd);
        let meta;
        try { meta = JSON.parse(got.subarray(0, nl).toString('utf8')); } catch { kill(); reject(new Error('fetch refused: the fetch client answered no status')); return; }
        // The body: what follows the status line, then the rest of the child's stdout, failed
        // when the child does not end cleanly (a cut-off tunnel is not a short body).
        const pass = new PassThrough();
        pass.on('close', kill);
        if (got.length > nl + 1) pass.write(got.subarray(nl + 1));
        child.stdout.pipe(pass, { end: false });
        child.stdout.on('end', async () => {
          const { code } = await exited;
          if (code === 0) pass.end(); else pass.destroy(await failed());
        });
        try { resolveP(toResponse(meta, pass, method)); } catch (e) { kill(); reject(e); }
      };
      const onEnd = async () => reject(await failed());
      child.stdout.on('data', onData);
      child.stdout.on('end', onEnd);
    });
  };

  const git = async (gitPath, args, { env = {}, encoding = 'utf8', timeout = EGRESS_LIMITS.tunnelTimeoutMs,
                                      maxBuffer = 256 << 20 } = {}) => {
    const { sb, px } = await ready();
    const g = sb.closureOf(gitPath);
    if (g.refusal) throw new Error(`git refused: git cannot be sandboxed: ${g.refusal}`);
    const at = args.indexOf('-C');
    const rw = [...new Set([env.HOME, at >= 0 ? args[at + 1] : undefined].filter(Boolean))];
    const ca = args.find((x) => typeof x === 'string' && x.startsWith('http.sslCAInfo='));
    const roAt = ca === undefined ? [] : [[realpathSync(ca.slice('http.sslCAInfo='.length)), ca.slice('http.sslCAInfo='.length)]];
    const closure = [...new Set([...sb.closure, ...g.closure])].sort();
    const child = spawn(sb.bwrap, egressArgv({ closure, socketDir: px.dir, roAt, rw, cwd: env.HOME,
      argv: [sb.node, CHILD_SCRIPT, 'git', px.socketPath] }), { env: {}, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.end(JSON.stringify({ argv: [g.executable, ...args], env, cwd: env.HOME }));
    const out = [];
    const err = [];
    let size = 0;
    const take = (list) => (c) => { size += c.length; if (size > maxBuffer) child.kill('SIGKILL'); else list.push(c); };
    child.stdout.on('data', take(out));
    child.stderr.on('data', take(err));
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
    const { code, sig } = await new Promise((ok) => child.on('close', (c, s) => ok({ code: c, sig: s })));
    clearTimeout(timer);
    const decode = (list) => (encoding === 'buffer' ? Buffer.concat(list) : Buffer.concat(list).toString(encoding));
    const stdout = decode(out);
    const stderr = decode(err);
    if (code === 0) return { stdout, stderr };
    throw Object.assign(new Error(`Command failed: git ${args.join(' ')}\n${String(stderr)}`),
      { code: code ?? null, signal: sig ?? null, stdout, stderr });
  };

  const close = async () => { if (proxy !== null) await (await proxy).close(); };
  return { transport, git, close, proxy: () => proxy, sandbox: () => sandbox };
}
