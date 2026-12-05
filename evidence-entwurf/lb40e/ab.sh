#!/bin/bash
# LB-40e: A/B S18 mit 5 Aufträgen im Wechsel (LE-034); neu = Prüfkopie LB-40e (Vorgangsmodell), alt = 8e1ed49.
# Aufruf: ab.sh <läufe je Seite> ; Prüfkopien unter $TMPDIR, Ausgabe nach evidence-entwurf/lb40e.
H=$(cd "$(dirname "$0")" && pwd); N=$TMPDIR/worker-3-LB-40e; A=$TMPDIR/worker-3-LB-40e-basis
rm -f "$H"/neu-5-allein.jsonl "$H"/alt-5-allein.jsonl
for r in $(seq 1 "$1"); do
  if [ $((r % 2)) -eq 1 ]; then order="neu alt"; else order="alt neu"; fi
  for side in $order; do
    dir=$N; [ "$side" = alt ] && dir=$A
    "$H/run.sh" "$dir" 5 1 "$side-r$r" "$H/$side-5-allein.jsonl" > /dev/null
  done
  echo "$(date +%H:%M) Lauf $r/$1"
done
echo "chromium/playwright übrig: $(ps -eo args | grep -cE '[c]hrom|[p]laywright test')"
