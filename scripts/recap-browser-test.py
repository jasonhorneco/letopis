"""Serve the exact browser bundles with local mocked HTTP/WS and a tiny map."""
import os
import base64
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import mimetypes
from pathlib import Path
from threading import Thread
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright


ROOT = Path(__file__).resolve().parents[1]
PUBLIC = ROOT / 'dist/public'
EARTH, MARS = 'test-earth', 'test-earth-mars'
SEEN = 100
WIDTH = 16


def event(id, kind, text, band=None, importance=3, tick=None, canonical=None, refs=None):
    return dict(id=id, kind=kind, text=canonical or text, bandId=band, importance=importance,
                tick=id if tick is None else tick, year=-5600, en={'text': text}, refs=refs or [])


RECENT = [event(499, 'settle', 'Chronicle keeps its own Harbor link.', 10, refs=[{'n': 'Harbor', 'b': 10}]),
          event(498, 'hunt', 'A small hunt stays in the Chronicle.', importance=1)]
MIXED = [
    event(112, 'discovery', 'Invented the <wheel>.', 10),
    event(111, 'discovery', 'Invented the <wheel>.', 10),
    event(110, 'settle', 'Harbor became a city.', 10, tick=88),
    event(109, 'merge', 'Harbor took in a nearby settlement.', 10, tick=88),
    event(108, 'flood', 'A huge flood headline without recorded loss.', 91),
    event(107, 'epidemic', 'An epidemic cost 23 lives.', 91, canonical='Мор край Рида. Загинаха 23 души: Рида (23).'),
    event(106, 'rediscovery', 'Already known elsewhere.'),
    event(105, 'hunt', 'Hunters came home.'),
    event(104, 'settle', 'A fourth possible highlight.', 92),
    event(100, 'discovery', 'This was already seen.'),
]
CALLS = []


def bytes64(length, fill=0):
    return base64.b64encode(bytes([fill]) * length).decode()


def frame(planet, recent=RECENT):
    size = WIDTH * WIDTH
    terrain = dict(height=bytes64(size, 91), biome=bytes64(size, 3), river=bytes64(size),
                   temp=bytes64(size, 91), treeKinds=bytes64(size))
    world = dict(worldId=planet, seed=123, w=WIDTH, h=WIDTH, **terrain)
    if planet == MARS:
        world['planet'] = 'mars'
    harbor = dict(id=10, name='Harbor', settlementName='Harbor', x=8, y=8, settled=True,
                  color=0x55aa77, techs=[], techIds=[], chief=None, size=12, food=80, founded=-5800,
                  hasFire=False, dwelling='hut')
    time = dict(tick=80, year=-5600, month=0, era=0, eraName='Neolithic', tickMs=30000, startedAt=0)
    snap = dict(t='snapshot', peopleDeferred=True, time=time, explored=bytes64(size, 255),
                trees=bytes64(size), roads=bytes64(size), people=[], bands=[harbor],
                population=12, totalBorn=12, totalDied=0)
    return dict(world=world, snap=snap, recent=recent)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def send(self, body, media='application/json', status=200):
        if not isinstance(body, bytes):
            body = json.dumps(body).encode()
        self.send_response(status)
        self.send_header('Content-Type', media)
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_GET(self):
        req = urlsplit(self.path)
        prefix, case, path = req.path.strip('/').split('/', 2) if len(req.path.strip('/').split('/')) >= 3 else (*req.path.strip('/').split('/'), '')
        assert prefix == 'demo'
        planet = MARS if path == 'mars' or path.startswith('mars/') else EARTH
        path = (path.removeprefix('mars/') if path != 'mars' else '') if planet == MARS else path
        if path == 'api/map-frame':
            recent = [event(90, 'hunt', 'Older stale frame.', importance=1)] if case == 'stale' else RECENT
            return self.send(frame(planet, recent))
        if path == 'api/world':
            return self.send(frame(planet)['world'])
        if path == 'api/snapshot':
            return self.send(frame(planet)['snap'])
        if path == 'api/secrets':
            return self.send({'found': []})
        if path == 'api/planets':
            return self.send({'mars': True, 'marsPeople': 12})
        if path == 'api/chronicle':
            return self.send([event(90, 'hunt', 'Older stale frame.', importance=1)] if case == 'stale' else RECENT)
        if path == 'api/since':
            query = parse_qs(req.query)
            CALLS.append((case, planet, query))
            if case == 'rotated':
                return self.send({'error': 'world changed'}, status=409)
            if case == 'quiet':
                events = [event(101, 'drought', 'The rain came late.', 10, 2)]
            elif case == 'truncated':
                events = [event(i, 'hunt', f'Routine event {i}.', importance=1) for i in range(301, 101, -1)]
            elif case == 'alone':
                events = [event(101, 'settle', 'Harbor became a village.', 10)]
            elif case == 'empty' or case == 'stale':
                events = []
            else:
                events = MIXED
            return self.send({'world': EARTH if case == 'wrong-world' else planet,
                              'events': events, 'truncated': case == 'truncated'})
        if path.startswith('api/'):
            return self.send({'error': 'fixture route not found'}, status=404)
        path = path or 'index.html'
        asset = PUBLIC / path
        if not asset.is_file() or not asset.resolve().is_relative_to(PUBLIC):
            return self.send({}, status=404)
        body = asset.read_bytes()
        return self.send(body, mimetypes.guess_type(path)[0] or 'application/octet-stream')


