# A clone-first browser turn

Suppose the task is to update a shipping address. The workspace shows the user's objective, editable Notes, selected Evidence, Active work and the current live screenshot and accessibility tree.

The model returns `{"decision":"propose","intent":"Update the shipping address","actions":[...]}` with ordinary actions addressed to that live view. It does not select a clone or live execution mode. The harness forks the live VM and executes the actions in the disconnected clone, recording the browser operations.

The next workspace shows the resulting clone screenshot and accessibility tree alongside a fresh live screenshot and accessibility tree. Active work includes the proposed intent and readable results. The model can update Notes or retrieve historical Evidence with `{"decision":"edit",...}` while that review remains pending.

If the address is wrong, the model returns `{"decision":"discard"}`. The harness closes the clone and shows live state. The model may then propose corrected actions from that live view. It cannot add a new proposal to an unresolved review.

If the model approves, it returns `{"decision":"accept"}`. The harness binds that decision to the presented review and consumes it once before replaying the recorded operations. Protocol handles are translated where actual browser identities support it; coordinates retain their reviewed values. An unresolved handle stops the remaining replay rather than selecting a similar-looking element.

After replay, the workspace shows actual live evidence and a delivery receipt. If Save returns a validation error, the model can propose a correction in a new clone. If a connection drops after Save was sent, the receipt distinguishes that uncertain operation from operations acknowledged or never issued. The model decides how to inspect and recover; the harness never blindly resends the batch.

Old views leave the current workspace but remain in the archive. Notes can preserve source facts, unfinished constraints and useful reasoning. Exact inference reuse restores only an unchanged prompt prefix; edited regions and everything after them are recomputed.

Once live evidence supports completion, the model returns `{"decision":"finish","answer":"..."}`. That final claim is still subject to independent evaluation. See [architecture](architecture.md) for the contract for the execution contract.
