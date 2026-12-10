#!/usr/bin/env python3
"""Bounded range downloader for one pinned file; no duplicate assembled copies."""
import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import hashlib
import json
import os
from pathlib import Path
import shutil
import threading
import time
import urllib.request

ROOT = Path(__file__).resolve().parent


def main():
    p = argparse.ArgumentParser()
    p.add_argument('name')
    p.add_argument('--manifest', type=Path, default=ROOT / 'model-manifest.json')
    p.add_argument('--directory', type=Path, default=ROOT / 'models')
    p.add_argument('--workers', type=int, default=4)
    p.add_argument('--chunk-mib', type=int, default=64)
    p.add_argument('--adopt-sequential-partial', action='store_true')
    a = p.parse_args()
    manifest = json.loads(a.manifest.read_text())
    spec = next(s for s in manifest['files'] if s['rfilename'] == a.name)
    a.directory.mkdir(parents=True, exist_ok=True)
    dest = a.directory / a.name
    part = dest.with_suffix(dest.suffix + '.range-partial')
    state_path = dest.with_suffix(dest.suffix + '.ranges.json')
    chunk_size = a.chunk_mib * 2**20
    count = (spec['size'] + chunk_size - 1) // chunk_size
    def digest(path):
        h = hashlib.sha256()
        with path.open('rb') as f:
            for block in iter(lambda: f.read(8 * 2**20), b''):
                h.update(block)
        return h.hexdigest()
    if dest.exists():
        if dest.stat().st_size != spec['size'] or digest(dest) != spec['lfs']['sha256']:
            raise SystemExit(f'Checksum or size mismatch: {dest}. Move this file aside and retry.')
        print('Already verified', dest.name, flush=True)
        return
    if state_path.exists():
        state = json.loads(state_path.read_text())
        assert state['revision'] == manifest['revision'] and state['chunk_size'] == chunk_size
        assert part.exists()
        completed = set(state['completed'])
    else:
        completed = set()
        sequential = dest.with_suffix(dest.suffix + '.partial')
        if a.adopt_sequential_partial and sequential.exists():
            assert not part.exists()
            have = sequential.stat().st_size
            sequential.rename(part)
            completed = set(range(have // chunk_size))
        else:
            assert not part.exists(), 'Untracked partial file; refusing to overwrite'
        state = {'revision': manifest['revision'], 'name': a.name, 'chunk_size': chunk_size}
    def size(i):
        return min(chunk_size, spec['size'] - i * chunk_size)
    remaining = sum(size(i) for i in range(count) if i not in completed)
    if shutil.disk_usage(dest.parent).free < remaining + 10 * 2**30:
        raise SystemExit('Insufficient free space for this file plus reserve')
    fd = os.open(part, os.O_RDWR | os.O_CREAT, 0o600)
    lock = threading.Lock()
    abort = threading.Event()
    started = time.monotonic()
    initial_done = sum(size(i) for i in completed)
    def persist():
        temp = state_path.with_suffix('.tmp')
        temp.write_text(json.dumps(state | {'completed': sorted(completed)}))
        temp.replace(state_path)
    persist()
    url = f"https://huggingface.co/{manifest['repo']}/resolve/{manifest['revision']}/{a.name}"
    def fetch(i):
        start = i * chunk_size
        end = start + size(i) - 1
        for attempt in range(4):
            if abort.is_set():
                raise RuntimeError('download cancelled after another range failed')
            try:
                req = urllib.request.Request(url, headers={'Range': f'bytes={start}-{end}', 'User-Agent': 'agentic-browser'})
                with urllib.request.urlopen(req, timeout=60) as response:
                    expected = f'bytes {start}-{end}/{spec["size"]}'
                    if response.status != 206 or response.headers.get('Content-Range') != expected:
                        raise RuntimeError('Server did not honor exact byte range')
                    pos = start
                    while block := response.read(min(4 * 2**20, end - pos + 1)):
                        if abort.is_set():
                            raise RuntimeError('download cancelled')
                        if shutil.disk_usage(dest.parent).free < 10 * 2**30 + len(block):
                            abort.set()
                            raise RuntimeError('disk reserve reached')
                        offset = 0
                        while offset < len(block):
                            n = os.pwrite(fd, block[offset:], pos + offset)
                            if n <= 0:
                                raise OSError('short pwrite')
                            offset += n
                        pos += len(block)
                        if pos == end + 1:
                            break
                    if pos != end + 1:
                        raise OSError('short HTTP range')
                with lock:
                    completed.add(i)
                    persist()
                    total = sum(size(j) for j in completed)
                    rate = (total - initial_done) / max(.001, time.monotonic() - started) / 2**20
                    print(f'{a.name}: {total/2**30:.2f}/{spec["size"]/2**30:.2f} GiB, {rate:.1f} MiB/s', flush=True)
                return
            except Exception:
                if attempt == 3 or abort.is_set():
                    abort.set()
                    raise
                time.sleep(2 * (attempt + 1))
    try:
        with ThreadPoolExecutor(max_workers=a.workers) as pool:
            futures = [pool.submit(fetch, i) for i in range(count) if i not in completed]
            for future in as_completed(futures):
                future.result()
        os.fsync(fd)
    finally:
        os.close(fd)
    assert part.stat().st_size == spec['size']
    print('Verifying SHA-256', flush=True)
    assert digest(part) == spec['lfs']['sha256'], 'SHA-256 mismatch; preserving partial'
    if dest.exists():
        assert digest(dest) == spec['lfs']['sha256']
        part.unlink()
    else:
        part.rename(dest)
    state_path.unlink()
    print('Verified', dest.name, flush=True)


if __name__ == '__main__':
    main()
