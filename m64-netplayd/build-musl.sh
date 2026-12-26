#!/usr/bin/env bash

set -Eeuo pipefail

readonly RELAY_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
readonly MUSL_TARGET="${NETPLAY_RUST_MUSL_TARGET:-x86_64-unknown-linux-musl}"
readonly MANIFEST_PATH="${RELAY_DIR}/Cargo.toml"
readonly OUTPUT_PATH="${RELAY_DIR}/target/${MUSL_TARGET}/release/netplayd"

case "${MUSL_TARGET}" in
    *-unknown-linux-musl) ;;
    *)
        echo "NETPLAY_RUST_MUSL_TARGET must name a Rust Linux musl target." >&2
        exit 2
        ;;
esac

if ! command -v cargo >/dev/null 2>&1; then
    echo "Required command not found: cargo" >&2
    exit 1
fi

echo "Building the Rust netplay relay for ${MUSL_TARGET}..."
cargo build \
    --release \
    --locked \
    --target "${MUSL_TARGET}" \
    --manifest-path "${MANIFEST_PATH}"

if [[ ! -x "${OUTPUT_PATH}" ]]; then
    echo "The expected musl artifact was not created: ${OUTPUT_PATH}" >&2
    exit 1
fi

echo "Static netplay relay: ${OUTPUT_PATH}"
if command -v file >/dev/null 2>&1; then
    file "${OUTPUT_PATH}"
fi
