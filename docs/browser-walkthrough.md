# Updating a shipping address

The agent starts with the task and a view of the live browser. It reads the address form and proposes the changes using ordinary browser actions. The harness runs those actions in an isolated copy of the browser.

The model then sees the filled form in the clone alongside the live page. If the address is wrong, it discards the proposal and tries again. If the result matches the task, it accepts the proposal and the harness replays the actions live.

The live site may return a validation error or ask for another step. The agent reads that result and continues through the same rehearsal-and-review process. It checks the live page for confirmation before reporting completion.

Throughout the task, notes retain the address and any unfinished work. The current view changes as the browser changes; older observations remain available in the archive.
