# Proposal: talk to an agent from the phone view

Status: draft, decisions of the first review folded in (see "Decided"). Mock: [`docs/mocks/phone-agent-session.html`](../mocks/phone-agent-session.html).

## Goal

The phone view is view-only, but the user wants to *discuss the trip with an agent while using it*. They paste an id into their agent; from then on the agent knows:

| The agent knows | Source |
|---|---|
| what the user **selected** | phone reports it |
| what is **on screen** (surface, day, first/last visible item, map viewport) | phone reports it |
| where the trip is **right now** (in trip time) | server computes it |
| where the user **is**: GPS coordinates when the browser allows, otherwise the best fallback (see section 5) | phone reports it / server infers |

and can then act through the MCP tools that already exist (add/move/delete blocks, todos, hotels). The phone is view-only *because editing on a phone is hard*; the agent fills that gap, so it keeps full edit ability.

Non-goals: chat inside TripCanvas; editing from the phone UI; background location tracking.

## What exists today

- **Session mode already exists.** `/mcp?session=<id>` implies the project and unlocks `get_active_context`, which returns `activeBlock`, `orderedSelectedNodes`, `displayTimezone` and a `mapSnapshot` (center, zoom, bounds, drawings) (`server/mcp.ts`, `get_active_context`). Project mode (`?project=<id>`) gets none of it.
- **Selection is a session field.** `PATCH /api/projects/:id/session/state` accepts `selectedNodes` and `activeBlockId` (`server/domain/sessions.ts`, `SessionPatch`). Tools such as `augment_block` fall back to `activeBlockId`, so reporting selection through the existing field makes those tools work for the phone for free.
- **The phone already has a session** but wastes it. `PhoneApp` calls `bootstrapSession` (`POST /session`, returns `{session, created}`), then only reads. It drops the session id and never PATCHes anything.
- **Only the desktop shows the id** (`McpConnectModal`). The desktop reports selection (PATCH) and viewport (map-snapshot upload); the phone reports nothing.
- **Sessions are cheap to extend.** The `sessions` row has a `data JSONB` column (`docs/db-design.md`), so new fields need no migration. Browser activity renews a session; MCP calls never do (existing rule, kept).
- **The id is a capability.** The cookie is HMAC-bound, so the id alone cannot impersonate the browser, but the id alone *is* enough for MCP session mode, **including writes** (with `baseVersion`). The phone UI is view-only; handing out the id hands an agent edit rights. The proposal makes that explicit (see Access).

## 1. Getting the id (mock)

An **Agent** pill in the header (and ⋮ → "Talk to an agent") opens a bottom sheet:

1. **Copy prompt for my agent**: one tap, ready to paste. Contains the session id, the MCP URL and an instruction to call `get_active_context`. Nobody has to understand ids.
2. Status line: "No agent connected yet" → "Agent connected · last looked 12 s ago".
3. Raw rows, one tap each: **Session id** (live context from this phone), **MCP address**, **Project id** (the plan only; the project id is also in the page URL).
4. Share… (native share sheet; falls back to copy) and Show QR (scan from the computer where the agent runs).
5. **What the agent can see**, in plain words, with one switch: *Share my location*. Turning it on triggers the browser's own permission prompt; if the browser says no, the row says "Blocked in the browser. The agent will use your schedule and what's on screen instead." There is no edit switch (see Access).
6. Offline: copying still works (id kept locally); a banner says the agent can't see this phone until it is back online.
7. Session renewed (the old one expired and the phone minted a new id): warning to copy again.

Client work: keep `session.sessionId` from `bootstrapSession` in `PhoneApp` state and in the saved view state; compare `created` to detect a renewal; new `AgentSheet.tsx`.

## 2. What the phone reports

**Selection** reuses `PATCH /session/state`: on select/fold send `selectedNodes: [key]` and `activeBlockId` (block) or `null`. Debounced 300 ms. Nothing new on the server.

**View ("presence")** is new: `PUT /api/projects/:id/session/presence`

```jsonc
{
  "device": "phone",
  "surface": "list" | "map" | "details" | "background",
  "level": 0,                       // sheet level, same numbers as the UI
  "dayIndex": 0,
  "firstVisible": "blk:abc",        // node keys on screen, in list order
  "lastVisible": "blk:def",
  "map": { "center": {"lat":0,"lng":0}, "zoom": 14, "bounds": {"north":0,"south":0,"east":0,"west":0} },  // only when surface is map/details
  "clientTime": 1796561000000,      // for clock-skew and the phone's own time
  "timezone": "America/Los_Angeles",
  "location": { "lat": 0, "lng": 0, "accuracyM": 35 },  // only while sharing is on and the browser allowed it
  "locationState": "granted" | "denied" | "unavailable" | "off"
}
```

