# Unity Hall floor-plan calibration (preliminary)

Private: describes protected floor plans. Kept in `mapqpApp/private/` (ignored by Git). Never commit or share.

- Package: `private/packages/unity-hall.json`, revision `2026-12-03-derived-1`, generated 2026-12-03.
- Status: **preliminary** for all five floors and all four entrances. Nothing here is field-verified.
- Reproduce: `node scripts/derive-plan-calibration.cjs private/calibration/unity-hall.json` (from `mapqpApp/`;
  `--dry-run` prints the results without writing). The config file holds every input listed below.

## Sources

| Input | What it is | Independent measurement? |
|---|---|---|
| Floor plans `private/floor-plans/unity-hall/floor-1…5.png` | Schematic line drawings, no scale bar, dimensions or north arrow. Byte-identical to `research-data/unity-hall-recovered-2026-10-15/UH/Blanks/UH1B…UH5B.png` (SHA-256 checked 2026-12-03). Not modified. | No |
| Building footprint | OpenStreetMap way 988097287 "Unity Hall", version 11 (2022-12-06), retrieved 2026-12-03 from api.openstreetmap.org. © OpenStreetMap contributors, ODbL. No `source` tag; presumably traced from aerial imagery. 23 vertices. | No (a map, not a survey) |
| Shared vertical features | The two elevator shafts (E1, E2) and stairwells A and B, drawn as solid colour regions on every floor. Stair C (floors 4–5) is not used: it is drawn about 2 m wider on floor 4 than on floor 5. | No |
| Entrance names and points | `src/data/wpi-buildings.json` (Unity Hall: four entrances, with floor numbers). Origin undocumented; see below. | Partly unknown |

There are **no** tape-measured or surveyed distances or points. `checkDistances` is empty on every floor.

## Method

1. **Floor 5 to the footprint.** Floor 5 is the only plan whose outline covers the whole footprint (lower floors are
   built into the hillside). Its exterior outline (the outer face of the drawn exterior walls; doorway gaps closed) is
   fitted to the footprint with a uniform-scale similarity transform (iterative closest point from 24 starting
   rotations; mirrored fits are tried too, as a diagnostic).
2. **Floors 1–4 to floor 5.** Each floor is fitted to floor 5 through the four shared features (bounding-box corners
   and centres: 20 point pairs). This assumes the shafts and stairwells are vertically stacked, which the outline check
   below supports.
3. **Reference points.** For each floor, 8 points are calculated from the resulting transform: the four feature
   centres and four extreme exterior corners. They have `source: "derived"` and `accuracyMeters: 3`. Because they are
   calculated from the transform, the app's fit reproduces them exactly (0.00 m RMS by construction); that number says
   nothing about accuracy, and the validator warns about it.
4. **Entrances.** Each outdoor entrance is linked by its exact outdoor name to a doorway chosen by inspecting the plan
   (a dotted exterior doorway on the right floor next to the projected outdoor point). The entrance node sits at the
   doorway midpoint. Accessibility is `unknown` for all four: the outdoor data marks them accessible, but that has not
   been verified, and unknown is never treated as accessible.

## Results

| Floor | m/px | Image "up" bearing | Fit to floor 5 (shared features) | Outline outside footprint |
|---|---|---|---|---|
| 1 | 0.06469 | 188.4° | 0.64 px RMS, 1.04 px max | max 0.26 m |
| 2 | 0.06473 | 188.4° | 0.44 px RMS, 0.85 px max | max 0.42 m |
| 3 | 0.05104 | 188.5° | 0.62 px RMS, 0.91 px max | max 0.36 m |
| 4 | 0.05383 | 188.5° | 0.38 px RMS, 0.57 px max | max 0.40 m |
| 5 | 0.06471 | 188.5° | (anchor) | max 0.39 m |

- Floor 5 outline to footprint: mean 0.149 m, 90 % within 0.208 m; footprint to outline: mean 0.316 m (the footprint
  has some walls the plan does not draw identically). The next-best distinct fit scores 6.13 m and the best mirrored
  fit 3.92 m (sum of both means), so the orientation is unambiguous and the plan is not mirrored.
