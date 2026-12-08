"""Shared desktop adapter for pinned Browser Use. Raw CDP remains available.

Reuse upstream discovery serialization and input mechanics. Add explicit frame
scope, semantic freshness, capture geometry, and truthful observation receipts.
These checks are not a sandbox or an atomic transaction with a remote website.
"""
from __future__ import annotations

import base64
import contextlib
import hashlib
import io
import json
import math
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

from browser_use.ax import AxHelpers, Printed, VISIBLE_JS, POINT_JS, norm, prop, val

INTERFACE_MODE = 'ultrafast'
INTERFACE_REVISION = 3
ADAPTER_SHA256 = hashlib.sha256(Path(__file__).read_bytes()).hexdigest()
LAST_CAPTURE = None

# Preserve upstream visibility/cover checks, but return frame-local geometry.
# Our protocol adapter owns transforms across both same-process and OOPIF frames;
# upstream's same-origin offset addition would otherwise transform twice.
LOCAL_POINT_JS = """function(editableCover) {
    const point = (""" + POINT_JS + """).call(this, editableCover);
    const e = this.nodeType === 1 ? this : this.parentElement;
    const r = e.getBoundingClientRect();
    return {...point, x:r.x+r.width/2, y:r.y+r.height/2};
}"""



class Refused(RuntimeError):
    """A mechanical pre-input check refused the action; no input was sent."""


def identity():
    return {'revision': INTERFACE_REVISION, 'mode': INTERFACE_MODE,
            'adapterSha256': ADAPTER_SHA256}


def fingerprint(node):
    return {'role': val(node.get('role')), 'name': norm(val(node.get('name'))),
            'value': val(node.get('value')),
            **{k: prop(node, k) for k in ('disabled', 'checked', 'selected', 'expanded', 'readonly', 'required')}}


def capture_context(cdp, session_id=None):
    result = cdp('Runtime.evaluate', session_id=session_id,
                 expression='({url:location.href,width:innerWidth,height:innerHeight,dpr:devicePixelRatio,scrollX,scrollY})',
                 returnByValue=True)
    return result['result'].get('value', {})


def annotate_capture(raw, delivered, context, params, target):
    """Describe the actual image after the upstream provider-size normalization."""
    from PIL import Image
    global LAST_CAPTURE
    raw_size = Image.open(io.BytesIO(raw)).size
    size = Image.open(io.BytesIO(base64.b64decode(delivered['data']))).size
    dpr = context.get('dpr', 1)
    clip = params.get('clip')
    # CDP's clip scale multiplies device pixels per CSS pixel.
    ratio = dpr * (clip.get('scale', 1) if clip else 1)
    full = bool(params.get('captureBeyondViewport'))
    origin = [clip['x'], clip['y']] if clip else [0, 0] if full else [context.get('scrollX', 0), context.get('scrollY', 0)]
    meta = {'image_id': hashlib.sha256(raw).hexdigest()[:16], 'capturedAt': datetime.now(timezone.utc).isoformat(),
            'targetId': target, 'viewport': context, 'rawPixels': list(raw_size), 'imagePixels': list(size),
            'captureOrigin': origin, 'fullPage': full,
            'imageToViewport': {'scaleX': raw_size[0] / size[0] / ratio, 'scaleY': raw_size[1] / size[1] / ratio,
                                'offsetX': origin[0] - context.get('scrollX', 0), 'offsetY': origin[1] - context.get('scrollY', 0)}}
    delivered['metadata'] = meta
    LAST_CAPTURE = meta
    print('[image] ' + json.dumps(meta, ensure_ascii=False))
    return meta


