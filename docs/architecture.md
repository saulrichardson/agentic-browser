# How Agentic Browser works

The model decides how to complete the task. The harness gives it a consistent way to observe the browser, rehearse actions, review their effects, and execute them live.

## Observe, rehearse, review

The model receives the live screenshot and accessibility tree. It writes ordinary browser actions against that view, using mouse and keyboard input, accessibility controls, or Python browser code. The harness copies the running browser into an isolated VM and performs those actions there first.

The next view shows the clone's result alongside the live browser. The model accepts the proposed actions or discards them. Acceptance replays the reviewed batch once; a new attempt requires a new rehearsal. The harness then returns the live result so the model can continue or recover from an error.

The clone preserves local browser state, including unsaved input. It runs offline, so it cannot reproduce new responses from a remote server. The agent uses the live result to determine whether the task succeeded.

## An editable workspace

The task and instructions remain at the beginning of the model's input. Notes retain useful facts, while current browser views replace old ones. Earlier observations stay in an archive that the model can consult when needed.

This separates information worth remembering from controls that belong to a past page. The serving engine reuses computation for unchanged input and processes the edited portion again.

## Why this design

Websites vary too much for the harness to decide what every page means. The model handles those decisions; the harness enforces the rehearsal-and-review workflow. Both the browser and model can run locally, keeping inference on the user's hardware.

See the [walkthrough](browser-walkthrough.md) for an example and [setup](setup.md) for deployment.
