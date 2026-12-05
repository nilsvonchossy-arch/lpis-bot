#!/bin/bash
# LB-40d-N2-r2: A/B im Wechsel (LE-034), neu = 6cedca8 (CDP), alt = 84b717c (goto); Reihenfolge je Lauf getauscht.
W=/tmp/claude-1000/lb40dn2; O=/home/nilsvc/projekte/lpis-bot-worker-2/evidence-entwurf/lb40dn2
step() { # jobs runs-per-side load suffix
  for r in $(seq 1 $2); do
    if [ $((r % 2)) -eq 1 ]; then order="neu alt"; else order="alt neu"; fi
    for side in $order; do
      name=cdp; [ $side = alt ] && name=goto
      "$W/run.sh" "$W/$side" "$1" 1 "$name-r$r" "$O/$name-$1-$4.jsonl" $3 > /dev/null
    done
    echo "$(date +%H:%M) $1 $4 Lauf $r/$2"
  done
}
rm -f $O/*.jsonl
step 5 20 "" allein
step 10 20 "" allein
step 5 5 last last
step 10 5 last last
echo "$(date +%H:%M) AB-FERTIG; Lastprozesse übrig: $(pgrep -fc 'for\(;;\)\{\}')"
cd $W/neu
files=$(ls tests/e2e/*.spec.ts | grep -v electron-smoke)
ENGINE_PROBE=1 timeout 3000 npx playwright test $files --workers=1 --reporter=line > $O/../lb40dn2-engine-probe.log 2>&1
echo "$(date +%H:%M) PROBE rc=$? $(grep -E '^\s+[0-9]+ (passed|failed|skipped|flaky)' $O/../lb40dn2-engine-probe.log | tr '\n' ' ')"
grep -E '^\s+[0-9]+\) ' $O/../lb40dn2-engine-probe.log | head
echo "chromium/playwright übrig: $(ps -eo args | grep -cE '[c]hrom|[p]laywright test')"