class DesktopInterface(AxHelpers):
    def __init__(self, cdp, **kwargs):
        self._scope = threading.local()
        self._refs = {}
        self._frame_names = {}
        self._sessions = {}
        self._parents = {}
        self._scopes = {}
        self._request_frames = {}
        self._capture_lock = threading.Lock()
        self._prepared = None
        self._top = None
        self._coverage = []
        self._extras = []
        self._last_receipt = None
        super().__init__(cdp, **kwargs)
        self._raw = self.cdp
        self.cdp = self._route

    def _route(self, method, session_id=None, **params):
        if session_id is None:
            session_id = getattr(self._scope, 'session', None)
        ref = params.get('backendNodeId')
        if isinstance(ref, str):
            resolved = self.resolve(ref)
            session_id = resolved['session_id']
            params['backendNodeId'] = resolved['backendNodeId']
        frame = self._scope_frame()
        if method.startswith('Input.') and (session_id or frame and frame != self._top):
            # Element geometry is frame-local even when the frame shares the
            # top page's process. Native input belongs to the top viewport.
            if 'x' in params and 'y' in params:
                params['x'], params['y'] = self._to_top_viewport(session_id, params['x'], params['y'], frame)
            if 'touchPoints' in params:
                params['touchPoints'] = [dict(p, **dict(zip(('x','y'), self._to_top_viewport(session_id,p['x'],p['y'],frame)))) for p in params['touchPoints']]
            session_id = None
        return self._raw(method, session_id=session_id, **params)

    def _to_top_viewport(self, session, x, y, frame=None):
        if frame and frame != self._scopes[frame]['targetId']:
            # DOM box quads use the containing target's viewport, including
            # offsets/transforms through nested frames within that process.
            owner = self._raw('DOM.getFrameOwner', session_id=session, frameId=frame)
            q = self._raw('DOM.getBoxModel', session_id=session, backendNodeId=owner['backendNodeId'])['model']['content']
            world = self._raw('Page.createIsolatedWorld', session_id=session, frameId=frame, worldName='desktop-input')['executionContextId']
            size = self._raw('Runtime.evaluate', session_id=session, contextId=world,
                             expression='({width:innerWidth,height:innerHeight})', returnByValue=True)['result']['value']
            u, v = x / size['width'], y / size['height']
            x, y = q[0]+u*(q[2]-q[0])+v*(q[6]-q[0]), q[1]+u*(q[3]-q[1])+v*(q[7]-q[1])
            hit = self._raw('DOM.getNodeForLocation', session_id=session, x=round(x), y=round(y))
            if hit.get('backendNodeId') != owner['backendNodeId'] and hit.get('frameId') != frame:
                raise Refused('Frame target covered in its parent page; nothing dispatched')
        if session is None:
            return x, y
        for _ in range(16):
            target = next((t for t,s in self._sessions.items() if s == session), None)
            if not target:
                raise RuntimeError('Frame session expired; observe again')
            parent = self._scopes[self._parents[target]]
            owner = self._raw('DOM.getFrameOwner', session_id=parent['session_id'], frameId=target)
            q = self._raw('DOM.getBoxModel', session_id=parent['session_id'], backendNodeId=owner['backendNodeId'])['model']['content']
            viewport = capture_context(self._raw, session)
            u, v = x / viewport['width'], y / viewport['height']
            x, y = q[0]+u*(q[2]-q[0])+v*(q[6]-q[0]), q[1]+u*(q[3]-q[1])+v*(q[7]-q[1])
            hit = self._raw('DOM.getNodeForLocation', session_id=parent['session_id'], x=round(x), y=round(y))
            if hit.get('backendNodeId') != owner['backendNodeId'] and hit.get('frameId') not in (target, self._scope_frame()):
                raise RuntimeError('Frame target covered in its parent page; nothing dispatched')
            session = parent['session_id']
            if session is None:
                return x, y
        raise RuntimeError('Frame nesting exceeds 16 process boundaries')

    def _scope_frame(self):
        return getattr(self._scope, 'frame', None)

    @staticmethod
    def _reference_key(ref):
        # Observations serialize top-frame references as digits. Accept their
        # textual form at the boundary, while preserving scoped frame IDs.
        return int(ref) if isinstance(ref, str) and ref.isascii() and ref.isdigit() else ref

    def resolve(self, ref):
        ref = self._reference_key(ref)
        if ref not in self._refs:
            raise Refused(f'Unknown reference {ref!r}; call bu.state() first')
        return {k: self._refs[ref][k] for k in ('backendNodeId','session_id','frameId','targetId','url')}

    def _on_node(self, ref, fn, argument=None):
        # Runtime object handles belong to the session that resolved the node.
        # Preserve that session for callFunctionOn and releaseObject too.
        resolved = self.resolve(ref)
        previous = getattr(self._scope, 'session', None), self._scope_frame()
        self._scope.session, self._scope.frame = resolved['session_id'], resolved['frameId']
        try:
            return super()._on_node(ref, LOCAL_POINT_JS if fn == POINT_JS else fn, argument)
        finally:
            self._scope.session, self._scope.frame = previous

    def _current_target(self):
        return self._ipc({'meta': 'current_tab'})['targetId']

    def _frame_ref(self, scope, backend):
        if scope['frameId'] == self._top:
            return backend
        key = scope['frameId']
        if key not in self._frame_names:
            self._frame_names[key] = 'f' + str(len(self._frame_names) + 1)
        return f'{self._frame_names[key]}:{backend}'

    def _discover_frames(self):
        root = self._raw('Page.getFrameTree')['frameTree']
        scopes = {}
        def walk(tree, session, target):
            f = tree['frame']
            scopes[f['id']] = {'frameId': f['id'], 'loaderId': f.get('loaderId'), 'url': f.get('url', ''),
                               'session_id': session, 'targetId': target}
            for child in tree.get('childFrames', []):
                walk(child, session, target)
        walk(root, None, self._top)
        targets = self._raw('Target.getTargets')['targetInfos']
        remaining = [t for t in targets if t['type'] == 'iframe']
        for _ in range(16):
            changed = False
            for t in remaining[:]:
                if t.get('parentId') not in scopes and t.get('parentFrameId') not in scopes and t['targetId'] not in scopes:
                    continue
                remaining.remove(t)
                self._parents[t['targetId']] = t.get('parentFrameId') or t.get('parentId')
                try:
                    sid = self._sessions.get(t['targetId'])
                    if not sid:
                        sid = self._raw('Target.attachToTarget', targetId=t['targetId'], flatten=True)['sessionId']
                        self._sessions[t['targetId']] = sid
                        self._raw('Network.enable', session_id=sid)
                        self._raw('Page.enable', session_id=sid)
                    walk(self._raw('Page.getFrameTree', session_id=sid)['frameTree'], sid, t['targetId'])
                except Exception as e:
                    scopes[t['targetId']] = {'frameId': t['targetId'], 'url': t.get('url', ''),
                                            'session_id': None, 'targetId': t['targetId'], 'error': str(e)}
                changed = True
            if not changed:
                break
        self._scopes = scopes
        return list(scopes.values())

    def _capture(self):
        with self._capture_lock:
            if self._prepared is not None:
                return self._prepared
            self._top = self._current_target()
            frames, self._coverage, self._extras = [], [], []
            self._visible = []
            refs = {}
            for scope in self._discover_frames():
                record = {k: scope[k] for k in ('frameId', 'url', 'targetId')}
                try:
                    if scope.get('error'):
                        raise RuntimeError(scope['error'])
                    sid = scope['session_id']
                    nodes = self._raw('Accessibility.getFullAXTree', session_id=sid, frameId=scope['frameId'])['nodes']
                    for n in nodes:
                        backend = n.get('backendDOMNodeId')
                        if backend:
                            ref = self._frame_ref(scope, backend)
                            refs[ref] = {**scope, 'backendNodeId': backend}
                            n['backendDOMNodeId'] = ref
                    ctx = self._raw('Page.createIsolatedWorld', session_id=sid, frameId=scope['frameId'], worldName='desktop-observation')['executionContextId']
                    scope['contextId'] = ctx
                    visible = self._raw('Runtime.evaluate', session_id=sid, contextId=ctx, returnByValue=True,
                        expression=f'({VISIBLE_JS})()')['result'].get('value', '')
                    self._visible.append(visible)
                    extra = self._raw('Runtime.evaluate', session_id=sid, contextId=ctx, returnByValue=True,
                        expression='Array.from(document.querySelectorAll("[aria-hidden=true]")).filter(e=>e.checkVisibility({checkOpacity:true,checkVisibilityCSS:true})).map(e=>e.innerText.trim()).filter(Boolean).slice(0,20)')['result'].get('value', [])
                    self._extras.extend({'frame': scope['url'], 'text': t[:700]} for t in extra)
                    frames.append({'url': scope['url'] if scope['frameId'] != self._top else '', 'nodes': nodes})
                    record['status'] = 'observed'
                except Exception as e:
                    record.update(status='unreadable', reason=str(e)[:240])
                self._coverage.append(record)
            self._refs = refs
            self._prepared = frames
            return frames

    def _visible_text(self):
        self._capture()
        return ' '.join(self._visible)

    def _file_inputs(self):
        self._capture()
        files = []
        for scope in self._scopes.values():
            if 'contextId' not in scope:
                continue
            sid = scope['session_id']
            array = self._raw('Runtime.evaluate', session_id=sid, contextId=scope['contextId'],
                expression='Array.from(document.querySelectorAll("input[type=file]"))', returnByValue=False)['result']
            oid = array.get('objectId')
            if not oid:
                continue
            try:
                entries = self._raw('Runtime.getProperties', session_id=sid, objectId=oid, ownProperties=True)['result']
                for item in entries:
                    if not item['name'].isdigit() or not item.get('value', {}).get('objectId'):
                        continue
                    node = self._raw('DOM.describeNode', session_id=sid, objectId=item['value']['objectId'])['node']
                    ref = self._frame_ref(scope, node['backendNodeId'])
                    self._refs.setdefault(ref, {**scope, 'backendNodeId': node['backendNodeId']})
                    files.append({**node,'backendNodeId':ref})
            finally:
                self._raw('Runtime.releaseObject', session_id=sid, objectId=oid)
        return files

    def settle(self, cap_ms=800, quiet_ms=80, since=0):
        # Structured observations already bracket their screenshot with two
        # reads. Bound each read's quiescence wait without changing ordinary
        # Browser Use state/action defaults or another thread's capture.
        capture_cap = getattr(self._scope, 'state_settle_ms', None)
        if capture_cap is not None:
            cap_ms = min(cap_ms, capture_cap)
        return super().settle(cap_ms=cap_ms, quiet_ms=quiet_ms, since=since)

    def state(self, max=5000, *, settle_ms=None):
        if settle_ms is not None and (isinstance(settle_ms, bool) or not isinstance(settle_ms, (int, float))
                                      or not math.isfinite(settle_ms) or settle_ms < 0):
            raise ValueError('settle_ms must be a finite nonnegative number')
        self._prepared = None
        lines, original_log = [], self.log
        previous_cap = getattr(self._scope, 'state_settle_ms', None)
        self._scope.state_settle_ms = settle_ms
        self.log = lines.append
        try:
            super().state(max=max)
        finally:
            self.log = original_log
            self._scope.state_settle_ms = previous_cap
        metadata = {'revision': INTERFACE_REVISION, 'targetId': self._top,
                    'viewport': capture_context(self._raw), 'frames': self._coverage,
                    'coverage': 'accessibility plus visible aria-hidden text; use screenshot for canvas/visual details'}
        result = '[observation] ' + json.dumps(metadata, ensure_ascii=False) + '\n' + '\n'.join(lines)
        if self._extras:
            result += '\n[visible text outside accessibility] ' + json.dumps(self._extras, ensure_ascii=False)
        self.log(result)
        return Printed(result)

    def _guard(self, ref):
        ref = self._reference_key(ref)
        resolved = self.resolve(ref)
        if self._top != self._current_target():
            raise Refused('Observed tab changed; call bu.state() before acting')
        observed = self._refs[ref]
        if observed.get('loaderId'):
            tree = self._raw('Page.getFrameTree', session_id=resolved['session_id'])['frameTree']
            def find_frame(branch):
                if branch['frame']['id'] == resolved['frameId']:
                    return branch['frame']
                for child in branch.get('childFrames', []):
                    found = find_frame(child)
                    if found:
                        return found
                return None
            frame = find_frame(tree)
            if not frame or frame.get('loaderId') != observed['loaderId']:
                raise Refused('Observed target document was replaced; nothing dispatched')
        try:
            result = self._raw('DOM.describeNode', session_id=resolved['session_id'], backendNodeId=resolved['backendNodeId'])
        except Exception as error:
            raise Refused(f'Could not resolve browser reference {ref}: {error}') from error
        if result.get('node', {}).get('backendNodeId') != resolved['backendNodeId']:
            raise Refused(f'Browser reference {ref} is unavailable')
        return resolved

    def _act(self, op, ref, body):
        ref = self._reference_key(ref)
        # Upstream wraps exceptions and marks acted before invoking its body.
        # Refuse here so an undispatched action remains distinguishable.
        resolved = self._guard(ref)
        def guarded():
            self._scope.session = resolved['session_id']
            self._scope.frame = resolved['frameId']
            try:
                return body()
            finally:
                self._scope.session = None
                self._scope.frame = None
        try:
            return super()._act(op, ref, guarded)
        finally:
            self._scope.session = None

    def _observe(self, method, params, session):
        if method == 'Network.requestWillBeSent':
            self._request_frames[(session,params.get('requestId'))] = params.get('frameId')
        elif method in ('Network.loadingFinished','Network.loadingFailed'):
            self._request_frames.pop((session,params.get('requestId')), None)
        elif method == 'Page.frameDetached':
            # A process swap transfers ownership; the old session never gets
            # loadingFinished for that document. Do not leave a phantom request.
            for key, frame in list(self._request_frames.items()):
                if key[0] == session and frame == params.get('frameId'):
                    self.inflight.get(session, {}).pop(key[1], None)
                    self._request_frames.pop(key, None)
        elif method == 'Target.detachedFromTarget':
            for target, sid in list(self._sessions.items()):
                if sid == params.get('sessionId'):
                    self._sessions.pop(target, None)
        if method == 'Page.javascriptDialogOpening':
            self.dialogs.append(f'[dialog opened: {params.get("type")}] {params.get("message", "")} (explicit response required)')
            return
        if method == 'Page.javascriptDialogClosed':
            self.dialogs.append('[dialog closed] ' + ('accepted' if params.get('result') else 'dismissed'))
            return
        return super()._observe(method, params, session)

    def _pending_count(self, session):
        sessions = {session, *self._sessions.values()}
        return sum(len(requests) for sid, requests in self.inflight.items() if sid in sessions)

    def hover(self, ref):
        def body():
            p = self._point(ref)
            self.cdp('Input.dispatchMouseEvent', type='mouseMoved', x=p['x'], y=p['y'], buttons=0)
            return ''
        return self._act('hover', ref, body)

    def press(self, ref, key):
        from browser_harness import helpers
        def body():
            self.cdp('DOM.focus', backendNodeId=ref)
            helpers.press_key(key)
            return ' + ' + key
        return self._act('press', ref, body)

    def upload(self, ref, paths):
        if isinstance(paths, (str, bytes)):
            raise TypeError("upload expects a list of paths, e.g. bu.upload(ref, [path])")
        def body():
            self.cdp('DOM.setFileInputFiles', backendNodeId=ref, files=[str(Path(p).resolve(strict=True)) for p in paths])
            return f' ({len(paths)} files)'
        return self._act('upload', ref, body)

    def drag(self, source, target):
        # Native pointer sequence, not a synthetic DOM drag event. Coordinates are top viewport.
        self._guard(source); self._guard(target)
        if self.resolve(source)['session_id'] != self.resolve(target)['session_id']:
            raise RuntimeError('Cross-process drag: use screenshot coordinates and native pointer input')
        def body():
            dest = self._point(target)
            start = self._point(source)
            self.cdp('Input.dispatchMouseEvent', type='mouseMoved', x=start['x'], y=start['y'], buttons=0)
            self.cdp('Input.dispatchMouseEvent', type='mousePressed', x=start['x'], y=start['y'], button='left', buttons=1, clickCount=1)
            try:
                for i in range(1, 13):
                    self.cdp('Input.dispatchMouseEvent', type='mouseMoved', x=start['x']+(dest['x']-start['x'])*i/12,
                             y=start['y']+(dest['y']-start['y'])*i/12, button='left', buttons=1)
            finally:
                self.cdp('Input.dispatchMouseEvent', type='mouseReleased', x=dest['x'], y=dest['y'], button='left', buttons=0, clickCount=1)
            return f' -> {target}'
        return self._act('drag', source, body)

    def _image_point(self, x, y, capture=None):
        # Geometry is bound to the image shown to the agent. Pixel changes and
        # later captures do not revoke that coordinate system.
        m = capture if capture is not None else LAST_CAPTURE
        if not m:
            raise Refused('No screenshot geometry; observe first')
        t = m['imageToViewport']; px=x*t['scaleX']+t['offsetX']; py=y*t['scaleY']+t['offsetY']
        if not (0 <= px < m['viewport']['width'] and 0 <= py < m['viewport']['height']):
            raise Refused('Image point is outside current viewport; scroll and capture again')
        return px, py

    def move_image(self, x, y, capture=None):
        from browser_harness import helpers
        px, py = self._image_point(x, y, capture)
        helpers.cdp('Input.dispatchMouseEvent', type='mouseMoved', x=px, y=py, buttons=0)
        self.acted = True
        self.log('[dispatched] image pointer move; outcome: unverified; inspect resulting state')

    def click_image(self, x, y, capture=None):
        from browser_harness import helpers
        helpers.click_at_xy(*self._image_point(x, y, capture))
        self.acted = True
        self.log('[dispatched] image click; outcome: unverified; inspect resulting state')

    def drag_image(self, x1, y1, x2, y2, capture=None):
        # Validate both screenshot points before pressing; retain the same
        # protocol route and native-drag handling as reference-based dragging.
        start = self._image_point(x1, y1, capture)
        end = self._image_point(x2, y2, capture)
        x, y = start
        self.cdp('Input.dispatchMouseEvent', type='mouseMoved', x=x, y=y, buttons=0)
        self.cdp('Input.dispatchMouseEvent', type='mousePressed', x=x, y=y, button='left', buttons=1, clickCount=1)
        try:
            for i in range(1, 13):
                x = start[0] + (end[0] - start[0]) * i / 12
                y = start[1] + (end[1] - start[1]) * i / 12
                self.cdp('Input.dispatchMouseEvent', type='mouseMoved', x=x, y=y, button='left', buttons=1)
        finally:
            self.cdp('Input.dispatchMouseEvent', type='mouseReleased', x=x, y=y, button='left', buttons=0, clickCount=1)
        self.acted = True
        self.log('[dispatched] image drag; outcome: unverified; inspect resulting state')

    def wait_for(self, text, timeout=10):
        if not isinstance(timeout,(int,float)) or not 0 < timeout <= 30:
            raise ValueError('timeout must be greater than 0 and at most 30 seconds')
        deadline = time.monotonic()+timeout
        while True:
            self._prepared = None
            self._capture()
            if norm(text).lower() in self._visible_text():
                self.state()
                return {'observed': True, 'text': text, 'verification': 'visible text matched; not a server transaction guarantee'}
            if time.monotonic() >= deadline:
                raise TimeoutError(f'Visible text not observed within {timeout}s: {text!r}')
            time.sleep(0.1)
