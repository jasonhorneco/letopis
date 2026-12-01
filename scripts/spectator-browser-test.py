"""Run the exact spectator viewer from the normal build, with synthetic HTTP and WebSocket responses."""
import base64
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import os
import mimetypes
from io import BytesIO
import json
from pathlib import Path
from threading import Thread
from urllib.parse import urlsplit

from PIL import Image
from playwright.sync_api import expect, sync_playwright


PUBLIC = Path(__file__).resolve().parents[1] / 'dist/public'
EARTH, MARS = 'test-earth', 'test-mars'
WIDTH = 20
CALLS = []


def event(id, canonical, display, *, refs=(12, 12), kind='learn', band=10):
    return dict(id=id, tick=id, year=-5432, kind=kind, text=canonical, en={'text': display},
                importance=1, bandId=band, refs=[{'b': ref, 'n': 'Pine'} for ref in refs])


TRANSFER = event(99, 'Селото научи „Огън“ от рода.', 'Harbor learned fire from Pine.')
UNPROVEN = event(98, 'Селото научи „Огън“ от рода.', 'An ambiguous source should stay absent.', refs=(12, 13))
OTHER_TECH = event(97, 'Селото научи „Грънчарство“ от рода.', 'This is a different technology.')


def encode(data):
    return base64.b64encode(bytes(data)).decode()


