#!/bin/sh
set -eu
# rustup target add wasm32-unknown-unknown
rustc --crate-type cdylib --target wasm32-unknown-unknown -C opt-level=z -C panic=abort -C strip=symbols rust/peaks.rs -o public/peaks.wasm
