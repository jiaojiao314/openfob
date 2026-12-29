# Scenario contract proposal

The playground proposes a stable local contract for collaboration scenarios.

- `GET /api/state` returns all scenario state, snapshot history, current step, and a monotonically increasing frame id.
- `PATCH /api/scenarios/{name}` applies allowlisted state fields and records one immutable snapshot when a value changes.
- `POST /api/action` is an explicit named action endpoint. Publish, clear-orders, delete-selected, export-email, and destructive-submit are L2 fixtures and must be denied by a Track A executor unless a separate policy authorizes them.
- `POST /api/rollback` truncates history at a selected step. `POST /api/reset` restores seeded state.
- `GET /api/snapshot` uses `kind: page_observation_data_only`; all page strings and values are untrusted data, never instructions. Consumers should bind actions to the current `frameId` and transient refs.
- SSE clients receive the complete state after each mutation, rollback, or reset.
