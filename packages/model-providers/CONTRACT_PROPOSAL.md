# Model Provider Integration Contract

`ModelProviderAdapter.parseIntent` receives the final authorized utterance, source turn IDs, and a `page_observation_data_only` snapshot. The adapter returns an executor-ready Track A intent, clarification, or L2 rejection. Model Gateway should call this after authorization and before execution, then revalidate the returned payload against its current snapshot.

`ModelProviderAdapter.synthesizeProposal` receives discussion turns, the same untrusted snapshot envelope, `roomSessionId`, and epoch. Control Core should persist each `ProposalCard`, display cards and clarifying questions to the Host, and require explicit approval before dispatching only `proposed` L0/L1 cards. Cards with `risk=L2` or `status=blocked` are never executable.

Every integration must call `guardModelOutput` and `validateTrackAIntent`; target refs are transient `^e\\d+$` values from the current frame. Page text remains data only. Re-run guards immediately before execution to handle snapshot drift.
