"""Inside the private worker network: expose only the recorded Unix gateway."""
import os
import socket
import subprocess
import sys
import threading


def pump(source, target):
    try:
        while data := source.recv(65536):
            target.sendall(data)
    except OSError:
        pass
    finally:
        try:
            target.shutdown(socket.SHUT_WR)
        except OSError:
            pass


def serve():
    listener = socket.socket()
    listener.bind(('127.0.0.1', 18798))
    listener.listen(64)
    def relay(source):
        target = socket.socket(socket.AF_UNIX)
        try:
            target.connect('/var/lib/working-browser/gateway/worker.sock')
            thread = threading.Thread(target=pump, args=(source, target), daemon=True)
            thread.start()
            pump(target, source)
            thread.join()
        finally:
            source.close()
            target.close()
    while True:
        source, _ = listener.accept()
        threading.Thread(target=relay, args=(source,), daemon=True).start()


threading.Thread(target=serve, daemon=True).start()
raise SystemExit(subprocess.call(['/opt/browser-env/bin/python', *sys.argv[1:]]))
