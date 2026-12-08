"""Offline structured executor boundary tests; browser acceptance is separate."""
import asyncio
import contextlib
import io
import json
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

import executor_ops
from desktop_interface import DesktopInterface, Refused, fingerprint


def namespace(states=None, **methods):
    return {'bu': SimpleNamespace(state=Mock(side_effect=states), **methods),
            'screenshot': Mock(), 'list_tabs': Mock(return_value=[{'targetId':'live-tab', 'title':'Page', 'url':'fixture'}]), 'page_info': lambda: {'url': 'fixture', 'title': 'Page', 'w': 800, 'h': 600}}


class ExecutorTests(unittest.TestCase):
    def test_focused_typing_dispatches_text_once_without_resolving_a_reference(self):
        type_text = Mock()
        result = executor_ops.interact({'type_text': type_text}, {'type':'type_text','text':'Renée: 2 kits'})
        self.assertTrue(result['dispatched'])
        type_text.assert_called_once_with('Renée: 2 kits')

    def test_upload_rejects_a_string_before_attempting_browser_input(self):
        a = DesktopInterface.__new__(DesktopInterface)
        with self.assertRaisesRegex(TypeError, "list of paths"):
            a.upload('7', '/tmp/roster.csv')

    def test_guard_refusal_is_reported_as_not_dispatched(self):
        result = executor_ops.interact(namespace(click=Mock(side_effect=Refused('Stale target'))), {'type': 'click', 'ref': '7'})
        self.assertEqual((result['dispatched'], result['refused'], result['error']), (False, 'Stale target', None))

    def test_tab_switched_by_the_user_refuses_the_next_interaction(self):
        a = DesktopInterface.__new__(DesktopInterface)
        a._scope = threading.local()
        a._top = 'top'; a._current_target = lambda: 'other-tab'
        a._refs = {7: dict(backendNodeId=7, session_id=None, frameId='top', targetId='top', url='fixture')}
        result = executor_ops.interact({'bu': a}, {'type': 'click', 'ref': 7})
        self.assertFalse(result['dispatched']); self.assertIn('tab changed', result['refused'])

    def test_error_after_input_started_is_dispatched_with_error(self):
        click = Mock(side_effect=TimeoutError('no reply'))
        result = executor_ops.interact(namespace(click=click), {'type': 'click', 'ref': '7'})
        self.assertEqual((result['dispatched'], result['error']), (True, 'TimeoutError: no reply'))
        click.assert_called_once_with('7')

    def test_observe_captures_one_tree_and_one_screenshot(self):
        ns = namespace(states=['current tree'])
        with patch('desktop_interface.LAST_CAPTURE', {'image_id': 'image-2'}):
            result = executor_ops.observe(ns)
        self.assertEqual((result['tree'], result['imageId']), ('current tree', 'image-2'))
        self.assertEqual(result['meta']['tabs'], [{'id':'live-tab','title':'Page','url':'fixture','active':False}])
        ns['list_tabs'].assert_called_once_with()
        ns['screenshot'].assert_called_once_with()
        ns['bu'].state.assert_called_once_with(max=1_000_000, settle_ms=250)

    def test_tree_is_cut_at_the_limit_with_a_marker(self):
        ns = namespace(states=['x' * 9000] * 2)
        self.assertIn('[tree cut at 6000 characters]', executor_ops.observe(ns, 6000)['tree'])

    def test_unknown_interaction_type_is_refused(self):
        self.assertIn('Unknown interaction', executor_ops.interact(namespace(), {'type': 'teleport'})['refused'])

    def test_structured_interaction_does_not_trigger_implicit_reobservation(self):
        bu = SimpleNamespace(acted=False, _refs={'7': 'original'}, last={'7': 'original'})
        def click(ref):
            bu.acted = True
            return 'dispatched'
        def wait(text, timeout):
            bu._refs = {'7': 'changed'}; bu.last = {'7': 'changed'}
            return 'matched'
        bu.click = click; bu.wait_for = wait
        executor_ops.interact({'bu': bu}, {'type': 'click', 'ref': '7'})
        self.assertFalse(bu.acted)
        executor_ops.interact({'bu': bu}, {'type': 'wait', 'text': 'ready'})
        self.assertEqual(bu._refs, {'7': 'original'})
        self.assertEqual(bu.last, {'7': 'original'})

    def test_timed_wait_is_a_recorded_operation_where_the_service_records_it(self):
        with tempfile.TemporaryDirectory() as folder:
            config = Path(folder) / 'runtime.json'
            config.write_text(json.dumps({'port': 1, 'operatorToken': 'token', 'recordedWait': True}))
            with patch.dict('os.environ', {'BU_BRIDGE_CONFIG': str(config)}), \
                    patch.object(executor_ops.desktop_tools, '_call', return_value={'waitedMilliseconds': 3000}) as call, \
                    patch.object(executor_ops.time, 'sleep') as sleep:
                result = executor_ops.interact({'bu': SimpleNamespace()}, {'type': 'wait', 'seconds': 3})
            call.assert_called_once_with('/wait', {'milliseconds': 3000})
            sleep.assert_not_called()
            self.assertTrue(result['dispatched'])
            # Without a service that records it, a timed wait stays a local sleep.
            config.write_text(json.dumps({'port': 1, 'operatorToken': 'token'}))
            with patch.dict('os.environ', {'BU_BRIDGE_CONFIG': str(config)}), \
                    patch.object(executor_ops.desktop_tools, '_call') as call, \
                    patch.object(executor_ops.time, 'sleep') as sleep:
                executor_ops.interact({'bu': SimpleNamespace()}, {'type': 'wait', 'seconds': 2})
            call.assert_not_called()
            sleep.assert_called_once_with(2.0)

    def test_condition_wait_still_waits_on_the_page_and_is_not_recorded(self):
        bu = SimpleNamespace(wait_for=Mock(return_value='matched'))
        with patch.object(executor_ops.desktop_tools, '_call') as call:
            result = executor_ops.interact({'bu': bu}, {'type': 'wait', 'text': 'Saved', 'seconds': 4})
        bu.wait_for.assert_called_once_with('Saved', timeout=4.0)
        call.assert_not_called()
        self.assertEqual(result['detail'], 'matched')

    def test_mapping_keeps_coordinates_select_and_key_parameters(self):
        bu = SimpleNamespace(type=Mock(), press=Mock(), click_image=Mock(), drag_image=Mock(), drag=Mock(), upload=Mock())
        ns = {'bu': bu, 'scroll': Mock(), 'page_info': lambda: {'w': 800, 'h': 600}, 'press_key': Mock()}
        for interaction in [{'type': 'select', 'ref': 'f1:7', 'value': 'CA'}, {'type': 'press', 'key': 'Enter'},
                            {'type': 'click_xy', 'x': 20, 'y': 30}, {'type': 'drag_xy', 'x1': 20, 'y1': 30, 'x2': 80, 'y2': 90}, {'type': 'scroll', 'dy': 120}]:
            self.assertTrue(executor_ops.interact(ns, interaction, {'imageToViewport':{}})['dispatched'])
        bu.type.assert_called_once_with('f1:7', 'CA')
        bu.click_image.assert_called_once_with(20, 30, capture={'imageToViewport':{}})
        bu.drag_image.assert_called_once_with(20, 30, 80, 90, capture={'imageToViewport':{}})
        ns['scroll'].assert_called_once_with(400, 300, dy=120, dx=0)
        ns['press_key'].assert_called_once_with('Enter')

    def test_inspect_uses_read_only_element_and_bounded_text(self):
        node = {'backendDOMNodeId': 7, 'role': {'value': 'textbox'}, 'name': {'value': 'Name'}, 'value': {'value': 'Saul'}}
        bu = SimpleNamespace(resolve=Mock(return_value={'session_id': 'frame', 'backendNodeId': 7}),
                             _raw=Mock(return_value={'nodes': [node]}), _on_node=Mock(return_value={'x': 1, 'y': 2, 'width': 3, 'height': 4}))
        value = json.loads(executor_ops.inspect({'bu': bu}, {'what': 'element', 'ref': 'f1:7'})['lines'][0])
        self.assertEqual(value['name'], 'Name'); self.assertEqual(value['box']['x'], 1)
        self.assertEqual(len(executor_ops.inspect({'js': lambda _: 'x' * 5000}, {'what': 'text'})['lines'][0]), 4000)

    def test_worker_agent_arguments_are_data_and_result_is_parsed(self):
        stdout = sys.stdout
        import worker
        sys.stdout = stdout
        async def check():
            with tempfile.TemporaryDirectory() as folder:
                app = worker.Application(); app.config = {'dataRoot': folder}; app.select = AsyncMock(); app.browser = Mock()
                repl = Mock(n=1, call=AsyncMock(return_value={'value': '{"dispatched":true}', 'images': []}), close=AsyncMock())
                with patch.object(worker, 'Repl', return_value=repl):
                    args = {'interaction': {'type': 'type', 'ref': '7', 'text': '\"\n__import__(\"os\").system(\"oops\")', 'enter': False}, 'capture': None}
                    result = await app.agent({'fn': 'interact', 'args': args, 'workspace': folder, 'targetId': 'top'})
                    self.assertEqual(result['value'], {'dispatched': True})
                    code = repl.call.call_args.args[1]
                    # Parsing the literal argument must preserve quotes/newlines/booleans/null.
                    import ast
                    self.assertEqual(repl.call.call_args.args[0], 'eval')
                    call = ast.parse(code, mode='eval').body
                    encoded = ast.literal_eval(call.keywords[0].value.args[0])
                    self.assertEqual(json.loads(encoded), args)
                    with self.assertRaises(ValueError):
                        await app.agent({'fn': 'interact; evil()', 'workspace': folder})
                    with self.assertRaises(ValueError):
                        await app.agent({'fn': 'observe', 'workspace': str(Path(folder).parent / 'outside')})
        asyncio.run(check())


if __name__ == '__main__':
    unittest.main()
