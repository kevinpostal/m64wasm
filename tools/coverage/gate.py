"""Report individual obligations; never average a missing variant away."""

from collections import Counter
import json
import subprocess
import sys

from evidence import ADAPTERS, identity, verify


FAILURES = (ValueError, OSError, KeyError, TypeError, IndexError, ImportError, subprocess.CalledProcessError)


def summarize(record):
    counts = {}
    missed = []
    for name, points in record.items():
        if name == 'na':
            continue
        hits = 0
        for point in points:
            if point[-1] > 0:
                hits += 1
            else:
                missed.append([*point[:-1], name])
        counts[name] = {'covered': hits, 'total': len(points)}
    return {'counts': counts, 'uncovered': sorted(missed), 'na': record['na']}


def markdown(summary):
    yield f"# Unit coverage: {summary['status']} ({summary['revision']})\n"
    for message in summary['errors']:
        yield f'- Invalid evidence: {message}'
    for row in summary['measured']:
        yield f"\n## `{row['path']}` ({row['lane']}, {row['variant']})\n"
        for name, count in row['counts'].items():
            label = (f"{count['covered']}/{count['total']}" if count['total']
                     else f"N/A — {row['na'][name]}")
            yield f'- {name}: {label}'
        for start, col, end, stop, tag, name in row['uncovered']:
            yield f'- Miss: {name} {start}:{col}–{end}:{stop} `{tag}`'
    yield '\n## Unmeasured\n'
    for row in summary['unmeasured']:
        yield f"- `{row['path']}` ({row['lane']}, {row['variant']}): {row['reason']}"


def check(root, directory, entries, errors):
    errors = list(errors)
    try:
        revision = identity(root)
    except FAILURES as exc:
        errors.append(f'Cannot identify source revision: {exc}')
        revision = {'revision': 'unknown'}
    reports = {}
    if errors:
        # An invalid inventory may contain arbitrary JSON, including stale rows
        # never visited by inventory(). Only enumerate well-formed obligations.
        entries = {path: row for path, row in entries.items()
                   if isinstance(row, dict) and isinstance(row.get('lanes'), dict)
                   and all(isinstance(v, list) and all(isinstance(s, str) for s in v)
                           for v in row['lanes'].values())}
    for lane in ADAPTERS:
        try:
            reports[lane] = verify(root, directory, entries, lane, revision)
        except FAILURES as exc:
            errors.append(f'{lane}: {exc}')
    measured, missing = [], []
    for path, entry in sorted(entries.items()):
        for lane, variants in entry['lanes'].items():
            for variant in variants:
                label = {'path': path, 'lane': lane, 'variant': variant}
                if variant not in ADAPTERS.get(lane, ()):
                    missing.append({**label, 'reason': 'No verified unit mapping for this build'})
                elif lane not in reports:
                    missing.append({**label, 'reason': 'Missing or invalid lane evidence'})
                else:
                    metrics = reports[lane][variant][path]['metrics']
                    if 'unmeasured' in metrics:
                        missing.append({**label, 'reason': metrics['unmeasured']})
                    else:
                        measured.append({**label, **summarize(metrics)})
    misses = sum(len(row['uncovered']) for row in measured)
    if not measured and not missing:
        errors.append('Empty coverage denominator')
    code = 2 if errors else int(bool(missing or misses))
    result = {**revision, 'status': ['complete', 'incomplete', 'invalid'][code],
              'errors': errors, 'measured': measured, 'unmeasured': missing}
    with (directory / 'summary.json').open('w') as output:
        json.dump(result, output, indent=2)
    with (directory / 'summary.md').open('w') as output:
        for line in markdown(result):
            print(line, file=output)
    for error in errors:
        print(error, file=sys.stderr)
    families = Counter(row['lane'] for row in missing)
    print(f"{result['status']}: {len(measured)} measured variants, {misses} missed points, "
          f"{len(missing)} unmeasured variants {dict(families)}. See {directory / 'summary.md'}")
    return code
