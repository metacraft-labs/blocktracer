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
EXPECTED = 25

passed = failed = 0


# The gate's refusal of a path outside the tree, as it states it. An escape arm requires this
# reason as well as the path, so an unrelated exit-2 failure that prints the path does not pass.
REFUSAL_REASON = 'which is absolute or climbs with ..; not read'


def escape_refused(code, text, path):
    return code == 2 and repr(path) in text and REFUSAL_REASON in text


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

    # The root states version 3: BLAKE3 addresses. The same traces under a root that states
    # nothing are at another derivation; a version nobody knows is refused.
    code, text = run(GATE, '--origin', os.path.join(FIX, 'pass-v3'), '--json', out_json)
    c = json.load(open(out_json)).get('gate-fixture', {})
    ok('a version 3 tree whose root says so PASSES (exit 0)', code == 0 and c.get('at_registry') == 2)
    tree = os.path.join(work, 'v3')
    shutil.copytree(os.path.join(FIX, 'pass-v3'), tree)
    root_path = os.path.join(tree, 'd', 'gate-fixture', 'g', '1', 'root.json')
    root = json.load(open(root_path))
    for value, claim, want in ((None, 'version 3 traces under a root that states no version FAIL (exit 1)', 1),
                               (9, 'a root that states an unknown version is refused (exit 2)', 2)):
        root['artifactSchemaVersion'] = value
        json.dump(root, open(root_path, 'w'))
        code, _ = run(GATE, '--origin', tree)
        ok(claim, code == want)

    # A transaction whose state entry names a version of its own is read there: the ready record
    # moved away from the layer's version counts the same, and a named one that is gone is missing.
    tree = os.path.join(work, 'own')
    shutil.copytree(os.path.join(FIX, 'pass'), tree)
    state_path = os.path.join(tree, 'd', 'gate-fixture', 'g', '1', 'txstate', 'e1.json')
    states = json.load(open(state_path))
    tx = next(iter(states['states']))
    layer = os.path.join(tree, 'd', 'gate-fixture', 'ts', '1', tx[2:6], tx + '.json')
    own = os.path.join(tree, 'd', 'gate-fixture', 'ts', 'c-own', tx[2:6], tx + '.json')
    os.makedirs(os.path.dirname(own))
    shutil.copy(layer, own)
    late = json.load(open(layer))
    late['trace']['availability'] = 'absent'
    json.dump(late, open(layer, 'w'))
    run(GATE, '--origin', tree, '--json', out_json)
    ok("CONTROL: a state that names no version reads the layer's record, which has no trace",
       json.load(open(out_json))['gate-fixture']['ready'] == 1)
    states['states'][tx]['traceVersion'] = 'c-own'
    json.dump(states, open(state_path, 'w'))
    run(GATE, '--origin', tree, '--json', out_json)
    c = json.load(open(out_json))['gate-fixture']
    ok('a record under a version of its own is the one read', c['ready'] == 2 and c['at_registry'] == 2)
    os.remove(own)
    run(GATE, '--origin', tree, '--json', out_json)
    ok('...and one that a state names and the tree lacks is counted missing',
       json.load(open(out_json))['gate-fixture']['missing'] == 1)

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
              "                                                  pin['traceSchema'], version))\n")
    ok('mutation "registry check skipped": its target occurs once', src.count(target) == 1)
    mutant = os.path.join(work, 'registry-tree-gate-mutant.py')
    with open(mutant, 'w', encoding='utf-8') as f:
        f.write(src.replace(target, '                at_registry = True\n'))
    code, text = run(mutant, '--origin', os.path.join(FIX, 'fail'))
    ok('mutation "registry check skipped": the fail/ mirror now PASSES, so this suite catches it (red)',
       code == 0 and 'GATE PASS' in text)

    # --concurrency is 1..8: a higher value is a usage error, the cap itself is not.
    code, text = run(GATE, '--origin', os.path.join(FIX, 'pass'), '--concurrency', '9')
    ok('--concurrency 9 is refused (exit 2)', code == 2 and '--concurrency must be 1..8' in text)
    code, _ = run(GATE, '--origin', os.path.join(FIX, 'pass'), '--concurrency', '8')
    ok('CONTROL: --concurrency 8 runs (exit 0)', code == 0)

    # Directory mode: a path the tree names outside itself is refused, by name.
    code, text = run(GATE, '--origin', os.path.join(FIX, 'escape-dotdot'))
    ok("a txstate path that climbs with '..' is refused (exit 2), naming it and why",
       escape_refused(code, text, '../outside/txstate/e1.json'))
    code, text = run(GATE, '--origin', os.path.join(FIX, 'escape-absolute'))
    ok('an absolute txstate path is refused (exit 2), naming it and why',
       escape_refused(code, text, '/registry-tree-gate-fixture-absolute/txstate/e1.json'))

    # MUTANT: the outside-path refusal replaced by an UNRELATED exit-2 failure that still
    # prints the path. The escape arms must not accept it: they require the refusal reason.
    target = ("                raise Refused(f'the tree names {rel!r}, which is absolute or climbs "
              "with ..; not read')\n")
    ok('mutation "an unrelated exit-2 names the path": its target occurs in the directory-mode read',
       src.count(target) == 2)
    with open(mutant, 'w', encoding='utf-8') as f:
        f.write(src.replace(target, "                raise Unanswered(f'{rel!r}: no answer')\n", 1))
    code, text = run(mutant, '--origin', os.path.join(FIX, 'escape-dotdot'))
    ok('mutation "an unrelated exit-2 names the path": exit 2 naming the path, and the escape arm refuses it (red)',
       code == 2 and "'../outside/txstate/e1.json'" in text
       and not escape_refused(code, text, '../outside/txstate/e1.json'))

    # MUTANT: the outside-path check removed. The gate then reads outside/txstate/e1.json.
    target = "    return os.path.isabs(rel) or rel.startswith('/') or '..' in rel.replace('\\\\', '/').split('/')\n"
    ok('mutation "paths outside the tree followed": its target occurs once', src.count(target) == 1)
    with open(mutant, 'w', encoding='utf-8') as f:
        f.write(src.replace(target, '    return False\n'))
    code, text = run(mutant, '--origin', os.path.join(FIX, 'escape-dotdot'))
    ok('mutation "paths outside the tree followed": the escaping tree is read, not refused (red)',
       code != 2 and 'gate-fixture' in text and 'ready=' in text)

    # MUTANT: the concurrency bound removed.
    target = "    if not 1 <= a.concurrency <= MAX_CONCURRENCY:\n"
    ok('mutation "no concurrency bound": its target occurs once', src.count(target) == 1)
    with open(mutant, 'w', encoding='utf-8') as f:
        f.write(src.replace(target, '    if False:\n'))
    code, _ = run(mutant, '--origin', os.path.join(FIX, 'pass'), '--concurrency', '9')
    ok('mutation "no concurrency bound": --concurrency 9 is accepted (red)', code == 0)
finally:
    shutil.rmtree(work, ignore_errors=True)

print(f"\n{'PASS' if failed == 0 else 'FAIL'}: {passed} of {passed + failed}")
if passed + failed != EXPECTED:
    print(f'registry-tree-gate-selftest: {passed + failed} assertion(s) ran and {EXPECTED} are declared')
    sys.exit(1)
sys.exit(0 if failed == 0 else 1)
