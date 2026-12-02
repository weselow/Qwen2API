#!/usr/bin/env bash
# (Qwen2API-3bo, Qwen2API-q9r; in the repository since Qwen2API-a7p) The test gate with bless and
# a control run in the Node 24 image on a copy of the tree, then the worker's own test files on
# both Node majors (AGENTS.md, "The test gate"). The copy is made with tar, without .beads: its
# dolt LOCK does not copy while bd holds it (bd memory gate-copy-beads-locks), and the gate
# needs none of it. DOCKER_CMD names the docker to call (default docker), the way BD_CMD points
# the scripts of tools/bd-records at another bd — the tests point it at a recording fake, so a
# run that would reach the real docker by mistake fails loudly instead of running. A phase that
# fails shows in the exit: the run ends with the code of the first failed phase, the phases
# after it still run and are told in the log.
# usage: bash tools/gate-image/run-gate.sh <worktree> <out dir>
if [ "$#" -ne 2 ] || [ "${1#-}" != "$1" ] || [ "${2#-}" != "$2" ]; then
  echo "usage: bash tools/gate-image/run-gate.sh <worktree> <out dir>" >&2
  exit 2
fi
WT="$1"
OUT="$2"
DOCKER="${DOCKER_CMD:-docker}"
FAILED=''
mkdir -p "$OUT"
rm -f "$OUT/expected-counts.json"
export MSYS_NO_PATHCONV=1
log() { echo "$* $(date -u +%FT%TZ)" >> "$OUT/run.log"; }
# The code of a phase in the log, and the first failed one kept for the exit.
note() { code=$1; shift; log "$* exit=$code"; if [ "$code" -ne 0 ] && [ -z "$FAILED" ]; then FAILED=$code; fi; }
: > "$OUT/run.log"
log "gate start"
INNER='mkdir -p /src && cd /work && tar cf - --exclude=.beads . | tar xf - -C /src && cd /src && node tools/test-gate.js --bless && cp tests/expected-counts.json /out/ && node tools/test-gate.js'
"$DOCKER" run --rm \
  -v "$WT:/work:ro" -v "$OUT:/out" \
  -e API_KEY=ci-test-key -e DATA_SAVE_MODE=none -e ACCOUNTS= -e ENABLE_CLI=false \
  -e ENABLE_FILE_LOG=false -e CACHE_MODE=default -e SEARCH_INFO_MODE=text \
  -e TEST_GATE_TIMEOUT_MS=900000 \
  qwen2api-gate-node24 bash -c "$INNER" >> "$OUT/run.log" 2>&1
note $? "gate"
for image in qwen2api-gate-node24 qwen2api-gate-node20; do
  "$DOCKER" run --rm -v "$WT:/work:ro" -w /work "$image" node tools/gate-image/run-worker-tests.js >> "$OUT/run.log" 2>&1
  note $? "worker tests on $image"
done
log "ALL DONE"
exit "${FAILED:-0}"
