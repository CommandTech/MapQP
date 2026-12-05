# Unity Hall iPhone field guide

Keep this guide, traces, measurements and room-level data local. Mapping revision `phase-3-preliminary-5`.

## Pack and start

- iPhone 15 Pro with Expo Go and a private-data bundle over LAN. In `mapqpApp`, run `node scripts/sync-private-data.cjs`, then set `MAPQP_PRIVATE_DATA=1` and start Expo with `--lan --clear`. Use the laptop and phone on the same Wi-Fi.
- Use **Standard Navigation**, **Avoid stairs**, and normal hand-held orientation for the first runs. Do not enter a measured step length on validation runs: the app uses an outdoor calibration when the approach supports one, otherwise 0.65 m. Note the step-length source shown in positioning diagnostics. Use the **Validation** category for these baseline checks. Later, use **Calibration** for measured walks and keep them separate from validation.
- Check public access first. Remain on the public side of room thresholds. Skip unclear partitions, closed doors, staff areas and any stairwell with unverified re-entry. Do not use North Boyton Lot as a general approach.

## Record a run

1. Open **Show automation diagnostics**. Turn on **Experimental Automatic Navigation** for the initial runs. Choose **Choose scenario and recording details**, select the card, and review its ordered checkpoints. Set the carrying position and run number.
2. Tap **Start recording** before choosing the destination or confirming an indoor origin. Keep the app foregrounded. Check **Recording**, elapsed time and events left. The recording and next checkpoint carry into Indoor Guidance.
3. At each physical checkpoint, tap **Mark next checkpoint** once, when safe. The tap time is the observation time. Use **Show field test actions** to skip a checkpoint, select a different checkpoint, or record unexpected behavior or a manual intervention. The optional note applies to the next mark. For an event that needs immediate attention, mark it first without typing. Marking a point never confirms your location or advances directions.
4. Let the app run until the next safe checkpoint. When guidance stalls, record **Mark unexpected behavior**, then use the normal guidance confirmation or **Update my location** as needed. Record **Mark manual intervention** when you use manual recovery. If waiting or tapping is unsafe, prioritize normal movement and add a note at your next safe stop. A late mark is less precise than an on-time mark.
5. Tap **Stop recording**. Tap **Share trace** and save the named JSON to **On My iPhone** if available. Transfer it locally later to `mapqpApp/private/traces/`. The file includes the marks. Confirm it saved before using **Discard trace**, then start the next card. A capped trace might omit the end of the trip. If the panel is collapsed after handoff, reopen **Show automation diagnostics**.

## New in this build (hybrid positioning, replay-tested only)

- **Continuous steps across the hand-off.** Turn on **Experimental Automatic Navigation** before entering, so positioning starts with Indoor Guidance. Keep walking normally through the door. The trace should show one step session (`motion-session` with `joined: true` and a `handoffCounter`). If you reach Indoor Guidance more than 6 s after leaving the map, a fresh session is expected.
- **Outdoor stride calibration.** Before the approach, walk two straight stretches of about 2 minutes each in open sky, on paths without tall walls beside you. Do not stop or turn mid-stretch. Diagnostics should then show the step length source as *outdoor calibration*. Short or interrupted walks keep the default. That is expected.
- **Approach direction.** Walk the last 10–20 s straight toward the entrance. Sliding along the façade gives no direction hint. The hint only orders the starting directions and never selects one.
- **Indoor GPS (research only).** In Indoor Guidance, open **Show automation diagnostics** and tap **Record indoor GPS (research only)** while a trace is recording. Collect walking, a 60 s still hold opposite a known room, and an elevator ride. These readings never move the estimate, change floors or advance guidance.
- **Elevator heading.** Hold the phone still and in the same grip through the ride. Handling the phone, gaps or sensor disagreement break the carried heading. You still confirm the landing manually.
- **Floor 1 entrance corridor.** Note the walking direction from the Floor 1 entrance through the first jog, and whether you cut the corner. The recording suggests a diagonal walk across the jog.

## First visit · essential

### Short positioning-only cards

Open **Settings → Support → Indoor Floor Review**, select Unity Hall and the floor, then tap **Open positioning-only session**. Search for the place where you are physically standing, confirm it, and tap **Start positioning**. If asked, choose the actual direction you will face. Open positioning diagnostics and start a fresh positioning trace before moving. Expand **Sensor status** to see the step session, callback age, motion rate and candidate count. No pressure or GPS watch is started by this screen. Record those in Indoor Guidance if needed.

| Card | Walk | Look for |
|---|---|---|
| Still and phone handling (about 1 minute) | At a known public doorway, stand still for 30 seconds. Turn the phone in your hand without taking steps, then return it to its original grip. | Zero placed steps while stationary. Check whether the estimate disappears, drifts or asks for a new anchor. |
| Straight repeat (about 2 minutes) | Choose two public-side checkpoints along a straight hallway. Walk between them, stop briefly, then confirm the second checkpoint and repeat in reverse. Use a separate trace per direction when practical. | Check the location at the endpoint, uncertainty, and whether the status stopped updating before you arrived. If measured, keep that distance with the run notes. |

To compare a floor plan without re-anchoring, tap the displayed floor selector. Use **Correct my location** only after you have physically confirmed where you are. Tap **Stop recording**, then **Share trace**, and save locally with a name that identifies the card, direction and run. Tap **End session** when done. These standalone traces contain the raw positioning inputs and manual anchors. Use the combined-journey field recorder below when you need named checkpoint annotations.

For C, D and F, use **I'm already inside** if you enter setup from a combined journey. If positioning says it needs a starting point, stand at the actual public-side starting threshold and use **Update my location** to confirm that doorway once. Mark this as a manual intervention. For F, wait for **Monitoring floor changes** before boarding if you are measuring floor detection. A run with no baseline can still test the manual fallback.

