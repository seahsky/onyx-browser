#!/usr/bin/env bash
# Runs the real image under AWS's Lambda emulator with Lambda-like limits. Needs Linux x86_64, Docker, curl and Python 3. No AWS account.
# bash local.sh check                 build, then the same state and safety test that runs on AWS
# bash local.sh run <measure args>    any other measure.ts command, on an image that is built
set -euo pipefail
cd "$(dirname "$0")"; source tools.sh; mkdir -p .local; L=$PWD/.local
export AWS_ACCESS_KEY_ID=local AWS_SECRET_ACCESS_KEY=local AWS_REGION=us-east-1 BUCKET=${BUCKET:-onyx-local} LOCAL_PORTS=${LOCAL_PORTS:-9100,9101}
GATEWAY=$(docker network inspect bridge -f '{{(index .IPAM.Config 0).Gateway}}')
start() {
  docker rm -f "onyx-$1" >/dev/null 2>&1 || true
  docker run -d --name "onyx-$1" -p "127.0.0.1:$1:9000" --memory 2048m --memory-swap 2048m --cpus 1.16 --user 993:990 --read-only --tmpfs /tmp:size=512m,mode=1777,exec --shm-size 64m \
    -v "$L/aws-lambda-rie:/rie:ro" --entrypoint /rie -e AWS_LAMBDA_FUNCTION_TIMEOUT=30 -e AWS_LAMBDA_FUNCTION_MEMORY_SIZE=2048 \
    -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY -e AWS_REGION -e BUCKET -e TEST_SHOP=1 -e "S3_ENDPOINT=http://$GATEWAY:5556" ${EXTRA_ENV:-} \
    onyx-browser --runtime-interface-emulator-address 0.0.0.0:9000 --runtime-api-address 127.0.0.1:9001 /nodejs/bin/node runtime.mjs >/dev/null
  for _ in $(seq 100); do (echo >"/dev/tcp/127.0.0.1/$1") 2>/dev/null && return; sleep 0.1; done; docker logs "onyx-$1"; return 1
}
[ "${1:-}" = restart ] && { start "$2"; exit; }
[ -x .local/aws-lambda-rie ] || { curl -fsSL -o .local/aws-lambda-rie https://github.com/aws/aws-lambda-runtime-interface-emulator/releases/latest/download/aws-lambda-rie; chmod +x .local/aws-lambda-rie; }
[ -d .local/venv ] || { python3 -m venv .local/venv; .local/venv/bin/pip install -q 'moto[server,s3]==5.2.7'; }
if [ "${1:-}" = check ]; then
  [ -d node_modules ] || npm ci --no-audit --no-fund --loglevel=error
  npm run check
  crane registry serve --address 127.0.0.1:5557 2>/dev/null & REGISTRY=$!
  bash build.sh 127.0.0.1:5557/onyx-browser:local; docker pull -q 127.0.0.1:5557/onyx-browser:local; docker tag 127.0.0.1:5557/onyx-browser:local onyx-browser; kill $REGISTRY
fi
.local/venv/bin/moto_server -H 0.0.0.0 -p 5556 >.local/moto.log 2>&1 & MOTO=$!
trap 'kill $MOTO 2>/dev/null; for p in ${LOCAL_PORTS//,/ }; do docker rm -f "onyx-$p" >/dev/null 2>&1; done' EXIT
export S3_ENDPOINT=http://127.0.0.1:5556
for _ in $(seq 50); do curl -s -o /dev/null -X PUT "$S3_ENDPOINT/$BUCKET" && break; sleep 0.2; done
for p in ${LOCAL_PORTS//,/ }; do start "$p"; done
if [ "${1:-}" = check ]; then node measure.ts state; else shift; node measure.ts "$@"; fi
