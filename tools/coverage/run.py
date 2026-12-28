"""Repository-wide unit coverage. All commands use the same tracked inventory."""

import argparse
import os
from pathlib import Path
import sys

from evidence import ADAPTERS, collect
from gate import check, FAILURES
from inventory import inventory


ROOT = Path(__file__).resolve().parents[2]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--proposed', action='store_true', help='also include untracked, nonignored files')
    commands = parser.add_subparsers(dest='command', required=True)
    commands.add_parser('inventory')
    commands.add_parser('collect').add_argument('lane', choices=ADAPTERS)
    commands.add_parser('check')
    commands.add_parser('all')
    args = parser.parse_args()
    try:
        entries, errors = inventory(ROOT, args.proposed)
    except FAILURES as exc:
        entries, errors = {}, [f'inventory: {exc}']
    if args.command in ('inventory', 'collect') and errors:
        print(*errors, sep='\\n', file=sys.stderr)
        return 2
    if args.command == 'inventory':
        return 0
    directory = Path(os.environ['COVERAGE_DIR']).resolve()
    if directory.is_relative_to(ROOT) or ROOT.is_relative_to(directory):
        raise ValueError('COVERAGE_DIR must be a separate scratch directory outside the repository')
    directory.mkdir(parents=True, exist_ok=True)
    if args.command == 'collect':
        collect(ROOT, directory, entries, args.lane)
        return 0
    if args.command == 'all' and not errors:
        for lane in ADAPTERS:
            try:
                collect(ROOT, directory, entries, lane)
            except FAILURES as exc:
                errors.append(f'collect {lane}: {exc}')
    return check(ROOT, directory, entries, errors)


if __name__ == '__main__':
    try:
        sys.exit(main())
    except FAILURES as exc:
        print(f'Invalid coverage input: {exc}', file=sys.stderr)
        sys.exit(2)
