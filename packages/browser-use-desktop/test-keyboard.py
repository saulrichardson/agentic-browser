"""Check emitted keyboard events from the actual pinned, patched upstream helper."""
import unittest
from unittest.mock import patch
from browser_harness import helpers as upstream_helpers
import ast
import importlib.metadata
import types
from pathlib import Path

patch_module=ast.parse(Path(__file__).with_name('patch_runtime.py').read_text())
constants={node.targets[0].id:ast.literal_eval(node.value) for node in patch_module.body
           if isinstance(node,ast.Assign) and isinstance(node.targets[0],ast.Name)
           and node.targets[0].id in ('VERSIONS','PATCHES')}
for package,version in constants['VERSIONS'].items():
    if importlib.metadata.version(package)!=version:
        raise RuntimeError(f'{package} must be {version}')
source=Path(upstream_helpers.__file__).read_text()
for relative,old,new in constants['PATCHES']:
    if relative!='browser_harness/helpers.py' or new in source:
        continue
    if source.count(old)!=1:
        raise RuntimeError('Pinned helper patch context changed')
    source=source.replace(old,new,1)
helpers=types.ModuleType('browser_harness.helpers')
helpers.__package__='browser_harness'
helpers.__file__=upstream_helpers.__file__
exec(compile(source,helpers.__file__,'exec'),helpers.__dict__)


class KeyboardTests(unittest.TestCase):
    def events(self, key, modifiers=0):
        sent = []
        with patch.object(helpers, 'cdp', side_effect=lambda method, **params: sent.append((method, params))):
            helpers.press_key(key, modifiers)
        self.assertTrue(all(method == 'Input.dispatchKeyEvent' for method, _ in sent))
        return [params for _, params in sent]

    def test_chords_preserve_physical_key_and_modifiers_without_character_input(self):
        for chord, key, code, vk, modifiers in [
            ('Control+a', 'a', 'KeyA', 65, 2),
            ('Ctrl+Shift+z', 'z', 'KeyZ', 90, 10),
            ('Meta+C', 'C', 'KeyC', 67, 4),
            ('Command+c', 'c', 'KeyC', 67, 4),
            ('Alt+ArrowLeft', 'ArrowLeft', 'ArrowLeft', 37, 1),
            ('cOnTrOl++', '+', 'Equal', 187, 2),
        ]:
            with self.subTest(chord=chord):
                events = self.events(chord)
                self.assertEqual([e['type'] for e in events], ['keyDown', 'keyUp'])
                for event in events:
                    self.assertEqual((event['key'], event['code'], event['windowsVirtualKeyCode'], event['modifiers']),
                                     (key, code, vk, modifiers))

    def test_bitfield_api_is_preserved_and_combines_with_chords(self):
        self.assertEqual(self.events('a', 2), self.events('Control+a'))
        self.assertEqual(self.events('Control+a', 8), self.events('Control+Shift+a'))

    def test_plain_printable_and_named_keys_remain_supported(self):
        for key in ['a', '+', 'é']:
            events = self.events(key)
            self.assertEqual([e['type'] for e in events], ['keyDown', 'char', 'keyUp'])
            self.assertEqual(events[1]['text'], key)
        self.assertEqual(self.events('Delete')[0]['windowsVirtualKeyCode'], 46)

    def test_named_space_matches_literal_space_including_chords(self):
        self.assertEqual(self.events('Space'), self.events(' '))
        self.assertEqual(self.events('Control+Space'), self.events('Control+ '))
        events = self.events('Space')
        self.assertEqual((events[0]['key'], events[0]['code'], events[0]['windowsVirtualKeyCode']),
                         (' ', 'Space', 32))
        self.assertEqual(events[1]['text'], ' ')

    def test_invalid_chords_dispatch_nothing(self):
        for key in ['Control+', 'Hyper+a', 'Control+Unknown+a']:
            with self.subTest(key=key), patch.object(helpers, 'cdp') as cdp:
                with self.assertRaisesRegex(ValueError, 'Invalid keyboard shortcut'):
                    helpers.press_key(key)
                cdp.assert_not_called()


if __name__ == '__main__':
    unittest.main()
