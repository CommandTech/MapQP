const elevator = {
  kind: 'elevator', stepFreeLanding: true, seconds: 8,
  serviceEvidence: {source:'user-confirmed',reference:'Serves all five floors.'},
  landingEvidence: {source:'user-confirmed',reference:'Step-free landings. Full wheelchair accessibility is unverified.'},
  timingReference: 'Planning allowance per adjacent floor. Wait and door dwell are unmeasured.',
};
const stairs = {
  kind: 'stairs', seconds: 25,
  timingReference: 'Planning allowance per flight between floors. Travel time is unmeasured.',
  accessIssue: 'The stair is drawn. Public re-entry and allowed direction remain unconfirmed.',
};
module.exports = {
  building: 'unity-hall',
  legacyRef: '89331ab:mapqpApp/src/data/uh-rooms.json',
  revision: 'phase-3-preliminary-5',
  connectors: {
    E1: {...elevator, name:'Elevator E1', legacyNumber:'E1'},
    E2: {...elevator, name:'Elevator E2', legacyNumber:'E2'},
    A: {...stairs, name:'Stair A', legacyNumber:'SA'},
    B: {...stairs, name:'Stair B', legacyNumber:'SB'},
    C: {kind:'stairs', name:'Stair C'},
  },
  // Numbered-plan coordinates. Registration was independently documented during calibration.
  floors: [
    {
      floor: 'floor-1', register: [.882688,.000980,-17.70,27.48],
      spines: {
        main: [[183,321],[240,321],[670,321],[711,321],[798,321]],
        west: [[240,321],[240,248],[220,248]],
        // 2026-12-04: core ends at the Stair B landing; it previously ran 2.7 m on into the stair drawing.
        core: [[711,321],[711,390],[711,500]],
        upper: [[798,321],[798,221],[798,114],[798,85]],
      },
      rooms: `
150 362 137 272 226 west
151 578 163 539 287 main
148 700 87 776 109 upper
146 699 176 776 195 upper
147 801 54 801 75 upper
145 873 76 825 109 upper
144 948 216 825 231 upper
132 750 253 758 292 main
100 294 462 445 354 main
111 639 397 679 402 core
112 640 473 681 464 core
115 750 464 727 465 core
116 748 421 727 419 core
117 750 373 728 374 core
141 920 456 799 354 main
142
143
`,
      planLabels: {141:'141-143'},
      doorApproaches: {111:[[679,414]],112:[[681,449]]},
      reasons: {'141':'Plan groups 141–143 behind a shared threshold. The indicated doorway serves that group; separate internal doors are unverified.', 142:'The drawing uses a single 141-143 label. The location of a separate room or doorway is unresolved.',143:'The drawing uses a single 141-143 label. The location of a separate room or doorway is unresolved.'},
      stops: [['E1',706,250,'main'],['E2',653,250,'main'],['A',170,297,'west'],['B',711,506,'core']],
      entrances: {
        'unity-hall-entrance-floor-1': {spine:'west', via:[[184,248],[213,248]]},
        'unity-hall-entrance-north-boynton-lot': {room:'141',via:[[738,510],[798,510],[798,365]],reason:'The exterior threshold opens into the footprint marked 141-143. This is a destination-only approach; a general hall connection and public access remain unresolved.'},
      },
      unresolved: [['corridor','Upper west pocket','The shape adjoining room 150 could be part of the room or a vestibule; only the separately drawn entrance approach is mapped.'],
        ['corridor','Upper hallway dotted line','The upper hallway (numbered plan near [798,292]; blank plan near pixel 686,285) is crossed by a dotted line that continues the lower edge of room 132. It stays mapped as an opening from the drawing only. Whether it is an open partition, a doorway or a closed or locked separation needs field verification; rooms 132 and 144 to 148 are reached through it.']],
    },
    {
      floor: 'floor-2', register: [.882816,.001113,-20.67,13.64],
      // 2026-12-04 corrections (approved after iPhone testing of 235 -> 441):
      // - main ends at the east hallway's junction [865,332]; it previously ended at [860,332], 0.29 m short, so the
      //   two centerlines never shared a node.
      // - [492,332] is a stop on main where the west hallway meets it; west previously joined main 1.14 m away at
      //   [472,332], forcing a back-and-forth.
      spines: {
        main: [[194,332],[472,332],[492,332],[690,332],[718,332],[865,332]],
        core: [[718,332],[718,420],[718,508]],
        west: [[492,332],[492,118],[574,118],[574,55]],
        north: [[626,110],[865,110],[1045,110]],
        east: [[865,110],[865,212],[865,332]],
      },
      joins: [[[574,118],[626,118],[626,110],'north']],
      rooms: `
200 310 470 453 365 main
250 310 126 450 126 west
240 149 238
241 361 237 369 294 main
220 916 468 860 365 main
211 646 405 686 414 core
212 648 484 688 475 core
217 755 384 734 379 core
216 754 432 734 430 core
215 754 471 734 476 core
235 993 313 895 250 east
235A 1008 218 961 241
246 923 225 895 231 east
247 808 268 835 278 east
248 810 217 835 228 east
249 810 166 835 173 east
232 758 266 760 303 main
271 652 177 667 154 north
272 709 175 713 154 north
273 757 171 744 137 north
276 927 165 912 137 north
277 984 165 963 137 north
278 1046 166 1056 137 north
281 630 60 621 80 north
282 688 60 675 80 north
283 748 60 766 80 north
284 810 60 786 80 north
285 868 59 881 80 north
286 928 60 909 80 north
287 985 60 964 80 north
288 1042 60 1058 80 north
`,
      interior: [ ['235A', { from:'235', via:[[923,261],[961,254]], threshold:[961,241] }],
        ['240', {from:'250', via:[[427,126],[196,140]], threshold:[196,172]}] ],
      doorApproaches: {212:[[688,459]]},
      // 2026-12-04: lobby 240 also opens onto the main hallway beside Stair A (open gap on the plan).
      openings: {'240': [{at:[202,289], spine:'main'}]},
      stops: [['E1',711,260,'main'],['E2',659,260,'main'],['A',177,309,'main'],['B',717,519,'core']],
      entrances: {'unity-hall-entrance-floor-2-side':{spine:'west'}},
      unresolved: [['doorway','240 south-east opening','The plan shows lobby 240 open to the main hallway beside Stair A (numbered plan [202,289]; blank plan near pixel 158,269): no wall or dotted door is drawn. Mapped as an opening from the drawing only. Whether it is open, has doors, or is restricted needs field verification.'],
        ['corridor','West-north dotted partition','The west-to-north hallway join (numbered plan [574,118] to [626,118]; blank plan near pixel 519,118) crosses a dotted line drawn across the hallway. It stays mapped as an opening from the drawing only. Whether it is an open partition, a doorway or a closed or locked separation needs field verification. It lay on the former 235 to E2 detour.']],
    },
    {
      floor: 'floor-3', register: [1.120052,.000619,11.13,8.08],
      spines: {
        main: [[197,341],[495,341],[566,341],[714,341],[864,341]],
        core: [[714,341],[714,425],[714,514]],
        west: [[566,341],[566,289],[566,123],[175,123]],
        north: [[566,123],[864,123],[1044,123]],
        east: [[864,123],[864,254],[864,341]],
      },
      rooms: `
300 305 487 453 377 main
320 973 425 862 377 main
340 158 255 190 184 west
341 353 253 365 305 main
343 493 267 542 243 west
344 497 185 542 208 west
347 805 282 833 292 east
348 803 234 833 243 east
349 806 179 832 191 east
351 245 178 213 172 west
352 299 178 307 151 west
353 348 175 327 151 west
354 396 175 404 151 west
355 435 175 446 151 west
360 174 68 169 92 west
361 223 69 237 92 west
362 271 69 285 92 west
363 327 69 309 92 west
364 374 69 390 92 west
365 430 69 443 92 west
366 510 68 570 92 north
371 657 191 666 165 north
372 710 190 714 165 north
373 756 182 741 148 north
376 920 176 904 148 north
377 980 176 964 148 north
378 1040 177 1055 148 north
381 623 69 612 92 north
382 692 69 671 92 north
383 744 68 766 92 north
384 800 68 792 92 north
385 853 69 877 92 north
386 923 68 908 92 north
387 975 68 964 92 north
388 1035 68 1057 92 north
311 652 419 685 425 core
312 648 497 682 486 core
315 753 488 731 507 core
316 753 440 731 434 core
317 752 397 731 399 core
332 759 272 759 316 main
`,
      // 2026-12-04: 340 uses 351's approach point; its doorway edge previously ran 0.36 m beside it unshared.
      doorApproaches: {340:[[196,172]],351:[[196,172]],311:[[685,438]],312:[[682,471]]},
      // 2026-12-04: lobby 340 also opens onto the main hallway beside Stair A (open gap on the plan).
      openings: {'340': [{at:[200,300], spine:'main'}]},
      unresolved: [['doorway','340 south-east opening','The plan shows lobby 340 open to the main hallway beside Stair A (numbered plan [200,300]; blank plan near pixel 235,344): no wall or dotted door is drawn. Mapped as an opening from the drawing only. Whether it is open, has doors, or is restricted needs field verification.']],
      stops: [['E1',711,272,'main'],['E2',656,272,'main'],['A',174,319,'main'],['B',715,530,'core']],
    },
    {
      floor: 'floor-4', register: [1.581291,-.001842,1.56,9.96],
      spines: {
        main: [[123,223],[262,223],[369,223],[478,223],[536,223],[695,223]],
        core: [[478,223],[478,282],[478,343]],
        west: [[369,223],[369,109],[369,74],[118,74]],
        // 2026-12-04: north ends at its junction with east; it previously ran 0.8 m past it, used only by 435.
        north: [[369,74],[539,74]],
        east: [[539,74],[536,223]],
      },
      rooms: `
400 191 320 267 245 main
405 343 313 385 246 main
420 630 309 683 246 main
435 631 111 558 64 north
440 109 167 127 115 west
441 206 159 209 198 main
442 270 158 296 198 main
443 326 182 347 171 west
444 327 140 347 132 west
451 160 113 140 102 west
452 198 111 201 94 west
453 222 110 223 94 west
454 253 110 259 94 west
455 280 110 290 94 west
456 327 111 308 94 west
460 116 37 111 54 west
461 149 37 157 54 west
462 180 37 190 54 west
463 215 37 205 54 west
464 248 37 261 54 west
465 280 37 293 54 west
466 337 37 380 54 north
471 454 120 431 103 north
472 505 117 495 92 north
481 420 37 406 54 north
482 461 37 451 54 north
483 504 37 509 54 north
484 547 37 528 54 north
432 508 172 510 204 main
411 432 272 458 277 core
412 431 325 456 318 core
415 503 316 490 331 core
416 503 288 490 286 core
417 503 261 490 260 core
`,
      // 2026-12-04: 440 uses 451's approach point; its doorway edge previously passed through it without splitting.
      doorApproaches: {435:[[546,65]],440:[[127,102]],451:[[127,102]],411:[[458,286]],412:[[456,307]]},
      // 2026-12-04: lobby 440 also opens onto the main hallway beside Stair A (open gap on the plan).
      openings: {'440': [{at:[133,193], spine:'main'}]},
      stops: [['C',624,191],['E1',473,174,'main'],['E2',439,174,'main'],['A',115,204,'main'],['B',478,349,'core']],
      unresolved: [['doorway','440 south-east opening','The plan shows lobby 440 open to the main hallway beside Stair A (numbered plan [133,193]; blank plan near pixel 213,315): no wall or dotted door is drawn. Mapped as an opening from the drawing only. Whether it is open, has doors, or is restricted needs field verification.'],
        ['connector','Stair C','Drawn extent differs between floors 4 and 5. The accessible landing and usable connection are unresolved.']],
    },
    {
      floor: 'floor-5', register: [1.316847,-.000884,-16.28,-21.67],
      spines: {
        main: [[124,242],[261,242],[370,242],[474,242],[543,242],[551,242],[698,242],[884,242],[930,242],[947,242]],
        core: [[474,242],[474,300],[474,359]],
        west: [[543,242],[543,205]],
      },
      rooms: `
500 177 343 255 265 main
505 336 344 287 265 main
520 592 341 676 265 main
540 100 184 147 146
542 269 157 415 105
544 548 131 548 158 west
544A 435 149 425 138
544B 467 149 458 138
544C 504 149 493 138
545 661 143 588 139
546 843 129 884 215 main
547 782 184 793 163
548 817 187 820 167
551 936 188 908 183
552 936 151 908 141
553 937 119 908 122
532 502 206 505 224 main
511 428 285 453 297 core
512 427 342 451 339 core
515 501 335 484 331 core
516 501 308 484 309 core
517 502 279 484 278 core
`,
      doorApproaches: {511:[[453,309]],512:[[451,327]]},
      // 2026-12-04: the open areas 544 and 546 use shared destination-only paths (they previously had one separate path
      // per room, so routes between rooms in the same area left through the area doorway and came back).
      areas: {
        '544': { entry: '544', spines: { trunk: [[548,158],[535,121],[426,121]], east: [[548,158],[575,146]] },
          rooms: { '542': {threshold:[415,105]}, '545': {threshold:[593,146]},
            '544A': {threshold:[426,138]}, '544B': {threshold:[459,138]}, '544C': {threshold:[492,138]} } },
        '546': { entry: '546', spines: { trunk: [[884,215],[884,183],[884,152],[884,141],[884,122]], offices: [[884,152],[793,152]] },
          rooms: { '547': {threshold:[793,163]}, '548': {threshold:[820,167]},
            '551': {threshold:[908,183]}, '552': {threshold:[908,141]}, '553': {threshold:[908,122]} } },
      },
      // Room 540 is reached through room 542.
      interior: [
        ['540',{from:'542',via:[[400,113],[180,145]],threshold:[148,145]}],
      ],
      reasons: {'544':'The southern approach enters a labelled open area; the boundary is inferred and the adjoining links serve specific rooms.', '546':'The drawing shows open approach into the labelled area. The exact doorway and public access are unconfirmed; adjacent interior links are destination-only.'},
      // 2026-12-04: lobby 540 also opens onto the main hallway beside Stair A (open gap on the plan).
      openings: {'540': [{at:[124,214], spine:'main'}]},
      stops: [['C',646,208],['E1',465,196,'main'],['E2',432,196,'main'],['A',110,230,'main'],['B',475,369,'core']],
      entrances: {'unity-hall-entrance-floor-5':{spine:'main',via:[[949,236]]}},
      unresolved: [['doorway','540 south-east opening','The plan shows lobby 540 open to the main hallway beside Stair A (numbered plan [124,214]; blank plan near pixel 147,260): no wall or dotted door is drawn. Mapped as an opening from the drawing only. Whether it is open, has doors, or is restricted needs field verification.'],
        ['connector','Stair C','The lower edge and landing are unclear and cannot be confidently paired with floor 4.']],
    },
  ],
};
