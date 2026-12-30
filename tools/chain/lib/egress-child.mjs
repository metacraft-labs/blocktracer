// egress-child.mjs — the half of the fetch path that runs INSIDE the egress sandbox.
//
// `egress-proxy.mjs` starts this file with Node inside a bubblewrap sandbox whose network
// namespace is new (`--unshare-net`): it holds only a loopback interface, so no address
// outside the sandbox is reachable from here. The one way out is the egress proxy's UNIX
// socket, bound into the sandbox at its own path and named on the command line. Two modes:
//
//   fetch <socket>   one HTTPS request (`{ url, method, headers, body, trustPem }` as JSON on
//                    stdin). It asks the proxy for a tunnel (`CONNECT <host>:443`, RFC 9110
//                    §9.3.6, https://www.rfc-editor.org/rfc/rfc9110#section-9.3.6), then runs
//                    TLS inside the tunnel with the URL's host as the server name and Node's
//                    certificate verification on, so the proxy carries ciphertext only and
//                    never holds a key or a credential. It writes one JSON line
//                    `{ status, headers }` to stdout and then the response body, unchanged.
//
//   git <socket>     one git invocation (`{ argv, env, cwd }` on stdin). git's HTTP client is
//                    libcurl, which takes an HTTP proxy as `host:port`
//                    (https://curl.se/libcurl/c/CURLOPT_PROXY.html), not as a UNIX socket path,
//                    so this process listens on 127.0.0.1:`BRIDGE_PORT` INSIDE the sandbox —
//                    the namespace's own loopback, which nothing outside can reach — and splices
//                    every connection accepted there onto a new connection to the proxy's
//                    socket. git is handed `-c http.proxy=http://127.0.0.1:<BRIDGE_PORT>`
//                    (https://git-scm.com/docs/git-config#Documentation/git-config.txt-httpproxy)
//                    by its caller and tunnels its https transfers with CONNECT through it.
//                    git's stdout and stderr are this process's, and its exit status is this
//                    process's.
//
// The bridge adds no route: it forwards bytes from the sandbox's loopback to the proxy's
// socket and nowhere else, and the proxy decides every tunnel. Built-ins only, so the file
// runs with nothing beside it but Node's own closure.

import { spawn } from 'node:child_process';
import { request as httpsRequest } from 'node:https';
import { connect as netConnect, createServer } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { pathToFileURL } from 'node:url';

/** The port the bridge listens on, on the sandbox's own loopback (any port is free there). */
export const BRIDGE_PORT = 3128;

/** The most bytes of the proxy's answer to CONNECT that are read before refusing it. */
const MAX_ANSWER_BYTES = 8192;

/**
 * A socket tunnelled to `host:443` through the proxy at `socketPath`: CONNECT is sent, and the
 * socket is returned once the proxy answers 200. Any other answer rejects with the proxy's
 * status line and its stated reason (`x-egress-refusal`).
 */
