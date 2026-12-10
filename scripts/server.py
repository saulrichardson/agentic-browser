#!/usr/bin/env python3
"""Build the pinned exact-cache engine, download verified weights, and serve."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import subprocess
import sys
import tarfile
import urllib.request

ROOT = Path(__file__).resolve().parent.parent
SERVING = ROOT / 'packages/browser-use-desktop/serving'
MANIFEST = json.loads((SERVING / 'runtime-manifest.json').read_text())
PROFILES = {
    'compact': 'compact-model-manifest.json',
    'q4-reference': 'model-manifest.json',
}
MODEL_DIRECTORY = ROOT / '.local/models'
REFERENCE_MODEL = 'Qwen4-35B-A3B-Q4_K_M-00001-of-00003.gguf'
REFERENCE_PROJECTOR = 'mmproj-Qwen4-35B-A3B-Q8_0.gguf'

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

def model_profile(name):
    path = SERVING / PROFILES[name]
    checksum_key = 'compact_manifest_sha256' if name == 'compact' else 'model_manifest_sha256'
    if sha(path) != MANIFEST[checksum_key]:
        raise SystemExit(f'Model manifest checksum mismatch: {path.name}')
    return path, json.loads(path.read_text())


def model_directory(a):
    if a.directory is not None:
        return a.directory.resolve()
    return MODEL_DIRECTORY / 'compact' if a.profile == 'compact' else MODEL_DIRECTORY


def download(a):
    manifest_path, manifest = model_profile(a.profile)
    if not manifest['repo'] or not manifest['revision']:
        raise SystemExit(f'The {a.profile} model does not have a pinned public download yet.')
    for item in manifest['files']:
        if not item['rfilename'].startswith('mtp-'):
            run([sys.executable, SERVING / 'parallel_download.py', item['rfilename'],
                 '--manifest', manifest_path, '--directory', model_directory(a),
                 '--workers', a.workers])


def serve(a):
    directory = model_directory(a)
    compact = a.profile == 'compact' and a.model is None
    if compact:
        _, manifest = model_profile(a.profile)
        files = {item['role']: item for item in manifest['files']}
        selected = {}
        for role, override in [('model', None), ('mmproj', a.mmproj), ('ple', a.ple)]:
            item = files[role]
            path = override or directory / item['rfilename']
            if override is None and path.is_file() and path.stat().st_size != item['size']:
                raise SystemExit(f'Unexpected file size: {path}. Verify the compact bundle with npm run download:model.')
            selected[role] = path
        model, projector, ple = selected['model'], selected['mmproj'], selected['ple']
    else:
        model = a.model or directory / REFERENCE_MODEL
        projector = a.mmproj or directory / REFERENCE_PROJECTOR
        if a.model and a.mmproj is None and a.directory is None:
            projector = MODEL_DIRECTORY / REFERENCE_PROJECTOR
        ple = a.ple

    model, projector, binary = model.resolve(), projector.resolve(), a.binary.resolve()
    ple = ple.resolve() if ple else None
    model_files = [model, projector] + ([ple] if ple else [])
    if not binary.is_file():
        raise SystemExit(f'Missing inference server: {binary}. Run npm run build:server.')
    for path in model_files:
        if not path.is_file():
            hint = f' Run npm run download:model -- --profile {a.profile}.' if a.model is None else ''
            raise SystemExit(f'Missing model file: {path}.{hint}')
    threads = a.threads if a.threads is not None else (4 if compact else 8)
    batch = '1024' if compact else '512'
    slots = a.state.resolve() / 'slots'; slots.mkdir(parents=True, exist_ok=True)
    args = [binary, '-m', model, '--mmproj', projector, '--alias', 'browser-agent',
            '--host', '127.0.0.1', '--port', str(a.port), '--no-webui', '--no-context-shift', '--no-warmup',
            '--parallel', '1', '--ctx-size', str(a.context), '--batch-size', batch, '--ubatch-size', batch,
            '--threads', str(threads), '--threads-batch', str(threads), '--poll', '0', '--fit', 'off',
            '-ngl', 'all', '--lazy-mode', 'on', '--cache-type-k', 'f16', '--cache-type-v', 'f16',
            '--ctx-checkpoints', '2', '--cache-ram', '0', '--jinja',
            '--image-min-tokens', '1024', '--image-max-tokens', '2048',
            '--slots', '--slot-save-path', slots]
    if not compact:
        args += ['--reasoning', 'off', '--reasoning-effort', 'off']
    if ple:
        args += ['--ple', ple]
    endpoint = a.state.resolve() / 'endpoint.json'
    endpoint_config = {'endpoint': f'http://127.0.0.1:{a.port}/v1/chat/completions', 'model': 'browser-agent'}
    if compact:
        endpoint_config.update(reasoningEffort='low', reasoningBudget=512, maxOutputTokens=6144)
    endpoint.write_text(json.dumps(endpoint_config, indent=2) + '\n')
    os.chmod(endpoint, 0o600)
    identity = {'binary': sha(binary), 'context': a.context, 'files': [
        {'path': str(path), 'size': path.stat().st_size, 'mtime': path.stat().st_mtime_ns}
        for path in model_files
    ]}
    os.environ['LLAMA_EXACT_CACHE_IDENTITY'] = hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()
    print('Endpoint configuration:', endpoint, flush=True)
    os.execv(str(binary), [str(x) for x in args])

p = argparse.ArgumentParser(description=__doc__)
sub = p.add_subparsers(dest='command', required=True)
b = sub.add_parser('build'); b.add_argument('--directory', type=Path, default=ROOT / '.local/engine'); b.add_argument('--cuda', action='store_true'); b.add_argument('--jobs', type=int, default=4); b.set_defaults(func=build)
d = sub.add_parser('download')
d.add_argument('--profile', choices=PROFILES, default='compact')
d.add_argument('--directory', type=Path)
d.add_argument('--workers', type=int, default=4)
d.set_defaults(func=download)
s = sub.add_parser('serve')
s.add_argument('--profile', choices=PROFILES, default='compact')
s.add_argument('--directory', type=Path)
s.add_argument('--binary', type=Path, default=ROOT / '.local/engine/build/bin/llama-server')
s.add_argument('--model', type=Path)
s.add_argument('--mmproj', type=Path)
s.add_argument('--ple', type=Path)
s.add_argument('--state', type=Path, default=ROOT / '.local/server')
s.add_argument('--port', type=int, default=18320)
s.add_argument('--context', type=int, default=32768)
s.add_argument('--threads', type=int)
s.set_defaults(func=serve)
if __name__ == '__main__':
    a = p.parse_args(); a.func(a)
