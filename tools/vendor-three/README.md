# vendored three.js for paid/3d.html

    cd tools/vendor-three && npm install && npm run build

Writes `paid/vendor/three-lite.min.js` (three r187, only the exports listed in `entry.js`,
plus OrbitControls). three.js is MIT licensed; see `paid/vendor/three.LICENSE`.
`node_modules/` is git-ignored and excluded from the site build.
