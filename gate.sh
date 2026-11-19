#!/bin/sh
set -eu
cd "$(dirname "$0")"
cargo test -q 2>&1 | grep "test result" | sed "s/; finished.*//"
cargo clippy -q --all-targets -- -D warnings >/dev/null 2>&1
cargo run -q --example refuse
