#!/usr/bin/env python3
"""Build the pinned exact-cache engine, download verified weights, and serve."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import tarfile
import urllib.request

ROOT = Path(__file__).resolve().parent.parent
SERVING = ROOT / 'packages/browser-use-desktop/serving'
MANIFEST = json.loads((SERVING / 'runtime-manifest.json').read_text())
MODELS = json.loads((SERVING / 'model-manifest.json').read_text())

def sha(path):
    h = hashlib.sha256()
    with path.open('rb') as f:
        for block in iter(lambda: f.read(8 * 1024 * 1024), b''): h.update(block)
    return h.hexdigest()

def run(args):
    subprocess.run([str(a) for a in args], check=True)

def build(a):
    out = a.directory.resolve(); out.mkdir(parents=True, exist_ok=True)
    archive = out / 'source.tar.gz'
    if not archive.exists():
        part = archive.with_suffix('.partial')
        print('Downloading pinned llama.cpp source', flush=True)
        urllib.request.urlretrieve(MANIFEST['source']['url'], part)
        if sha(part) != MANIFEST['source']['archive_sha256']: raise SystemExit('Source checksum mismatch')
        part.rename(archive)
    if sha(archive) != MANIFEST['source']['archive_sha256']: raise SystemExit('Source checksum mismatch')
    patch = SERVING / 'engine.patch'
    if sha(patch) != MANIFEST['patch_sha256']: raise SystemExit('Engine patch checksum mismatch')
    src = out / ('llama.cpp-' + MANIFEST['source']['commit'])
    stamp = out / 'patched.json'
    identity = {'source': MANIFEST['source']['archive_sha256'], 'patch': sha(patch)}
    if not src.exists():
        with tarfile.open(archive) as f: f.extractall(out, filter='data')
        run(['patch', '-d', src, '-p1', '-i', patch])
        stamp.write_text(json.dumps(identity))
    if not stamp.exists() or json.loads(stamp.read_text()) != identity:
        raise SystemExit('Existing build source does not match this release; choose a new --directory')
    config = ['cmake', '-S', src, '-B', out / 'build', '-DCMAKE_BUILD_TYPE=Release',
              '-DLLAMA_BUILD_TESTS=OFF', '-DLLAMA_BUILD_EXAMPLES=OFF', '-DLLAMA_BUILD_TOOLS=ON', '-DLLAMA_BUILD_SERVER=ON']
    config += ['-DGGML_CUDA=ON'] if a.cuda else ['-DGGML_METAL=ON'] if platform.system() == 'Darwin' else []
    run(config); run(['cmake', '--build', out / 'build', '--target', 'llama-server', '-j', a.jobs])
    print('Built', out / 'build/bin/llama-server')

def download(a):
    if sha(SERVING / 'model-manifest.json') != MANIFEST['model_manifest_sha256']: raise SystemExit('Model manifest checksum mismatch')
    for item in MODELS['files']:
        if not item['rfilename'].startswith('mtp-'):
            run([sys.executable, SERVING / 'parallel_download.py', item['rfilename'], '--directory', a.directory.resolve(), '--workers', a.workers])

def serve(a):
    model = (a.model or ROOT / '.local/models/Qwen4-35B-A3B-Q4_K_M-00001-of-00003.gguf').resolve()
    projector = (a.mmproj or ROOT / '.local/models/mmproj-Qwen4-35B-A3B-Q8_0.gguf').resolve()
    binary = a.binary.resolve()
    for f in [binary, model, projector] + ([a.ple.resolve()] if a.ple else []):
        if not f.is_file(): raise SystemExit('Missing file: ' + str(f))
    slots = a.state.resolve() / 'slots'; slots.mkdir(parents=True, exist_ok=True)
    args = [binary, '-m', model, '--mmproj', projector, '--alias', 'browser-agent',
            '--host', '127.0.0.1', '--port', str(a.port), '--no-webui', '--no-context-shift', '--no-warmup',
            '--parallel', '1', '--ctx-size', str(a.context), '--batch-size', '512', '--ubatch-size', '512',
            '--threads', str(a.threads), '--threads-batch', str(a.threads), '--poll', '0', '--fit', 'off',
            '-ngl', 'all', '--lazy-mode', 'on', '--cache-type-k', 'f16', '--cache-type-v', 'f16',
            '--ctx-checkpoints', '2', '--cache-ram', '0', '--jinja', '--reasoning', 'off',
            '--reasoning-effort', 'off', '--image-min-tokens', '1024', '--image-max-tokens', '2048',
            '--slots', '--slot-save-path', slots]
    if a.ple: args += ['--ple', a.ple.resolve()]
    endpoint = a.state.resolve() / 'endpoint.json'
    endpoint.write_text(json.dumps({'endpoint': f'http://127.0.0.1:{a.port}/v1/chat/completions', 'model': 'browser-agent'}, indent=2) + '\n')
    os.chmod(endpoint, 0o600)
    identity = {'binary': sha(binary), 'model': str(model), 'size': model.stat().st_size, 'mtime': model.stat().st_mtime_ns,
                'projector': str(projector), 'context': a.context}
    os.environ['LLAMA_EXACT_CACHE_IDENTITY'] = hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()
    print('Endpoint configuration:', endpoint, flush=True)
    os.execv(str(binary), [str(x) for x in args])

p = argparse.ArgumentParser(description=__doc__)
sub = p.add_subparsers(dest='command', required=True)
b = sub.add_parser('build'); b.add_argument('--directory', type=Path, default=ROOT / '.local/engine'); b.add_argument('--cuda', action='store_true'); b.add_argument('--jobs', type=int, default=4); b.set_defaults(func=build)
d = sub.add_parser('download'); d.add_argument('--directory', type=Path, default=ROOT / '.local/models'); d.add_argument('--workers', type=int, default=4); d.set_defaults(func=download)
s = sub.add_parser('serve'); s.add_argument('--binary', type=Path, default=ROOT / '.local/engine/build/bin/llama-server'); s.add_argument('--model', type=Path); s.add_argument('--mmproj', type=Path); s.add_argument('--ple', type=Path); s.add_argument('--state', type=Path, default=ROOT / '.local/server'); s.add_argument('--port', type=int, default=18320); s.add_argument('--context', type=int, default=32768); s.add_argument('--threads', type=int, default=8); s.set_defaults(func=serve)
if __name__ == '__main__':
    a = p.parse_args(); a.func(a)
