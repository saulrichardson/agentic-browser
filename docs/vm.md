# Browser VM

The native Swift controller uses Apple's Virtualization framework to run an ARM64 Linux browser. Chromium, its adapters, and confined Python workers live in the guest. Live networking uses NAT. A rehearsal copies the running VM's memory and copy-on-write disk, with its network disconnected.

## Setup

Follow the image download and `npm run setup:vm` commands in [the README](../README.md). The installer creates a dedicated Lima provisioning instance, installs the guest, stops it, and copies its disk into the requested installation. No host directories are mounted in the guest. The installation contains a signed `vm-runner`, `live/disk.raw`, EFI state and a private control token. The disk is 16 GiB logical size, with space for guest swap.

Use a new directory for each independent installation. Do not copy a running disk or run two agent processes against the same installation. The browser profile persists in the live disk; clones inherit its state at the time of rehearsal.

## Run and inspect

```sh
npm run agent -- /absolute/path/browser /absolute/path/endpoint.json /absolute/path/task.txt
```

An optional final URL navigates the live browser before the task. Each invocation creates a `clone-agent-*` directory beside `live/`, holding the task archive and action evidence. The browser is headless; screenshots and accessibility trees are the model's view. At task completion or Ctrl-C, the launcher closes its owned runtime and VM.

## Verify a new installation

```sh
npm run test:vm -- /absolute/path/browser
```

This boots the VM, creates a page with unsaved form input and JavaScript state, forks it, and checks that both survive in the clone. It also captures a screenshot and exercises the guest worker. It uses scripted checks and needs no model. Run it on a dedicated installation because it navigates its live page.

## Troubleshooting

- **Snapshot permission denied:** unlock the Mac and its login keychain. Virtualization save/restore requires a usable keychain.
- **Missing guest protocol or viewport:** provision from this release; an older guest may not have the corresponding adapters.
- **Setup failure:** inspect `provision.log`. The installer leaves the task-owned directory and `provision-home.txt` so you can diagnose the failure. A retry should use a new destination.
- **Guest internet failure:** verify the host connection and NAT. An operator-managed HTTP proxy can be configured with `WORKING_BROWSER_PROXY` on the guest service; the clone must remain disconnected.
- **Model unavailable:** wait for the inference server to finish loading and check its `/health` endpoint before starting the agent.

To remove provisioning files after successful installation, read the path in `provision-home.txt` and use it as `LIMA_HOME` with `limactl delete browser`. This targets only the setup instance; the copied live disk is separate. Keep the live installation for future tasks.
