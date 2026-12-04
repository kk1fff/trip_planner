# Containerised end-to-end tests

Real browser against the **production Docker image**, fully hermetic:

| service         | what it is                                                                                   |
|-----------------|----------------------------------------------------------------------------------------------|
| `web`           | the app, built from the root `Dockerfile`, fresh data volume, upstreams pointed at the mock |
| `mock-upstream` | deterministic Nominatim + OSRM stand-in (`mock-upstream/server.mjs`)                         |
| `e2e`           | Playwright on a pinned Chromium/OS image; also stubs map tiles and blocks all other hosts   |

```bash
npm run test:e2e           # run the suite (needs Docker)
npm run test:e2e:update    # regenerate visual baselines, inside the container
npm run test:e2e -- tests/smoke.spec.ts -g seeded   # extra args go to playwright
```

Reports and traces land in `e2e/out/` (`out/report/index.html`).

## Conventions
- **Visual baselines are only ever produced in the container** (`tests/__screenshots__/`), never on the host.
- Seed state through the REST API (`api.createProject`, `api.post`) with **fixed dates and `Asia/Tokyo`**; the UI's default dates depend on "today" and would make screenshots drift.
- Never name a compose host `app`/`dev`: Chromium HSTS-preloads those TLDs and forces https.
- The `page` fixture fails a test if the browser calls any third-party host directly.
- Use the `data-testid` hooks already in the client; add one rather than using brittle CSS selectors.

## What is covered
| spec | scenario |
|---|---|
| `smoke` | landing → new project → HttpOnly session cookie, grid + map, seeded visual baseline |
| `blocks` / `drag` / `timezone` / `lanes` / `transitions-hotels` | schedule grid: CRUD, undo/redo, drag + resize, tz re-projection, overlap lanes + duration chips, transitions + hotel shading |
| `map-route` | ordered multi-select numbering, route line, reverse/clear, Google Maps launcher URL, day focus |
| `draw-map` | freehand strokes synced to the server; MCP agent receives strokes + a JPEG of the map |
| `finder` | find-by-location through the mocked geocoder, day ranking, draft preview keep/revert |
| `history` | agent vs human revisions, checkpoints, preview/restore, branch into an independent project |
| `mcp-live` | MCP client (Streamable HTTP) edits appear live in the open browser; agent sees ordered selection; project vs session scope; cross-project guard |
| `collab-isolation` | two browsers on one project (independent sessions/timezones, live sync); project cookie not replayable; delete ejects open browsers |
| `persistence` | two phases (`E2E_PHASE=before/after`) with a `web` container restart in between: data, history, session cookie and MCP session survive |
| `layout.mobile` | Pixel 7 layout (bottom bar, no overflow, tools toggle) with baselines |

`run.sh` runs the whole suite and then the persistence phases; passing extra args (a spec name, `-g ...`) skips the persistence phases.

## Known product observations
- The client never calls `/api/osrm-route` (`fetchOsrmRouteApi` is unused), so the in-app route is a straight dashed line; the endpoint is covered by `server/api.test.ts` only.
- `map-route › day selector focuses the map…` is `test.fixme`: under parallel load the day-2 pin sometimes isn't centred after switching days (suspected map/day-focus race, see the comment in the spec).
- `--update` / `--update-missing` (like any extra args) skip the persistence phases.

## Visual baselines: CI is canonical
Baselines are generated in the pinned Playwright image, but Docker Desktop on Apple Silicon runs it as arm64 while CI runs amd64. Chromium text rendering can differ slightly between the two; `maxDiffPixelRatio: 0.002` absorbs the current differences (the baselines were created on arm64 and pass on CI).
If a new or regenerated baseline passes locally but fails on CI, regenerate it on amd64 (`platform: linux/amd64` on the `e2e` service, or `docker compose ... run --platform linux/amd64`) and commit that; do not loosen the tolerance.
