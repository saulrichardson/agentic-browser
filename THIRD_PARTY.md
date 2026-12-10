# Third-party notices

Original project code is MIT licensed; see LICENSE. External dependencies retain their own licenses and notices.

- **Browser Use** and its dependency stack are installed from the versions in `packages/browser-use-desktop/requirements.lock`. `patch_runtime.py` contains the project's adapter changes. Browser Use upstream: https://github.com/browser-use/browser-use (MIT).
- **Playwright** is pinned in `package-lock.json` for the host, and installed separately in the guest. Upstream: https://github.com/microsoft/playwright (Apache-2.0).
- **llama.cpp** source is downloaded at the commit and hash in `runtime-manifest.json`. `engine.patch` adds exact multimodal prefix preparation and checkpoint behavior. Upstream: https://github.com/ggml-org/llama.cpp (MIT). Retain its license when redistributing a built server.
- **Qwen4 weights** derive from [Qwen4-35B-A3B](https://huggingface.co/Qwen/Qwen4-35B-A3B) (Apache-2.0). The compact bundle includes modified mixed-precision weights and a separate embedding file. Its Q8 vision projector and the optional Q4 reference weights come from [ggml-org’s GGUF conversion](https://huggingface.co/ggml-org/Qwen4-35B-A3B-GGUF). The two serving manifests record the download revisions and file hashes.
- **Chromium**, **Ubuntu**, and guest packages are acquired by setup and carry their upstream notices. This repository does not redistribute a preinstalled VM image.
- **Lima** provisions the guest; **Apple Virtualization** runs its snapshots on macOS. The source release does not include Apple's SDKs or Lima binaries.
