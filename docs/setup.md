# Setup

The browser runs inside a dedicated Linux VM on an **Apple Silicon Mac**. The inference server can run on that Mac or another machine. This release contains source, setup scripts, tests, and the poster; the VM and model are downloaded separately.

You need macOS with Virtualization save/restore support (macOS 14+), Xcode Command Line Tools, Node.js 24, Python 3.12+, CMake, and Lima. Keep the Mac unlocked while using VM snapshots. Allow at least 25 GiB free for the browser installation and roughly 45 GiB more for the compact model, inference build, and download reserve. The compact profile is intended for local Apple Silicon inference. You can also run inference remotely.

```sh
xcode-select --install
brew install node@24 python@3.12 cmake lima
export PATH="$(brew --prefix node@24)/bin:$(brew --prefix python@3.12)/libexec/bin:$PATH"

git clone https://github.com/saulrichardson/agentic-browser.git
cd agentic-browser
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

Build the pinned llama.cpp engine with the exact multimodal prefix-reuse patch, then download the compact Qwen model used in this project:

```sh
npm run build:server
npm run download:model
npm run serve
```

Leave the server running. It listens on `127.0.0.1:18320` and writes `.local/server/endpoint.json` for the agent. The downloader verifies the weights, embedding sidecar, and vision projector against pinned SHA-256 hashes and resumes interrupted transfers. The [serving guide](serving.md) covers the public Q4 fallback and existing model files.

For a Linux NVIDIA server, run `npm run build:server -- --cuda` with a CUDA toolchain installed. Connect from the Mac through an SSH tunnel; see [model serving](serving.md). A generic OpenAI-compatible endpoint is not sufficient: the agent uses the included engine's exact multimodal preparation API.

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

