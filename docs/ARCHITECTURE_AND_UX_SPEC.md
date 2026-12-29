# `tools.monroes.space` (`splat-tools`) — Architecture & UX Spec

> **Status:** Approved Option 3 baseline (Monroe, 2026-12-10). One open splat and the pages below approved 2026-12-27.
> **Scope:** Thin ~20 KB hub shell + lazy-loaded pages (Merge, Sky, Collision, Water, Cloth, Squish, Camera) + shared headless pure-TS packages.
> **Non-goals:** Do not duplicate `monroes.space` (3D gallery), `splatsviewer.com` (native Apple apps), or PlayCanvas SuperSplat Editor.

---

## 1. Product Boundaries & Site Map

| Property | Owner / Repo | Role |
| --- | --- | --- |
| **`monroes.space`** | `StoneHub/monroe.space` | Pure, fast 3D Gaussian splat gallery (zero workbench UI). Links to Tools & Native App. |
| **`tools.monroes.space`** | `SplatsFactory/splat-tools` *(this repo)* | Browser tools that keep files local: put splats together, clean them, make them solid, play with them and film them. |
| **`splatsviewer.com`** | `benwilliams0540/Splats` | Native Apple apps (**Splats Viewer** + **Splats Lab**) for 10M+ splats, COLMAP, Brush training, Metal rendering. |
| **`merge.monroes.space`** | Redirect → `tools.monroes.space/merge` | Legacy v1 URL preserved via HTTP 301 redirect once v2 launches. `splat-align-workbench` remains frozen as v1 archive. |

