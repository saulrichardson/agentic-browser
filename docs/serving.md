# Model serving

The browser agent uses the included llama.cpp patch for exact text-and-image prefix preparation. Build from the pinned source with `npm run build:server`. On Linux with an NVIDIA CUDA toolkit, add `-- --cuda`. CMake, a C++ compiler, and Python 3.12+ are required. The browser VM still runs on the Mac.

`npm run download:model` obtains the pinned public Qwen4-35B-A3B Q4_K_M shards and Q8 vision projector from Hugging Face. Downloads total about 31.2 GiB and verify SHA-256. A 10-GiB disk reserve is enforced during download. These are the public reference weights; the project poster's compact mixed-precision artifact is not bundled in this release.

## Local server

```sh
npm run serve
```

This starts one slot with a 32K context, two exact checkpoints, F16 cache state, and a 1024–2048-token image budget. It binds loopback and writes `.local/server/endpoint.json`. The server stays in the foreground; Ctrl-C stops it.

To use an existing compatible model:

```sh
npm run serve -- \
  --model /absolute/path/model.gguf \
  --mmproj /absolute/path/mmproj.gguf \
  --ple /absolute/path/ple.gguf
```

Omit `--ple` for models whose embeddings are already in their model shards. Use the matching tokenizer, projector and any required sidecars. The `--binary`, `--port`, `--context`, `--threads`, and `--state` options customize deployment. Run `python3 scripts/server.py serve --help` for defaults.

## Remote server

Build and start the same engine on your GPU machine. It remains bound to loopback. From the Mac:

```sh
ssh -N -L 18320:127.0.0.1:18320 YOUR_GPU_HOST
```

Copy `examples/endpoint.json` to `.local/endpoint.json` on the Mac and pass that file to `npm run agent`. The example uses the `browser-agent` model alias set by the server launcher. If your separately managed endpoint requires authentication, add `"apiKeyFile": "/absolute/path/to/key-file"`; keep the key and endpoint file outside Git.

## How reuse works

`GET /v1/cache/capabilities` reports model context and exact multimodal support. The client prepares each complete request through `POST /v1/chat/completions/prepare`, which determines legal token/media boundaries and binds their identities. The generation request carries those preparation digests.

The stable instructions/objective prefix is retained before editable notes. The latest view follows notes, evidence and active work. Changed content is recomputed; compatible unchanged state can be reused. A server restart invalidates previous preparation identities. These inference checkpoints are independent of browser VM snapshots.
