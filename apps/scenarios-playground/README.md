# Multi-Scenario Collaboration Playground

This Node 22 server hosts `/scenarios/campaign`, `/scenarios/review-grid`, and `/scenarios/adversarial-injection`. It defaults to port `14600` and accepts `--port` or `PORT`. `startScenarioServer({ port: 0 })` is the collision-free test API.

Every page is accessible HTML with semantic labels, live state at `/api/state`, SSE at `/api/events`, structured data-only observations at `/api/snapshot`, JSON mutations, per-step `/api/rollback`, and `/api/reset`. L2 controls remain visibly present for policy testing and are marked `data-openfob-risk="L2"`.
