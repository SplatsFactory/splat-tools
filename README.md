# splat-tools (`tools.monroes.space`)

Browser tools for 3D Gaussian splats that keep files on your own computer. Open one splat, and every page works on it: Merge, Sky, Collision, Water, Cloth, Squish and Camera. The hub shell is about 18 KB; each page loads when you open it, on shared pure-TypeScript packages.

See [docs/ARCHITECTURE_AND_UX_SPEC.md](docs/ARCHITECTURE_AND_UX_SPEC.md) for the full architecture, UX fixes over `splat-align-workbench` v1, `splat-flight` integration, and Cloudflare deploy/redirect plan.

## Workspace Layout

- `apps/hub` (`@splat-tools/hub`): The top bar and the pages' addresses. Holds the open splat, its menu, Record and Save.
- `packages/contracts` (`@splat-tools/contracts`): Schemas and validators for `alignment-session.json` v2, `flight.json` v1 and `colliders.json`, and the command contract for agents. No DOM.
- `packages/io` (`@splat-tools/io`): Reads and writes PLY in chunks, turns splats with their spherical harmonics, lines splats up, bakes skies, builds collision shells and finds water. No DOM.
- `packages/ui` (`@splat-tools/ui`): What a page looks like (view, panel, bottom bar) and what it gets from the hub (`host.ts`). Loaded with the first page, never by the hub entry.
- `tools/merge`: **Merge** lines up two splats of one place and makes them one: click the same three spots in both.
- `tools/sky`: **Sky** gives a splat a clean sky and removes floaters.
- `tools/collision`: **Collision** builds a solid shell around a splat, with patches and shapes added by hand, and drops balls on it.
- `tools/water`: **Water** runs real water in a splat. Edit Water finds a lake or a swimming pool from one click, then lets you correct its outline, a lake's spill edge, source and dry patches, or a pool's depth, slope and steps.
- `tools/play`: **Cloth** and **Squish**, and the WebGPU view that every page draws with. Squish lifts the main object off its ground and makes it soft.
- `tools/flight`: **Camera** makes a camera path: drawn on a map, flown with keyboard and mouse, or through views you place one by one. Then it rides along it.
- `tools/flight-cli`: Node CLI and local editors that check a drawn camera path and record it frame by frame to MP4/WebM. Not part of the website. See its [README](tools/flight-cli/README.md).

`?scene=dam|sr22|bear|atelier|spring` on any page opens an example. `?perf=1` shows frame and sort timings, and `?aa=1` forces antialiasing on a high-density display. The old addresses `/physics`, `/colliders`, `/flight`, `/inspect` and `/play?mode=…` lead to the new pages.

`/view?splat=dam` is the Water page without the bar and the panel. The gallery at monroes.space shows it in a frame, and no other site can. See [A View for the Gallery](docs/ARCHITECTURE_AND_UX_SPEC.md#a-view-for-the-gallery).

## Commands

```sh
npm install
npm test
npm run build
npm run size
npm run dev
```

## Privacy & Analytics

- Splat files stay in browser memory and are never uploaded. Save what you want to keep before you close the page.
- `tools.monroes.space` uses Cloudflare Web Analytics (page views, added at the edge) and PostHog. PostHog records which tool was opened. Its default settings also send page views and exits, clicks with the text of the button, and script errors.
- Each PostHog event carries the page address, browser details and a random visitor ID kept in a cookie and local storage. PostHog also stores the IP address and the rough location it points to.
- File names and file contents are never sent, and the screen is not recorded.
- `/view` counts nothing, because the gallery that shows it has counted the visit.
