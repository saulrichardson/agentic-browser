# Agentic Browser

**A browser agent that rehearses before it acts.**

Agentic Browser works through the interfaces people already use. Give it a task, and the model reads the browser, chooses actions, and reviews their results on an isolated copy before approving live execution. An editable workspace keeps useful facts and notes without accumulating every old page.

[Watch the demo](https://www.saulrichardson.io/videos/agentic-browser-demo-2x.mp4) · [Project poster](docs/poster/poster.pdf) · [How it works](docs/architecture.md)

## How it works

The model sees a screenshot and an accessibility tree describing the page's controls. It can use the mouse and keyboard, target controls through the tree, or write Python browser code. All three follow the same workflow.

```mermaid
flowchart LR
    A[Observe live browser] --> B[Rehearse in isolated clone]
    B --> C[Review clone and live views]
    C -->|Accept| D[Replay live]
    C -->|Discard| A
    D --> A
```

The harness routes ordinary browser actions to the clone automatically. The model reviews the result alongside the live page and accepts or discards the proposal. After replay, it sees the actual live result and decides what to do next. Rehearsal runs offline; server responses arrive during live execution.

## Keep the context current

The instructions and task stay in place while notes and browser views update. Useful facts carry forward, and old observations remain available in an archive. This keeps stale pages out of the next decision and lets the inference engine reuse work on unchanged input.

## Local deployment

The browser runs in a dedicated Linux VM on Apple Silicon. The model can run on the same Mac through llama.cpp and Metal, with no model API fees. It can also use a compatible server on another machine. The [quickstart](docs/setup.md) installs the browser VM and downloads the compact mixed-precision Qwen build used in the project, including the embedding sidecar and vision projector.

## Documentation

- [Architecture](docs/architecture.md): the workflow and its design principles.
- [Browser walkthrough](docs/browser-walkthrough.md): one task from preparation to completion.
- [Setup](docs/setup.md): installation and execution.
- [Model serving](docs/serving.md) and [browser VM](docs/vm.md): deployment configuration.

Project code is available under the [MIT license](LICENSE). Dependencies and model weights retain their upstream licenses; see [third-party notices](THIRD_PARTY.md).