def open_page(browser, origin, case, *, mobile=False, planet=EARTH, bookmarks=None):
    context = browser.new_context(locale='en-US', viewport={'width': 360 if mobile else 1100,
                                                           'height': 780},
                                  is_mobile=mobile, has_touch=mobile, service_workers='block')
    context.route('**/*', lambda route: route.continue_() if route.request.url.startswith(origin + '/') else route.abort())
    page = context.new_page()
    page.set_default_timeout(5000)
    saved = {EARTH: SEEN} if bookmarks is None else bookmarks
    page.add_init_script(f'''if (!sessionStorage.getItem('fixture.initialized')) {{
      for (const [id, seen] of Object.entries({json.dumps(saved)})) localStorage.setItem('letopis.seen.' + id, JSON.stringify(seen));
      sessionStorage.setItem('fixture.initialized', 'yes');
    }}''')
    page.route_web_socket('**/ws**', lambda ws: ws.send(json.dumps(frame(planet)['snap'])))
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    responses = []
    page.on('response', lambda response: responses.append(response) if '/api/since?' in response.url else None)
    suffix = 'mars/' if planet == MARS else ''
    page.goto(f'{origin}/demo/{case}/{suffix}', wait_until='domcontentloaded', timeout=16000)
    try:
        expect(page.locator('#loading')).to_have_count(0, timeout=12000)
    except AssertionError as exc:
        raise AssertionError((case, errors)) from exc
    expect(page.locator('canvas')).to_have_count(1)
    return context, page, errors, responses


