# TripCanvas — Web-Based Trip Planner with MCP Server

A self-contained, single-folder web-based trip planner designed for live collaboration with AI agents over the **Model Context Protocol (MCP)**. Everything (source code, SQLite persistence in `./data`, and Docker configuration) lives inside one root directory for effortless Docker mounting.

## Key Features

- **Project-first**: a project is the first-class object and its URL is `/p/<projectId>` (no user accounts, the project UUID is the share link). Opening it gives the browser a **session** bound to that project via a signed, HttpOnly cookie (never put in a URL). The session ID shown in the header is for MCP: connect to `/mcp?session=<sessionId>` (project implied; the agent sees your selection and map drawings) or `/mcp?project=<projectId>` (full project access, no user context). Sessions last `SESSION_TTL_DAYS` (default 3) after the last *browser* activity; MCP calls never extend them. Old `/?session=<key>` links are migrated once to a project URL with a new session, and the old key is deleted. Set `SESSION_SECRET` (or let the server create `data/session_secret`) for the cookie signing key.
- **Multi-Project Workspace**: Starts with a blank project; create, edit, switch, or delete trip projects freely.
- **Dated Day × Time Schedule Table**:
  - Horizontally scrollable across any number of days with a sticky time column and resizable split divider between the schedule and map panes.
  - **Activity Blocks** (topic, location, coordinates, time frame, category, notes) with drag-and-drop rescheduling.
  - **Dedicated Transition Blocks** that automatically pull **From** and **To** from adjacent blocks (or daily Start/End hotels), store step-by-step transit instructions, and launch Google Maps directions directly.
  - **Optional Per-Day Start & End Hotels** with independent morning departure and evening arrival locations & flexible times.
- **Timezone Switching**: All blocks store UTC timestamps and re-project live when switching timezones (splitting midnight-crossing blocks across days), with a toggle for hotel day-boundary behavior (`Hotels: Shift with TZ` vs `Hotels: Pin to Dest Date`).
- **Zero-Key Interactive Map & Google Maps Route Launcher**:
  - Embedded Leaflet + OpenStreetMap map with zoom (`+`, `−`, wheel), pan, `Fit`, and `Reset`.
  - **Ordered Multi-Node Selection**: Shift/Cmd+Click (or enable Multi-Select Order) on blocks, hotels, or map pins in visiting order (`1 → 2 → 3`), preview OSRM routes in-app, and launch a multi-stop **Google Maps** directions tab with one click.
- **MCP Server (`/mcp` Streamable HTTP)**:
  - Live Server-Sent Events (SSE) push every MCP mutation straight to the browser UI.
  - Tools: `get_session_info`, `get_active_context`, `get_map_snapshot`, `get_project_plan`, `create_block`, `augment_block`, `delete_block`, `set_day_hotel`, `remove_day_hotel`, `build_full_plan`.
  - `create_block`, `augment_block` (`places` replaces, `addPlaces` appends) and `build_full_plan` accept an ordered `places` list (stores, restaurants, things to do) for activity blocks; places show in the editor and as small map markers when only that block is selected.

## Quick Start (Local)

```bash
npm install
npm run dev
```

- Web UI: `http://localhost:5173`
- Server & MCP Streamable HTTP endpoint: `http://localhost:3001/mcp`

## Quick Start (Docker)

```bash
docker compose up --build
```

- Web UI & MCP endpoint (single port): `http://localhost:3001` and `http://localhost:3001/mcp`
- SQLite data persists in `./data/trip_planner.db`.

## Testing

```bash
npm run typecheck     # client + server types
npm test              # unit/integration: REST, MCP tools, SSE, auth, geo proxies, shared + client logic
npm run test:e2e      # containerised Playwright suite (needs Docker) — see e2e/README.md
```

CI (`.github/workflows/test.yml`) runs all three on every PR and on `main`; failed e2e runs upload traces and screenshot diffs.
