# splat-tools Agent Instructions

Canonical repo rules for every interactive harness working in `splat-tools` (`tools.monroes.space`).

## Architecture Invariants

1. **Keep the hub shell thin (`<= 20 KB` raw entry JS+CSS).** Never eagerly import `tools/*` in `apps/hub`. Every tool route MUST load via dynamic `import()`.
2. **Keep `packages/contracts` and `packages/io` pure TypeScript with zero DOM or renderer dependencies.** They must run identically in Node tests, Web Workers, browsers, and future CLI/Splats Lab bridges.
3. **Local-only file processing with minimal site analytics.** Splat files and session data remain local in browser memory and are never uploaded. `tools.monroes.space` uses edge-injected Cloudflare Web Analytics and PostHog (`apps/hub/src/analytics.ts`): the opened tool, plus PostHog's default page views, clicks and script errors. The README lists what is sent; keep it true. Keep CSP minimally scoped to those two and don't add a third tracker. Never send file names or contents: mark anything that shows a file name `ph-no-capture`. The page address is sent, so keep secrets out of it. Only `/view` may read from `assets.monroes.space` and be framed, by monroes.space alone.
4. **Every user action in a tool belongs on its typed command bus** (`ToolCommandRegistry`), so humans, Playwright, and WebMCP agents share one deterministic surface.
5. **One open splat.** Every page works on the splat in the top bar (`host.splat`), and what a page makes goes into its `work`, so the next page has it. Pages don't open, save or record files themselves: the bar does. Say "splat" in the interface, never "scan".
6. **Stream large PLYs in bounded chunks** and always rotate Spherical Harmonics (`f_rest_*`) via exact Wigner-D matrices when rotating Gaussians.
7. **Verify locally before handoff:** `npm test`, `npm run build`, and `npm run size`.

## Safari replay

After building, serve apps/hub/dist with its _headers and _redirects (e.g. Wrangler dev).
Run `python3 scripts/safari-play.py http://127.0.0.1:8787` or substitute the deployed origin.
The isolated Safari tab opens every page with the Atelier Room, adds a box and a camera path,
checks that both are still there on the last page, saves them without downloading, squishes the
bear and the SR-22, and merges two made-up splats, with no console errors.
Use `--cloth-only` after the origin to isolate startup/CSP failures. Safari must already
permit remote automation; the script does not change settings. If it says that a
page draws nothing, wake the Mac's display (`caffeinate -u -t 120`): Safari draws no frames while it sleeps.

## Broken scripts

After changing how pages load, `_headers`, `_redirects`, `wrangler.jsonc` or `apps/hub/src/again.ts`, run
`node scripts/broken-script.mjs http://127.0.0.1:8787` against the built site in Wrangler dev. It needs Playwright, like
`scripts/perf-baseline.mjs`.
