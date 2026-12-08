"""Offline input tests using an explicitly supplied, already installed Python environment."""
import subprocess,sys
from pathlib import Path
root=Path(__file__).resolve().parent.parent
python=sys.argv[1] if len(sys.argv)>1 else sys.executable
for name in ['test-desktop-interface.py','test-executor-ops.py','test-keyboard.py']:
 subprocess.run([python,'-B',str(root/'packages/browser-use-desktop'/name)],check=True)
