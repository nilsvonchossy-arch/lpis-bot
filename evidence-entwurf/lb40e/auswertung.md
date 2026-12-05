| Reihe | Läufe | REGISTERED + rc 0 | Staffel ≤ 10 ms | Median | p95 | Max | syncMs Median / Max | load1 Median |
|---|---|---|---|---|---|---|---|---|
| neu-5-allein | 20 | 20/20 | **20/20** | 0.16 | 0.27 | 0.31 | 0.02 / 0.15 | 0.3 |
| alt-5-allein | 20 | 20/20 | **20/20** | 2.98 | 6.37 | 8.10 | 0.69 / 2.79 | 0.48 |

Neu = Prüfkopie LB-40e (Stand e9aef1e, Adapter identisch zum Endstand), alt = 8e1ed49; Reihenfolge je Lauf getauscht (LE-034), ohne Parallellast. AC-10: 20/20 ≤ 10 ms.

Abdeckung (Unit-Tests der Adapterdateien, `--coverage.include` auf beide Adapterdateien; die Projektkonfiguration misst nur `src/core`):

| Stand | Stmts | Branch | Funcs | Lines |
|---|---|---|---|---|
| neu (beide Dateien) | 89,77 | 82,82 | 84,25 | 90,82 |
| alt 8e1ed49 (Adapter) | 87,50 | 78,37 | 70,27 | 90,45 |

`src/core`-Abdeckung unverändert (95,57 / 91,87 / 97,78 / 95,70 an beiden Ständen).