def check(browser, origin):
    ctx, page, errors, _ = open_page(browser, origin, 'no-bookmark', bookmarks={})
    expect(page.locator('#card')).to_be_hidden()
    expect(page.locator('#chronicleList').get_by_role('link', name='Harbor')).to_be_visible()
    control_chronicle = page.locator('#chronicleList').inner_html()
    assert not errors, errors
    ctx.close()

    ctx, page, errors, _ = open_page(browser, origin, 'mixed', mobile=True)
    card = page.locator('#cardBody')
    expect(card.get_by_role('heading', name='While you were away')).to_be_visible()
    expect(card.locator('.events li')).to_have_count(3)
    expect(card.get_by_text('Invented the <wheel>.')).to_have_count(1)
    expect(card.get_by_text('Harbor became a city.')).to_be_visible()
    expect(card.get_by_text('An epidemic cost 23 lives.')).to_be_visible()
    expect(card.get_by_text('A huge flood headline without recorded loss.')).to_have_count(0)
    expect(card.get_by_text('Harbor took in a nearby settlement.')).to_have_count(0)
    expect(card.locator('a, wheel')).to_have_count(0)
    expect(card.get_by_role('button', name='Show on map')).to_have_count(2)
    assert page.locator('#chronicleList').inner_html() == control_chronicle
    assert page.evaluate('''() => {
      const card = document.querySelector('#card');
      const r = card.getBoundingClientRect();
      return r.left >= 0 && r.right <= innerWidth && card.scrollWidth === card.clientWidth;
    }''')
    jump = card.get_by_role('button', name='Show on map').first
    jump.focus()
    expect(jump).to_be_focused()
    jump.tap()
    expect(card.get_by_role('heading', name='Harbor')).to_be_visible()
    page.keyboard.press('Escape')
    expect(page.locator('#card')).to_be_hidden()
    assert len([call for call in CALLS if call[0] == 'mixed']) == 1
    assert not errors, errors
    ctx.close()
    print('Candidate phone showed 3 escaped/deduplicated outcomes, safe map jump and identical Chronicle HTML.')

    for case, expected in [('quiet', 'Nothing major to recap.'),
                           ('truncated', 'Nothing major in the entries checked.'),
                           ('alone', 'Harbor became a village.')]:
        ctx, page, errors, _ = open_page(browser, origin, case)
        expect(page.locator('#cardBody').get_by_text(expected, exact=False)).to_be_visible()
        if case == 'truncated':
            expect(page.locator('#cardBody').get_by_text('Only the 200 newest unseen entries were checked.', exact=False)).to_be_visible()
        assert not errors, errors
        ctx.close()
    print('Quiet, truncated, and single meaningful unseen entry rendered distinct outcomes.')

    for case, planet, saved, called in [
        ('first', MARS, {EARTH: SEEN}, False), ('rotated', EARTH, {EARTH: SEEN}, True),
        ('wrong-world', MARS, {EARTH: SEEN, MARS: 71}, True), ('empty', EARTH, {EARTH: SEEN}, True),
        ('stale', EARTH, {EARTH: SEEN}, True),
    ]:
        ctx, page, errors, responses = open_page(browser, origin, case, planet=planet, bookmarks=saved)
        if called:
            for _ in range(30):
                if responses:
                    break
                page.wait_for_timeout(100)
            assert len(responses) == 1, (case, CALLS, errors)
            assert responses[0].status == (409 if case == 'rotated' else 200)
            page.wait_for_timeout(150)
        else:
            page.wait_for_timeout(150)
        calls = [(world, query) for name, world, query in CALLS if name == case]
        assert calls == ([(planet, {'after': [str(saved[planet])], 'recap': ['1'], 'world': [planet]})] if called else []), calls
        if case == 'stale':
            assert page.evaluate(f"JSON.parse(localStorage.getItem('letopis.seen.{EARTH}'))") == SEEN
        expect(page.locator('#card')).to_be_hidden()
        assert not errors, errors
        ctx.close()
    print('First Mars visit ignores Earth bookmark; distinct Mars cursor, rejected/foreign response, no unseen rows and stale bookmark passed.')


if __name__ == '__main__':
    with ThreadingHTTPServer(('127.0.0.1', 0), Handler) as server, sync_playwright() as playwright:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        browser = playwright.chromium.launch(executable_path=os.environ.get('LETOPIS_CHROMIUM_PATH'), args=[
            '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--disable-dev-shm-usage',
            '--disable-background-networking', '--num-raster-threads=2', '--no-proxy-server'])
        try:
            check(browser, f'http://127.0.0.1:{server.server_port}')
        finally:
            browser.close()
            server.shutdown()
            thread.join()
