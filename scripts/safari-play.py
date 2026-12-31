"""Goes through the pages in an isolated Safari automation tab. Does not change Safari settings."""
import json
import subprocess
import sys
import time
from urllib.parse import urlparse

origin = (sys.argv[1] if len(sys.argv) > 1 else 'http://127.0.0.1:8787').rstrip('/')
if urlparse(origin).hostname not in ('localhost', '127.0.0.1', 'tools.monroes.space'):
    raise ValueError('Use a local build or tools.monroes.space')

driver = subprocess.Popen(['/usr/bin/safaridriver', '--mcp'], text=True,
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE)
sequence = 0


def rpc(method, params, notify=False):
    global sequence
    sequence += 1
    packet = dict(jsonrpc='2.0', method=method, params=params)
    if not notify:
        packet['id'] = sequence
    print(json.dumps(packet), file=driver.stdin, flush=True)
    if not notify:
        for line in driver.stdout:
            reply = json.loads(line)
            if reply.get('id') == sequence:
                if 'error' in reply:
                    raise RuntimeError(reply['error'])
                return reply['result']
        raise RuntimeError('Safari disconnected')


def call(name, **kwargs):
    result = rpc('tools/call', dict(name=name, arguments=kwargs))
    text = result['content'][0]['text']
    if result.get('isError'):
        raise RuntimeError(text[:500])
    return json.loads(text)


def js(code):
    return call('evaluate_javascript', expression=code)


def wait_for(expression, timeout=28):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if js('return Boolean(' + expression + ')'):
            return
        time.sleep(.3)
    raise RuntimeError(expression + ': ' + js('return document.body.innerText.slice(-300)'))


def click(label, within='.ui-stage'):
    button = ("Array.from(document.querySelectorAll(" + json.dumps(within + ' button') + ")).find(b=>b.textContent.trim()==="
              + json.dumps(label) + "&&!b.disabled&&b.getClientRects().length)")
    wait_for(button)
    js(button + '.click()')


def run(tool, command, **args):
    """Runs one of the page's own commands and waits for its answer."""
    js("window.answer=null;Promise.resolve().then(()=>window.splatTools." + tool + ".run(" + json.dumps(command) + "," + json.dumps(args)
       + ")).then(v=>window.answer={ok:v??null},e=>window.answer={wrong:String(e)})")
    wait_for('window.answer')
    answer = json.loads(js('return JSON.stringify(window.answer)'))
    if 'wrong' in answer:
        raise RuntimeError(command + ': ' + answer['wrong'])
    return answer['ok']


def drawn(tool):
    """Waits until the page draws, and stops if it says that something is wrong."""
    wait_for("window.splatTools?." + tool + " && document.querySelector('.ui-stage canvas')")
    deadline = time.monotonic() + 28
    while True:
        try:
            if run(tool, 'getPerf').get('frames', 0) >= 10:
                break
            problem = 'draws nothing. Is the display awake?'
        except RuntimeError as error:  # The splat is still loading.
            problem = str(error)
        if time.monotonic() > deadline:
            raise RuntimeError(tool + ' ' + problem)
        time.sleep(.3)
    wrong = js("return Array.from(document.querySelectorAll('[role=alert]')).map(e=>e.textContent).join('')")
    if wrong:
        raise RuntimeError(tool + ': ' + wrong)
    print(tool, flush=True)


def go(page):
    js("document.querySelector('.hub-nav [data-route=" + page + "]').click()")
    drawn(page)


def filled():
    """Waits until the water runs."""
    wait_for("!/Filling|Loading/.test(document.querySelector('[data-status]').textContent)")


