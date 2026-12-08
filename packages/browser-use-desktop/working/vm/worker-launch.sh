#!/bin/sh
set -eu
# One OS boundary for the REPL and every child it starts. Its private network
# contains the Browser Use daemon and a relay to the recorded gateway only.
exec systemd-run --quiet --pipe --wait --collect \
  --property=BindsTo=working-browser.service --property=After=working-browser.service \
  --property=User=browser-worker --property=Group=browser-worker \
  --property=PrivateNetwork=yes --property=PrivateTmp=yes \
  --property=PrivateDevices=yes --property=ProtectSystem=strict \
  --property=ProtectHome=yes --property=ProtectProc=invisible \
  --property=ProcSubset=pid --property=ProtectKernelTunables=yes \
  --property=ProtectKernelModules=yes --property=ProtectControlGroups=yes \
  --property=NoNewPrivileges=yes --property=CapabilityBoundingSet= \
  --property=RestrictNamespaces=yes --property=RestrictSUIDSGID=yes \
  '--property=RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6' \
  '--property=TemporaryFileSystem=/run:ro' \
  --property=ReadWritePaths=/var/lib/working-browser/worker \
  --property=WorkingDirectory=/var/lib/working-browser/worker \
  --setenv=HOME=/var/lib/working-browser/worker \
  --setenv=PYTHONPATH=/opt/browser/packages/browser-use-desktop \
  --setenv=BU_DESKTOP_ROOT=/var/lib/working-browser/worker \
  --setenv=BU_DISABLE_UPDATE_CHECK=1 \
  /opt/browser-env/bin/python /opt/browser/packages/browser-use-desktop/working/vm/worker-gateway.py "$@"
