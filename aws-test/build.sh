#!/usr/bin/env bash
# Builds the Lambda image and pushes it.
# bash build.sh <registry>/<repository>:<tag>
set -euo pipefail
cd "$(dirname "$0")"; source tools.sh
NODE_IMAGE=gcr.io/distroless/nodejs24-debian13@sha256:7ebc9e3300f8d9905c3822340645ca9e7213af5d7d71f781cef46b28e7065f87
PYTHON_IMAGE=gcr.io/distroless/python3-debian13@sha256:7c58d360375986c8885f2c1bef8486e1376062d25f6995747a2d8dcef8ce7a60

[ -d node_modules ] || npm ci --no-audit --no-fund --loglevel=error
rm -rf build; T=build/var/task; mkdir -p $T/chromium $T/fonts $T/lib $T/node_modules
npx esbuild src/runtime.ts --bundle --platform=node --format=esm --target=node24 --external:playwright-core --outfile=$T/runtime.mjs --log-level=warning \
  --banner:js='import { createRequire } from "node:module"; const require = createRequire(import.meta.url);'
cp -R node_modules/playwright-core $T/node_modules/
# Chromium is unpacked here, because unpacking it at start added about 1.4 s to every cold start in a local run.
node -e '
const { brotliDecompressSync } = require("node:zlib"), { readFileSync, writeFileSync } = require("node:fs"), { execFileSync } = require("node:child_process");
const bin = "node_modules/@sparticuz/chromium/bin/", to = process.argv[1], un = (f) => brotliDecompressSync(readFileSync(bin + f)), untar = (f, dir) => execFileSync("tar", ["-x", "-C", dir], { input: un(f) });
writeFileSync(`${to}/chromium/chromium`, un("chromium.br"), { mode: 0o755 }); untar("swiftshader.tar.br", `${to}/chromium`); untar("al2023.tar.br", to); untar("fonts.tar.br", `${to}/fonts`);' $T
# Chromium needs SQLite to open any https page, and the Node image has none. The Python image of the same Debian release does.
crane export --platform linux/amd64 $PYTHON_IMAGE - | tar -xOf - usr/lib/x86_64-linux-gnu/libsqlite3.so.0.8.6 > $T/lib/libsqlite3.so.0
# Lambda runs the image as a user that owns none of these files.
chmod -R a+rX build/var
COPYFILE_DISABLE=1 tar -czf build/layer.tar.gz -C build var
crane mutate $NODE_IMAGE --platform linux/amd64 --append build/layer.tar.gz --workdir /var/task --cmd runtime.mjs \
  --env CHROME_PATH=/var/task/chromium/chromium --env LD_LIBRARY_PATH=/var/task/lib --env FONTCONFIG_PATH=/var/task/fonts --env HOME=/tmp -t "$1"