### Privacy & Analytics Baseline
- **Local-only file processing.** Splat files stay in browser memory / `File` handles / OPFS; never uploaded to a server.
- **Site analytics.** `tools.monroes.space` uses Cloudflare Web Analytics (edge-injected) and PostHog, which sets a cookie. The [README](../README.md#privacy--analytics) lists what is sent. Never file names or file contents.
- **Minimally scoped CSP** (`script-src 'self' 'wasm-unsafe-eval' https://static.cloudflareinsights.com`; `connect-src 'self' blob: https://cloudflareinsights.com https://us.i.posthog.com https://us-assets.i.posthog.com`; `img-src 'self' blob: data:`) permits only same-origin assets, the Cloudflare Web Analytics beacon and PostHog. No site can frame a page, except `/view` ([A View for the Gallery](#a-view-for-the-gallery)).

---

## 2. Repository & Workspace Layout

`splat-tools` uses standard workspaces (`npm` workspaces today, `pnpm`-compatible layout) with strict unidirectional dependencies: `apps/hub` → `tools/*` (lazy-loaded) → `packages/*` (pure TypeScript, zero UI framework lock-in).

```text
splat-tools/
├── package.json                  # npm/pnpm workspace root (zero global deps)
├── tsconfig.base.json            # strict ESM TypeScript config + path aliases
├── wrangler.jsonc                # Cloudflare Workers Static Assets deploy config
├── docs/
│   └── ARCHITECTURE_AND_UX_SPEC.md
├── infra/
│   └── redirect-worker.ts        # 301 redirector for merge./flight.monroes.space
├── packages/
│   ├── contracts/                # @splat-tools/contracts (pure TS, zero deps)
│   │   ├── alignment-session.ts  # alignment-session.json v2 schema + v1 migration + validator
│   │   ├── flight.ts             # flight.json v1 schema + validator (matches splat-flight)
│   │   └── commands.ts           # uniform Agent / WebMCP command bus contract
│   ├── io/                       # @splat-tools/io (pure TS, Web + Node, zero DOM)
│   │   ├── sim3.ts               # Umeyama/Kabsch Sim3 solver + mat3/quat math
│   │   ├── icp.ts                # Trimmed point-to-point ICP fine alignment
│   │   ├── sh.ts                 # Wigner-D SH rotation (bands l=1, 2, 3) for f_rest_0..44
│   │   ├── plyStream.ts          # Chunked PLY header/vertex reader + streaming SH-rotated merger
│   │   ├── fixSky.ts             # Sky dome and floaters, baked into a PLY
│   │   ├── scanShell.ts          # Collision shell around a whole splat
│   │   ├── solids.ts             # Shell settings, shapes and water as one undoable state
│   │   ├── shore.ts, clearWater.ts  # Finds a lake from one click; takes scanned water out
│   │   ├── pool.ts, poolFloor.ts # Finds a swimming pool from one click; its floor, steps and slope
│   │   ├── level.ts              # Turns splats, solids and camera paths together
│   │   └── synthetic.ts          # Deterministic 3DGS PLY fixture generator (with SH)
│   └── ui/                       # @splat-tools/ui — what every page shares (lazy `ui-chrome` chunk)
│       ├── host.ts               # OpenSplat, Page and ToolHost: what the hub and a page know of each other
│       ├── frame.ts              # View, panel, bottom bar, sliders and buttons
│       ├── commands.ts           # Helpers for command lists
│       └── chrome.css
├── tools/                        # One lazy chunk each
│   ├── merge/                    # Merge: two splats become one
│   ├── sky/                      # Sky: a clean sky, floaters removed
│   ├── collision/                # Collision: shell, patches, shapes, test balls
│   ├── water/                    # Water: runs it, and marks where it goes
│   ├── play/                     # Cloth and Squish, and what the pages draw with
│   │   ├── splat/                # openSplat.ts loads, SplatView.ts draws, work.ts measures the open splat
│   │   ├── runtime/              # Frame loop, GPU sorting, timings
│   │   └── modes/                # cloth, tet (Squish), water
│   ├── flight/                   # Camera: a path that is drawn, flown or made from placed views
│   └── flight-cli/               # @splat-tools/flight-cli — Node recorder + local editors (formerly splat-flight)
└── apps/
    └── hub/                      # tools.monroes.space thin shell (~18 KB raw / <8 KB gz)
        ├── index.html
        ├── vite.config.ts        # One chunk per page
        └── src/
            ├── main.ts           # The open splat, page loading
            ├── addresses.ts      # Names of the pages, old ones too
            ├── splatMenu.ts      # Lazy: open, examples, straighten; hub commands
            ├── saveMenu.ts       # Lazy: what can be saved, and the files
            ├── again.ts          # One more try when a script doesn't load
            ├── recorder.ts       # Lazy: films the page's canvas
            └── style.css         # Design tokens, bar and home page only
```

### Dependency Rules
1. `packages/contracts` and `packages/io` have **zero DOM and zero renderer imports** — they run identically in the browser, Web Workers, Node CLIs, and future Splats Lab bridge scripts.
2. `apps/hub` imports **only** lightweight types and lazy `() => import(...)` loaders for `tools/*`. Visiting `/` must never download a page.
3. Pages know nothing of each other. They share the open splat through `ToolHost`, and draw it with `tools/play/src/splat`, which any page may import.
4. What a page looks like comes from `@splat-tools/ui`. Pages and the lazy menus import it; the hub entry takes only its types, so it stays out of the shell budget.

### One Open Splat

Someone works on one splat at a time (Monroe, 2026-12-27). The hub holds it as an `OpenSplat`: its file or example, how it is turned, and `work`: collision and water (`solids`), how the water runs (`water`), a camera path (`path`), an applied sky (`sky`), and the second splat with its spots (`merge`). A page reads and changes `host.splat.work`, so what is made on one page is there on the next, with nothing to save in between. Until someone opens or changes a splat, each page shows the example that suits it best. Everything lives in page memory only.

The top bar is the same everywhere:

- **Splat menu** (the open splat's name): Open Splat, Examples, and This Splat with its number of splats, size, Straighten and Flip. It takes the place of the File Tray, of an Open button on every page, and of Inspect.
- **Pages**, in the order of the work: Merge, Sky, Collision, Water, Cloth, Squish, Camera.
- **Record** films the page's canvas to WebM, once the page is ready for it (`Page.recording`).
- **Save** offers the splat, collision, water and the camera path, plus what the page adds with `saves()`.

Files dropped anywhere open the same way. A `.colliders.json`, `.water.json` or `.flight.json` goes onto the open splat.

**Straighten.** Splats rarely stand upright, and water needs them to. One slider rolls the splat as it is seen, so two sides at right angles are enough. Leveling by clicking three spots was tried and dropped: clicks fall through dark spots onto the mirror image below. Shapes and paths turn along. Water does not, so it has to go first. A saved splat always opens the way it was shown. Everything saved after that fits the straightened splat and has its name: `yard-straight.ply`, `yard-straight.water.json`. Splats Viewer finds water by that name, and turning it again would tilt it. So the turn and the first file's name are only a note there (`_shell.turn`, `_shell.from`), with which the page still puts the water right on the first splat. Files from before December 27, 2026 have the turn as `scene.rotation`, from the splat file's own coordinates to those of everything else in the document. Those still work with both splats.

**Planes and meshes from elsewhere.** A collision file may hold more than the shell and the shapes that can be added here. Everything except the shell's own `ground` and `splat-hull` is kept, shown, landed on and saved again.

**A page** is a function `(container, host) => Page` (`packages/ui/src/host.ts`). `Page` says what the bar needs: its canvas, where the camera stands, what it can save, and whether it takes a new splat without starting over. A page keeps the camera of the one before it once someone has moved it.

**Camera paths.** There are three ways to make one, and each keeps its last path while the splat is open:

- **Draw** makes a closed line on the map, with one height and a direction to look in.
- **Fly** keeps where someone flew with WASD, E, Q, Shift and dragging. `flownPath.ts` takes out the shakes, the pauses and the bursts of speed.
- **Place Views** joins views that someone placed, in order. The camera passes through each one and looks the way it looked. `viewPath.ts` turns the shortest way between them, never rolls, and keeps an even pace.

The last two are saved as `track.views` in `FlightDocumentV1`: where the camera stands, what it looks at, and how far along the path that is. They may have two ends; a drawn path always closes. Lift Path Clear only raises drawn paths, because a view stays where someone put it. For the others the map marks in red where the path comes too close. A full timeline for height, tilt, pan and speed was left out on purpose. The Flight CLI can't show paths with views.

**Layout** (`packages/ui/src/chrome.css`). A page is `.ui.ui-stage`:

| Class | Role |
| --- | --- |
| `.ui-view` | The 3D canvas, under the panel |
| `.ui-rail.glass` | The one panel, right |
| `.ui-foot` + `.ui-bar.glass` | Bottom left: Pause, Reset and what else acts on time |
| `.ui-chip.glass` | One line of status, only when there is something to say |

Below 760 px the view stacks above the panel. Labels name the function only; pages carry no explanatory copy.

**Hub commands.** `window.splatTools.hub` has `getState`, `openExample { id }`, `go { page }`, `straighten { degrees }`, `save { what, download }` and `setRecording { on }`.

### A View for the Gallery

`/view` is the Water page for a frame on [monroes.space](https://monroes.space): the splat, its water, and a row with Level, the balls and Stir. It has its own small entry (`apps/hub/view.html`, `src/view/`) and mounts the same `mountWater`, so whatever Water learns, the gallery gets. `view.css` hides what a visitor doesn't need and takes on the look of the gallery's controls.

| Address | Opens |
| --- | --- |
| `/view?splat=dam` | An example with water of its own: `dam`, `spring`, `sr22` or `atelier` |
| `/view?splat=<path>.ply&water=<path>.water.json` | A splat (`.ply`, packed or not, or `.splat`) and its saved water from `https://assets.monroes.space/splat-assets/` |
| `…&eye=x,y,z&target=x,y,z` | Either one, seen from there |

- **Names are checked strictly** (`address.ts`). A path is lowercase letters, digits and hyphens in at least one folder, and the page puts the host in front itself. So an address can't make it load anything else, and the CSP refuses other hosts as well.
- A packed splat opens in its version without water. It is turned as `scene.rotation` in the water file says, or without one the way files usually open. So the two have to be files that belong together.
- **It tells the page around it how it goes**, with `postMessage({ type: 'splat-tools:view', state })`: `loading` (with `share` from 0 to 1 when known), `ready` once the water is on screen, `failed` (`reason`: `webgpu` or `error`), `touched` at the first touch, and `escape` for that key. The gallery shows the frame only after `ready`.
- **It counts nothing.** The gallery has counted the visit. PostHog isn't in this entry, and `no-transform` keeps Cloudflare from adding its beacon.
- **Trying it with a local gallery:** `VIEW_IN=http://127.0.0.1:5253 npm run build` lets that address frame `/view` as well. The live site is always built without it.

### Splat Rendering & Timings

Every page draws splats with three.js `WebGPURenderer` through two pipelines in `tools/play/src`.

| Splats | Used by | Data | Sort |
| --- | --- | --- | --- |
| Static (`splat/WebGPUSplatMesh.ts`) | Sky, Collision, Water, Cloth's surroundings, Camera | One float texture written once per scene (`splatDataTexture.ts`), three texels per splat | CPU counting sort in a Web Worker (`SplatDepthSorter.ts`); a re-sort uploads one `uint32` per splat |
| Deforming (`runtime/gpuSplatPipeline.ts`) | Cloth's fabric, Squish | GPU buffers a simulation writes every frame | GPU bitonic sort and gather, every frame |

Squish (`modes/tet`) puts a coarse cage of tetrahedra around an object, simulates the cage, and moves each splat with the cell it sits in. `liftObject.ts` gets the object out of a scan first:

1. Find the bulk of the scan, so a sky far outside doesn't count.
2. Find the ground, turn the scan upright, and drop everything at or under the ground. The ground may be bumpy.
3. Keep the biggest connected thing near the middle, without strays and blur.

A file without ground, such as an object that is already cut out, stays as it is. "Object Only" turns all this off. Scans are blended in screen colors, the way they are trained, with no tone mapping, so everything around them is painted in screen colors too (`studio.ts`). The bear in `apps/hub/public/demos/teddy-bear.splat` is a computer model with about 450,000 strands of fur, photographed from 230 sides and trained like any other scan.

Flag Hill, Curtain Window and Pumpkin Patch are examples that a cloth hangs in (`splat/clothPlaces.ts`): a flag on a pole, a curtain at a window, a quilt over a pumpkin. They are computer models too, photographed and trained like the bear, in meters, with the cloth over the middle. The open splat alone decides what the Cloth page shows: in one of these it is their own cloth, and in any other splat nothing falls until someone drops it. A splat has no depth, so the shapes that the cloth can go behind are drawn into the depth buffer without color. In the room the camera stays on the side that exists.

The static pipeline also runs on the WebGL2 fallback. Its draw order follows the camera a frame or two behind, because the worker answers asynchronously. The first sort of a scene, forced sorts, and browsers without workers sort on the main thread.

**Antialiasing.** The WebGPU renderer uses 4x MSAA only when it draws below 1.5 device pixels per CSS pixel on a desktop GPU (`runtime/antialias.ts`). On denser displays it is off: multisampling every overlapping splat roughly halved the frame rate, and splats have no hard edges to smooth. Mesh edges and one-pixel lines (poles, grids, collider wireframes) are slightly stepped without it. `?aa=1` and `?aa=0` force it on or off, and `getPerf` reports the choice as `msaaSamples`. Merge never antialiases, because it draws nothing but splats. The WebGL2 fallback never antialiases.

**A sky** is part of a PLY file, after the splats of the place (`comment splats_fix_sky_v1`). `loaders.ts` keeps the two apart as `GaussianSplatScene.sky`, so sizes, collision and picking don't see a dome around the place. Merge leaves it out.

**Water.** `modes/water` floods a splat.

- `bedMap.ts` reads the floor, furniture and walls out of the splats as a height map. Anything overhead, such as a wing or a tabletop, lets water under it.
- `WaterSim.ts` runs shallow water, floating balls and caustics in WebGPU compute. NeDO has no fluid solver, so this is separate from it. Volume is conserved.
- Caustics trace light down through the surface onto the bed and add up where it lands, so they follow the real floor rather than a flat one. 1 means unchanged light, because a scan already holds its own lighting. Ripples bend light twice as much as real ones so ankle-deep water shows a pattern (`BEND`).
- `WaterView.ts` draws the splats three times: what is under water, a half-size mirror image, and the scene. Splats leave no depth, so water cannot be blended over them. That is where nearly all of the cost is.
- `Falls.ts` and `Spring.ts` draw running water with splats added after the scan's own (`movingWater.ts`). Each one stays close to its own spot, because draw order comes from where the scene says a splat is. How much shows at a spot is what left the crest or the tap when that water did, so a change travels down with the water.
- **Lake Dam** (`shoreBed.ts`, `damScene.ts`): a lake with a traced shoreline whose bed ends in the dam's curved crest. What the simulation sends over the crest feeds the falls. The scene is 0.06 of life size, so gravity is too.
- **Spring** (`springRun.ts`, `springScene.ts`): a thin film settles over height maps of the ledge, once for each of four tap openings when the scene loads. Where it runs over the lip decides where strands fall, how thick they are, and where they hit the stone below and the pool. A bank around the hollow holds the pool, because the splat's own ground leaks. Past the pool the ground soaks the water up.
- `Spring.ts` and `springShading.ts` draw that water. The splats they add stand still and are only windows: each pixel works out the shape of the water it looks at, what it bends and what it mirrors, from how long ago that water left the pipe. Neighboring windows add up to exactly one layer, so none can be made out. `WaterShading.shallow` is for a pool this small: its shore follows the ground, not the grid, and the view into it draws only the splats around it.
- **Pool** (`pool` in the water file, `Basin.ts`): clear water in a basin of its own. A splat seldom has a pool's floor, only a dark mirror of the sky, so the floor, walls, tiles and the coping's face are drawn from the outline, the depths and a color. One unit is one meter, so ripples are as large as real ones. Seen through the water, floor and walls are looked up where the bent ray meets them (`meetBasin`).
- A pool uses the same traced caustics as everything else. [Heightfield caustics](https://www.cemyuksel.com/research/heightfield_caustics/) need a flat floor; these land on the steps, the slope and in the shade of the walls.
- The water that was scanned is taken out of both scene files, apart from a few thin dribbles at the spring. The spring's own height maps are in `cedar-spring.beds`.

**The dam's file** is `apps/hub/public/demos/lake-summit-dam.ply`, part of the site like the other examples, so Cloudflare keeps it close to visitors. It used to load from the R2 bucket behind `assets.monroes.space`, where now and then a load took 10 seconds or more.

- `scripts/pack-splat.mjs` makes it out of two `.splat` files, the dam with its water and without. Most splats are the same in both and are in it once, so every page shares one download. It is a compressed PLY of 16 bytes per splat, half of what `.splat` takes. Color and opacity stay exact, positions move by 0.0002 units (3 mm at the dam) as a rule.
- The splats that cover the most of the picture come first, in steps that each double what is there. `packed.ts` reads the steps while they arrive, and `getPackedSplat` hands them on at most twice a second. Water and Sky show each part, and the water runs on through it. The other pages wait for all of it.
- `cedar-spring.ply` is packed the same way, out of one `.splat` file given twice: 10.5 MB instead of 20.8. Its positions move by 0.14 mm as a rule and its height maps still fit.
- A new version gets a new name. The host lets browsers keep a file for a year, and Splats Viewer knows the dam by what is in the old files.

**Collision and water** are saved together or apart in one format (`packages/contracts/src/colliders.ts`, `water.ts`).

- `scanShell.ts` in `packages/io` builds the shell over the whole splat rather than one block around its middle. Shapes and patches are added by hand.
- `findShore` spreads out from one click until it meets the bank, and marks where the ground drops away as the spill edge. It cannot always tell a drop from a place where the splat ends, so every mark can be dragged, drawn over or deleted. In a landscape the level is the height that most flat spots between the banks lie at (`film.ts`), so it does not matter where on the lake someone clicks. `clearWater` takes the scanned water out when the splat is shown. The file itself is never changed.
- `findPool` runs first: a pool is a hole in a flat deck, so the click spreads out below the deck's height until the coping stops it. It guesses the waterline, the coping's height, the colors and a usual depth. Where the deck isn't flat all around, `findShore` takes over. Kind switches between Lake and Pool. Steps and Slope are lines drawn across the pool, and `poolFloor.ts` makes the floor from them.
- Everything a pool adds to the water file is optional. A file without `pool` is a lake, as before.
- Water runs the marked water if there is some (`modes/water/fileWater.ts`), one body at a time, then an example's own scene, and otherwise fills the splat from its floor.
- Waves only stay steady while they cross less than a cell per step. `WaterSim.ts` therefore shortens time in small pools, and lets heaped water carry waves only up to `WAVE_HEAP`.

**The same water on two pages.** Camera shows, flies through and films the water the way it was left on the Water page.

- `openWater.ts` says what water a splat has, and `SplatWater` runs it in a page's `SplatView`. Water adds the pointer, the balls and the marks to that (`tools/water/src/running.ts`). Camera only runs it.
- Water runs a small or very big splat at another size. The view, its camera and everything a page puts in `view.over` stay in the splat's own size: right before a frame the camera is copied into the bigger splat (`enlarge.ts`). So a path never has to know about it.
- `hasWater` decides when Camera runs water: always for water that was marked or came with a file, for the dam and the spring, and for an example that the Water page floods once it ran there. Everything else loads no water code. A splat with no water of its own that was only flooded over its floor stays dry.
- Level and sun are in `work.water`, and a marked body keeps its level itself. Coming back to a page, the water has settled already (`WaterRun.settle`): it runs ahead unseen, while the view still draws the splat. A path waits at its start until then, and so does a film.
- Water counts as something in the way of a path, like the shell (`waterAt` in `collider-query.ts`). Lift Path Clear goes over it. In a pool that was let down, the steps and the floor that stand out of the water count too.

**Timings.** These pages collect frame, CPU, sort and GPU pass times (`runtime/framePerf.ts`).

- `?perf=1` shows them in the status line and turns on GPU timestamp queries.
- Commands: `getPerf`, `resetPerf` and `setAutoOrbit { enabled, speed }`.
- `node scripts/perf-baseline.mjs <origin> [--scan <file>]` runs Collision, Cloth, Squish, Water and Camera with a moving camera and prints a table; `--aa 0|1` and `--dpr <n>` set antialiasing and pixel density. It needs Playwright, which this repo does not depend on. Run it on both revisions when changing a renderer.

GPU draw time from timestamp queries overstates the cost when frames queue up. The frame interval with the frame-rate cap off is the number to compare.

---

## 3. Merge

Merge lines up two splats of one place and makes them one. The open splat is the first: it stays where it is. The second splat, the spots and the fit are `work.merge` of the open splat, as steps that can be undone, so they are still there after a visit to another page.

**Steps.** Open Second Splat, click the same three spots in both, Fine-Tune, Save.

- **Side by Side** has one view for each splat. A press without a drag puts a spot where the line of sight meets the splat, and a drag only turns the camera. Zooming goes to what is under the pointer, however far that is, so one can go right up to it. A spot is moved by choosing its row or its number and clicking again.
- **Together** shows both in one view, sorted as one splat, so the second one is hidden where it should be. Tint colors it, the slider makes it fainter. The page goes there by itself once, when the first three spots fit.

**The fit** (`packages/io/src/spots.ts`). `solveSim3` finds turn, size and place from the spots. Each spot is judged by how far off it ends up, as a share of the distance between the spots: up to 2% is good, over 6% doesn't match. With four or more spots the page finds the one that doesn't match, names it and leaves it out. With three it can only say that one is wrong. Spots in one line give no fit. The page says all this in one line, without numbers.

**Fine-Tune** runs `refineSim3Icp` five times with a shorter reach each time, on splats that lie on a surface: not faint, not big. Half of the overlap makes the fit, the other half judges it. Without enough overlap, when the result isn't closer, or when it pulls the spots apart, the old fit stays.

**Saving.** `streamMergedPlyChunks` writes both files into one in chunks, in the coordinates of the first, and turns positions, sizes, rotations and spherical harmonics up to degree 3. A splat with fewer of them gets zeros. A sky is left out, because it would end up between the two. The merged splat becomes the open one. Undo opens the first one again with everything as it was.

**Limits.** Files over 2 GB don't open, because browsers can't read them at once. `.sog` files can't be opened yet.

**Drawing.** Two splats are a lot to draw. While the camera moves, a view draws at most 1.75 million pixels, and all of them once it rests (`SplatViewOptions`).

**For scripts and agents.** `window.splatTools.merge.run(name, args)` does all that people can do: `get_state`, `open_second`, `set_landmark`, `select_landmark`, `remove_landmark`, `set_view_mode`, `set_overlay_style`, `frame_scene`, `refine_icp`, `undo`, `redo`. `load_synthetic` opens a made-up pair. `export_session` and `import_session` read and write `alignment-session.json` v2, also from Merge v1.

---

## 4. Plugging `splat-flight` into `/flight`

`splat-flight` already has a remarkably clean split between pure math (`src/scene/scene.mjs`, `src/path/compile.mjs`, `src/path/fit.mjs`, `src/check/check.mjs`), a command layer (`studio/commands.mjs` + `studio/webmcp.mjs`), and a live PlayCanvas monitor (`studio/monitor.mjs`).

### Integration Architecture
1. **Single Contract (`@splat-tools/contracts/flight`):**
   - Formalizes `flight.json` v1 (exact parity with `splat-flight/docs/contracts.md`: `version: 1`, `duration`, `fps`, `size`, `fov`, `track.points | track.circle`, `height`, `look` (`ahead | subject | keys`), `speed.slow`, `emptyBackground`, `limits`, and `_`-prefixed note keys).
   - Both `/flight` in the browser, `splat-flight` CLI, and native **Splats Lab** (`Splats#192`) validate against this exact contract.
2. **One view:** `/camera` draws with `SplatView`, as every page does. PlayCanvas is only used by the CLI in `tools/flight-cli`.
3. **No saving in between:** the merged splat is the open splat, so Camera draws a path over it right away. Its `.flight.json` goes to `splat-flight record` or Splats Lab for high-res video encoding.
4. **Graduated Migration Path for `splat-flight`:**
   - Phase A *(done)*: `/camera` makes, checks, rides and saves `.flight.json` files.
   - Done 2026-12-23: the whole `splat-flight` repo now lives in `tools/flight-cli`; `splat-flight` paths in this document mean that folder.
   - Phase B *(next milestone)*: Move `splat-flight`'s pure `src/path/*`, `src/check/*`, `src/scene/*` and `studio/*` UI into `tools/flight`, while `splat-flight`'s Node CLI imports the same pure modules (zero fork drift).

---

## 5. Cloudflare Hosting, Redirects & Headers Plan

### Hosting: Cloudflare Workers Static Assets (`tools.monroes.space`)
Using the same zero-maintenance static-assets model already proven in `splat-flight/wrangler.jsonc`:

- **Worker / Project name:** `splat-tools`
- **Custom Domain:** `tools.monroes.space` (Cloudflare DNS CNAME/Worker route)
- **Assets directory:** `./apps/hub/dist`
- **No Worker runs.** Static files are free without a limit. Requests that run a Worker share 100,000 a day, and past that they answer 429.
- **Addresses:** `apps/hub/public/_redirects` gives every page name, old ones too, the site with HTTP 200. A test compares it with `apps/hub/src/addresses.ts`. Any other address without a file is a 404 (`not_found_handling: "404-page"`). Its `404.html` is a copy of `index.html`, so a wrong link still opens the home page.
- **Missing scripts:** right after a deploy, a new `index.html` can ask for a script that a location doesn't have yet. That is a 404, which a browser checks again before each use. So a site that didn't start does on the next visit.
- **One more try:** when a script of a page, a menu or the recorder doesn't load, the hub repairs the browser's copies past the cache and tries again (`apps/hub/src/again.ts`).
- **Caching:**
  - Files in `/assets/` (content-hashed Vite chunks): `Cache-Control: public, max-age=31536000, immutable`. The build adds a rule for each file to `_headers` (`apps/hub/vite.config.ts`), because a rule for `/assets/*` would also cover a 404. Cloudflare takes 100 rules. Files past that are checked on every visit.
  - Don't use `stale-while-revalidate` for scripts. Chrome never asks again for a script that was a 404, and Safari waits for the check (measured 2026-12-27).
  - `/index.html`: `Cache-Control: public, max-age=0, must-revalidate`
- **Security & WASM Threading Headers (`apps/hub/public/_headers`):**
  - `Content-Security-Policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval' https://static.cloudflareinsights.com; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self' blob: https://cloudflareinsights.com https://us.i.posthog.com https://us-assets.i.posthog.com; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'`
  - `/view` has a policy of its own: no analytics hosts, `connect-src` with `https://assets.monroes.space/splat-assets/`, and `frame-ancestors https://monroes.space https://www.monroes.space`, because the gallery answers at both. `_headers` goes by path alone, which is why the view is not a form of `/water?…`. Two rules for one address add up, so this one first takes the general policy off (`! Content-Security-Policy`).
  - `Cross-Origin-Opener-Policy: same-origin`
  - `Cross-Origin-Embedder-Policy: require-corp` *(enables `SharedArrayBuffer` for future multi-threaded WASM `.sog`/`.spz` codecs)*
  - `Referrer-Policy: no-referrer`

### Domain Redirects (Zero Broken Links)
Implemented either as Cloudflare Bulk/Single Redirect Rules on the `monroes.space` zone (preferred — zero Worker invocations) or via `infra/redirect-worker.ts`:

| Incoming Pattern | Status | Destination |
| --- | --- | --- |
| `https://merge.monroes.space/*` | `301` | `https://tools.monroes.space/merge/$1` *(preserving query string)* |
| `https://flight.monroes.space/*` | `301` | `https://tools.monroes.space/flight/$1` |
| `https://monroes.space/merge` | `301` | `https://tools.monroes.space/merge` |
| `https://monroes.space/tools` | `301` | `https://tools.monroes.space/` |

### Cutover Sequence (When Monroe Approves)
1. Deploy `splat-tools` to `tools.monroes.space` first; verify `/`, every page and bundle budgets in a real browser.
2. Add the Cloudflare Redirect Rule for `merge.monroes.space/*` → `tools.monroes.space/merge`.
3. Add a subtle `Tools` nav link on `monroes.space` pointing to `https://tools.monroes.space`.
4. Archive `SplatsFactory/splat-align-workbench` with a README pointer to `tools.monroes.space/merge`.
