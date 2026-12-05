# MapQP indoor navigation handoff

The mobile rebuild is on `indoor-navigation-rebuild` in the [CommandTech MapQP fork](https://github.com/CommandTech/MapQP). Indoor features currently require an opted-in development bundle and an authorized local building package. The production bundle uses an empty indoor data module.

## What is implemented

| Area | Functionality |
|---|---|
| Indoor data and map review (Phases 0–3) | Versioned building packages, validation, floor-plan calibration and aligned review layers. The five-floor pilot graph and floor plans are private. |
| Room search, routing and manual guidance (Phases 4–6) | Shared room search in Standard and Accessible Navigation, single- and cross-floor routing, spoken instructions and manual progress and location correction. Routing keeps access permission, physical accessibility and evidence separate. |
| Combined journeys (Phase 7) | Outdoor directions to a selected entrance, manual indoor handoff, and indoor guidance to the room under the accepted route policy. |
| Sensor experiments and recovery (Phases 8–11 and 13) | Entrance evidence, graph-constrained positioning, pressure-based floor suggestions, and gated progression and rerouting. Manual entry, floor confirmation and location correction remain available. Automatic Navigation is opt-in, with conservative evidence checks and VoiceOver safeguards. Indoor GPS is recorded for research only. |
| Field validation (Phase 14) | Solo field cards, checkpoint annotations, bounded local trace recording and sharing, deterministic replay, and a destination-free positioning test screen. The Node simulator exercises the real estimator and shared app pipeline. |

The main entry points are `mapqpApp/src/indoor/indoor-pipeline.ts` for shared decisions, `src/indoor/indoor-routing.ts` for routing, `src/hooks/use-combined-journey.ts` for the outdoor handoff, and `src/app/indoor-guidance.tsx` for indoor guidance. Simulation and replay tools live under `mapqpApp/scripts/`.

## Setup and checks

Use the Node version supported by the checked-in Expo SDK and install the locked dependencies. These PowerShell commands run from the repository root.

```powershell
Set-Location mapqpApp
npm ci
npx tsc --noEmit -p .
node --test scripts/test-*.cjs
```

Public development works with the normal authentication flow and no indoor package. For authorized device testing, place the supplied private files under `mapqpApp/private/`, then run these commands from `mapqpApp/`.

```powershell
node scripts/sync-private-data.cjs
$env:MAPQP_PRIVATE_DATA = '1'
npx expo start --lan --clear
```

Use Expo Go and the same Wi-Fi as the test computer. Use LAN for private packages. In the app, open **Settings → Support → Indoor Floor Review**. Try **Open positioning-only session** for standing, phone handling and straight-walk trials. For a combined test, select a mapped room in Standard or Accessible Navigation, use the accepted entrance and confirm entry manually if needed. Check manual fallback, floor confirmation, VoiceOver, and larger text. Record and share a trace only when needed, then keep it in an authorized local location.

### Simulate and replay

```powershell
node scripts/sim/run-simulation.cjs --building synthetic --seeds 20 --trace
node scripts/sim/compare-model-assumptions.cjs
node scripts/sim/run-simulation.cjs --building unity-hall --seeds 20
node scripts/analyze-indoor-field-trace.cjs private/traces/<trace>.json private/packages/<building>.json
node scripts/compare-indoor-sensor-continuity.cjs private/traces/<trace>.json private/packages/<building>.json private/pressure-profiles/<building>.json
```

Replace the bracketed filenames before running the last two commands. Generic outputs go to ignored `sim-output/`; the Unity Hall scenario requires the authorized package and pressure profile and writes to `private/sim/`. Every simulator report is labeled **SYNTHETIC: NOT FIELD VALIDATION**. Its truth comes from simulated movement and modeled geometry. Checkpoint annotations are for analysis and do not enter navigation decisions.

### Production privacy check

Run from `mapqpApp/`. Run the scan on both exports, including the opt-in export, even when developing with a private package present.

```powershell
Remove-Item Env:MAPQP_PRIVATE_DATA -ErrorAction SilentlyContinue
npx expo export --platform ios --platform android --no-bytecode --output-dir .expo/export-public
$env:MAPQP_PRIVATE_DATA = '1'
npx expo export --platform ios --platform android --no-bytecode --output-dir .expo/export-opt-in
node scripts/check-private-data-export.cjs .expo/export-public .expo/export-opt-in
```

The candidate audit found one strict TypeScript blocker already present at the branch base. `src/app/loading-screen.tsx` imports the unused `validateMapData` symbol. The local working-tree diff removes that symbol in a separate hunk and also contains a login bypass. The proposed commit includes only the unused-import cleanup. The separate issue with validating downloaded map data remains open.

In an isolated copy with the import cleanup, strict TypeScript, the generic simulator smoke run, and iOS and Android production exports passed without private files or local credentials. The exports passed the privacy scan with the opt-in unset and enabled. The audit reused the workspace's installed dependencies.

The private-data working tree had **374 passing and 52 failing** tests out of 426. The isolated candidate with no private files had **357 passing, 52 failing and 17 skipped**. The failure names matched. Known failures are in direction instructions (4), Leaflet destination marker (5), map data validation (2), navigation speech (17), navigation start focus (20), and session monitor (4). The skipped cases need the private pilot package.

## Limitations and remaining work

- **Phase 14 field validation and tuning.** One physical recording showed missed indoor movement and no eligible automatic action after replay. The post-recording lifecycle fixes and simulator still need another iPhone run. Start with stationary phone handling and measured straight walks in both directions, then collect an uninterrupted elevator trace. Entrance detection needs separate pass-by and actual-crossing trials. An estimated location or suggested floor remains separate from user confirmation. The pilot map is preliminary and access and wheelchair suitability require independent verification.
- **Phase 12 backend integration.** The mobile branch has no indoor API integration. Agree on the data contract, authorization for packages and individual plans, revision and cache handling, stale and offline behavior, and deployment ownership before connecting it. The separate server checkout has its own work in progress and is outside this handoff’s mobile commit.
- **Release readiness.** Field-verify map geometry, permissions and sensor behavior before enabling indoor automation for general use. Native motion permissions were left unchanged. Current iPhone sensor validation uses Expo Go, and Android and native builds need separate verification. Outdoor-only navigation remains available without indoor data.

## Authorized private transfer

For indoor device testing, the minimum set is the generated building package under `private/packages/` and its unnumbered floor plans under `private/floor-plans/<building>/`. Include the matching `private/pressure-profiles/` file and `private/field-scenarios.json` plus the private field guide when the teammate will validate sensors. Regenerate `private/index.ts` locally with `scripts/sync-private-data.cjs`.

If the teammate will maintain mapping, share the calibration and mapping definitions under `private/calibration/` and `private/mapping/`, the legacy room catalog, and source or numbered plans only when their use is authorized. If reproducing the physical replay, share only the authorized recording and any corresponding measured reference notes. Keep traces, annotated images, and generated reports outside Git. Each developer should obtain their own credentials through the team's normal approved process.
