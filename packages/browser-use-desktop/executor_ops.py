"""Fixed structured calls onto the existing Browser Use desktop adapter.

These operations are mechanics, not semantic verification. A dispatched result
may still have failed or reached a website whose outcome is unknown.
"""
import json
import os
import time
from pathlib import Path

import desktop_interface
import desktop_tools
from desktop_interface import Refused, fingerprint
from desktop_tools import handle_dialog


def _observation(ns):
    tree = str(ns['bu'].state(max=1_000_000, settle_ms=250))
    first = tree.split('\n', 1)[0]
    meta = json.loads(first[len('[observation] '):]) if first.startswith('[observation] ') else {}
    return tree, meta


def _timed_wait(seconds):
    """A timed wait is a reviewed operation, not an unrecorded sleep. Where the
    browser service records it (the working VM), live replay waits as long."""
    config = os.environ.get('BU_BRIDGE_CONFIG')
    if config and json.loads(Path(config).read_text()).get('recordedWait'):
        return desktop_tools._call('/wait', {'milliseconds': round(seconds * 1000)})
    time.sleep(seconds)


def observe(ns, tree_limit=6000):
    if not isinstance(tree_limit, int) or tree_limit <= 0:
        raise ValueError('tree_limit must be a positive integer')
    tree, meta = _observation(ns)
    ns['screenshot']()
    capture = desktop_interface.LAST_CAPTURE
    info = ns['page_info']()
    meta['tabs'] = [{'id': t['targetId'], 'title': t.get('title', ''),
                     'url': t.get('url', ''), 'active': t['targetId'] == meta.get('targetId')}
                    for t in ns['list_tabs']()]
    if len(tree) > tree_limit:
        tree = tree[:tree_limit] + f'\n[tree cut at {tree_limit} characters]'
    return {'tree': tree, 'meta': meta,
            'url': info.get('url', meta.get('viewport', {}).get('url', '')),
            'title': info.get('title', ''), 'targetId': meta.get('targetId'),
            'imageId': capture.get('image_id') if capture else None, 'capture': capture}


def interact(ns, interaction, capture=None):
    """Run at most one interaction, never retry, and distinguish pre-input refusal."""
    kind = interaction.get('type')
    bu = ns.get('bu')
    observed_refs = getattr(bu, '_refs', None)
    observed_last = getattr(bu, 'last', None)
    try:
        if kind in ('click', 'hover'):
            result = getattr(bu, kind)(interaction['ref'])
        elif kind == 'type':
            result = bu.type(interaction['ref'], interaction['text'], interaction.get('enter', False))
        elif kind == 'select':
            result = bu.type(interaction['ref'], interaction['value'])
        elif kind == 'type_text':
            result = ns['type_text'](interaction['text'])
        elif kind == 'press':
            result = bu.press(interaction['ref'], interaction['key']) if 'ref' in interaction else ns['press_key'](interaction['key'])
        elif kind == 'drag':
            result = bu.drag(interaction['from'], interaction['to'])
        elif kind == 'upload':
            result = bu.upload(interaction['ref'], interaction['paths'])
        elif kind == 'click_xy':
            result = bu.click_image(interaction['x'], interaction['y'], capture=capture)
        elif kind == 'move_xy':
            result = bu.move_image(interaction['x'], interaction['y'], capture=capture)
        elif kind == 'drag_xy':
            result = bu.drag_image(interaction['x1'], interaction['y1'], interaction['x2'], interaction['y2'], capture=capture)
        elif kind == 'scroll':
            info = ns['page_info']()
            result = ns['scroll'](interaction.get('x', info.get('w', 0) / 2),
                                  interaction.get('y', info.get('h', 0) / 2),
                                  dy=interaction['dy'], dx=interaction.get('dx', 0))
        elif kind == 'navigate':
            result = ns['goto_url'](interaction['url'])
        elif kind == 'tab':
            action = interaction['action']
            if action == 'new':
                result = ns['new_tab'](interaction.get('url', 'about:blank'))
            elif action in ('switch', 'close'):
                if not interaction.get('id'):
                    raise Refused(f'tab {action} needs an id')
                result = ns['switch_tab' if action == 'switch' else 'close_tab'](interaction['id'])
            else:
                raise Refused(f'Unknown tab action: {action}')
        elif kind == 'dialog':
            result = handle_dialog(interaction['accept'], interaction.get('text'))
        elif kind == 'wait':
            seconds = min(float(interaction.get('seconds', 10 if 'text' in interaction else 1)), 10)
            if seconds <= 0:
                raise Refused('wait seconds must be positive')
            # A wait for a page condition observes what the page does next; a
            # working copy without a backend may never show it, so a condition
            # wait is a segment boundary rather than a replayed operation.
            result = bu.wait_for(interaction['text'], timeout=seconds) if 'text' in interaction else _timed_wait(seconds)
        elif kind == 'script':
            result = ns['js'](interaction['code'])
        else:
            raise Refused(f'Unknown interaction type: {kind}')
        detail = str(result) if result is not None else f'[dispatched] {kind}; outcome: unverified'
        return {'dispatched': True, 'refused': None, 'error': None, 'detail': detail}
    except Refused as error:
        return {'dispatched': False, 'refused': str(error), 'error': None, 'detail': str(error)}
    except Exception as error:
        # A failed reply does not prove that no input reached the browser.
        detail = f'{type(error).__name__}: {error}'
        return {'dispatched': True, 'refused': None, 'error': detail, 'detail': detail}
    finally:
        if bu is not None:
            # The upstream REPL automatically calls state() after acted cells.
            # Structured changesets own their observation boundary; an implicit
            # capture would replace every target fingerprint between actions.
            bu.acted = False
            if kind == 'wait' and observed_refs is not None:
                # wait_for captures internally; it must not rebind the proposal.
                bu._refs = observed_refs
                bu.last = observed_last


def inspect(ns, request):
    what = request.get('what')
    if what == 'tabs':
        return {'lines': [json.dumps(ns['list_tabs'](), ensure_ascii=False)]}
    if what == 'text':
        return {'lines': [str(ns['js']('document.body?.innerText ?? ""'))[:4000]]}
    if what == 'element':
        bu = ns['bu']
        ref = request['ref']
        resolved = bu.resolve(ref)
        nodes = bu._raw('Accessibility.getPartialAXTree', session_id=resolved['session_id'],
                        backendNodeId=resolved['backendNodeId'])['nodes']
        node = next((n for n in nodes if n.get('backendDOMNodeId') == resolved['backendNodeId']), None)
        if node is None:
            raise Refused('Target detached or unavailable; observe again')
        box = bu._on_node(ref, 'function(){const r=this.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height}}')
        return {'lines': [json.dumps({'ref': ref, **fingerprint(node), 'box': box}, ensure_ascii=False)]}
    raise ValueError(f'Unknown inspection: {what}')
