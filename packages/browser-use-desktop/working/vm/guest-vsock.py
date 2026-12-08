"""Host-initiated control transport only; no listener/forward toward the host."""
import socket
import threading
import hmac
import json
import subprocess
from http.server import BaseHTTPRequestHandler, HTTPServer
from socketserver import ThreadingMixIn

# The operator can diagnose startup even when Chrome/the browser service failed.
# This listener exists only on host-initiated vsock and requires the operator key.
class Diagnostics(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_GET(self):
        with open('/opt/browser/control-token', encoding='utf8') as source:
            expected = 'Bearer ' + source.read().strip()
        if not hmac.compare_digest(self.headers.get('Authorization', ''), expected):
            self.send_error(403)
            return
        if self.path != '/diagnostics':
            self.send_error(404)
            return
        def read(args):
            try:
                return subprocess.run(args, capture_output=True, text=True, timeout=3).stdout[-20000:]
            except Exception as error:
                return str(error)
        body = json.dumps({
            'service': read(['/bin/systemctl', 'show', 'working-browser.service', '-p', 'ActiveState', '-p', 'SubState', '-p', 'ExecMainStatus']),
            'log': read(['/usr/bin/journalctl', '-b', '-u', 'working-browser.service', '-n', '80', '--no-pager']),
        }).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

class DiagnosticsServer(ThreadingMixIn, HTTPServer):
    address_family = socket.AF_VSOCK
    daemon_threads = True

    def server_bind(self):
        self.socket.bind(self.server_address)
        self.server_name = 'working-guest'
        self.server_port = self.server_address[1]



def pump(source, target):
    try:
        while data := source.recv(65536):
            target.sendall(data)
    except OSError:
        pass
    finally:
        try: target.shutdown(socket.SHUT_WR)
        except OSError: pass

def serve(port, tcp):
    server = socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM)
    server.bind((socket.VMADDR_CID_ANY, port))
    server.listen(32)
    while True:
        source, _ = server.accept()
        try: target = socket.create_connection(('127.0.0.1', tcp))
        except OSError:
            source.close()
            continue
        def relay(source=source, target=target):
            thread = threading.Thread(target=pump, args=(source, target), daemon=True)
            thread.start(); pump(target, source); thread.join(); source.close(); target.close()
        threading.Thread(target=relay, daemon=True).start()

if __name__ == '__main__':
    threading.Thread(target=lambda: DiagnosticsServer((socket.VMADDR_CID_ANY, 10702), Diagnostics).serve_forever(), daemon=True).start()
    threading.Thread(target=serve, args=(10700, 9222), daemon=True).start()
    serve(10701, 18799)
