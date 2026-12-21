// test-support/recompute-socket.mjs — THE SOCKET RUNNER AND PATH CHECK WITH THEIR TEST INPUTS.
//
// TEST SUPPORT ONLY. `replay-selftest.mjs` is the one module that imports this file, and it checks
// that nothing else does. Production reaches the socket through `lib/recompute-client.mjs`, whose
// `socketRecomputer` takes a socket path and two bounds and refuses any other option, and whose
// path check trusts root alone. A selftest can create nothing root-owned, so this module passes
// the two inputs the client never does: `trustedUid`, a uid the check counts as root, and `lstat`,
// to report directories the selftest cannot own. It reads neither the environment nor argv.
import { lstatSync } from 'node:fs';
import { createConnection } from 'node:net';
import { pathProblemsWith, socketRunnerWith } from '../lib/recompute-socket.mjs';

/** The client's path check, with `lstat` and the trusted uid given by the test. */
export function socketPathProblemsForTests(socketPath, { lstat = lstatSync, trustedUid = 0 } = {}) {
  return pathProblemsWith(socketPath, { lstat, trustedUid });
}

/** The client's socket runner, with the test's `lstat`, trusted uid and connection. */
export function socketRecomputerForTests({ socketPath, timeoutSeconds = 900, maxBytes = 256 << 20,
                                          connect = createConnection, lstat = lstatSync, trustedUid = 0 }) {
  return socketRunnerWith({ socketPath, timeoutSeconds, maxBytes, connect, lstat, trustedUid });
}