If time is limited, run the stationary and straight cards first, then repeat B or F. On the elevator run, keep the app foregrounded and check the pressure rate before boarding and after exiting. A missing interval is valuable diagnostic evidence. Confirm the floor from the sign even if the app suggests a floor. In a separate safe run, briefly background and return to the app at a stationary checkpoint, then verify the step session changes and the app asks to re-anchor if needed. During the combined test, open **Show entry detection details**, then expand **Sensor status** outside. Expand **Sensor status** again indoors to check the GPS watch owner and whether the step counter was joined. The distance on the checkpoint card is a straight-line estimate between marked map points. Use your planned route and floor signs to navigate.

| Card | Walk | Tap and look for |
|---|---|---|
| A · Pass | Start about 25 m away on the public approach to Floor 2 Side. Select Room 232 and verify the planned entrance is Floor 2 Side. Walk past without crossing. | Mark approach, pass, then clear of the entrance. Expect zero automatic handoffs. If a countdown starts, mark it and choose **Not yet**. Export this run before repeating. |
| A · Enter | Select the entry variation, repeat the approach and cross at Floor 2 Side only if it is public. Continue toward 232 via the elevator lobby. Mapped indoor distance 38.9 m. | Mark outer threshold, inner vestibule opening if present, elevator lobby, and 232. Skip the inner checkpoint if the opening is absent. If there is no countdown, record the status, wait somewhere clear, and use manual handoff. Confirm arrival manually. |
| C · Adjacent doors | Start at the public side of 283 and go to 284, 4.6 m along the mapped approaches. | Mark 283, the short corridor, then 284. Expect no arrival at 283. Use manual arrival at the actual 284 threshold. |
| D · Hallway | Start at 235 and go to 288, 21.9 m. | Mark 235, the turn near 285, the corridor opposite 286, and 288. Note a missed or premature advance and whether a turn prompt played before the maneuver. |
| D · Deviation | Repeat the 235 → 288 plan, but near 285 use the public branch past 284 toward 282. | Mark departure and a safe stop opposite 282. Expect an uncertain estimate or manual recovery, not reliable automatic rerouting. Use **Update my location** after marking the outcome. Skip the destination checkpoint if the trip ends early. |
| F · Elevator, if time permits | Start at 235, route to 341 via E2 from Floor 2 to Floor 3, 44.9 m horizontal. Wait for pressure to settle before entering. | Mark 235, boarding, stopped car, actual exit, first hallway checkpoint, and 341. Avoid tapping while crossing the sill if unsafe. Verify the floor sign and confirm manually after exiting. Expect no automatic floor exit or automatic room arrival. |

## Optional follow-up

- **B:** Plan 441 via Floor 2 Side, then enter the independently verified Floor 1 Entrance. Expect an explicit entrance choice or manual recovery. The Floor 1 route to 441 uses E2 and is 62.6 m horizontal.
- **C variation:** Room 232 → 284, 26.6 m. Pause at 283 and look for a false arrival before continuing.
- **E:** Floor 5 Entrance → 500, 62.5 m. Use corridor opposite 520 and 532 for repeatability. Do a stationary hold, repeat in both directions, and try held and pocketed separately.
- **G:** Floor 2 Side → 441, 61.5 m, E2 from Floor 2 to 4. A separate stop-and-stay trial may use an ordinary intermediate Floor 3 stop if one occurs. In the unexpected-exit variation, start at 235 and plan for 441, then actually exit on Floor 3 and use **Update my location**. Never hold the doors or interfere with other riders.
- **H:** 240 → 340, 8.7 m horizontal via Stair A with **Shortest estimated time**. Only use after verifying public access and directional re-entry. Check the two lobby openings from the public side otherwise.
- Repeat on a different day and in **Accessible Navigation**. Include VoiceOver with manual entry, larger text, varied phone placement, and some ordinary outdoor-only use. Record a fresh pressure baseline near E2 on each of Floors 1–5 if collecting calibration data.

## If you have a tape or laser

- Floor 5, first corridor bend inside the vestibule to the stations opposite 520 and 532. Record each segment separately if the line bends. Measure the 520–532 segment again for step counts.
- Floor 4, public corridor stations opposite 441, 400 and 405. Floor 2, stations opposite 286 and 288. Use the projected doorway midpoint as the station and note the walking line.
- Direct doorway midpoint separations for 283/284 and 441/442, only from the public corridor. Note recesses and signage.
- For E1/E2, measure the sill center to a fixed corridor feature outside the car. Identify the outer and inner entrance thresholds from the public side. Relative check distances and a surveyed geographic frame are separate measurements.

## Read the trace locally

```powershell
node scripts/analyze-indoor-field-trace.cjs private/traces/<trace>.json private/packages/unity-hall.json
node scripts/replay-indoor-uncertainty.cjs
node scripts/compare-indoor-sensor-continuity.cjs private/traces/<trace>.json private/packages/unity-hall.json private/pressure-profiles/unity-hall.json
```

The comparison reports admitted, placed and unplaced steps separately, uncertainty parts per floor, the outdoor calibration from the same trace, and the GPS watch stop and hand-off times (trace times are monotonic; fix times are wall-clock).

Run these from `mapqpApp`. Package node comparisons report plan-relative error. For an independent measurement, supply an optional third JSON argument later. Key each object by the scenario's checkpoint ID and include `lat`, `lng`, `source` and optional `floor` and true-north `bearing` in degrees. A measured relative station can be converted locally with independently measured control. Do not label a plan node as measured truth. Rapid transitions and solo tap latency limit timing precision. A speech dispatch or playback callback does not establish when you heard the announcement.
