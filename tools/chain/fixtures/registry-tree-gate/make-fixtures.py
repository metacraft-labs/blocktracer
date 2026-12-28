#!/usr/bin/env python3
"""Writes the two fixture mirrors registry-tree-gate-selftest.py runs the gate over.

usage: python3 -I tools/chain/fixtures/registry-tree-gate/make-fixtures.py

Each mirror is one chain laid out like the site (registry, current.json, a generation
root, an epoch txstate file, trace-status and facts objects, trace directories). In
`pass/` both ready traces sit at the registry-derived address, and in `pass-v3/` too, under
artifactSchemaVersion 3 (`V3`: computed with the reference program b3sum); in `fail/` the second sits
ONLY at a ctfs/v4 address. A third transaction's trace is absent, and is not counted.
`escape-dotdot/` and `escape-absolute/` name a txstate path outside the tree.
The container is `container.bin` (named by each manifest), not a recording.
Deterministic: re-running it rewrites the same bytes.
"""
import base64
import hashlib
import json
import os
import shutil

HERE = os.path.dirname(os.path.abspath(__file__))
CHAIN = 'gate-fixture'
PIN = {'recorder': {'id': 'fixture-recorder', 'build': 'sha1:' + '1' * 40},
       'profile': {'name': 'default', 'hash': 'sha1:' + '2' * 40},
       'traceSchema': 'ctfs/v6',
       'identifierEncoding': {'address': 'hex', 'block': 'hex', 'transaction': 'hex'}}
TXS = ['0x' + '0a' * 32, '0x' + '0b' * 32, '0x' + '0c' * 32]


# The ids of the first two transactions under version 3 and the empty display decision.
V3 = ['wp5oc5itsqwbq7ipoqou4imys3', 'y3zjo7ztpglw3pmpenqh4cpnyn']


def trace_dir(eid, schema):
    parts = ['blocktracer/trace/v1', '1', eid, PIN['recorder']['id'], PIN['recorder']['build'],
             PIN['profile']['hash'], schema]
    t = base64.b32encode(hashlib.sha1('\x1f'.join(parts).encode()).digest()).decode().lower().rstrip('=')[:26]
    return f't/{t[:2]}/{t[2:4]}/{t}'


def put(root, rel, obj):
    p = os.path.join(root, rel)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, 'w', encoding='utf-8') as f:
        if isinstance(obj, (bytes, bytearray)):
            f.write(obj.decode('latin-1'))
        else:
            f.write(json.dumps(obj, indent=1, sort_keys=True) + '\n')


def mirror(name, second_schema, v3=False):
    root = os.path.join(HERE, name)
    shutil.rmtree(root, ignore_errors=True)
    put(root, 'registry/chains.v1.json', {'version': 1, 'chains': {CHAIN: PIN}})
    put(root, f'd/{CHAIN}/current.json', {'chain': CHAIN, 'generation': '1', 'traceSelectionVersion': '1'})
    put(root, f'd/{CHAIN}/g/1/root.json', {'chain': CHAIN, 'generation': '1', 'traceSelectionVersion': '1',
                                         **({'artifactSchemaVersion': 3} if v3 else {}),
                                         'maps': {'txstate': [f'd/{CHAIN}/g/1/txstate/e1.json']}})
    put(root, f'd/{CHAIN}/g/1/txstate/e1.json', {'chain': CHAIN, 'epoch': 1,
                                               'states': {tx: {'canonical': True} for tx in TXS}})
    for i, tx in enumerate(TXS):
        sh = tx[2:6]
        eid = 'sha1:' + hashlib.sha1(f'{CHAIN}/{tx}'.encode()).hexdigest()
        put(root, f'd/{CHAIN}/tx/{sh}/{tx}.json', {'chain': CHAIN, 'executions': [{'selector': 'tx', 'executionInputId': eid}]})
        ready = i < 2
        put(root, f'd/{CHAIN}/ts/1/{sh}/{tx}.json', {'chain': CHAIN, 'tx': tx,
                                                   'trace': {'selector': 'tx', 'availability': 'ready' if ready else 'absent'}})
        if not ready:
            continue
        d = trace_dir(eid, PIN['traceSchema'] if i == 0 else second_schema)
        if v3:
            d = f't/{V3[i][:2]}/{V3[i][2:4]}/{V3[i]}'
        put(root, f'{d}/manifest.json', {'chain': CHAIN, 'tx': tx, 'container': {'file': 'container.bin'}})
        put(root, f'{d}/container.bin', b'fixture container bytes\n')


def escaping(name, txstate_path):
    """A tree whose generation root names a txstate path outside the tree."""
    root = os.path.join(HERE, name)
    shutil.rmtree(root, ignore_errors=True)
    put(root, 'registry/chains.v1.json', {'version': 1, 'chains': {CHAIN: PIN}})
    put(root, f'd/{CHAIN}/current.json', {'chain': CHAIN, 'generation': '1', 'traceSelectionVersion': '1'})
    put(root, f'd/{CHAIN}/g/1/root.json', {'chain': CHAIN, 'generation': '1', 'traceSelectionVersion': '1',
                                         'maps': {'txstate': [txstate_path]}})


mirror('pass', 'ctfs/v6')
mirror('pass-v3', 'ctfs/v6', v3=True)
mirror('fail', 'ctfs/v4')
# `escape-dotdot` climbs to `outside/txstate/e1.json`, a real file beside it, so a gate that
# followed the path would read it; `escape-absolute` names an absolute path.
outside = os.path.join(HERE, 'outside')
shutil.rmtree(outside, ignore_errors=True)
put(outside, 'txstate/e1.json', {'chain': CHAIN, 'epoch': 1, 'states': {TXS[0]: {'canonical': True}}})
escaping('escape-dotdot', '../outside/txstate/e1.json')
escaping('escape-absolute', '/registry-tree-gate-fixture-absolute/txstate/e1.json')
print('wrote the fixture mirrors under', HERE)
