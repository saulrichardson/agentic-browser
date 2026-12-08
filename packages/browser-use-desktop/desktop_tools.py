"""Optional browser facilities for the Browser Use REPL; no page execution engine."""
import json
import os
import urllib.request
import urllib.error
from pathlib import Path


def javascript_expression(source):
    """Compile an expression or function body, then execute exactly once.

    A failed syntax choice must not become a failed browser operation in the
    replay trace. Runtime exceptions propagate; they never trigger a retry.
    Each invocation has local declarations rather than persistent global lets.
    """
    expression = json.dumps('return (\n' + source + '\n)')
    body = json.dumps(source)
    return (
        '(async () => {const SourceFunction = Object.getPrototypeOf(async function(){}).constructor; '
        'let run; try {run = new SourceFunction(' + expression + ');} '
        'catch (error) {if (!(error instanceof SyntaxError)) throw error; '
        'run = new SourceFunction(' + body + ');} return await run();})()'
    )


class DialogOpened(RuntimeError):
    """The dispatched action opened a dialog; its remaining steps may not have run."""
    dialog_opened = True


def _call(path, body=None):
    c=json.loads(Path(os.environ['BU_BRIDGE_CONFIG']).read_text())
    request=urllib.request.Request(f"http://127.0.0.1:{c['port']}/api{path}",
        data=None if body is None else json.dumps(body).encode(),
        headers={'Authorization':'Bearer '+c['operatorToken'],'Content-Type':'application/json'})
    try:
        with urllib.request.urlopen(request,timeout=25) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        try: detail=json.loads(error.read()).get('error',str(error))
        except (ValueError,AttributeError): detail=str(error)
        raise RuntimeError(detail) from None


def browser_api(namespace, method, args=None):
    """Call a Chrome API with positional args, e.g. browser_api('tabs','query',[{}])."""
    if args is not None and not isinstance(args, (list, tuple)):
        raise ValueError("browser_api args must be a list of positional arguments, e.g. [{}], not a dictionary")
    return _call('/bridge/call',{'namespace':namespace,'method':method,'args':list(args) if args is not None else []})


def active_tab():
    """Read the actual active browser tab, including its CDP target ID."""
    return _call('/browser')


def dispatch_input(method, params, target_id):
    """Browser Use input transport with parent-owned Stop/release bookkeeping."""
    return _call('/input', {'method': method, 'params': {k:v for k,v in params.items() if not k.startswith('_')}, 'targetId': target_id})


def download_files():
    """List files actually saved by this run's browser downloads."""
    return _call('/downloads')


def handle_dialog(accept, text=None):
    """Answer the current JavaScript alert/confirm/prompt through an independent browser connection."""
    return _call('/dialog',{'accept':bool(accept),'promptText':text})


def expect_dialog(action, accept, text=None, timeout=8):
    """Run a browser action and answer its expected JS dialog without blocking on the click's CDP reply."""
    import concurrent.futures
    import time
    executor=concurrent.futures.ThreadPoolExecutor(max_workers=1)
    future=executor.submit(action)
    deadline=time.monotonic()+timeout
    def action_result():
        try:
            future.result(timeout=max(.1,deadline-time.monotonic()))
            return False
        except DialogOpened:
            return True
    try:
        while time.monotonic()<deadline:
            if active_tab().get('dialogs'):
                result=handle_dialog(accept,text)
                interrupted=action_result()
                if interrupted:
                    cleanup=_call('/input/release',{'block':False})
                    if cleanup.get('errors'):
                        raise RuntimeError('Dialog answered, but input cleanup failed: '+str(cleanup['errors']))
                return {**result,'actionInterruptedByDialog':interrupted,'outcome':'unverified; inspect resulting state'}
            if future.done():
                action_result()
            time.sleep(0.1)
        raise TimeoutError('The expected browser dialog did not appear')
    finally:
        executor.shutdown(wait=False,cancel_futures=True)
