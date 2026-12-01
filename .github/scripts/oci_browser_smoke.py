"""Qualify the running image's viewer at root and behind a stripped URL prefix."""
import argparse
from contextlib import closing
from http.client import HTTPConnection
import json
import os
from select import select
import socket
from socketserver import StreamRequestHandler, ThreadingTCPServer
from threading import Thread
from time import monotonic
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright

PREFIX = '/qualification/letopis/'
LOOPBACK = '127.0.0.1'


class MountProxy(ThreadingTCPServer):
    daemon_threads = True

    def __init__(self, upstream):
        super().__init__((LOOPBACK, 0), PrefixHandler)
        self.upstream = upstream


class PrefixHandler(StreamRequestHandler):
    def handle(self):
        self.connection.settimeout(10)
        try:
            self.forward()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, TimeoutError):
            return

    def forward(self):
        # One GET per TCP connection unless it upgrades. Preserve Host, Origin and
        # the WebSocket handshake, then relay both directions without frame parsing.
        line = self.rfile.readline(8193)
        parts = line.strip().split(b' ')
        if len(parts) != 3 or parts[0] != b'GET' or not parts[1].startswith(PREFIX.encode()):
            self.wfile.write(b'HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
            return
        headers = []
        total = 0
        upgraded = False
        while True:
            line = self.rfile.readline(8193)
            total += len(line)
            if not line or len(line) > 8192 or total > 65536:
                return
            if line == b'\r\n':
                break
            name, _, value = line.partition(b':')
            if name.lower() == b'upgrade' and value.strip().lower() == b'websocket':
                upgraded = True
            headers.append((name.lower(), line))
        forwarded = b''.join(line for name, line in headers if upgraded or name != b'connection')
        if not upgraded:
            forwarded += b'Connection: close\r\n'
        target = parts[1][len(PREFIX) - 1:]
        with closing(socket.create_connection((LOOPBACK, self.server.upstream), timeout=10)) as upstream:
            upstream.sendall(b'GET ' + target + b' HTTP/1.1\r\n' + forwarded + b'\r\n')
            if not upgraded:
                while chunk := upstream.recv(65536):
                    self.connection.sendall(chunk)
                return
            end = monotonic() + 60
            peers = {self.connection: upstream, upstream: self.connection}
            while monotonic() < end:
                readable, _, _ = select(list(peers), [], [], max(0, end - monotonic()))
                for source in readable:
                    chunk = source.recv(65536)
                    if not chunk:
                        return
                    peers[source].sendall(chunk)


def candidate_health(port, prefix=''):
    with closing(HTTPConnection(LOOPBACK, port, timeout=8)) as conn:
        conn.request('GET', prefix + '/api/health')
        response = conn.getresponse()
        assert response.status == 200, response.status
        health = json.loads(response.read(8192))
        assert health['ok'] is True and isinstance(health['tick'], int)
        return health


def smoke(browser, port, prefix, version, build, world):
    origin = f'http://{LOOPBACK}:{port}'
    root = origin + prefix + '/'
    with browser.new_context(locale='en-US', viewport={'width': 1100, 'height': 780},
                             service_workers='block') as context:
        page = context.new_page()
        requests, sockets, received, sent, errors = [], [], [], [], []
        context.route('**/*', lambda route: route.continue_() if route.request.url.startswith(root)
                      else route.abort())
        page.on('request', lambda request: requests.append(request.url))
        page.on('pageerror', lambda error: errors.append(str(error)))

        def opened(ws):
            sockets.append(ws.url)
            ws.on('framereceived', lambda frame: received.append(json.loads(frame)))
            ws.on('framesent', lambda frame: sent.append(json.loads(frame)))

        page.on('websocket', opened)
        response = page.goto(root, wait_until='domcontentloaded', timeout=20000)
        assert response and response.ok
        expect(page.locator('#loading')).to_have_count(0, timeout=18000)
        expect(page.locator('#stage canvas')).to_have_count(1)
        expect(page.locator('#build')).to_have_text(f'ver. {version}')
        end = monotonic() + 8
        while monotonic() < end and not any(frame['t'] == 'people' for frame in received):
            page.wait_for_timeout(50)
        snapshot = next((frame for frame in received if frame['t'] == 'snapshot'), None)
        assert snapshot is not None, 'overview snapshot did not arrive'
        viewport = next((frame for frame in sent if frame['t'] == 'viewport'), None)
        assert viewport and isinstance(viewport['revision'], int), 'browser did not subscribe to a viewport'
        detail = next((frame for frame in received if frame['t'] == 'people'
                       and frame['revision'] == viewport['revision']), None)
        assert detail is not None and len(detail['people']) <= 1024, 'matching bounded viewport response did not arrive'
        assert snapshot['peopleDeferred'] is True and snapshot['people'] == []
        assert len(sockets) == 1, sockets
        ws = urlsplit(sockets[0])
        assert ws.scheme == 'ws' and ws.netloc == f'{LOOPBACK}:{port}' and ws.path == prefix + '/ws'
        options = parse_qs(ws.query)
        assert options.get('overview') == ['1'] and options.get('world') == [world] and 'terrain' in options
        assert any(urlsplit(url).path == prefix + '/api/map-frame' for url in requests)
        assert not any(urlsplit(url).path in {prefix + '/api/snapshot', prefix + '/api/world'}
                       for url in requests), requests
        version_response = page.request.get(root + 'version.json', timeout=8000)
        assert version_response.ok
        metadata = version_response.json()
        assert metadata['version'] == version and metadata['build'] == build, metadata
        assert any(urlsplit(url).path == prefix + '/app.js' and
                   parse_qs(urlsplit(url).query).get('v') == [build] for url in requests)
        assert not errors, errors
        assert all(url.startswith(root) for url in requests), 'browser made an off-mount request'
        print(f'PASS candidate viewer at {prefix or "/"} with overview WebSocket and bounded viewport', flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port', type=int, default=2222)
    parser.add_argument('--expect-version', required=True)
    parser.add_argument('--expect-build', required=True)
    args = parser.parse_args()
    world = candidate_health(args.port)['world']
    with MountProxy(args.port) as proxy, sync_playwright() as playwright:
        thread = Thread(target=proxy.serve_forever, daemon=True)
        thread.start()
        try:
            assert candidate_health(proxy.server_address[1], PREFIX.rstrip('/'))['world'] == world
            with playwright.chromium.launch(executable_path=os.environ.get('LETOPIS_CHROMIUM_PATH'), args=[
                    '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
                    '--disable-background-networking', '--disable-dev-shm-usage', '--no-proxy-server']) as browser:
                smoke(browser, args.port, '', args.expect_version, args.expect_build, world)
                smoke(browser, proxy.server_address[1], PREFIX.rstrip('/'), args.expect_version, args.expect_build, world)
        finally:
            proxy.shutdown()
            thread.join()


if __name__ == '__main__':
    main()
