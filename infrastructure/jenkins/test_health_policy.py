import socket
import struct
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest.mock import patch
from test_review_resources import verify


class HealthPolicyTest(unittest.TestCase):
    def probe(self, statuses, path="/ready"):
        responses = iter(statuses)
        paths = []
        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                paths.append(self.path)
                status, body = next(responses)
                if status == "reset":
                    # What a port-forward does when its upstream pod is not accepting yet.
                    self.connection.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0))
                    self.connection.close()
                    return
                self.send_response(status)
                self.end_headers()
                self.wfile.write(body)
            def log_message(self, *args):
                pass
        with HTTPServer(("127.0.0.1", 0), Handler) as server:
            worker = threading.Thread(target=server.serve_forever, daemon=True)
            worker.start()
            try:
                with patch.object(verify.time, "sleep"):
                    result = verify.application_probe(server.server_port, path, b"ready")
                return result, paths
            finally:
                server.shutdown()
                worker.join()

    def test_transient_service_unavailable(self):
        self.assertEqual(self.probe([(503,b""),(200,b"ready")]), ((True,False),["/ready","/ready"]))

    def test_absent_ready_uses_root(self):
        self.assertEqual(self.probe([(404,b""),(200,b"home")]), ((True,True),["/ready","/"]))

    def test_wrong_version_is_definitive(self):
        self.assertEqual(self.probe([(200,b"old")], "/version"), ((False,False),["/version"]))

    def test_connection_reset_is_transient(self):
        self.assertEqual(self.probe([("reset",b""),("reset",b""),(200,b"ready")]), ((True,False),["/ready"]*3))
