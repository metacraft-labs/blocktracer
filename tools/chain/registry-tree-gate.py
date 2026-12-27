#!/usr/bin/env python3
"""REGISTRY-VS-TREE AGREEMENT GATE. Read-only; the Python standard library only.

usage: python3 -I tools/chain/registry-tree-gate.py --origin (https://HOST | DIR)
                  [--mirror DIR] [--chain C ...] [--concurrency N] [--json OUT]

Is every published trace reachable where the REGISTRY says it is? A client derives a
trace's address from its chain's registry pin (recorder, profile hash, traceSchema) and
the transaction's execution input. A trace published under any other derivation is
served but unreachable for that client, so a promotion that serves it is wrong.

Per chain it reports:
  pin          the registry's recorder build, profile hash and traceSchema
  ready        trace-status entries that are not absent/unsupported
  at_registry  of those, manifest AND container present at the registry-derived address
               (the artifactSchemaVersion that the generation's root states, or 1 when it
               states none, as every tree published before version 3; the entry's own
               recorder when it names one, else the pin's). The client reads version 3 only.
  other_only   present ONLY under another derivation, with which one(s)
  missing      present under none of the derivations tried
  PASS         only if other_only == 0

Exit codes: 0 every chain passes; 1 a chain fails; 2 usage (including --concurrency
outside 1..8), an unreadable registry, a request that could not be answered after retries
(a network failure is never a pass and never a fail of the tree), or, in directory mode,
a path the registry or the tree names that is absolute or climbs with '..'.

Derivations tried when the registry one misses: recorder (the entry's, the pin's) x
traceSchema (the pin's, ctfs/v6, v5, v4, v3) x artifactSchemaVersion (1; 2 and 3 with the
EMPTY display decision). Their address under a non-empty display decision is not tried:
it depends on source pointers, so such a trace counts as "missing", never as a pass.

Reads only. `--origin` is an https base (GET, and HEAD for containers; no credential, a
generic User-Agent, at most --concurrency requests in flight) or a directory laid out
like the site. Trace-status and facts files come from `--mirror` when given, else from
the origin. Nothing is written except the `--json` report.
"""
import argparse
import base64
import hashlib
import json
import os
import struct
import sys
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor

UA = 'Mozilla/5.0 (compatible)'
EMPTY_DECISION = 'sha256:' + hashlib.sha256(b'blocktracer/display-decision/v1\n').hexdigest()
OTHER_SCHEMAS = ('ctfs/v6', 'ctfs/v5', 'ctfs/v4', 'ctfs/v3')
VERSIONS = ('1', '2', '3')


MAX_CONCURRENCY = 8


class Unanswered(Exception):
    """A request that no retry could answer: the gate cannot judge, so it exits 2."""


class Refused(Exception):
    """A path the tree names that the gate will not read (directory mode): exit 2."""


def parse_args(argv):
    ap = argparse.ArgumentParser(prog='registry-tree-gate.py', add_help=True)
    ap.add_argument('--origin', required=True)
    ap.add_argument('--mirror')
    ap.add_argument('--chain', action='append')
    ap.add_argument('--concurrency', type=int, default=4)
    ap.add_argument('--json')
    try:
        a = ap.parse_args(argv)
    except SystemExit as e:
        sys.exit(2 if e.code else 0)
    if not 1 <= a.concurrency <= MAX_CONCURRENCY:
        print(f'--concurrency must be 1..{MAX_CONCURRENCY}, got {a.concurrency}', file=sys.stderr)
        sys.exit(2)
    if not (a.origin.startswith('https://') or os.path.isdir(a.origin)):
        print('--origin must be an https URL or a directory', file=sys.stderr)
        sys.exit(2)
    if a.mirror and not os.path.isdir(a.mirror):
        print('--mirror must be a directory', file=sys.stderr)
        sys.exit(2)
    return a


class Origin:
    def __init__(self, origin, concurrency):
        self.origin = origin.rstrip('/')
        self.local = not origin.startswith('https://')
        self.gate = threading.BoundedSemaphore(concurrency)

    def fetch(self, rel, method='GET'):
        """(found, body): found is False for an absent object; Unanswered otherwise."""
        if self.local:
            # Every path here is built from what the registry and the tree name. In
            # directory mode one that is absolute or climbs out would read a file that is
            # not part of the tree, so it is refused by name rather than resolved.
            if names_outside(rel):
                raise Refused(f'the tree names {rel!r}, which is absolute or climbs with ..; not read')
            p = os.path.join(self.origin, rel)
            if not os.path.isfile(p):
                return False, b''
            if method == 'HEAD':
                return True, b''
            with open(p, 'rb') as f:
                return True, f.read()
        req = urllib.request.Request(f'{self.origin}/{rel}', method=method,
                                     headers={'User-Agent': UA, 'Accept-Encoding': 'identity'})
        last = None
        for attempt in range(5):
            with self.gate:
                try:
                    with urllib.request.urlopen(req, timeout=30) as r:
                        return True, (r.read() if method == 'GET' else b'')
                except urllib.error.HTTPError as e:
                    if e.code == 404:
                        return False, b''
                    last = f'HTTP {e.code}'
                except Exception as e:  # network: retried, then Unanswered
                    last = str(e)
            time.sleep(0.5 * (attempt + 1))
        raise Unanswered(f'{self.origin}/{rel}: {last}')