export function openTunnel(socketPath, host, { port = 443 } = {}) {
  return new Promise((resolveP, reject) => {
    const sock = netConnect(socketPath);
    let got = Buffer.alloc(0);
    const fail = (e) => { sock.destroy(); reject(e); };
    const closed = () => reject(new Error(`egress proxy closed the connection before answering CONNECT ${host}:${port}`));
    sock.once('error', fail);
    sock.once('close', closed);
    sock.once('connect', () => sock.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`));
    const onData = (chunk) => {
      got = Buffer.concat([got, chunk]);
      const end = got.indexOf('\r\n\r\n');
      if (end < 0) {
        if (got.length > MAX_ANSWER_BYTES) fail(new Error('egress proxy: an answer to CONNECT without an end'));
        return;
      }
      sock.off('data', onData);
      const head = got.subarray(0, end).toString('latin1').split('\r\n');
      const rest = got.subarray(end + 4);
      if (!/^HTTP\/1\.[01] 200 /.test(`${head[0]} `)) {
        const why = head.find((l) => /^x-egress-refusal:/i.test(l));
        fail(new Error(`egress proxy refused CONNECT ${host}:${port}: ${head[0]}${why ? ` (${why.slice(17).trim()})` : ''}`));
        return;
      }
      sock.off('error', fail);
      sock.off('close', closed);
      if (rest.length) sock.unshift(rest);
      resolveP(sock);
    };
    sock.on('data', onData);
  });
}

/**
 * One HTTPS request through the proxy: `{ status, headers, body }`, where `headers` is a list
 * of `[name, value]` and `body` the response stream. `trustPem`, when given, is the only
 * certificate authority trusted (the selftest's own); otherwise Node's bundled roots are.
 */
export async function tunnelRequest(socketPath, { url, method = 'GET', headers = {}, body, trustPem }) {
  const u = new URL(url);
  if (u.protocol !== 'https:' || u.port !== '') throw new Error(`egress fetch: '${url}' is not https on port 443`);
  const tunnel = await openTunnel(socketPath, u.hostname);
  const tlsSock = tlsConnect({ socket: tunnel, servername: u.hostname, ...(trustPem ? { ca: trustPem } : {}) });
  // The request gets the connection only once the handshake is done and the certificate is
  // verified. Node's client refuses a connection with unread bytes on it ("socket hang up"),
  // and the server's half of the handshake would be such bytes.
  await new Promise((resolveP, reject) => {
    const closed = () => reject(new Error(`TLS with ${u.hostname}: the connection ended before the handshake was done`));
    tlsSock.once('error', reject);
    tlsSock.once('close', closed);
    tlsSock.once('secureConnect', () => { tlsSock.off('error', reject); tlsSock.off('close', closed); resolveP(); });
  });
  return new Promise((resolveP, reject) => {
    // No `agent`: given `createConnection` and no agent, Node's client uses that connection
    // and no pool (https://nodejs.org/api/http.html#httprequestoptions-callback); `agent: false`
    // would make a fresh Agent, which ignores `createConnection` and dials the host itself.
    const req = httpsRequest({ host: u.hostname, port: 443, defaultPort: 443, path: `${u.pathname}${u.search}`, method, headers,
                               createConnection: () => tlsSock }, (res) => {
      const list = [];
      for (let i = 0; i < res.rawHeaders.length; i += 2) list.push([res.rawHeaders[i], res.rawHeaders[i + 1]]);
      resolveP({ status: res.statusCode, headers: list, body: res });
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : Buffer.from(body, 'base64'));
  });
}

/**
 * The loopback-to-socket bridge: a server on 127.0.0.1:`port` that splices each connection onto
 * a new connection to `socketPath`. Resolves once it is listening.
 */
export function startBridge(socketPath, port = BRIDGE_PORT) {
  const server = createServer((inner) => {
    const outer = netConnect(socketPath);
    const close = () => { inner.destroy(); outer.destroy(); };
    inner.on('error', close); outer.on('error', close);
    inner.on('close', close); outer.on('close', close);
    inner.pipe(outer); outer.pipe(inner);
  });
  return new Promise((resolveP, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolveP(server));
  });
}

const readStdin = async () => {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
};

async function main([mode, socketPath]) {
  const job = await readStdin();
  if (mode === 'fetch') {
    const res = await tunnelRequest(socketPath, job);
    process.stdout.write(`${JSON.stringify({ status: res.status, headers: res.headers })}\n`);
    res.body.pipe(process.stdout);
    await new Promise((ok, bad) => { res.body.on('end', ok); res.body.on('error', bad); });
    return 0;
  }
  if (mode === 'git') {
    const bridge = await startBridge(socketPath);
    const [file, ...args] = job.argv;
    const child = spawn(file, args, { env: job.env, cwd: job.cwd, stdio: ['ignore', 'inherit', 'inherit'] });
    const [code, signal] = await new Promise((ok) => {
      child.on('error', (e) => { process.stderr.write(`egress git: ${e.message}\n`); ok([127, null]); });
      child.on('exit', (c, s) => ok([c, s]));
    });
    bridge.close();
    return code ?? (signal ? 128 : 1);
  }
  throw new Error(`egress child: unknown mode '${mode}'`);
}

// Run as a program, the process exits when its job is done: a tunnel or a bridge connection
// still open must not keep it alive. stdout is flushed first, since it carries the answer.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const exit = (code) => process.stdout.write('', () => process.exit(code));
  main(process.argv.slice(2)).then(exit, (e) => {
    process.stderr.write(`${e.message}\n`);
    exit(1);
  });
}
