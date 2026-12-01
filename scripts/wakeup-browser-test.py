"""Replay 2.9 startup via the actual browser bundle and synthetic HTTP/WS."""
from http.server import ThreadingHTTPServer
import json
import os
from pathlib import Path
import runpy
from threading import Event, Thread
import time
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright

fixture = runpy.run_path(str(Path(__file__).with_name('recap-browser-test.py')))
EARTH, MARS = fixture['EARTH'], fixture['MARS']
event, make_frame = fixture['event'], fixture['frame']
RELEASE = Event()
CALLS = []


def frame(planet, case):
    result = make_frame(planet)
    if case == 'map':
        result['world']['view'] = [2, 1]
        result['snap']['bands'][0]['chief'] = dict(id=77, name='Scout', title='Chief')
    if case == 'large':
        result['snap']['population'] = 10_520_000
    if case in {'late', 'timeout'}:
        del result['recent']
    return result


class Handler(fixture['Handler']):
    def do_GET(self):
        request = urlsplit(self.path)
        parts = request.path.strip('/').split('/')
        case = parts[1]
        planet = MARS if parts[2:3] == ['mars'] else EARTH
        route = '/'.join(parts[3:] if planet == MARS else parts[2:])
        if route.startswith('api/'):
            CALLS.append((case, planet, route, parse_qs(request.query)))
        if route == 'api/map-frame':
            if case == 'failed-frame':
                return self.send({'error': 'unavailable'}, status=503)
            return self.send(frame(planet, case))
        if route in {'api/world', 'api/snapshot'}:
            return self.send({'error': 'large legacy request deliberately unavailable'}, status=503)
        if route == 'api/chronicle':
            RELEASE.wait(8)
            try:
                self.send([event(499, 'hunt', 'Delayed history.'),
                           event(501, 'hunt', 'Duplicate from history.')])
            except ConnectionAbortedError:
                pass  # Windows closes the intentionally timed-out request.
            return
        if route.startswith('api/person/'):
            person = int(route.split('/')[-1])
            return self.send(dict(id=person, name=f'Resident {person}', age=31, genes={}, sex=0,
                                  diedYear=None, generation=2, children=[], deeds=[],
                                  position=[person, 80, 80, 0, 10, 31, 0, 0, 0], bandName='Harbor'))
        return super().do_GET()


def wait_for(page, predicate, seconds=5):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if predicate():
            return
        page.wait_for_timeout(40)
    assert predicate(), 'fixture deadline reached'


