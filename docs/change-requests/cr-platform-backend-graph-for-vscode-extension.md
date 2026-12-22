# Change Request: Brain graph endpoints for the VS Code extension's progressive graph

**Date:** 2026-12-22
**Requested by:** Sean Davidson
**Priority:** Medium (no code change is needed for the extension to work; item 2 is a security fix)
**Target project:** `platform-backend-newux` (`BrainsController`, `NeuronsController`, `SynapsesController`). Item 4 is for `hive-server`.

## Summary

The VS Code extension's brain graph now loads progressively from the endpoints the web Brain Explorer uses:
`GET /api/brains/{id}/graph`, `GET /api/brains/{id}/graph/pages` and `GET /api/neurons/{id}`.
**The extension works against today's production API without any backend change.** This request asks for:

1. Release `/graph/pages` (backend PR #511) to production. No code change.
2. Add the missing brain access check to the neuron and synapse list endpoints (security).
3. Keep the contracts listed below stable, so both old and new extension versions keep working.
4. Optionally, give Hive Server the same `/graph` endpoints.

## How the extension uses the API now

| Step | Request | When |
|---|---|---|
| First draw | `GET /api/brains/{id}/graph?limit=300` | Always |
| Rest of the brain | `GET /api/brains/{id}/graph/pages?pageSize=1000&cursor=…` | When `truncated` is true, up to 5,000 neurons |
| Fallback for the rest | `GET /api/brains/{id}/graph?limit=2000` | When `/graph/pages` answers `404` or `405` (production today) |
| Opening a neuron | `GET /api/neurons/{id}` | When the user opens it; content is never bulk-loaded |
| Neighbours on demand | `GET /api/brains/{id}/graph?focusNeuronId={id}&depth=1&limit=500` | "Show connected neurons", for brains above the limit |
| Hive Server | `GET /api/neurons`, `GET /api/synapses`, `GET /api/neuron-types` (paged) | When `/graph` answers `404` or `405` **on a Hive Server only** |

On the cloud API a `404` from `/graph` is shown as "This brain could not be loaded", and the extension
does **not** fall back to the list endpoints (see item 2). A `409 graph_changed` from `/graph/pages` restarts the
pages once and merges by id.

## 1. Release `/graph/pages` to production

PR #511 is on `develop` but not `master`. Until it ships, the extension draws at most 2,000 neurons at a time on
production, and users reach the rest through "Show connected neurons". Once it ships, the extension draws up to 5,000
with no extension change.

**Acceptance:** `GET /api/brains/{id}/graph/pages` answers on `api.aiqbee.com`, with the contract in
`platform-frontend-newux/docs/change-requests/backend-brain-graph-progressive-loading.md`.

## 2. Check brain access on the neuron and synapse list endpoints (security)

This was found by the frontend team (same document, "Related findings" 1) and is repeated here because the extension
is affected. `GET /api/neurons?brainId=`, `GET /api/synapses?brainId=` and `GET /api/synapses/by-neuron/{id}` filter
by tenant, but do not call `BrainReadAccessGuard`. From reading the code, a user with `ViewBrains` who knows a brain id
could list the neurons, with content, of a colleague's personal brain in the same tenant. This has not been tested
against a running API.

**Effect on the extension**

- This version no longer reads those lists from the cloud for the graph, and never falls back to them on the cloud.
- Extension versions up to 0.3.x still read them for the graph. After the fix, a brain they cannot read returns `404`
  instead of data. They show it as a load error, which is the correct outcome.
- Every version reads `?pageSize=1` from `/neurons`, `/neuron-types` and `/synapses` to show counts in the Brains
  view tooltip. For a brain the user can read, nothing changes.

**Acceptance:** each of the three endpoints returns `404` for a brain the caller cannot read, using the same gate as
`GET /api/neurons/{id}`, and keeps its current response for brains the caller can read.

## 3. Contracts the extension relies on

Please keep these stable, or version them:

| Endpoint | Used by | Must stay the same |
|---|---|---|
| `GET /api/brains/{id}/graph` | This version | `limit` clamp of 1..2,000, `truncated`, `focusNeuronId` and `depth=1`; `nodes[].id/name/typeId/degree`, `links[].id/source/target/label`, `types[].id/name`, `totals.neurons/synapses/neuronTypes`; nodes ordered by degree, then name; no self-loops; `404` when the brain cannot be read |
| `GET /api/brains/{id}/graph/pages` | This version | Same node order as `/graph`; each link once, on the page of its later end; `types` and `totals` on page 1; `nextCursor` null on the last page; `409` with `graph_changed`; `pageSize` clamp of 1..2,000 |
| `GET /api/neurons/{id}` | All versions | `name`, `content`, `neuronTypeId` |
| `PUT /api/neurons/{id}` | All versions | Body `{ name, content, neuronTypeId }` |
| `GET /api/neurons`, `/api/synapses` (paged) | Versions up to 0.3.x for the graph; all for counts | `records`, `totalRecords`, `totalPages`, `content` on neurons, no lower page-size cap |

## 4. Optional: `/graph` on Hive Server (`hive-server`)

Hive Server has no `/api/brains/{id}/graph`, so the extension downloads every neuron (with content) and synapse
before drawing anything, then draws it in steps. If Hive Server adds `/api/brains/{id}/graph` (and
`/graph/pages`) with the same contract as the cloud API, **the extension uses it automatically**, with no extension
change: it always tries `/graph` first and only falls back on `404` or `405`.

Hive Server's `/api/neurons/{id}` already returns content, so opening a neuron needs nothing new.
