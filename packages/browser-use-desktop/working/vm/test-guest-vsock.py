import importlib.util
import io
from pathlib import Path
import socket
import threading
import unittest
from unittest.mock import patch
from urllib.request import Request, urlopen
from urllib.error import HTTPError
from types import SimpleNamespace

spec = importlib.util.spec_from_file_location('guest_vsock', Path(__file__).with_name('guest-vsock.py'))
guest = importlib.util.module_from_spec(spec)
with patch.object(socket, 'AF_VSOCK', socket.AF_INET, create=True):
    spec.loader.exec_module(guest)

class LocalServer(guest.DiagnosticsServer):
    address_family = socket.AF_INET

class DiagnosticsTests(unittest.TestCase):
    def request(self, token=None, route='/diagnostics', failure=False):
        with patch('builtins.open', side_effect=lambda *args, **kwargs: io.StringIO('operator-key')), patch.object(guest.subprocess, 'run', side_effect=TimeoutError('journal unavailable') if failure else None, return_value=SimpleNamespace(stdout='browser service unavailable')) as command:
            server = LocalServer(('127.0.0.1', 0), guest.Diagnostics)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                request = Request('http://127.0.0.1:' + str(server.socket.getsockname()[1]) + route, headers={'Authorization': token} if token else {})
                try:
                    with urlopen(request, timeout=2) as response:
                        return response.status, response.read().decode(), command.call_count
                except HTTPError as error:
                    try:
                        return error.code, error.read().decode(), command.call_count
                    finally:
                        error.close()
            finally:
                server.shutdown()
                server.server_close()
                thread.join()

    def test_missing_or_wrong_key_cannot_read_operator_diagnostics(self):
        for token in [None, 'Bearer wrong-key']:
            status, _, calls = self.request(token)
            self.assertEqual(status, 403)
            self.assertEqual(calls, 0)

    def test_diagnostics_work_when_browser_service_is_unavailable(self):
        status, body, calls = self.request('Bearer operator-key')
        self.assertEqual(status, 200)
        self.assertIn('browser service unavailable', body)
        self.assertEqual(calls, 2)

    def test_unknown_route_does_not_run_a_command(self):
        status, _, calls = self.request('Bearer operator-key', '/execute')
        self.assertEqual(status, 404)
        self.assertEqual(calls, 0)

    def test_diagnostic_reader_failure_is_reported_without_requiring_browser(self):
        status, body, _ = self.request('Bearer operator-key', failure=True)
        self.assertEqual(status, 200)
        self.assertIn('journal unavailable', body)

if __name__ == '__main__':
    unittest.main()