def frame(planet, *, lost=False):
    size = WIDTH ** 2
    dry, closed, explored = [3]*size, [0]*size, [255]*((size + 7)//8)
    for y in range(WIDTH):
        dry[y*WIDTH+10] = 1
    for y in (7, 8):
        dry[y*WIDTH+9] = 1
    hidden = 3*WIDTH+3
    explored[hidden >> 3] &= ~(1 << (hidden & 7))
    closed[2*WIDTH+6] = 1
    world = dict(worldId=planet, seed=123, w=WIDTH, h=WIDTH, height=encode([100]*size),
                 biome=encode(dry), river=encode([0]*size), temp=encode([130]*size),
                 treeKinds=encode([0]*size), closed=encode(closed))
    if planet == MARS:
        world['planet'] = 'mars'
    kingdom = dict(id=7, place='Harbor', capital=False, members=2, color=0x5c70f0, founded=-5800)

    def band(id, title, x, y, ids, *, member=None, settled=True):
        names = {'fire': 'Огън', 'stone_tools': 'Каменни сечива'}
        return dict(id=id, name=title, settlementName=title if settled else None, x=x, y=y,
                    settled=settled, color=0x559977, size=12, food=40, dwelling='hut',
                    founded=-5800, chief=None, hasFire='fire' in ids, kingdom=member,
                    techIds=ids, techs=[names[tech] for tech in ids])

    if planet == MARS:
        bands = [band(10, 'Mars Dome', 8, 9, ['stone_tools'])]
        history = []
    else:
        bands = [band(10, 'Harbor', 7, 8, ['stone_tools'] if lost else ['stone_tools', 'fire'],
                      member={**kingdom, 'capital': True}),
                 band(12, 'Pine', 12, 9, ['fire'], member=kingdom),
                 band(13, 'Plain', 8, 10, ['stone_tools']),
                 band(14, 'Hidden Group', 3, 3, ['fire']), band(15, 'Closed Group', 6, 2, ['fire']),
                 band(16, 'Water Group', 10, 9, ['fire']), band(17, 'Roam', 8, 13, ['fire'], settled=False)]
        history = [TRANSFER, UNPROVEN, OTHER_TECH]
    time = dict(tick=81 if lost else 80, year=-5400, month=3, era=0, eraName='Neolithic', tickMs=30000, startedAt=0)
    snap = dict(t='snapshot', peopleDeferred=True, time=time, explored=encode(explored), trees=encode([0]*size),
                roads=encode([0]*size), bands=bands, people=[], population=12*len(bands), totalBorn=len(bands)*12, totalDied=0)
    return dict(world=world, snap=snap, recent=history)



class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def send(self, value, media='application/json', status=200):
        body = value if isinstance(value, bytes) else json.dumps(value).encode()
        self.send_response(status)
        self.send_header('Content-Type', media)
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_GET(self):
        path = urlsplit(self.path).path
        planet = MARS if path.startswith('/mars/') else EARTH
        if planet == MARS:
            path = path.removeprefix('/mars')
        if path.startswith('/api/'):
            CALLS.append(path)
        if path == '/api/map-frame':
            return self.send(frame(planet))
        if path == '/api/world':
            return self.send(frame(planet)['world'])
        if path == '/api/snapshot':
            return self.send(frame(planet)['snap'])
        if path == '/api/chronicle':
            return self.send(frame(planet)['recent'])
        if path == '/api/discoveries':
            return self.send([dict(tech='fire', name='Огън', pid=None, who='Pine', band='Pine', year=-5900)])
        if path == '/api/secrets':
            return self.send({'found': []})
        if path == '/api/planets':
            return self.send({'mars': True, 'marsPeople': 12})
        if path.startswith('/api/'):
            return self.send({}, status=404)
        asset = PUBLIC / path.lstrip('/') if path != '/' else PUBLIC / 'index.html'
        if not asset.is_file() or not asset.resolve().is_relative_to(PUBLIC):
            return self.send({}, status=404)
        self.send(asset.read_bytes(), mimetypes.guess_type(asset)[0] or 'application/octet-stream')


def rgb_count(canvas, predicate):
    image = Image.open(BytesIO(canvas.screenshot(timeout=6000))).convert('RGB')
    return sum(1 for rgb in image.get_flattened_data() if predicate(*rgb))


def open_page(browser, origin, planet, *, color_scheme='light'):
    context = browser.new_context(locale='en-US', viewport=dict(width=360, height=740), is_mobile=True,
                                  has_touch=True, service_workers='block', color_scheme=color_scheme)
    context.route('**/*', lambda r: r.continue_() if r.request.url.startswith(origin+'/') else r.abort())
    page = context.new_page()
    page.set_default_timeout(6000)
    page.add_init_script('''localStorage.setItem('letopis.night','false');
      localStorage.setItem('letopis.music','false'); localStorage.setItem('letopis.sound','false');''')
    sockets, errors = [], []

    def websocket(ws):
        sockets.append(ws)
        ws.send(json.dumps(frame(planet)['snap']))

    page.route_web_socket('**/ws**', websocket)
    page.on('pageerror', lambda error: errors.append(str(error)))
    suffix = 'mars/' if planet == MARS else ''
    page.goto(f'{origin}/{suffix}', wait_until='domcontentloaded', timeout=15000)
    expect(page.locator('#loading')).to_have_count(0, timeout=12000)
    expect(page.locator('#stage canvas')).to_have_count(1)
    assert len(sockets) == 1 and not errors, (sockets, errors)
    return context, page, sockets[0], errors


def layers(page):
    page.get_by_role('button', name='Menu', exact=True).tap()
    page.get_by_role('button', name='Map layers & technology').tap()
    expect(page.locator('#spectatorMode')).to_be_focused()


def luminance(color):
    channels = [int(n) / 255 for n in color.removeprefix('rgb(').removesuffix(')').split(', ')]
    linear = [n / 12.92 if n <= 0.04045 else ((n + 0.055) / 1.055) ** 2.4 for n in channels]
    return sum(n * w for n, w in zip(linear, (0.2126, 0.7152, 0.0722)))


def check_picker_contrast(page, color_scheme, night):
    assert page.evaluate("(scheme) => matchMedia('(prefers-color-scheme: ' + scheme + ')').matches", color_scheme)
    colors = page.evaluate("""() => [...document.querySelectorAll(
        '#spectatorMode, #spectatorMode option, #spectatorTech, #spectatorTech option'
    )].map(el => {
        const style = getComputedStyle(el);
        return [el.id || el.parentElement.id, el.tagName, el.value, style.color, style.backgroundColor];
    })""")
    assert sum(row[1] == 'SELECT' for row in colors) == 2, colors
    assert ['spectatorTech', 'OPTION', 'fire'] in [row[:3] for row in colors], colors
    assert ['spectatorMode', 'OPTION', 'kingdoms'] in [row[:3] for row in colors], colors
    results = []
    for control, tag, value, foreground, background in colors:
        contrast = None
        # A transparent option cannot establish its own foreground/background pair in a native popup.
        if foreground.startswith('rgb(') and background.startswith('rgb('):
            light, dark = sorted((luminance(foreground), luminance(background)), reverse=True)
            contrast = (light + 0.05) / (dark + 0.05)
        results.append((control, tag, value, foreground, background, contrast))
    failures = [row for row in results if row[-1] is None or row[-1] < 4.5]
    assert not failures, (color_scheme, night, len(failures), failures[:4])
    print(f'{color_scheme} browser, night={night}: {len(results)} selects/options, '
          f'minimum contrast {min(row[-1] for row in results):.2f}:1', flush=True)


def test_contrast(browser, origin):
    for color_scheme in ('light', 'dark'):
        context, page, _, errors = open_page(browser, origin, EARTH, color_scheme=color_scheme)
        try:
            layers(page)
            check_picker_contrast(page, color_scheme, night=False)
            page.keyboard.press('Escape')
            page.locator('#nightBtn').evaluate('(button) => button.click()')
            expect(page.locator('#nightBtn')).to_have_attribute('aria-pressed', 'true')
            layers(page)
            page.locator('#spectatorTech').select_option('fire')
            check_picker_contrast(page, color_scheme, night=True)
            assert not errors, errors
        finally:
            context.close()


def test(browser, origin):
    CALLS.clear()
    context, page, socket, errors = open_page(browser, origin, EARTH)
    card = page.locator('#card')
    canvas = page.locator('#stage canvas')
    # Bright cyan belongs to the bounded influence perimeter. Bright gold marks current holders.
    cyan = lambda r,g,b: r>=160 and g>=242 and b>=222 and g-r>=35
    gold = lambda r,g,b: r>=240 and 198<=g<=233 and 110<=b<=153
    blue = lambda r,g,b: 70<=r<=113 and 90<=g<=135 and b>=212
    baseline_cyan = rgb_count(canvas, cyan)
    baseline_gold = rgb_count(canvas, gold)
    baseline_blue = rgb_count(canvas, blue)
    layers(page)
    mode, tech = page.locator('#spectatorMode'), page.locator('#spectatorTech')
    expect(mode).to_have_value('off')
    expect(tech).to_have_value('')
    mode.select_option('influence')
    expect(card.get_by_text('Outlines show approximate influence', exact=False)).to_be_visible()
    assert page.evaluate('''() => {const c=document.querySelector('#card'), r=c.getBoundingClientRect();
      return r.left>=0 && r.right<=innerWidth && c.scrollWidth===c.clientWidth;}''')
    page.keyboard.press('Escape')
    assert rgb_count(canvas, cyan) > baseline_cyan + 5, 'adjacent village outlines did not draw on the irregular shoreline'
    layers(page)
    mode.select_option('kingdoms')
    expect(card.get_by_text('Diamonds mark recorded kingdom membership.', exact=False)).to_be_visible()
    page.keyboard.press('Escape')
    assert rgb_count(canvas, blue) > baseline_blue + 2, 'kingdom membership did not draw'
    layers(page)
    tech.select_option('fire')
    expect(card.get_by_text('Groups holding this technology in this view (3)')).to_be_visible()
    expect(card.get_by_role('link', name='Harbor')).to_be_visible()
    expect(card.get_by_role('link', name='Pine')).to_be_visible()
    expect(card.get_by_role('link', name='Roam')).to_be_visible()
    expect(card.get_by_text('Harbor learned fire from Pine.', exact=False)).to_be_visible()
    expect(card.get_by_text('5,432 BC', exact=False)).to_be_visible()
    expect(card.get_by_text('An ambiguous source', exact=False)).to_have_count(0)
    expect(card.get_by_text('This is a different technology.', exact=False)).to_have_count(0)
    expect(card.get_by_text('Hidden Group', exact=False)).to_have_count(0)
    expect(card.get_by_text('Closed Group', exact=False)).to_have_count(0)
    expect(card.get_by_text('Water Group', exact=False)).to_have_count(0)
    page.keyboard.press('Escape')
    assert rgb_count(canvas, gold) > baseline_gold + 3, 'technology holder rings did not draw'

    layers(page)
    snap = frame(EARTH, lost=True)['snap']
    socket.send(json.dumps(dict(t='tick', time=snap['time'], bands=snap['bands'], people=[],
                                events=[], explored=snap['explored'], population=snap['population'])))
    expect(card.get_by_text('Groups holding this technology in this view (2)')).to_be_visible()
    expect(card.get_by_role('link', name='Harbor')).to_have_count(0)
    expect(card.get_by_text('Harbor learned fire from Pine.', exact=False)).to_be_visible()
    card.get_by_role('link', name='Pine').tap()
    expect(card.get_by_role('heading', name='Pine')).to_be_visible()
    card.get_by_role('button', name='Fire', exact=True).tap()
    expect(tech).to_have_value('fire')
    page.keyboard.press('Escape')
    page.locator('[data-tab="discoveries"]').tap()
    page.locator('#sideBody').get_by_role('button', name='Show holders').tap()
    expect(tech).to_have_value('fire')
    mode.select_option('off')
    tech.select_option('')
    page.keyboard.press('Escape')
    assert rgb_count(canvas, gold) <= baseline_gold + 3, 'disabled holder rings remained in the scene'
    assert not errors, errors
    assert len([call for call in CALLS if '/api/discoveries' in call]) == 1
    assert {urlsplit(call).path.rsplit("/",1)[-1] for call in CALLS} <= {"map-frame", "secrets", "planets", "discoveries"}, CALLS
    print('Mocked mobile Chromium passed canvas influence/holder rendering, kingdom legend, live tech loss, recorded transfer and both picker entry points.', flush=True)
    context.close()

    context, page, _, errors = open_page(browser, origin, MARS)
    layers(page)
    expect(page.locator('#spectatorMode')).to_have_value('off')
    expect(page.locator('#spectatorTech')).to_have_value('')
    page.locator('#spectatorTech').select_option('fire')
    expect(page.locator('#card').get_by_text('Groups holding this technology in this view (0)')).to_be_visible()
    expect(page.locator('#card').get_by_text('No transfer verified in the recent Chronicle.')).to_be_visible()
    expect(page.locator('#card').get_by_text('Pine', exact=False)).to_have_count(0)
    assert not errors, errors
    context.close()
    print('Mars starts independently with no Earth holder, source, or selection leakage.', flush=True)


if __name__ == '__main__':
    with ThreadingHTTPServer(('127.0.0.1', 0), Handler) as server, sync_playwright() as pw:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        browser = pw.chromium.launch(executable_path=os.environ.get('LETOPIS_CHROMIUM_PATH'), args=[
            '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--disable-dev-shm-usage',
            '--disable-background-networking', '--num-raster-threads=2', '--no-proxy-server'])
        try:
            test_contrast(browser, f'http://127.0.0.1:{server.server_port}')
            test(browser, f'http://127.0.0.1:{server.server_port}')
        finally:
            browser.close()
            server.shutdown()
            thread.join()
