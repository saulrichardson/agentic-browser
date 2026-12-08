"""Focused, offline regressions for the desktop observation/action boundary.

Live UI outcomes are recorded separately; these are not an autonomous benchmark.
"""
import asyncio
import base64
import contextlib
import io
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from PIL import Image
from browser_use.ax import AxHelpers
from desktop_interface import DesktopInterface, INTERFACE_MODE, Refused, annotate_capture, fingerprint
from desktop_tools import DialogOpened, expect_dialog, browser_api


def bare():
    a = DesktopInterface.__new__(DesktopInterface)
    a._scope = threading.local()
    a._top = 'top'
    a._current_target = lambda: 'top'
    a._refs = {}
    a.last = {}
    return a


class BoundaryTests(unittest.TestCase):
    def test_pointer_move_uses_displayed_image_geometry_without_clicking(self):
        a = bare(); a.log = lambda _: None
        capture = {'viewport': {'width':300,'height':200}, 'imageToViewport': {'scaleX':2,'scaleY':2,'offsetX':10,'offsetY':5}}
        with patch('browser_harness.helpers.cdp', return_value={}) as send:
            a.move_image(10,20,capture=capture)
            send.assert_called_once_with('Input.dispatchMouseEvent',type='mouseMoved',x=30,y=45,buttons=0)
            with self.assertRaisesRegex(Refused, 'outside'):
                a.move_image(999,20,capture=capture)
            self.assertEqual(send.call_count,1)

    def test_invalid_browser_api_args_never_reach_the_bridge(self):
        with patch('desktop_tools._call', return_value='result') as call:
            for args in [{}, {'url': 'https://example.org'}, '', 0]:
                with self.assertRaisesRegex(ValueError, 'list of positional arguments'):
                    browser_api('tabs', 'create', args)
            call.assert_not_called()
            self.assertEqual(browser_api('tabs', 'query', [{}]), 'result')
            self.assertEqual(call.call_args.args[1]['args'], [{}])
            browser_api('bookmarks', 'getTree')
            self.assertEqual(call.call_args.args[1]['args'], [])

    def test_image_drag_maps_both_endpoints_and_releases_on_failure(self):
        a = bare(); a.acted = False; a.log = lambda _: None; a._raw = lambda *args, **kwargs: {}
        view = {'width': 300, 'height': 200}
        capture = {'image_id': 'image', 'targetId': 'top', 'viewport': view,
                   'imageToViewport': {'scaleX': 2, 'scaleY': 2, 'offsetX': 10, 'offsetY': 5}}
        sent = []
        a.cdp = lambda method, **params: sent.append((method, params)) or {}
        with patch('desktop_interface.LAST_CAPTURE', capture), patch('desktop_interface.capture_context', return_value=view):
            a.drag_image(10, 20, 50, 30, capture=capture)
            self.assertEqual((sent[1][1]['x'], sent[1][1]['y']), (30, 45))
            self.assertEqual((sent[-1][1]['x'], sent[-1][1]['y']), (110, 65))
            self.assertEqual(sent[-1][1]['type'], 'mouseReleased')
            self.assertEqual(sent[-1][1]['buttons'], 0)
            self.assertTrue(a.acted)
            sent.clear()
            with self.assertRaisesRegex(Refused, 'outside'):
                a.drag_image(10, 20, 999, 30, capture=capture)
            self.assertEqual(sent, [])
            # A later screenshot must not invalidate the displayed image's geometry.
            with patch('desktop_interface.LAST_CAPTURE', {'image_id':'new-image'}):
                a.drag_image(10, 20, 50, 30, capture=capture)
            self.assertEqual((sent[-1][1]['x'], sent[-1][1]['y']), (110,65))
            sent.clear()
            def fail_move(method, **params):
                sent.append((method, params))
                if params['type'] == 'mouseMoved' and params['buttons'] == 1:
                    raise RuntimeError('lost move reply')
                return {}
            a.cdp = fail_move
            with self.assertRaisesRegex(RuntimeError, 'lost move reply'):
                a.drag_image(10, 20, 50, 30, capture=capture)
            self.assertEqual(sent[-1][1]['type'], 'mouseReleased')

    def test_same_process_frame_input_maps_geometry_and_refuses_parent_cover(self):
        a = bare(); a._scope.frame = 'child'
        a._scopes = {'child': {'targetId': 'top'}}
        sent = []; covered = False
        def raw(method, **params):
            if method == 'DOM.getFrameOwner': return {'backendNodeId': 7}
            if method == 'DOM.getBoxModel': return {'model': {'content': [30,40,230,40,230,140,30,140]}}
            if method == 'Page.createIsolatedWorld': return {'executionContextId': 9}
            if method == 'Runtime.evaluate': return {'result': {'value': {'width':100,'height':50}}}
            if method == 'DOM.getNodeForLocation': return {'backendNodeId':88,'frameId':'top' if covered else 'child'}
            sent.append((method,params)); return {}
        a._raw = raw
        a._route('Input.dispatchMouseEvent',type='mousePressed',x=20,y=10)
        self.assertEqual(sent[-1][1]['x'],70)
        self.assertEqual(sent[-1][1]['y'],60)
        self.assertIsNone(sent[-1][1]['session_id'])
        covered = True
        with self.assertRaisesRegex(Refused,'covered'):
            a._route('Input.dispatchMouseEvent',type='mousePressed',x=20,y=10)
        self.assertEqual(len(sent),1)

    def test_optional_capture_settle_cap_preserves_ordinary_defaults(self):
        a = bare()
        a.log = lambda value: None
        a._raw = lambda *args, **kwargs: {}
        a._coverage, a._extras = [], []
        def state(instance, max):
            instance.settle(cap_ms=3000, since=17)
        with patch.object(AxHelpers, 'state', state), patch.object(AxHelpers, 'settle', return_value={}) as settle, patch('desktop_interface.capture_context', return_value={}):
            a.state(settle_ms=250)
            settle.assert_called_with(cap_ms=250, quiet_ms=80, since=17)
            a.state()
            settle.assert_called_with(cap_ms=3000, quiet_ms=80, since=17)
            a.settle()
            settle.assert_called_with(cap_ms=800, quiet_ms=80, since=0)
        self.assertIsNone(a._scope.state_settle_ms)

    def test_capture_settle_override_restores_scope_and_log_on_error(self):
        a = bare()
        original_log = a.log = lambda value: None
        a._scope.state_settle_ms = 125
        with patch.object(AxHelpers, 'state', side_effect=RuntimeError('capture failed')):
            with self.assertRaisesRegex(RuntimeError, 'capture failed'):
                a.state(settle_ms=250)
        self.assertEqual(a._scope.state_settle_ms, 125)
        self.assertIs(a.log, original_log)
        for value in [-1, float('nan'), float('inf'), True, '250']:
            with self.assertRaises(ValueError):
                a.state(settle_ms=value)

    def test_document_reload_with_identical_accessibility_cannot_reuse_target(self):
        a = bare()
        node = {'backendDOMNodeId':7,'role':{'value':'button'},'name':{'value':'Save'}}
        a._refs[7] = dict(backendNodeId=7,session_id=None,frameId='top',targetId='top',url='local',loaderId='original',fingerprint=fingerprint(node))
        a._raw = lambda *args, **kwargs: {'frameTree':{'frame':{'id':'top','loaderId':'replacement'}}}
        with self.assertRaisesRegex(Refused,'document was replaced'):
            a._guard(7)

    def test_unresolved_handle_returns_control(self):
        a = bare()
        a._refs[7] = dict(backendNodeId=7, session_id=None, frameId='top', targetId='top', url='local')
        a._raw = lambda *args, **kwargs: {'node': {'backendNodeId': 8}}
        with self.assertRaisesRegex(Refused, 'unavailable'):
            a._guard(7)

    def test_refusal_passes_through_act_unwrapped_and_marks_nothing_acted(self):
        a = bare(); a.acted = False
        a._guard = lambda *args, **kwargs: (_ for _ in ()).throw(Refused('Stale target'))
        with self.assertRaisesRegex(Refused, 'Stale target'):
            a._act('click', 7, lambda: '')
        self.assertFalse(a.acted)

    def test_textual_numeric_ref_uses_the_browser_handle(self):
        a = bare()
        a._refs[7] = dict(backendNodeId=7, session_id=None, frameId='top', targetId='top', url='local')
        def cdp(method, **params):
            self.assertEqual(method, 'DOM.describeNode')
            return {'node': {'backendNodeId': params['backendNodeId']}}
        a._raw = cdp
        self.assertEqual(a._guard('7'), a._guard(7))

    def test_frame_object_handles_keep_their_session_and_restore_scope(self):
        a = bare()
        a._refs['f1:7'] = dict(backendNodeId=7,session_id='child',frameId='child-frame',targetId='child',url='local')
        calls = []
        def raw(method, session_id=None, **params):
            calls.append((method,session_id,params))
            if method=='DOM.resolveNode': return {'object':{'objectId':'object-in-child'}}
            if method=='Runtime.callFunctionOn': return {'result':{'value':'observed value'}}
            return {}
        a._raw = raw
        a.cdp = a._route
        self.assertEqual(a._on_node('f1:7','function(){return this.value}'),'observed value')
        self.assertEqual([s for _,s,_ in calls],['child','child','child'])
        self.assertEqual(calls[0][2]['backendNodeId'],7)
        self.assertIsNone(a._scope.session)

    def test_old_requests_remain_pending_but_process_swap_drops_old_owner(self):
        a = bare()
        a._sessions = {'child':'child-session'}
        a.inflight = {'top-session':{'slow-save':0,'old-document':0},'child-session':{'new-document':0}}
        a._request_frames = {('top-session','slow-save'):'top',('top-session','old-document'):'child'}
        self.assertEqual(a._pending_count('top-session'),3)
        a._observe('Page.frameDetached',{'frameId':'child','reason':'swap'},'top-session')
        self.assertEqual(a._pending_count('top-session'),2)
        self.assertIn('slow-save',a.inflight['top-session'])

    def test_screenshot_geometry_uses_delivered_image_size(self):
        def png(size):
            out=io.BytesIO(); Image.new('RGB',size).save(out,format='PNG'); return out.getvalue()
        raw=png((1788,5904)); delivered={'data':base64.b64encode(png((620,2048))).decode()}
        with contextlib.redirect_stdout(io.StringIO()):
            m=annotate_capture(raw,delivered,{'dpr':2,'scrollX':0,'scrollY':1200}, {'captureBeyondViewport':True},'top')
        self.assertEqual(m['imagePixels'],[620,2048])
        self.assertAlmostEqual(m['imageToViewport']['scaleY'],5904/2048/2)
        self.assertEqual(m['imageToViewport']['offsetY'],-1200)
        self.assertEqual(delivered['metadata'],m)

    def test_dialog_interruption_is_not_replayed_and_other_errors_propagate(self):
        called=threading.Event(); count=[]
        def action():
            count.append(1); called.set(); raise DialogOpened('Expected prompt opened')
        def active():
            self.assertTrue(called.wait(1)); return {'dialogs':[{'type':'prompt'}]}
        with patch('desktop_tools.active_tab',side_effect=active), patch('desktop_tools.handle_dialog',return_value={'handled':True}), patch('desktop_tools._call',return_value={'errors':[]}) as cleanup:
            result=expect_dialog(action,True,'synthetic',timeout=2)
        self.assertTrue(result['actionInterruptedByDialog'])
        self.assertEqual(len(count),1)
        cleanup.assert_called_once_with('/input/release',{'block':False})
        with patch('desktop_tools.active_tab',return_value={'dialogs':[]}):
            with self.assertRaisesRegex(ValueError,'unrelated failure'):
                expect_dialog(lambda:(_ for _ in ()).throw(ValueError('unrelated failure')),True,timeout=2)

    def test_operator_and_chat_use_the_same_executor_with_workspace_isolation(self):
        # Each browser executor keeps its own workspace.
        stdout=sys.stdout
        import worker
        sys.stdout=stdout
        async def check():
            with tempfile.TemporaryDirectory() as temporary:
                app=worker.Application()
                config={'dataRoot':temporary,'cdpUrl':'http://127.0.0.1:1'}
                with patch.object(worker.Browser,'start',new=AsyncMock(return_value={})), patch.object(worker,'Repl') as repl:
                    repl.return_value.call=AsyncMock(return_value={'output':'ok','images':[]})
                    repl.return_value.close=AsyncMock()
                    await app.connect(config)
                    app.select=AsyncMock()
                    for workspace in ['operator','chat']:
                        result=await app.execute({'workspace':str(Path(temporary)/workspace),'code':'print(bu.state())'})
                        self.assertTrue(result['replRestarted'])
                        self.assertEqual(repl.call_args.kwargs['mode'],INTERFACE_MODE)
                        self.assertEqual(repl.call_args.args[1]['BU_BRIDGE_CONFIG'],str(Path(temporary)/'runtime.json'))
                    self.assertEqual(repl.call_count,2)
                    repl.return_value.close.assert_awaited_once()
        asyncio.run(check())


if __name__=='__main__':
    unittest.main()
