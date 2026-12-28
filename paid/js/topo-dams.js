// b4u.fish paid 3D viewer: where each reservoir ends (COS-583, Dec 28 2026).
// The 3D water is clipped at the dam: it is flood-filled upstream from `seed` (a cell on the
// reservoir bed) and can never cross `barrier` (polylines of grid cells [col, row] along the dam,
// drawn on the first cells downstream of it) or leave the basin (everything the seed reaches below
// `basin_top_ft` = full pool + 3 ft without crossing the barrier). `downstream_probe` is a cell on
// the river below the dam that must never be wet (checked in paid/test/topo-core.test.mjs).
// Grid cells match paid/topo/<lake>/height.u16.gz (row 0 = north, col 0 = west). Ships with the
// site code (not in the Worker's R2 bucket), so the clip needs no data upload.
// The B4UFish app carries the same values in Resources/Topo/<lake>_meta.json ("dam").
// Regenerate / re-verify: python3 scripts/audit_dam_clip.py
export const DAMS = {
 "pleasant": {
  "name": "New Waddell Dam",
  "lat": 33.8467,
  "lon": -112.2717,
  "seed": [
   215,
   588
  ],
  "downstream_probe": [
   227,
   625
  ],
  "basin_top_ft": 1705.0,
  "barrier": [
   [
    [
     167,
     616
    ],
    [
     250,
     616
    ]
   ],
   [
    [
     107,
     581
    ],
    [
     124,
     581
    ]
   ]
  ],
  "note": "New Waddell Dam crest (resolved in the 24 m grid) plus the Waddell pump-generating plant forebay cut about 1 km west of the dam, which would otherwise spill at 1,698 ft in the grid"
 },
 "roosevelt": {
  "name": "Theodore Roosevelt Dam",
  "lat": 33.6717,
  "lon": -111.1612,
  "seed": [
   243,
   214
  ],
  "downstream_probe": [
   137,
   257
  ],
  "basin_top_ft": 2154.0,
  "barrier": [
   [
    [
     165,
     233
    ],
    [
     166,
     234
    ],
    [
     167,
     234
    ],
    [
     168,
     235
    ],
    [
     169,
     236
    ]
   ]
  ],
  "note": "Dam is thinner than a 58 m cell; barrier on the first downstream cells"
 },
 "apache": {
  "name": "Horse Mesa Dam",
  "lat": 33.5906,
  "lon": -111.344,
  "seed": [
   298,
   245
  ],
  "downstream_probe": [
   6,
   265
  ],
  "basin_top_ft": 1917.0,
  "barrier": [
   [
    [
     10,
     261
    ],
    [
     11,
     262
    ],
    [
     12,
     263
    ],
    [
     12,
     266
    ]
   ]
  ],
  "note": "Dam is thinner than a 35 m cell; barrier on the first downstream cells"
 },
 "canyon": {
  "name": "Mormon Flat Dam",
  "lat": 33.5539,
  "lon": -111.4439,
  "seed": [
   59,
   273
  ],
  "downstream_probe": [
   0,
   200
  ],
  "basin_top_ft": 1663.0,
  "barrier": [
   [
    [
     34,
     218
    ],
    [
     33,
     219
    ],
    [
     32,
     220
    ],
    [
     32,
     221
    ],
    [
     31,
     221
    ],
    [
     30,
     222
    ],
    [
     30,
     224
    ]
   ]
  ],
  "note": "Dam is thinner than a 20 m cell; barrier on the first downstream cells"
 },
 "saguaro": {
  "name": "Stewart Mountain Dam",
  "lat": 33.5661,
  "lon": -111.5361,
  "seed": [
   102,
   91
  ],
  "downstream_probe": [
   46,
   141
  ],
  "basin_top_ft": 1532.0,
  "barrier": [
   [
    [
     25,
     104
    ],
    [
     30,
     104
    ],
    [
     30,
     101
    ],
    [
     31,
     100
    ],
    [
     32,
     100
    ],
    [
     33,
     99
    ],
    [
     39,
     99
    ],
    [
     40,
     98
    ],
    [
     44,
     98
    ]
   ]
  ],
  "note": "Barrier on the first downstream cells along the dam and both abutments"
 },
 "bartlett": {
  "name": "Bartlett Dam",
  "lat": 33.8178,
  "lon": -111.6317,
  "seed": [
   208,
   578
  ],
  "downstream_probe": [
   165,
   670
  ],
  "basin_top_ft": 1801.0,
  "barrier": [
   [
    [
     197,
     634
    ],
    [
     197,
     649
    ],
    [
     196,
     650
    ],
    [
     196,
     652
    ]
   ],
   [
    [
     194,
     673
    ],
    [
     194,
     676
    ],
    [
     193,
     677
    ],
    [
     193,
     679
    ]
   ]
  ],
  "note": "Dam face plus the spillway approach south of the dam; barrier on the first downstream cells"
 },
 "alamo": {
  "name": "Alamo Dam",
  "lat": 34.2314,
  "lon": -113.6031,
  "seed": [
   154,
   384
  ],
  "downstream_probe": [
   0,
   572
  ],
  "basin_top_ft": 1163.4,
  "barrier": [
   [
    [
     15,
     561
    ],
    [
     40,
     561
    ]
   ]
  ],
  "note": "Earthfill dam is resolved in the 18 m grid; barrier along the crest"
 }
};

/** Dam record for a viewer lake id. The Jojoba detail patch is inside Bartlett's reservoir (the
 *  dam is outside the patch), so it has none. */
export function damFor(lakeId) {
  return Object.prototype.hasOwnProperty.call(DAMS, lakeId) ? DAMS[lakeId] : null;
}
