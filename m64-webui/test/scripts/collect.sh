#!/bin/bash
# Run in the disposable Ubuntu container only. The repository is mounted read-only.
set -euo pipefail
test -f /.dockerenv && test "$PWD" = /work || exit 2
apt-get update
DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    git ca-certificates curl python3 shfmt=3.8.0-1 binutils libsqlite3-0
scratch=$(mktemp -d)
case $(uname -m) in
    x86_64) arch=linux64; checksum=7f5b4e888da76bdf4c0e4d13a6bb978650b2d47bd715c89c72e7492808ba5812 ;;
    aarch64) arch=aarch64; checksum=a5b9128dfb83aa008c02efc2aa34f2185286644f04b5c7780b01d7b7638f4bb7 ;;
    *) exit 2 ;;
esac
curl -fsSLo "$scratch/pypy.tgz" "https://downloads.python.org/pypy/pypy2.7-v8.1.1-$arch.tar.gz"
curl -fsSLo "$scratch/coverage.tgz" https://files.pythonhosted.org/packages/38/df/d5e67851e83948def768d7fb1a0fd373665b20f56ff63ed220c6cd16cb11/coverage-5.5.tar.gz
echo "$checksum  $scratch/pypy.tgz" | sha256sum -c -
echo "ebe78fe9a0e874362175b02371bdfbee64d8edc42a044253ddf4ee7d3c15212c  $scratch/coverage.tgz" | sha256sum -c -
tar -C "$scratch" -xf "$scratch/pypy.tgz"
tar -C "$scratch" -xf "$scratch/coverage.tgz"
export PYPY2="$scratch/pypy2.7-v8.1.1-$arch/bin/pypy"
export COVERAGE_PY_55="$scratch/coverage-5.5"
git config --global --add safe.directory /work
python3 tools/coverage/run.py collect scripts