- Stored under `sessions.data.presence` with `jsonb_set` (so it cannot clobber a concurrent state PATCH), plus `presenceAt`. No SSE broadcast: presence is write-only from the phone, so no echo loop.
- **When**: immediately (debounced 300 ms) on select, sheet level change and day change; scroll is debounced to 1.5 s after it stops and capped at one send per 5 s; map `moveend` same as scroll; a final `surface: "background"` on `visibilitychange: hidden`.
- **Offline**: keep only the newest payload, flush on reconnect; the agent sees `stale: true` meanwhile.
- **Server validation**: keys must exist in the project; numbers bounded; coordinates only accepted with `locationState: "granted"`; max body ~1 KB; 1 write/s/session.
- **Location sends** are also gated by movement: only when the position moved more than ~50 m or 60 s passed, which saves battery and noise while walking or on a train. Presence writes count as browser activity (renew the session), which is what we want while the app is open.
- **Client**: `useAgentPresence()` hook fed by the sheet reducer, `activeDay`, a `visibleRange()` helper over the list (first/last `[data-key]` inside the list viewport; PhoneApp's `measure()` already walks this DOM) and `onViewChange` from `PhoneMap`.

## 3. "Now" is computed on the server

The agent can ask at any moment, while the phone may be backgrounded, so the phone's clock isn't authoritative. Move the pure logic (`client/phone/model.ts`, `now.ts`) to `shared/` (`shared/tripNow.ts`) and call it from `get_active_context` with the server clock and the project timezone. Same function the phone UI uses, same unit tests (DST, overnight blocks). The phone's own time/zone from `clientTime`/`timezone` is added next to it so the agent can say "it's 20:20 for you, 12:20 in Tokyo".

## 4. MCP changes

`get_active_context` (session mode) gains, without removing anything:

```jsonc
"session": { "device": "phone", "lastUserSeenAt": "..." },
"guidance": "The user is on a phone, possibly travelling, and cannot edit there. You may edit, but confirm what you are about to change with them first, and tell them what you changed afterwards.",
"userView": { "surface": "map", "dayIndex": 0, "firstVisible": {...block summary}, "lastVisible": {...},
              "map": {...}, "reportedAt": "...", "ageSeconds": 12, "stale": false },
"now": { "tripTimezone": "Asia/Tokyo", "tripTime": "12:20", "phoneTime": "20:20", "phoneTimezone": "...",
         "state": "between" | "in" | "outside", "current": {...}, "after": {...}, "next": {..., "inMinutes": 80} },
"userLocation": { "source": "gps" | "map" | "schedule", "lat": 0, "lng": 0, "accuracyM": 35, "ageSeconds": 20, "nearest": "Senso-ji (0.9 km)", "note": "..." } | null
```

- `nearest` uses the haversine that today lives in `client/candidate.ts` (`haversineKm`); move it to `shared/` next to `tripNow.ts` so the server can use it against blocks and hotels.
- `stale` when `ageSeconds` > 120 or the phone said it is offline/backgrounded. GPS older than 10 min falls through to the next source.
- Phone sessions have no drawings or map image; `mapSnapshot.available` stays false and the hint points to `userView.map`.
- Server `instructions` text gets a new rule: *"Phone sessions: 'what am I looking at' → `userView`; 'where am I / what's next' → `now` + `userLocation`; the selection is in `activeBlock`/`orderedSelectedNodes`."*
- **Access (advisory, not a hard limit)**: the agent keeps all write tools. For phone sessions the server adds `guidance` (above) to `get_active_context` and a short `reminder` field to every write tool's response ("user is on a phone: confirm changes with them; they can ask you to undo"), and the instructions string says the same. Because the user cannot undo on the phone, the guidance also reminds the agent that `list_project_versions` / `restore_project_version` exist, so "undo that" is something it can do for them. No `read_only_session` error and no switch.
- **`lastAgentSeenAt`**: set (throttled to 1 per 10 s, never touching `expiresAt`) whenever an MCP call resolves a session; broadcast via the existing `broadcastSessionUpdate` so the sheet can show "Agent connected".
- **Better error** for an unknown/expired session: "That session expired. Ask the user to copy the new id from the Agent button in TripCanvas."
- **`point_at`** (the "interact" half: *"this is the one I mean"*): input `{ nodeKeys: string[], message?: string }` highlights those cards on the phone (a pulsing outline plus a banner with the message), stored as `session.data.agentFocus` and delivered over the existing SSE session update. **It stays until removed, from either side**: the user taps ✕ on the banner (or taps the highlighted card), or the agent calls `point_at { clear: true }`. Calling `point_at` again replaces the previous highlight. Safety net: it expires on its own after 2 hours, so a forgotten highlight can't linger across a day. The phone also falls back to the saved copy offline, so the highlight is stored with the snapshot and cleared when the dismissal syncs.

## 5. Location, privacy and safety

**Location sources**, best first; `userLocation.source` says which one the agent got:

1. `gps`: browser coordinates, when the user turned sharing on **and** the browser granted permission. `watchPosition`, low accuracy, long `maximumAge`, only while the app is visible.
2. `map`: the centre of the map the user is currently looking at (only when the map or details level is open). This is where their attention is, not where they stand, and is labelled as such.
3. `schedule`: where the itinerary says they should be right now: the block in progress, else the stop they just left and the one they are heading to.
4. none: `userLocation: null` plus the phone's timezone, which still tells the agent which region they are in.

IP-based geolocation is deliberately left out: the app is on a tailnet, so the server would only see a private address, and a third-party lookup would leak the user's position to an outside service.

**Privacy**: coordinates are never written to version history, project snapshots or logs, are ignored once older than 10 min, are cleared when sharing is turned off, and are deleted with the session. Geolocation needs HTTPS, which the app already uses.

**The session id is a bearer capability** while valid (read the screen, and edit). The sheet says so, and offers **Reset session id** (mint a new session, delete the old one, disconnect agents).

**Session lifetime**: raise the default from 3 to **30 days, sliding** (every phone request renews it), via `SESSION_TTL_DAYS`. It can be set today in the `travel` app's `environment` with no code change, and the code default should follow. One id per session as today, no per-device id. When it does lapse the agent gets the clearer error ("ask the user to copy the new id") and the sheet shows the renewal warning.

## 6. Testing

- Unit: `visibleRange`; presence payload builder; `userView`/`now`/`nearest` composition; staleness rules.
- Server (`server/mcp-tools.test.ts` style): presence validation, location expiry and the gps/map/schedule fallback order, `guidance` and write-tool `reminder` present for phone sessions only, `point_at` set/replace/clear/expire, `get_active_context` shape for a phone session, `lastAgentSeenAt` doesn't move `expiresAt`.
- E2E (the `connectMcp` helper already exists): on the phone select an item and scroll, then `get_active_context` shows the matching `activeBlock` and `userView`; fake `context.setGeolocation` to cover sharing on/off; clipboard test for the copied prompt; offline sheet.

## 7. Phasing

| Phase | Scope | Size |
|---|---|---|
| 1 | Agent sheet + copy prompt, selection PATCH from the phone, presence + `userView`, server-side `now` (shared module), phone-mode `guidance` + write-tool `reminder`, MCP instructions, 30-day sessions | M |
| 2 | Location (GPS with fallbacks), `lastAgentSeenAt` + "connected" indicator, Reset session id, clearer expiry error, `point_at` with dismissal and agent-side clear | M |
| 3 | "Changed by the agent" markers on the phone (below) | S |

## Also worth doing (not asked for)

- **Show what the agent changed.** The user can't see an edit happen on a phone and can't undo it there. When a live update arrives while the app is open, briefly mark the changed or added cards ("Updated by Claude" chip, cleared when tapped or after a day) and show a one-line toast listing the changes.
- **Edit while the phone is offline.** The phone shows its saved copy, so an agent edit isn't visible until it reconnects. Tell the agent (`userView.stale`, already in) and show "A newer version is waiting" on the phone's offline banner when the server knows of one.
- **The agent should use `now`, not its own clock**, and talk in trip time with the phone's time in brackets; the instruction string says so.
- **Two devices on one trip** (a phone and a laptop) have separate sessions; the agent sees whichever id it was given. Fine for now; a `list_sessions` tool is a cheap later addition.

## Decided (first review)

1. The agent keeps edit rights. Phone mode only adds an advisory to confirm with the user first; no hard limit.
2. Location is coordinates; if the browser refuses, fall back through the map centre and the schedule (section 5).
3. Long sliding session lifetime (30 days), no per-device id.
4. `point_at` is in, and a highlight can be removed by the user or the agent.

## Still open

1. **Project id row** in the sheet: keep, move under "Advanced", or drop? Project mode already allows edits with no user context and no advisory.
2. **Location switch**: keep an in-app switch that triggers the browser prompt (proposed, so the prompt never appears unasked), or ask for permission on first open of the sheet?
3. **Highlight lifetime**: is a 2-hour safety expiry right, or should it never expire until removed?
