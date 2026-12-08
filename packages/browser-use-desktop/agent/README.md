# Model loop

The VM launcher supplies the browser host and model endpoint. Model context is one bounded suffix-editing workspace: stable instructions and user objectives, editable Notes, selected historical Evidence, current Active work, and replaceable View last. Notes retain sourced facts, unresolved live feedback and plans, below the authority of user instructions. Each view includes the freshly observed open-tab list with IDs, URLs, titles and the active tab; clone-created IDs are not reused as live targets. Current views supply current action targets; they do not retract earlier facts merely by omitting them. The immutable journal keeps all earlier observations, actions and decisions. No append or rolling-window context mode remains.

The model returns one decision: `propose` with `intent` and `actions`, `accept`, `discard`, `observe`, `edit`, or `finish` with `answer`. Optional `memory` replaces Notes; optional `evidence` retrieves or drops archive entries alongside that decision. `edit` changes only Notes/Evidence and can retrieve an earlier observation before choosing a browser action. It does not observe, create a clone, or invalidate a pending review. There is no combined accept-and-submit envelope, publication operation, or explicit work-drop operation.

Actions address the displayed live browser. The harness routes them through a fresh clone, displays paired live and clone screenshots and accessibility trees, and waits for a separate decision. Acceptance replays the frozen trace once. REVIEW permits accept/discard for the browser and independent workspace edits. After discard, a corrected proposal starts from live. The next workspace shows actual live state, the latest proposal's clone outcomes, and a compact live delivery receipt. Proposal intent and readable code/output let the model judge the proposed change against the user goal and original source facts, including the correctness of any new content. Browser-returned values and errors remain visible; protocol addresses stay in the archive. While a new draft is pending, previous receipts do not compete with its review. Delivery is not a verdict on task success; the model must inspect and recover.

Coordinate actions carry the displayed screenshot's image-to-viewport mapping. `move_xy` moves the pointer without clicking, including hover previews. `type_text` inserts text into the focused control, so pointer/keyboard tasks can enter prose without an accessibility reference. It uses the same rehearsal, review and replay path as other input. A later capture does not invalidate that mapping by changing a global image hash. The harness does not compare website states or decide whether a changed page is semantically equivalent.

Only unchanged prompt prefixes can be reused. Region boundaries are supplied to the exact-cache model client; editing Notes or View recomputes the affected suffix. Current paired screenshots are retained together; tree trimming occurs at complete line boundaries. Oversized indispensable context fails explicitly.

Use the [VM launcher](../../../docs/vm.md). Run `npm run test:agent` for offline checks; real VM and real model evaluations are separate.

Observation is automatic after proposal and resolution. The model does not need a refresh-only turn in normal operation. `observe` is exposed only to retry an unavailable paired review; ordinary waits and inspections use the same rehearsal path as other browser calls.

Length-truncated model output is never parsed or executed, even if the partial text is valid JSON. The model sees an explicit error and can return a shorter complete decision within the original inference cap. A pending review remains pending until a complete accept/discard decision.

A proposal has no separate action-count cap. The model batches actions with known inputs and leaves information-dependent steps for a later view. Review may approve correct partial progress; unfinished work stays in Notes. Overall action-attempt, inference, output and wall-clock budgets still bound the run. The canonical profile uses 160 action attempts, 70 inferences and 1,200 seconds; the scenario runner loads that same profile.

The readable action reference is generated from the same field definitions as the response grammar and parser. A decoding grammar constrains output; it is not a substitute for telling the model which actions exist. The canonical Qwen profile enables native reasoning with a 768-token reasoning budget and a 4096-token maximum output.

Replay translates protocol handles, not application data. JavaScript values passed or returned by value retain their arbitrary field names; property descriptors bind fresh handles by unique property key. Missing actual browser identities still stop the remaining trace and return a partial-delivery receipt for model recovery.

Notes and Evidence are always part of the workspace; no context-policy or enable/disable switches remain. Dropping an already absent evidence item succeeds as an idempotent edit and never erases its archived source.

User updates invalidate decisions generated against older instructions, but preserve a pending paired review. The next model inference sees the updated objective and decides whether that proposal remains useful or should be discarded. Acceptance carries the instruction epoch of that inference; a later update stops remaining replay operations while preserving facts about operations already delivered. No automatic semantic reset decides whether an update conflicts with a draft.

Execution journals require the current sequenced, checksummed format. Unsequenced history is reported as damaged and is not migrated or silently trusted.
