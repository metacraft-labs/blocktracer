# Throwaway test certificates

These files exist only for `tools/chain/sui-producer-selftest.mjs`, which serves
local HTTPS servers on the loopback interface to drive the egress proxy and its
clients without contacting any real host.

- `ca.pem` is a self-signed test certificate authority made for that selftest.
  Its private key was discarded as soon as `server.pem` was signed, so nothing
  else can ever be signed by it.
- `server.pem` is a certificate for `github.com`, `raw.githubusercontent.com`
  and `mainnet.mvr.mystenlabs.com`, signed by that CA. It is only valid for the
  selftest's own local servers.
- `server-key.pem` is that certificate's private key. It is public on purpose:
  it protects nothing.

The CA is trusted only where a selftest arm passes it explicitly. Never add it
to a trust store, and never trust these certificates anywhere outside the
selftest.
