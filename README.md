# Rehearsal Browser

**A browser agent that rehearses before it acts.**

Give the agent a task. It sees the live browser, tries its actions on an isolated running copy, reviews the result, and then replays the approved actions in the live browser. A compact, editable workspace carries its notes and useful evidence forward without accumulating every old page view.

[Download source](https://github.com/saulrichardson/rehearsal-browser/archive/refs/heads/main.zip) · [Releases](https://github.com/saulrichardson/rehearsal-browser/releases) · [Watch the demo](https://github.com/saulrichardson/rehearsal-browser/releases/download/v0.1.0/browser-agent-demo.mp4) · [Project poster](docs/poster/poster.pdf) · [How it works](docs/architecture.md)

![Project poster: editable context, clone-first browser actions, and efficient model serving](docs/poster/poster.png)

## What you can do

- Point, click, type, scroll, and drag using screenshots.
- Read and operate the accessibility tree.
- Run Python browser code for richer interactions.
- Combine these methods in the same task. All browser operations use the same rehearsal and review workflow.

```mermaid
flowchart LR
    A[Observe live browser] --> B[Rehearse actions in offline clone]
    B --> C[Model reviews clone + live]
    C -->|Accept| D[Replay once on live]
    C -->|Discard| A
    D --> A
```

The model makes the decisions. The harness routes actions, presents both views, and enforces review before replay. After execution, the model sees the actual live result and decides what to do next.

## Install

The browser runs inside a dedicated Linux VM on an **Apple Silicon Mac**. The inference server can run on that Mac or another machine. This release contains source, setup scripts, tests, and the poster; the VM and model are downloaded separately.

You need macOS with Virtualization save/restore support (macOS 14+), Xcode Command Line Tools, Node.js 24, Python 3.12+, CMake, and Lima. Keep the Mac unlocked while using VM snapshots. Allow at least 25 GiB free for the browser installation; downloading the public Q4 model and building its server needs roughly another 45 GiB. For local Q4 inference, use a machine with sufficient memory (64 GiB recommended), or run the inference server remotely. The poster also describes our separately evaluated compact model for a 32-GiB deployment.

```sh
xcode-select --install
brew install node@24 python@3.12 cmake lima
export PATH="$(brew --prefix node@24)/bin:$(brew --prefix python@3.12)/libexec/bin:$PATH"

git clone https://github.com/saulrichardson/rehearsal-browser.git
cd rehearsal-browser
npm ci
npm run doctor
npm test
```

If you downloaded the ZIP, unpack it and run the last three commands inside its directory. The checks work without a VM or model.

### 1. Prepare the browser

Download the Ubuntu 24.04 ARM64 cloud image and verify its published checksum:

```sh
mkdir -p .local/images
curl -fL https://cloud-images.ubuntu.com/noble/current/noble-server-cloudimg-arm64.img \
  -o .local/images/noble-server-cloudimg-arm64.img
curl -fL https://cloud-images.ubuntu.com/noble/current/SHA256SUMS \
  -o .local/images/SHA256SUMS
(cd .local/images && grep ' \*noble-server-cloudimg-arm64.img$' SHA256SUMS | shasum -a 256 -c -)

npm run setup:vm -- "$PWD/.local/browser" "$PWD/.local/images/noble-server-cloudimg-arm64.img"
```

Setup builds the native VM controller and installs Chromium and the browser adapters into a dedicated guest. It creates its own extension identity; no existing browser profile or private extension files are needed. The destination must be new. Setup progress is written to `.local/browser/provision.log`.

### 2. Start inference

Build the pinned llama.cpp engine with the exact multimodal prefix-reuse patch, then download the public reference model:

```sh
npm run build:server
npm run download:model
npm run serve
```

Leave the server running. It listens on `127.0.0.1:18320` and writes `.local/server/endpoint.json` for the agent. Model downloads verify the pinned SHA-256 hashes and can resume interrupted transfers.

For a Linux NVIDIA server, run `npm run build:server -- --cuda` with a CUDA toolchain installed. Connect from the Mac through an SSH tunnel; see [model serving](docs/serving.md). A generic OpenAI-compatible endpoint is not sufficient: the agent uses the included engine's exact multimodal preparation API.

### 3. Give it a task

In another terminal, from the repository directory:

```sh
npm run agent -- \
  "$PWD/.local/browser" \
  "$PWD/.local/server/endpoint.json" \
  "$PWD/examples/task.txt" \
  https://example.com
```

The example asks the agent to read a page, follow its information link, and explain what example domains are for. Replace `examples/task.txt` with your own UTF-8 task file. The final URL is optional; omitting it uses the browser's current page.

The agent prints its final thread record when finished. Screenshots, notes, action journals, and history are saved under `.local/browser/clone-agent-*`. The launcher stops its VM when the task ends; Ctrl-C also closes its owned runtime. Stop the inference server separately with Ctrl-C.

**This is a CLI-driven browser agent.** The browser viewport runs in the VM and is captured in the task artifacts; there is no separate desktop app window. Model acceptance executes live actions, so describe the intended task and constraints clearly.

## The editable workspace

Each model turn contains:

1. Fixed instructions and the user objective.
2. Editable notes.
3. Selected evidence from the archive.
4. The current proposed action and delivery facts.
5. The current browser view, including paired screenshots and accessibility trees during review.

New views replace old ones. The archive preserves the full record, and the model can bring useful evidence back into its workspace. The inference engine restores an unchanged prefix and recomputes the edited suffix. [Read the walkthrough](docs/browser-walkthrough.md).

## Results

A fresh real-Qwen run across 28 controlled browser scenarios passed **24/28 automated task checks (85.7%)**. Tasks covered forms, travel planning, tabs, frames, drag interactions, editing, uploads, and recovery. The browser ran locally and inference ran on a course GPU. Observed failures included selecting the wrong room and making duplicate submissions; a manual check also found a time-calculation error in an automatically passing task.

The poster presents the broader project, including compact model serving and prefix-reuse experiments. This source release provides the public Q4 download path and also accepts prepared compatible GGUF models through the [serving options](docs/serving.md).

## Project files

| Path | Contents |
| --- | --- |
| `packages/browser-use-desktop/agent/` | Workspace, model decisions, history, and task loop |
| `packages/browser-use-desktop/working/` | Clone review, replay, and delivery journal |
| `packages/browser-use-desktop/working/vm/` | Native VM runner, guest browser, and provisioning |
| `packages/browser-use-desktop/serving/` | Engine patch and pinned model/source manifests |
| `scripts/` | Setup, serving, and verification commands |
| `examples/` | Example task and endpoint configuration |
| `docs/poster/` | Printable PDF, preview, and editable HTML poster |

## Development

```sh
npm test
npm run test:python -- /path/to/browser-environment/bin/python
```

The first command runs source checks and offline runtime tests. The second checks Python adapters against an environment with the dependencies from `requirements.lock`. Live browser work additionally requires the provisioned VM and inference server.

See [architecture](docs/architecture.md), [VM setup](docs/vm.md), and [third-party notices](THIRD_PARTY.md). Project code is available under the [MIT license](LICENSE); downloaded dependencies and model weights retain their upstream licenses.
