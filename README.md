# TripCanvas — Web-Based Trip Planner with MCP Server

A self-contained, single-folder web-based trip planner designed for live collaboration with AI agents over the **Model Context Protocol (MCP)**. Everything (source code, SQLite persistence in `./data`, and Docker configuration) lives inside one root directory for effortless Docker mounting.

## Key Features

- **Multi-User Session Isolation**: Each user/browser gets a unique **Session Key** (`sess_...`) displayed in the header with one-click copy. Pass `sessionId` in MCP tool calls or connect to `/mcp?session=<key>` so multiple users never collide.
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
  - Tools: `list_sessions`, `get_active_context`, `list_projects`, `create_project`, `switch_project`, `get_project_plan`, `create_block`, `augment_block`, `delete_block`, `set_day_hotel`, `remove_day_hotel`, `build_full_plan`.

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
