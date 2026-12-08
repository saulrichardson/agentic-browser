"""Reproducible, version-checked fixes for our pinned upstream distributions."""
import hashlib
import importlib.metadata
import json
import sysconfig
from pathlib import Path

ROOT = Path(sysconfig.get_paths()['purelib'])
VERSIONS = {'browser-use':'1.0.9','browser-harness':'0.1.13'}
for package, version in VERSIONS.items():
    if importlib.metadata.version(package) != version:
        raise SystemExit(f'{package} must be {version}; review patches before upgrading')

PATCHES = [
    ('browser_harness/helpers.py',
     'def _wrap_js_function(expression):\n    return f"(function(){{{expression}}})()"\n\n\ndef _is_illegal_return_error(exc):\n    return "Illegal return statement" in str(exc)',
     '# JavaScript syntax selection occurs before execution in javascript_expression.'),
    ('browser_harness/helpers.py',
     '    Expressions are evaluated as-is first. If Chrome reports an illegal top-level\n    `return`, the snippet is retried inside a function wrapper, so both\n    `document.title` and `const x = 1; return x` work without mis-wrapping nested\n    functions that contain their own returns.',
     '    Expressions and function bodies compile before execution. Both document.title\n    and const x = 1; return x work, with local declarations and one execution.\n    Runtime errors propagate without retrying the snippet.'),
    ('browser_harness/helpers.py',
     'def _js_evaluate(expression, sid):\n    try:\n        return _runtime_evaluate(expression, session_id=sid, await_promise=True)\n    except RuntimeError as e:\n        if _is_illegal_return_error(e):\n            return _runtime_evaluate(_wrap_js_function(expression), session_id=sid, await_promise=True)\n        raise',
     'def _js_evaluate(expression, sid):\n    from desktop_tools import javascript_expression\n    return _runtime_evaluate(javascript_expression(expression), session_id=sid, await_promise=True)'),
    ('browser_harness/helpers.py',
     '    if key in _KEYS:\n        vk, code, text = _KEYS[key]',
     '''    # Accept the same keyboard chords in structured actions and Python helpers.
    chord_modifiers = {"alt": 1, "ctrl": 2, "control": 2, "meta": 4,
                       "cmd": 4, "command": 4, "shift": 8}
    while len(key) > 1 and "+" in key:
        modifier, _, remainder = key.partition("+")
        if modifier.lower() not in chord_modifiers or not remainder:
            raise ValueError(f"Invalid keyboard shortcut: {key!r}")
        modifiers |= chord_modifiers[modifier.lower()]
        key = remainder
    if key in _KEYS:
        vk, code, text = _KEYS[key]'''),
    ('browser_harness/helpers.py',
     '    base = {"key": key, "code": code, "modifiers": modifiers, "windowsVirtualKeyCode": vk, "nativeVirtualKeyCode": vk}',
     '    # Space is the standard named key; DOM KeyboardEvent.key is a literal space.\n    if key == "Space":\n        key = " "\n        vk, code, text = _KEYS[key]\n    base = {"key": key, "code": code, "modifiers": modifiers, "windowsVirtualKeyCode": vk, "nativeVirtualKeyCode": vk}'),
    ('browser_use/repl/worker.py',
     '\tdef dialog_open(dialog: dict) -> RuntimeError:\n\t\treturn RuntimeError(',
     "\tdef dialog_open(dialog: dict) -> RuntimeError:\n\t\terror_type = RuntimeError\n\t\tif os.environ.get('BU_BRIDGE_CONFIG'):\n\t\t\tfrom desktop_tools import DialogOpened\n\t\t\terror_type = DialogOpened\n\t\treturn error_type("),
    ('browser_use/ax.py',
     '\t\texcept Exception as e:\n\t\t\traise RuntimeError(well_formed(f\'{op} {self._describe(id)} failed: {e}\')) from None',
     '\t\texcept Exception as e:\n\t\t\tif getattr(e, "dialog_opened", False):\n\t\t\t\traise\n\t\t\traise RuntimeError(well_formed(f\'{op} {self._describe(id)} failed: {e}\')) from None'),
    ('browser_use/repl/worker.py',
     'Capture the current tab (JPEG q70, like bu-pi) and show it to the model. Returns the file path.',
     'Capture the current tab as PNG and show it to the model. Returns the file path.'),
    ('browser_use/ax.py',
     "return 'page changed' if after['n'] != before['n'] else 'no change'",
     "return 'top-page DOM changed' if after['n'] != before['n'] else 'top-page DOM unchanged'"),
    ('browser_use/ax.py',
     "files_job = None if probe and probe.get('files') is False else self._pool.submit(self._file_inputs)",
     "files_job = self._pool.submit(self._file_inputs)  # child frames may contain files even if the root does not"),
    ('browser_use/repl/worker.py',
     "\t\tbu = ax.AxHelpers(cdp, on_event=captcha.observe)",
     "\t\tif os.environ.get('BU_BRIDGE_CONFIG'):\n\t\t\tfrom desktop_interface import DesktopInterface\n\t\t\tbu = DesktopInterface(cdp, on_event=captcha.observe)\n\t\telse:\n\t\t\tbu = ax.AxHelpers(cdp, on_event=captcha.observe)"),
    ('browser_use/repl/worker.py',
     "r = cdp('Page.captureScreenshot', format='jpeg', quality=70, captureBeyondViewport=full)\n\t\tpath = shots / f'{len(list(shots.iterdir())):04d}.jpg'",
     "r = cdp('Page.captureScreenshot', format='png', captureBeyondViewport=full)\n\t\tpath = shots / f'{len(list(shots.iterdir())):04d}.png'"),
    ('browser_use/repl/worker.py',
     "\t\twith highlight.hidden() if highlight else contextlib.nullcontext():  # the model never sees a highlight",
     "\t\timage_context = None\n\t\tif os.environ.get('BU_BRIDGE_CONFIG'):\n\t\t\tfrom desktop_interface import capture_context\n\t\t\timage_context = capture_context(raw_cdp, session_id)\n\t\twith highlight.hidden() if highlight else contextlib.nullcontext():  # the model never sees a highlight"),
    ('browser_use/repl/worker.py',
     "\t\t\t_add_image(base64.b64decode(result['data']), f'image/{\"jpeg\" if fmt == \"jpeg\" else fmt}')",
     "\t\t\tadded = _add_image(base64.b64decode(result['data']), f'image/{\"jpeg\" if fmt == \"jpeg\" else fmt}')\n\t\t\tif added and image_context is not None:\n\t\t\t\tfrom desktop_interface import annotate_capture\n\t\t\t\tannotate_capture(base64.b64decode(result['data']), images[-1], image_context, params, helpers.current_tab()['targetId'])"),
    ('browser_use/ax.py',
     "'disabled' if prop(n, 'disabled') and not prop(n, 'focusable') else ''",
     "'disabled' if prop(n, 'disabled') else ''"),
    ('browser_use/ax.py',
     "\t\t\t\tid = n.get('backendDOMNodeId')\n\t\t\t\t# Focusable wrappers",
     "\t\t\t\tif role in ('dialog', 'alertdialog', 'form', 'region', 'group') and name:\n\t\t\t\t\tflush()\n\t\t\t\t\tlines.append(f'--- {role} {quote(name)}' + (' modal' if prop(n, 'modal') else '') + ' ---')\n\t\t\t\tid = n.get('backendDOMNodeId')\n\t\t\t\t# Focusable wrappers"),
    ('browser_use/ax.py',
     "return sum(now() - t < 1500 for t in self.inflight.get(session, {}).values())",
     "return self._pending_count(session) if hasattr(self, '_pending_count') else len(self.inflight.get(session, {}))"),
    ('browser_use/ax.py',
     "f'[ok] {op} {self._describe(id)}{detail} -> {self._change(before, settled.get(\"probe\"))}{self._flush_dialogs()}'",
     "f'[dispatched] {op} {self._describe(id)}{detail} -> {self._change(before, settled.get(\"probe\"))} | pending: {settled[\"pending\"]}; outcome: unverified{self._flush_dialogs()}'"),
    ('browser_use/ax.py',
     'Ids are Chrome backendNodeIds: they work in bu.* and in every CDP DOM command.',
     'Integer IDs are scoped to the observed top tab. Frame refs such as "f1:8" work in bu.*; use bu.resolve(ref) for raw CDP identifiers and session_id.'),
    ('browser_use/ax.py',
     '- If a helper fails once, do it raw. Read data with js(...), but confirm an outcome with bu.state() (visible text only), not innerText.',
     '- On stale, disabled or covered target errors, inspect again before acting. Raw CDP/JS remain available for unsupported operations. Confirm outcomes with observed visible evidence and account for pending requests.'),
    ('browser_use/ax.py',
     '- alert/confirm/prompt/beforeunload dialogs are accepted automatically; their text is printed as [dialog ...].',
     '- Desktop JavaScript dialogs require explicit response: use desktop_tools.expect_dialog around their triggering action and choose accept/dismiss.'),
    ('browser_harness/daemon.py',
     '                    if d.dedicated_target_id and d.cdp:',
     '                    # Our desktop service owns the persistent browser and its tabs.\n                    if d.dedicated_target_id and d.cdp and not os.environ.get("BU_DESKTOP_ROOT"):') ,
    ('browser_use/repl/worker.py',
     "\t\t\tresult = raw_cdp(method, session_id, **params)\n\t\t\tif method == 'Page.navigate'",
     "\t\t\tif method.startswith('Input.') and os.environ.get('BU_BRIDGE_CONFIG'):\n\t\t\t\tfrom desktop_tools import dispatch_input\n\t\t\t\ttarget = raw_cdp('Target.getTargetInfo', session_id)['targetInfo']['targetId'] if session_id else raw_send({'meta':'current_tab'})['targetId']\n\t\t\t\tresult = dispatch_input(method, params, target)\n\t\t\telse:\n\t\t\t\tresult = raw_cdp(method, session_id, **params)\n\t\t\tif method == 'Page.navigate'"),
    ('browser_use/ax.py',
     "\t\t\ta = {'key': 'a', 'code': 'KeyA', 'windowsVirtualKeyCode': 65, 'modifiers': 2}",
     "\t\t\t# Desktop fix: select-all follows the browser OS, not the Python host.\n\t\t\tua = self.cdp('Browser.getVersion').get('userAgent', '')\n\t\t\tmodifier = 4 if 'Mac OS X' in ua or 'Macintosh' in ua else 2\n\t\t\ta = {'key': 'a', 'code': 'KeyA', 'windowsVirtualKeyCode': 65, 'modifiers': modifier}"),
    ('browser_use/ax.py',
     "\t\t\tif enter:\n\t\t\t\tself._key('Enter', 13, '\\r')\n\t\t\t# A password field's value",
     "\t\t\t# A replacement that did not stick must not be labelled [ok] or submitted.\n\t\t\tif actual is not None and actual != text:\n\t\t\t\traise RuntimeError('Replacement did not match the requested text; inspect focus and selection before retrying')\n\t\t\tif enter:\n\t\t\t\tself._key('Enter', 13, '\\r')\n\t\t\t# A password field's value"),
    ('browser_harness/helpers.py',
     '    cdp("Input.dispatchMouseEvent", type="mousePressed", x=x, y=y, button=button, clickCount=clicks)\n    cdp("Input.dispatchMouseEvent", type="mouseReleased", x=x, y=y, button=button, clickCount=clicks)',
     '    # A multi-click is a sequence of complete presses, not one event with an inflated count.\n    if isinstance(clicks, bool) or not isinstance(clicks, int) or clicks < 1:\n        raise ValueError("clicks must be a positive integer")\n    buttons = {"left": 1, "right": 2, "middle": 4}[button]\n    cdp("Input.dispatchMouseEvent", type="mouseMoved", x=x, y=y, buttons=0)\n    for count in range(1, clicks + 1):\n        cdp("Input.dispatchMouseEvent", type="mousePressed", x=x, y=y, button=button, buttons=buttons, clickCount=count)\n        cdp("Input.dispatchMouseEvent", type="mouseReleased", x=x, y=y, button=button, buttons=0, clickCount=count)')
]

manifest=[]
for relative, old, new in PATCHES:
    filename=ROOT/relative
    source=filename.read_text()
    if new in source:
        status='already applied'
    else:
        if source.count(old)!=1:
            raise SystemExit(f'Patch context changed in {relative}; refusing an uncertain edit')
        source=source.replace(old,new,1)
        filename.write_text(source)
        status='applied'
    manifest.append({'file':relative,'status':status,'sha256':hashlib.sha256(source.encode()).hexdigest()})
print(json.dumps({'versions':VERSIONS,'patches':manifest}))