- The images are drawn with **north at the bottom**: the top of each image points about 188° (south-southwest).
- Floors are not rotated relative to each other (≤ 0.06°). Floors 3 and 4 are simply drawn at a larger pixel scale.
- Floors 1–4 were **not** used in the footprint fit, yet their outlines, placed only through the shared features, stay
  within 0.26–0.42 m outside the footprint. This is a consistency check of the chain and of the stacking assumption,
  not an independent check of the footprint's accuracy (all floors still depend on it).

Entrances (distance from the outdoor point to the package's doorway node):

| Entrance | Floor | Plan doorway (px) | Distance | Nearest footprint vertex to the outdoor point |
|---|---|---|---|---|
| Floor 1 Entrance | 1 | 118, 248 | 1.11 m | 4.14 m |
| North Boyton Lot Entrance | 1 | 630, 530 | 1.84 m | 0.22 m |
| Floor 2 Side Entrance | 2 | 486, 41 | 2.02 m | 26.08 m |
| Floor 5 Entrance | 5 | 1256, 288 | 0.07 m | 0.12 m |

Two outdoor entrance points coincide with footprint vertices (0.12 m and 0.22 m), so they were very likely taken from
the same map data and are **not** independent checks. The other two (Floor 1 and Floor 2 Side) are not footprint
vertices and agree with plan doorways within 1.1 m and 2.0 m; their origin is undocumented, so this is weak
corroboration only. (The outdoor data spells "Boyton"; the package links to that exact name.)

## Accuracy and limitations

- **Relative (floor to floor):** about 1 px (5–7 cm) through the shared features, assuming stacked shafts.
- **Scale:** set by the footprint's size. It also depends on which edge of the drawn wall line is matched: matching the
  outer edge of a dilated wall instead of the wall's outer face changes the scale by about 1.2 %. Expect ±1–2 % until
  a tape measurement checks it.
- **Absolute position:** bounded by the footprint's own accuracy, typically 1–3 m for imagery-traced buildings and not
  verified here. Recorded as 3 m.
- The plans are schematic: individual room walls may not be to scale even where the exterior is.
- Old scale measurements from the previous implementation (inches over 26–75 px) were compared but not used: floor 1
  x 0.0637 (−1.5 %), floor 5 y 0.0651 (+0.6 %); the other four differ by 4–63 %. The spans are too short (walls are
  ~4 px thick) to check the scale.

## What would upgrade it (none required now)

1. One tape or laser measurement of a long straight span on any one floor, for example a main corridor end to end,
   entered as a check distance. Because the floors are chained, this checks the scale of all five floors.
2. On site, confirm that each of the four doorways above is the named entrance, and record whether it is step-free.
3. Surveyed or georeferenced drawings (for example from WPI Facilities) to verify absolute position. Phone GPS is not
   accurate enough to improve on the footprint.

## Recovered numbered floor plans (for Phase 3)

`research-data/unity-hall-recovered-2026-10-15/UH/Numbers/UH1N…UH5N.png` (checksums in that folder's `SHA256SUMS.txt`,
verified 2026-12-03) carry room numbers. They are a different size and crop from the blank plans but share the same
elevators and stairwells, and register to them with a similarity transform (pixel coordinates, y down):

`x_blank = a·x − b·y + c`, `y_blank = b·x + a·y + d`

| Floor | Numbered size | a | b | c | d | Residual |
|---|---|---|---|---|---|---|
| 1 | 1089×595 | 0.882688 | 0.000980 | −17.70 | 27.48 | 0.37 px RMS, 0.79 max |
| 2 | 1114×625 | 0.882816 | 0.001113 | −20.67 | 13.64 | 0.26 px RMS, 0.54 max |
| 3 | 1115×632 | 1.120052 | 0.000619 | 11.13 | 8.08 | 0.59 px RMS, 0.96 max |
| 4 | 735×409 | 1.581291 | −0.001842 | 1.56 | 9.96 | 0.77 px RMS, 1.13 max |
| 5 | 991×450 | 1.316847 | −0.000884 | −16.28 | −21.67 | 0.68 px RMS, 0.93 max |

These were computed with `featureRegion`, `featurePoints` and `fitSimilarity` from `scripts/derive-plan-calibration.cjs`.
They map room-label positions onto the calibrated plans. Room numbers are not yet in the package: room mapping is
Phase 3. The numbered plans stay in the research-data folder (outside the repository) and are not bundled.
