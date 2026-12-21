#!/usr/bin/env python3
"""Does the registry-vs-tree gate tell a tree its registry describes from one it does not?

usage: python3 -I tools/chain/registry-tree-gate-selftest.py

OFFLINE, over the committed fixture mirrors (tools/chain/fixtures/registry-tree-gate/,
written by make-fixtures.py there): `pass/` serves both ready traces at the registry's
derivation; `fail/` serves one ONLY at a ctfs/v4 address. A MUTANT of the gate whose
registry-derivation check is skipped (every ready trace counted as at the registry)
must let `fail/` through, so this suite goes red against it. Plus the exit codes: 2 for
a usage error and for an unreadable registry. The standard library only.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
GATE = os.path.join(HERE, 'registry-tree-gate.py')
FIX = os.path.join(HERE, 'fixtures', 'registry-tree-gate')
EXPECTED = 9

passed = failed = 0


def ok(claim, cond):
    global passed, failed
    if cond:
        passed += 1
        print(f'  [OK]     {claim}')
    else:
        failed += 1
        print(f'  [FAILED] {claim}')


def run(gate, *args):
    r = subprocess.run([sys.executable, '-I', gate, *args], capture_output=True, text=True, timeout=120)
    return r.returncode, r.stdout + r.stderr


work = tempfile.mkdtemp(prefix='registry-tree-gate-selftest-')
try:
    # PASS: every ready trace at the registry derivation.
    out_json = os.path.join(work, 'pass.json')
    code, text = run(GATE, '--origin', os.path.join(FIX, 'pass'), '--json', out_json)
    rep = json.load(open(out_json)) if os.path.exists(out_json) else {}
    c = rep.get('gate-fixture', {})
    ok('the pass/ mirror PASSES (exit 0)', code == 0 and 'GATE PASS' in text)
    ok('...counting both ready traces at the registry, the absent one not at all',
       c.get('ready') == 2 and c.get('at_registry') == 2 and c.get('other_only') == 0 and c.get('missing') == 0)

    # FAIL: one ready trace only at a non-registry derivation.
    out_json = os.path.join(work, 'fail.json')
    code, text = run(GATE, '--origin', os.path.join(FIX, 'fail'), '--json', out_json)
    rep = json.load(open(out_json)) if os.path.exists(out_json) else {}
    c = rep.get('gate-fixture', {})
    ok('the fail/ mirror FAILS (exit 1)', code == 1 and 'GATE FAIL' in text)
    ok('...naming the trace reachable only under ctfs/v4',
       c.get('at_registry') == 1 and c.get('other_only') == 1
       and c.get('other_by_variant') == {'recorder=pin traceSchema=ctfs/v4 artifactSchemaVersion=1': 1})

    # --mirror for the trace-status and facts, the origin for the traces: the same verdict.
    code, _ = run(GATE, '--origin', os.path.join(FIX, 'fail'), '--mirror', os.path.join(FIX, 'fail'))
    ok('--mirror beside the same origin gives the same verdict (exit 1)', code == 1)

    # Exit 2: usage, and a registry that cannot be read.
    code, _ = run(GATE)
    ok('no --origin is a usage error (exit 2)', code == 2)
    empty = os.path.join(work, 'empty')
    os.makedirs(empty)
    code, text = run(GATE, '--origin', empty)
    ok('an origin with no registry is exit 2, not a pass', code == 2 and 'cannot be read' in text)

    # MUTANT: the registry-derivation check skipped. It must let fail/ through.
    src = open(GATE, encoding='utf-8').read()
    target = ("                at_registry = reachable(trace_dir(ex['executionInputId'], rec, pin['profile']['hash'],\n"
              "                                                  pin['traceSchema'], '1'))\n")
    ok('mutation "registry check skipped": its target occurs once', src.count(target) == 1)
    mutant = os.path.join(work, 'registry-tree-gate-mutant.py')
    with open(mutant, 'w', encoding='utf-8') as f:
        f.write(src.replace(target, '                at_registry = True\n'))
    code, text = run(mutant, '--origin', os.path.join(FIX, 'fail'))
    ok('mutation "registry check skipped": the fail/ mirror now PASSES, so this suite catches it (red)',
       code == 0 and 'GATE PASS' in text)
finally:
    shutil.rmtree(work, ignore_errors=True)

print(f"\n{'PASS' if failed == 0 else 'FAIL'}: {passed} of {passed + failed}")
if passed + failed != EXPECTED:
    print(f'registry-tree-gate-selftest: {passed + failed} assertion(s) ran and {EXPECTED} are declared')
    sys.exit(1)
sys.exit(0 if failed == 0 else 1)