handle = None
try:
    rpc('initialize', dict(protocolVersion='2025-06-18', capabilities={},
                           clientInfo=dict(name='Splat Tools check', version='1')))
    rpc('notifications/initialized', {}, True)
    # The Atelier Room is made on the spot, so this works without the hosted splats.
    handle = call('create_tab', url=origin+'/cloth?scene=atelier')['handle']
    wait_for("document.querySelector('.hub-bar')")
    js('window.blocked = []; document.addEventListener("securitypolicyviolation", e=>window.blocked.push(e.violatedDirective))')
    drawn('cloth')
    click('Silk')
    if '--cloth-only' not in sys.argv:
        go('collision')
        click('Box')
        click('Undo')
        click('Redo')
        click('Drop Ball')
        go('camera')
        click('Figure-8')
        click('Place Views')
        click('Add View')
        run('camera', 'steer', right=1, seconds=.5)
        click('Add View')
        click('Ride')
        go('water')
        click('Beach Ball')
        click('Edit Water')
        click('Run Water')
        filled()
        run('water', 'setRunning', sun=35)
        left = run('water', 'getState')
        click('Rain')
        wait_for("document.querySelector('[data-status]').textContent.includes('Raining')")
        run('water', 'setRain', mmPerHour=60, minutes=5, speed=900, paused=True)
        run('water', 'reset')
        if run('water', 'getState')['rain']['seconds'] != 0:
            raise RuntimeError('Paused storm did not reset')
        click('Resume')
        wait_for("document.querySelector('[data-status]').textContent.includes('Draining')")
        click('Pause')
        rain = run('water', 'getState')['rain']
        expected = rain['cells'] * rain['cellMeters'] ** 2 * .005  # 60 mm/h for five minutes
        if (rain['raining'] or rain['seconds'] < 300 or abs(rain['rainM3'] - expected) > 1e-6
                or abs(rain['storedM3'] + rain['drainedM3'] - expected) > 1e-6):
            raise RuntimeError('Wrong storm balance: ' + json.dumps(rain))
        print('Rain stopped, runoff accounted for', flush=True)
        click('Water', '.ui-rail')
        filled()
        go('camera')
        filled()
        shown = run('camera', 'getState')['water']
        if not shown or [shown[k] for k in ('depth', 'sun')] != [left[k] for k in ('depth', 'sun')]:
            raise RuntimeError('Camera does not show the water as it was left: ' + json.dumps([left, shown]))
        print('Camera shows water', flush=True)
        go('sky')
        go('cloth')
        splat = run('hub', 'getState')['splat']
        if splat['shapes'] != 1 or not splat['path']:
            raise RuntimeError('Work was lost between pages: ' + json.dumps(splat))
        for what in ('Splat', 'Collision', 'Camera Path'):
            print('Saves', run('hub', 'save', what=what, download=False)['name'], flush=True)
        # The real splats, not the drawn shape that stands in when a file is missing.
        for example in ('bear', 'sr22'):
            run('hub', 'openExample', id=example)
            if example == 'bear':
                run('hub', 'go', page='squish')
            drawn('squish')
            if run('squish', 'getPerf')['splatCount'] < 10000:
                raise RuntimeError(example + ' did not load')
            click('Bounce')
        # The places with a cloth of their own.
        for example, cloth in (('hill', 'flag'), ('window', 'curtain'), ('pumpkin', 'drape')):
            run('hub', 'openExample', id=example)
            if example == 'hill':
                run('hub', 'go', page='cloth')
            drawn('cloth')
            hung = run('cloth', 'getState').get('cloth')
            if hung != cloth:
                raise RuntimeError(example + ' shows ' + str(hung))
            click('Gust')
        # Two made-up splats that belong together, with their spots.
        go('merge')
        run('merge', 'load_synthetic', spots=True)
        drawn('merge')
        click('Together')
        wait_for("window.splatTools.merge && document.querySelector('.merge.together')")
        click('Tint')
        click('Side by Side')
        run('merge', 'remove_landmark', id='4')
        click('Undo')
        merge = run('merge', 'get_state')
        if [spot['fits'] for spot in merge['spots']] != ['good'] * 4:
            raise RuntimeError('The splats do not fit: ' + json.dumps(merge))
        print('Saves', run('hub', 'save', what='Merged Splat', download=False)['name'], flush=True)
        wait_for("document.querySelector('.splat-btn').textContent.includes('first-merged')")
        drawn('merge')
        if js('return window.blocked.length'):
            raise RuntimeError('CSP violation: ' + js('return window.blocked.join()'))
    errors = [m['text'][:180] for m in call('browser_console_messages', limit=100) if m['level']=='error']
    if errors:
        raise RuntimeError(errors[:4])
    print('PASS')
finally:
    try:
        if handle:
            rpc('tools/call',dict(name='close_tab',arguments=dict(handle=handle)))
    finally:
        driver.stdin.close()
        try:
            driver.wait(timeout=3)
        except subprocess.TimeoutExpired:
            driver.terminate()
            driver.wait(timeout=5)
