# Generic grid layout safety

Fixture: ../fixtures/grid-layout-safety-repro.html and
../fixtures/grid-layout-safety-repro.js

## Prerequisites

Use the [CFT runner](cft-runner.md) with a clean checkout and dependencies installed.

## Run

```sh
npm run test:metacritic:chrome -- --scenario=fixture \
  --url=http://127.0.0.1:5173/tests/fixtures/grid-layout-safety-repro.html \
  --chrome="/path/to/Google Chrome for Testing"
```

## Scenario and expected result

This fixture covers generic cases that must not use the AP single-row anchored
placement: a two-row grid and a flex source with overflow hidden. Unsafe
translations are placed outside the grid so existing host items keep their
positions. It also covers the translation-only fallback for a safe single-row
grid source and a one-row-to-two-row responsive transition.

The repaired case must report external placement without overlap, clipping, or
host layout movement for the unsafe cases; visible anchored fallback text with
the source hidden; a safe re-evaluation after the responsive transition;
restoredAfterStop: true; and testPassed: true.

The two `gridCleanup` cases check the gap to following content beneath two
anchored labels. Both labels must fit below their sources and above that
content. After cleanup, `unchanged` must recover the initial static position
and 7px gap with their original priorities. The `edited` case must retain
the site's sticky position and 57px gap. Both must report `passed: true`.

The `narrowGrid` frames show the long and short cases at 320px in the
runner screenshot. Both use two 120px tracks and flex paragraphs. Check
that every line stays readable above the following text. The fixture checks
individual text ranges, hit testing, and the outer labels. Every step must
report zero `boxOverlap`, `textOverlap`, and `lateWrites` after settling.

The long case visits 840px, 320px, 270px and 320px again, switches through
all display modes, reverses visual columns, and changes the text height.
The short case also fits a label in the 60px before the next control and
moves only the second label outside when its available space drops to 10px.
Both cases check source positions and the gap after OFF before displaying
static copies of the initial frames. The long case retains later site edits.

## Cleanup and limitations

Stop the session and confirm that source content and host layout are restored.
Use a real browser for responsive, clipping, and geometry observations.
