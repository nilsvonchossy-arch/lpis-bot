#!/bin/bash
# Aufruf: run.sh <kopie> <jobs> <läufe> <label> <ausgabe.jsonl> [last]
dir=$1; jobs=$2; runs=$3; label=$4; out=$5; load=$6
cd "$dir" || exit 1
pids=()
if [ "$load" = "last" ]; then
  for i in 1 2 3 4; do timeout 1500 node -e "for(;;){}" & pids+=($!); done
  sleep 3
fi
for r in $(seq 1 "$runs"); do
  l1=$(cut -d" " -f1 /proc/loadavg)
  tmp=$(mktemp -p "$TMPDIR")
  ENGINE_PROBE=1 S18_JOBS=$jobs S18_OUT=$tmp timeout 300 npx playwright test tests/e2e/scheduler.spec.ts --workers=1 --reporter=line > "$tmp.log" 2>&1
  rc=$?
  line=$(cat "$tmp" 2>/dev/null | tail -1)
  [ -z "$line" ] && line='{}'
  node -e 'const l=JSON.parse(process.argv[1]);console.log(JSON.stringify({label:process.argv[2],jobs:+process.argv[3],run:+process.argv[4],rc:+process.argv[5],load1:+process.argv[6],...l}))' "$line" "$label" "$jobs" "$r" "$rc" "$l1" >> "$out"
done
for p in "${pids[@]}"; do kill "$p" 2>/dev/null; done
wait 2>/dev/null
echo fertig