def check(browser, origin):
    for case in ('map', 'late', 'timeout', 'mars', 'large', 'failed-frame'):
        RELEASE.clear()
        planet = MARS if case == 'mars' else EARTH
        with browser.new_context(locale='en-US', viewport={'width': 1100, 'height': 780},
                                 service_workers='block') as context:
            context.route('**/*', lambda route: route.continue_()
                          if route.request.url.startswith(origin + '/') else route.abort())
            page = context.new_page()
            if case == 'map':
                page.add_init_script("localStorage.setItem('letopis.view', JSON.stringify('2,1'));")
            requests, failures, sockets, errors = [], [], [], []
            socket_views = []
            page.on('requestfailed', lambda request: failures.append(request.url))
            page.on('pageerror', lambda error: errors.append(str(error)))

            def connected(ws):
                sockets.append(ws)
                socket_views.append([])
                current = socket_views[-1]
                options = parse_qs(urlsplit(ws.url).query)
                expected = {'overview': ['1'], 'world': [planet], 'terrain': ['[]']}
                if case == 'map':
                    expected['map'] = ['2,1']
                assert options == expected, options
                snap = frame(planet, case)['snap']
                ws.send(json.dumps({**snap, 'time': {**snap['time'], 'tick': 79, 'year': -6999}}))

                def viewport(raw):
                    request = json.loads(raw)
                    requests.append(request)
                    current.append(request)
                    revision = request['revision']
                    focus = (request['region'] or {}).get('focus')
                    ws.send(json.dumps(dict(t='people', revision=revision,
                                            people=[[focus or 101, 80, 80, 0, 10, 30, 0, 0, 0]])))
                    ws.send(json.dumps(dict(t='people', revision=revision - 1,
                                            people=[[999, 80, 80, 0, 10, 99, 0, 0, 0]])))

                ws.on_message(viewport)

            page.route_web_socket('**/ws**', connected)
            started = time.monotonic()
            page.goto(f'{origin}/demo/{case}/' + ('mars/' if planet == MARS else ''),
                      wait_until='domcontentloaded', timeout=14000)
            if case == 'failed-frame':
                expect(page.get_by_role('button', name='The map did not load. Try again')).to_be_visible()
                assert not sockets and not errors, (sockets, errors)
                assert not any(c[0] == case and c[2] in {'api/world', 'api/snapshot'} for c in CALLS)
                print('PASS unavailable map frame shows a retry without a heavy request', flush=True)
                continue
            expect(page.locator('#loading')).to_have_count(0, timeout=9000)
            elapsed = time.monotonic() - started
            assert elapsed < 9, elapsed
            expect(page.locator('#stage canvas')).to_have_count(1)
            if case == 'large':
                wait_for(page, lambda: bool(sockets))
                snap = frame(planet, case)['snap']
                sockets[0].send(json.dumps({**snap, 't': 'tick', 'peopleRevision': 0,
                                           'time': {**snap['time'], 'tick': 81},
                                           'events': [event(501, 'hunt', 'Idle overview tick.')]}))
                expect(page.locator('#chronicleList')).to_contain_text('Idle overview tick.')
                page.wait_for_timeout(450)
                assert requests == [], 'idle large-world view requested residents'
                sockets[0].close()
                wait_for(page, lambda: len(sockets) == 2, 7)
                page.wait_for_timeout(450)
                assert requests == [], 'reconnected idle overview requested residents'
                page.locator('#zoomIn').click()
            wait_for(page, lambda: bool(requests))
            assert requests[0]['t'] == 'viewport' and requests[0]['revision'] == 1
            region = requests[0]['region']
            assert region['left'] <= 8 <= region['right'] and region['top'] <= 8 <= region['bottom']
            assert '6999' not in page.locator('#year').inner_text()
            if case == 'map':
                for _ in range(5):
                    page.locator('#zoomOut').click()
                wait_for(page, lambda: requests[-1]['region'] is None)
                for _ in range(5):
                    page.locator('#zoomIn').click()
                wait_for(page, lambda: requests[-1]['region'] is not None)
                expect(page.locator('#chronicleList')).to_contain_text('Harbor link')
                page.locator('#chronicleList [data-band="10"]').first.click()
                expect(page.locator('#cardBody .names a[data-person="101"]')).to_have_count(1)
                expect(page.locator('#cardBody .names a[data-person="999"]')).to_have_count(0)
                page.locator('#cardBody a[data-person="77"]').first.click()
                wait_for(page, lambda: any((item['region'] or {}).get('focus') == 77 for item in requests))
                assert any(call[:3] == (case, planet, 'api/person/77') and
                           call[3] == {'position': ['1'], 'map': ['2,1']} for call in CALLS)
                sockets[0].close()
                wait_for(page, lambda: len(socket_views) == 2 and bool(socket_views[1]), 7)
                assert socket_views[1][0]['revision'] == 1
                assert socket_views[1][0]['region']['focus'] == 77
            if case in {'late', 'timeout'}:
                wait_for(page, lambda: any(call[:3] == (case, planet, 'api/chronicle') for call in CALLS))
                # A zoom request and a new frame both complete while the owner history is held.
                count = len(requests)
                page.locator('#zoomIn').click()
                wait_for(page, lambda: len(requests) > count)
                snap = frame(planet, case)['snap']
                sockets[0].send(json.dumps({**snap, 't': 'tick', 'peopleRevision': requests[-1]['revision'],
                                            'time': {**snap['time'], 'tick': 81},
                                            'events': [event(501, 'hunt', 'Live arrives first.')]}))
                expect(page.locator('#chronicleList')).to_contain_text('Live arrives first.')
                assert not RELEASE.is_set()

                if case == 'late':
                    RELEASE.set()
                    expect(page.locator('#chronicleList li')).to_have_count(2)
                    expect(page.locator('#chronicleList li').first).to_contain_text('Live arrives first.')
                    expect(page.locator('#chronicleList li').last).to_contain_text('Delayed history.')
                else:
                    wait_for(page, lambda: any('/api/chronicle?' in url for url in failures), 6)
                    expect(page.locator('#chronicleList li')).to_have_count(1)
            frame_call = next(c for c in CALLS if c[:3] == (case, planet, 'api/map-frame'))
            assert frame_call[3] == ({'map': ['2,1']} if case == 'map' else {})
            assert not any(c[0] == case and c[2] in {'api/world', 'api/snapshot'} for c in CALLS)
            assert sum(1 for c in CALLS if c[0] == case and c[2] == 'api/chronicle') == (case in {'late', 'timeout'})
            assert not errors, errors
            print(f'PASS {case}, actual canvas in {elapsed:.2f}s', flush=True)
        RELEASE.set()


if __name__ == '__main__':
    with ThreadingHTTPServer(('127.0.0.1', 0), Handler) as server, sync_playwright() as playwright:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        browser = playwright.chromium.launch(executable_path=os.environ.get('LETOPIS_CHROMIUM_PATH'), args=[
            '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
            '--disable-background-networking', '--num-raster-threads=2', '--no-proxy-server'])
        try:
            check(browser, f'http://127.0.0.1:{server.server_port}')
        finally:
            RELEASE.set()
            browser.close()
            server.shutdown()
            thread.join()
