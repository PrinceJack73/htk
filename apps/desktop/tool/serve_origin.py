#!/usr/bin/env python3
"""Tiny threaded static-file origin for the live smoke and soak scripts.

`python3 -m http.server` uses a listen backlog of 5, which drops connections
when the smoke/soak tests keep several proxied requests in flight. This server
uses a deeper backlog and disables request logging.
"""

import functools
import http.server
import socketserver
import sys


class Origin(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    request_queue_size = 256


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    # Keep-alive upstream connections; the daemon's pool reuses them, so an
    # HTTP/1.0 close-per-request origin makes concurrent local runs flaky.
    protocol_version = "HTTP/1.1"

    def log_message(self, format, *args):  # noqa: A002 - stdlib signature
        pass


def main():
    if len(sys.argv) != 3:
        raise SystemExit(f"usage: {sys.argv[0]} <port> <directory>")
    port = int(sys.argv[1])
    handler = functools.partial(QuietHandler, directory=sys.argv[2])
    with Origin(("127.0.0.1", port), handler) as server:
        server.serve_forever()


if __name__ == "__main__":
    main()
