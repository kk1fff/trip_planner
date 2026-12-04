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