def names_outside(rel):
    """Whether a tree-relative path is absolute or climbs out with '..' (either separator)."""
    return os.path.isabs(rel) or rel.startswith('/') or '..' in rel.replace('\\', '/').split('/')


def shard(enc, ident):
    if enc == 'hex':
        h = (ident[2:] if ident.startswith('0x') else ident).lower()
        return (h + '0000')[:4]
    if enc == 'base58':
        return (ident + '1111')[:4].lower()
    raise ValueError(f'no shard rule here for transaction encoding {enc}')


def blake3_chunk(data):
    """BLAKE3 of at most 1,024 bytes (one chunk): a trace id's input is a few hundred."""
    if len(data) > 1024:
        raise ValueError('longer than one BLAKE3 chunk')
    iv = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]
    order = [2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8]
    lanes = [(0, 4, 8, 12), (1, 5, 9, 13), (2, 6, 10, 14), (3, 7, 11, 15),
             (0, 5, 10, 15), (1, 6, 11, 12), (2, 7, 8, 13), (3, 4, 9, 14)]
    cv, last = iv, max(0, (len(data) - 1) // 64)
    for k in range(last + 1):
        block = data[64 * k:64 * k + 64]
        m = list(struct.unpack('<16I', block.ljust(64, b'\0')))
        # flags: 1 the chunk's first block, 2 its last, 8 the root
        s = cv + iv[:4] + [0, 0, len(block), (1 if k == 0 else 0) | (10 if k == last else 0)]
        for _ in range(7):
            for i, (a, b, c, d) in enumerate(lanes):
                for x, r, t in ((m[2 * i], 16, 12), (m[2 * i + 1], 8, 7)):
                    s[a] = (s[a] + s[b] + x) & 0xffffffff
                    v = s[d] ^ s[a]
                    s[d] = (v >> r | v << (32 - r)) & 0xffffffff
                    s[c] = (s[c] + s[d]) & 0xffffffff
                    v = s[b] ^ s[c]
                    s[b] = (v >> t | v << (32 - t)) & 0xffffffff
            m = [m[i] for i in order]
        cv = [s[i] ^ s[i + 8] for i in range(8)]
    return struct.pack('<8I', *cv)


def trace_id(parts):
    material = '\x1f'.join(parts).encode()
    digest = blake3_chunk(material) if parts[1] == '3' else hashlib.sha1(material).digest()
    return base64.b32encode(digest).decode().lower().rstrip('=')[:26]


def trace_dir(eid, rec, profile_hash, schema, version):
    parts = ['blocktracer/trace/v1', version, eid, rec['id'], rec['build'], profile_hash, schema]
    if version != '1':
        parts.append(EMPTY_DECISION)
    t = trace_id(parts)
    return f't/{t[:2]}/{t[2:4]}/{t}'


def main(argv):
    a = parse_args(argv)
    origin = Origin(a.origin, a.concurrency)

    def read_json(rel):
        if a.mirror:
            if names_outside(rel):
                raise Refused(f'the tree names {rel!r}, which is absolute or climbs with ..; not read')
            p = os.path.join(a.mirror, rel)
            if os.path.isfile(p):
                with open(p, encoding='utf-8') as f:
                    return json.load(f)
        found, body = origin.fetch(rel)
        return json.loads(body) if found else None

    def reachable(d):
        found, body = origin.fetch(f'{d}/manifest.json')
        if not found:
            return False
        try:
            m = json.loads(body)
        except ValueError:
            return False
        cfile = (m.get('container') or {}).get('file', 'trace.ct')
        return origin.fetch(f'{d}/{cfile}', 'HEAD')[0]

    reg = read_json('registry/chains.v1.json')
    if not reg or not isinstance(reg.get('chains'), dict):
        print('registry/chains.v1.json cannot be read', file=sys.stderr)
        return 2
    report, overall = {}, True
    for chain, pin in sorted(reg['chains'].items()):
        if a.chain and chain not in a.chain:
            continue
        enc = (pin.get('identifierEncoding') or {}).get('transaction', 'hex')
        cur = read_json(f'd/{chain}/current.json')
        r = report[chain] = {
            'pin': {'recorderBuild': (pin.get('recorder') or {}).get('build'),
                    'profileHash': (pin.get('profile') or {}).get('hash'),
                    'traceSchema': pin.get('traceSchema'), 'derivation': 'artifactSchemaVersion 1'},
            'generation': cur and cur.get('generation'), 'ready': 0, 'at_registry': 0,
            'other_only': 0, 'other_by_variant': {}, 'missing': 0, 'examples': {}}
        if not cur:
            r['error'] = 'no current.json'
            r['PASS'] = False
            overall = False
            print(f"{chain:22s} FAIL: no d/{chain}/current.json", flush=True)
            continue
        root = read_json(f"d/{chain}/g/{cur['generation']}/root.json") or {}
        version = str(root.get('artifactSchemaVersion') or 1)
        if version not in VERSIONS:
            print(f'{chain}: the root states artifactSchemaVersion {version}, which this gate does not know',
                  file=sys.stderr)
            return 2
        r['pin']['derivation'] = f'artifactSchemaVersion {version}'
        tsv = root.get('traceSelectionVersion') or cur.get('traceSelectionVersion')
        txs = []
        own = {}    # a transaction whose record has a version of its own (its state entry names it)
        for sp in (root.get('maps') or {}).get('txstate', []):
            # Two layouts: an epoch file (txstate/e<N>.json) holding many transactions'
            # states, or one file per transaction (txstate/<shard>/<tx>.json).
            if os.path.basename(os.path.dirname(sp)) == 'txstate' and os.path.basename(sp).startswith('e'):
                j = read_json(sp) or {}
                states = j.get('states') or {}
                txs += list(states.keys())
                own.update({k: s['traceVersion'] for k, s in states.items() if s.get('traceVersion')})
            else:
                txs.append(os.path.basename(sp)[:-len('.json')])
                j = read_json(sp) or {}
                if j.get('traceVersion'):
                    own[txs[-1]] = j['traceVersion']
        schemas = [pin.get('traceSchema')] + [s for s in OTHER_SCHEMAS if s != pin.get('traceSchema')]

        def one(tx):
            sh = shard(enc, tx)
            ts = read_json(f'd/{chain}/ts/{own.get(tx, tsv)}/{sh}/{tx}.json')
            if not ts:
                # A version of its own promises a record; without one the layer's says there is none.
                return [('missing', None, tx)] if tx in own else []
            entries = ts.get('executions') or ([ts['trace']] if 'trace' in ts else [])
            live = [e for e in entries if e.get('availability') not in ('absent', 'unsupported')]
            if not live:
                return []
            facts = read_json(f'd/{chain}/tx/{sh}/{tx}.json') or {}
            out = []
            for e in live:
                execs = facts.get('executions', [])
                ex = next((x for x in execs if (e.get('selector') or '') == (x.get('selector') or '')), None)
                if ex is None and len(execs) == 1 and len(entries) == 1:
                    ex = execs[0]
                if ex is None:
                    out.append(('missing', None, tx))
                    continue
                rec = e.get('recorder') or pin['recorder']
                at_registry = reachable(trace_dir(ex['executionInputId'], rec, pin['profile']['hash'],
                                                  pin['traceSchema'], version))
                if at_registry:
                    out.append(('registry', None, tx))
                    continue
                hit = None
                recs = ([('entry', e['recorder'])] if e.get('recorder') else []) + [('pin', pin['recorder'])]
                for rname, rr in recs:
                    for schema in schemas:
                        for ver in VERSIONS:
                            if rr is rec and schema == pin['traceSchema'] and ver == version:
                                continue
                            if reachable(trace_dir(ex['executionInputId'], rr, pin['profile']['hash'], schema, ver)):
                                hit = f'recorder={rname} traceSchema={schema} artifactSchemaVersion={ver}'
                                break
                        if hit:
                            break
                    if hit:
                        break
                out.append(('other', hit, tx) if hit else ('missing', None, tx))
            return out

        with ThreadPoolExecutor(max_workers=a.concurrency) as pool:
            for res in pool.map(one, txs):
                for kind, variant, tx in res:
                    r['ready'] += 1
                    if kind == 'registry':
                        r['at_registry'] += 1
                    elif kind == 'other':
                        r['other_only'] += 1
                        r['other_by_variant'][variant] = r['other_by_variant'].get(variant, 0) + 1
                        r['examples'].setdefault(variant, tx)
                    else:
                        r['missing'] += 1
                        r['examples'].setdefault('missing', tx)
        r['PASS'] = r['other_only'] == 0
        overall &= r['PASS']
        print(f"{chain:22s} gen={r['generation']} pin traceSchema={r['pin']['traceSchema']} "
              f"ready={r['ready']} at_registry={r['at_registry']} other_only={r['other_only']} "
              f"missing={r['missing']} {'PASS' if r['PASS'] else 'FAIL'} {r['other_by_variant'] or ''}", flush=True)
    print(f"GATE {'PASS' if overall else 'FAIL'} for {a.origin}")
    if a.json:
        with open(a.json, 'w', encoding='utf-8') as f:
            json.dump(report, f, indent=1)
    return 0 if overall else 1


if __name__ == '__main__':
    try:
        sys.exit(main(sys.argv[1:]))
    except Unanswered as e:
        print(f'registry-tree-gate: a request went unanswered after retries: {e}', file=sys.stderr)
        sys.exit(2)
    except Refused as e:
        print(f'registry-tree-gate: {e}', file=sys.stderr)
        sys.exit(2)
