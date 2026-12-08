#!/bin/sh
set -eu
# Run only inside the dedicated provisioning guest, after copying /opt/browser.
/opt/browser-env/bin/python /opt/browser/packages/browser-use-desktop/patch_runtime.py
# Use the whole virtual disk. The image starts small and an operator may enlarge
# it (a second browser build does not fit in 8 GiB). Growing is idempotent:
# growpart reports NOCHANGE when the root partition already fills the disk.
root_part=$(lsblk -nro NAME,MOUNTPOINT | awk '$2=="/"{print $1; exit}')
if [ -n "$root_part" ] && [ -r "/sys/class/block/$root_part/partition" ] && command -v growpart >/dev/null 2>&1; then
  root_disk=$(lsblk -nro PKNAME "/dev/$root_part" | head -n 1)
  root_number=$(cat "/sys/class/block/$root_part/partition")
  if growpart --dry-run "/dev/$root_disk" "$root_number" >/dev/null 2>&1; then
    { growpart "/dev/$root_disk" "$root_number" && resize2fs "/dev/$root_part"; } >/dev/null 2>&1 || echo 'root filesystem could not be grown to fill the disk' >&2
  fi
fi
# Spill guest memory to the guest's own disk instead of killing the browser
# when a page outgrows RAM; zswap compresses pages before they reach the disk.
# The disk is cloned copy-on-write per working copy, so swap does not enlarge
# forks, and the host footprint of the VM stays bounded by its configured RAM.
swap_mib=${WORKING_GUEST_SWAP_MIB:-4096}
if [ "$swap_mib" -gt 0 ] && [ ! -f /swapfile ]; then
  free_mib=$(df -Pm / | awk 'NR==2{print $4}')
  if [ "$free_mib" -ge $((swap_mib + 2048)) ]; then
    { fallocate -l "${swap_mib}M" /swapfile && chmod 600 /swapfile && mkswap /swapfile >/dev/null; } || { rm -f /swapfile; echo 'guest swap could not be created' >&2; }
  else
    echo "guest swap not created: ${free_mib} MiB free, need $((swap_mib + 2048)) MiB" >&2
  fi
fi
if [ -f /swapfile ]; then
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
  swapon --show=NAME --noheadings | grep -qx /swapfile || swapon /swapfile || echo 'guest swap could not be enabled' >&2
fi
printf '%s\n' 'w /sys/module/zswap/parameters/enabled - - - - Y' 'w /sys/module/zswap/parameters/compressor - - - - zstd' 'w /sys/module/zswap/parameters/max_pool_percent - - - - 25' > /etc/tmpfiles.d/working-zswap.conf
systemd-tmpfiles --create /etc/tmpfiles.d/working-zswap.conf 2>/dev/null || true
printf '%s\n' 'vm.swappiness=60' > /etc/sysctl.d/90-working-swap.conf
sysctl -q -p /etc/sysctl.d/90-working-swap.conf 2>/dev/null || true
for name in browser-worker browser-runtime; do
  id "$name" >/dev/null 2>&1 || useradd --system --user-group --no-create-home --shell /usr/sbin/nologin "$name"
done
chrome=$(/opt/browser-env/bin/python -c 'from playwright.sync_api import sync_playwright; p=sync_playwright().start(); print(p.chromium.executable_path)')
# The browser cannot run as root or read the operator's credentials. Install
# its immutable binaries outside root's private Playwright cache.
if ! cmp -s "$chrome" /opt/browser-chromium/chrome; then
  mkdir -p /opt/browser-chromium
  cp -a "$(dirname "$chrome")/." /opt/browser-chromium/
fi
printf '%s\n' /opt/browser-chromium/chrome > /opt/browser/chromium-path
mkdir -p /var/lib/working-browser/browser /var/lib/working-browser/worker /var/lib/working-browser/downloads
chown browser-runtime:browser-runtime /var/lib/working-browser/browser /var/lib/working-browser/downloads
chown browser-worker:browser-worker /var/lib/working-browser/worker
chmod 700 /var/lib/working-browser/browser /var/lib/working-browser/worker
chmod 600 /opt/browser/control-token
ln -sf /opt/browser-env/lib/python3.12/site-packages/playwright/driver/node /opt/browser/node
cat > /etc/systemd/system/working-browser.service <<'UNIT'
[Unit]
Description=Snapshot working browser
After=network.target
[Service]
ExecStart=/opt/browser/node /opt/browser/packages/browser-use-desktop/working/vm/guest.mjs
Environment=PATH=/opt/browser-env/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
WorkingDirectory=/opt/browser
Restart=on-failure
RestartSec=3
# A page that exhausts memory loses its renderer (a crashed tab), not the live
# browser: systemd's default stops the whole unit after any OOM kill, and the
# service and browser process inherit a low OOM score while renderers raise theirs.
OOMPolicy=continue
OOMScoreAdjust=-500
[Install]
WantedBy=multi-user.target
UNIT
cat > /etc/systemd/system/working-vsock.service <<'UNIT'
[Unit]
Description=Host initiated browser control over vsock
After=working-browser.service
[Service]
ExecStart=/usr/bin/python3 /opt/browser/packages/browser-use-desktop/working/vm/guest-vsock.py
Restart=on-failure
RestartSec=3
[Install]
WantedBy=multi-user.target
UNIT
cat > /etc/netplan/50-cloud-init.yaml <<'NET'
network:
  version: 2
  ethernets:
    browser:
      match:
        name: "e*"
      dhcp4: true
      dhcp-identifier: mac
      nameservers:
        addresses: [1.1.1.1]
NET
chmod 600 /etc/netplan/50-cloud-init.yaml
touch /etc/cloud/cloud-init.disabled
systemctl disable docker.service docker.socket containerd.service lima-guestagent.service 2>/dev/null || true
systemctl enable working-browser.service working-vsock.service
# Preserve boot evidence before the browser or vsock service is available.
# The task-owned runner exposes a virtio console at hvc0.
if command -v update-grub >/dev/null 2>&1; then
  mkdir -p /etc/default/grub.d
  cat > /etc/default/grub.d/99-working-browser-console.cfg <<'GRUB'
GRUB_CMDLINE_LINUX="$GRUB_CMDLINE_LINUX console=hvc0"
GRUB
  update-grub
fi
sync
