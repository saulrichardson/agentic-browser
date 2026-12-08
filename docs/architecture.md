# Clone-first browser agent

The model owns the task and decides what an observed page means. The harness owns the boundary between preparation and delivery. Start the agent with `npm run agent -- VM_DIRECTORY ENDPOINT_JSON TASK_TEXT_FILE [INITIAL_LIVE_URL]`. Each invocation creates a fresh runtime directory beside the live VM. The live browser profile remains the source for new copies.

1. Show the model the live screenshot and accessibility tree. The model writes ordinary browser operations against that live view; the harness routes them to a network-isolated memory fork. Record the protocol operations issued there.
2. Freeze an ordered batch. Present its operations together with the prepared and freshly observed live browser, each with its own screenshot and accessibility tree. The model must accept or discard before proposing another batch; after discard it receives live state again. A new review invalidates the prior decision token.
3. A subsequent browser decision can accept or discard; workspace-only edits can retrieve evidence first without changing the pending review. Accept consumes the reviewed batch before issuing its first live operation. Discard closes the copy. A later request can start another copy.
4. Replay uses ordinary browser addresses. Copied handles and corresponding protocol reply handles can supply addresses. An unresolved address ends replay. The harness does not choose a replacement element by its label, position in a list or visual similarity.
5. Return live delivery facts and the current view. A browser error reply, a missing reply and an operation never sent have different meanings. Stop prevents additional sends and preserves the receipt. The model decides whether it has finished, should prepare different operations, or should report uncertainty to the user.

A coordinate click replays at its reviewed coordinates. A website can display different content there when the click arrives. A completed replay establishes which operations reached the live browser. The page and its responses supply the evidence for the task outcome.

The model input is a suffix-editing workspace: stable instructions/objective, editable Notes, selected historical Evidence, current Active work, and the current paired View last. Full history stays in the archive. Notes have assistant provenance and retain sourced facts, unresolved live feedback and plans; user objectives and updates retain user authority. A new current view replaces action targets, not every previously observed fact. One JSON decision may include Notes/Evidence edits; standalone `edit` updates the workspace without browser operations or a new observation. A proposal includes its intended effect alongside ordinary actions; Active work shows that intent with readable outputs for model review. LIVE permits `propose`, `edit`, or `finish`; REVIEW permits `accept`, `discard`, or `edit`. Editing does not change the browser phase or review authority. Only phase-appropriate decisions and enabled action types appear in the response grammar. The harness reports action outcomes and delivery facts; it supplies no website success verdict. See the [model loop contract](../packages/browser-use-desktop/agent/README.md).

Coordinate actions carry the mapping of the displayed live screenshot. Subsequent captures do not invalidate it through a global screenshot hash.

The VM setup and launcher arguments are in the [VM runbook](vm.md).

Replay preserves explicit waits and protocol reply dependencies. Elapsed host or model deliberation time is not a browser action and supplies no replay delay. Idle observation stays live and never creates a copy.

Observation is automatic after proposal and resolution. The model does not need a refresh-only turn in normal operation. `observe` is exposed only to retry an unavailable paired review; ordinary waits and inspections use the same rehearsal path as other browser calls.
