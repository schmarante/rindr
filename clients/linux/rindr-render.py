#!/usr/bin/env python3
# rindr-render.py – RINDR on a Linux render computer, the counterpart of clients/windows/RINDR-Render.exe: the windows are
# app windows of a Chromium-based browser (own profile per kind, the high-performance GPU, WebGPU over Vulkan, no
# throttling when covered or in the background). The HQ accelerator (hardware ray tracing) is a program of its own,
# accel/rindr-accel (native/build.sh) – started and ended from here when it is there. Python 3 standard library only; start it with
# rindr-render.sh (double click in the file manager: no terminal – the output goes to
# ~/.local/share/rindr-render/log.txt – log-node.txt, log-manager.txt –, errors as a dialog).
#   rindr-render.py                         RINDR in a window (--base, default the public address); pairing links pasted
#                                           in RINDR (Settings > Distributed Rendering) open their windows
#   rindr-render.py <pairing link>          …?engine#pair=<code> the engine of a remote 3D window (notes/render-split.md),
#                                           …?render-client#pair=<code> a render client of distributed rendering
#   rindr-render.py --node                  a render node: viewers in the network find and pair it (notes/distributed.md)
#   rindr-render.py --manager               the render manager: brokers the render nodes to viewers in browsers (port 39841)
#   rindr-render.py --service               only the HQ accelerator, for RINDR in an ordinary browser tab (setting "HQ
#                                           accelerator"); no window, Ctrl+C ends it
#   options: --farm <password> --base <address> --gpus --print --debug-port <n>
#            --no-accelerator (HQ in the browser only, without accel/rindr-accel)
#            --unsafe-webgpu (the browser offers WebGPU only with --enable-unsafe-webgpu – older versions)
# The pages talk to this program over a WebSocket on 127.0.0.1 (?bridge=<port>.<token> – src/scripts/native/host.js):
# the messages of RINDR-Render.exe's windows (op open, farm.watch, farm.pair, farm.answer, farm.busy) and named channels
# (the manager's "relay"). Network as RINDR-Render.exe (clients/windows/native/farm.cpp, manager.cpp): UDP 39840
# searches ("RINDR-FIND 1"), TCP 39840 pairings (a JSON line each way, HMAC-SHA256 with the farm password), WebSocket
# 39841 /rindr-manager (frames to the manager page: u32 viewer id · u8 kind · payload). Closing the last window ends it.
import asyncio
import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import shlex
import shutil
import signal
import socket
import struct
import subprocess
import sys
import threading
import time
from urllib.parse import parse_qs, unquote, urlsplit

PUBLIC = 'https://schmarante.github.io/rindr/'
# RINDR addresses whose pages this program opens as they are (as RINDR-Render.exe: its service origins); a pairing link of
# another address only gives its code – opened on the own RINDR address. ":*": any port.
TRUSTED = ('https://schmarante.github.io', 'https://rindr.dev.dasachtegebot.local', 'http://localhost:*', 'https://localhost:*',
           'http://127.0.0.1:*', 'https://127.0.0.1:*')
FARM_PORT = 39840
MANAGER_PORT = 39841
FIND = b'RINDR-FIND 1'
MANAGER_MAX = 16 << 20      # a viewer's message (files come in pieces of a few MB)
BRIDGE_MAX = 64 << 20       # a page's message to this program
PAGE_WAIT = 30              # s: the manager page did not come – a RINDR without the manager (--base)
GRACE = 30                  # s after the start: no window and no page connected yet is no end
DATA = os.path.join(os.environ.get('XDG_DATA_HOME') or os.path.expanduser('~/.local/share'), 'rindr-render')
ACCELERATOR = os.path.join(os.path.dirname(os.path.realpath(__file__)), 'accel', 'rindr-accel')
BROWSERS = ('google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'microsoft-edge-stable',
            'brave-browser', 'vivaldi')

console = sys.stdin.isatty() and sys.stdout.isatty()


def log(*a):
    print(*a, flush=True)


def fail(text):
    """something the user must see: the terminal, else a dialog (and the log)"""
    print(text, file=sys.stderr, flush=True)
    if not console:
        for cmd in (['kdialog', '--title', 'RINDR', '--error', text], ['zenity', '--error', '--title=RINDR', f'--text={text}'],
                    ['notify-send', 'RINDR', text]):
            if shutil.which(cmd[0]):
                subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                break
    return 1


def gpus():
    """the GPUs (lspci) – printed; the name of the most likely render GPU (a render node names it in the network)"""
    try:
        lines = [l for l in subprocess.run(['lspci'], capture_output=True, text=True).stdout.splitlines()
                 if re.search(r'vga|3d controller|display', l, re.I)]
    except OSError:
        log('GPUs of this computer: (lspci not installed)\n')
        return ''
    log('GPUs of this computer:')
    for l in lines:
        log('  ' + l)
    log()
    # a dedicated one first (an integrated GPU is a VGA controller next to it)
    best = sorted(lines, key=lambda l: (not re.search(r'nvidia|amd|ati|radeon|3d controller', l, re.I)))
    if not best:
        return ''
    desc = best[0].split(': ', 1)[-1]
    m = re.search(r'\[([^\]]+)\][^\[]*$', desc)
    return (m.group(1) if m else desc).strip()


# ---------- WebSocket (server side, RFC 6455) ----------

class WebSocket:
    def __init__(self, reader, writer, path, query, origin, max_message):
        self.reader, self.writer = reader, writer
        self.path, self.query, self.origin = path, query, origin
        self.max = max_message
        self.lock = asyncio.Lock()
        self.closed = False
        peer = writer.get_extra_info('peername')
        self.address = peer[0] if peer else ''

    async def recv(self):
        """(binary, bytes) of the next message, None when closed"""
        data, binary = bytearray(), False
        try:
            while True:
                h = await self.reader.readexactly(2)
                fin, op, masked, n = h[0] & 0x80, h[0] & 0x0F, h[1] & 0x80, h[1] & 0x7F
                if n == 126:
                    n = struct.unpack('>H', await self.reader.readexactly(2))[0]
                elif n == 127:
                    n = struct.unpack('>Q', await self.reader.readexactly(8))[0]
                if not masked or len(data) + n > self.max:
                    if masked:
                        print(f'message of {len(data) + n} bytes larger than allowed', file=sys.stderr)
                    await self.close()
                    return None
                mask = await self.reader.readexactly(4)
                payload = bytearray(await self.reader.readexactly(n))
                for i in range(n):
                    payload[i] ^= mask[i & 3]
                if op == 8:
                    await self.close()
                    return None
                if op == 9:
                    await self._frame(10, bytes(payload))
                    continue
                if op == 10:
                    continue
                if op in (1, 2):
                    data, binary = bytearray(), op == 2
                data += payload
                if fin:
                    return binary, bytes(data)
        except (asyncio.IncompleteReadError, ConnectionError, OSError):
            self.closed = True
            return None

    async def _frame(self, op, payload):
        if self.closed:
            return False
        n = len(payload)
        head = bytes([0x80 | op]) + (bytes([n]) if n < 126 else struct.pack('>BH', 126, n) if n < 65536 else struct.pack('>BQ', 127, n))
        try:
            async with self.lock:
                self.writer.write(head + payload)
                await self.writer.drain()
            return True
        except (ConnectionError, OSError):
            self.closed = True
            return False

    async def send_text(self, text):
        return await self._frame(1, text.encode())

    async def send_binary(self, data):
        return await self._frame(2, bytes(data))

    async def close(self):
        if not self.closed:
            await self._frame(8, b'')
            self.closed = True
        try:
            self.writer.close()
        except Exception:
            pass


async def handshake(reader, writer, accept):
    """an HTTP upgrade to a WebSocket; accept(path, query, origin) → max message size or 0 (refused)"""
    try:
        raw = await asyncio.wait_for(reader.readuntil(b'\r\n\r\n'), 10)
    except Exception:
        writer.close()
        return None
    lines = raw.decode('latin-1').split('\r\n')
    parts = lines[0].split(' ')
    headers = {}
    for l in lines[1:]:
        if ':' in l:
            k, v = l.split(':', 1)
            headers[k.strip().lower()] = v.strip()
    target = urlsplit(parts[1] if len(parts) > 1 else '/')
    path, query, origin = unquote(target.path), parse_qs(target.query), headers.get('origin', '')
    key = headers.get('sec-websocket-key', '')
    limit = accept(path, query, origin) if 'websocket' in headers.get('upgrade', '').lower() and key else 0
    if not limit:
        writer.write(b'HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
        try:
            await writer.drain()
        except Exception:
            pass
        writer.close()
        return None
    reply = base64.b64encode(hashlib.sha1((key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').encode()).digest()).decode()
    writer.write(('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
                  f'Sec-WebSocket-Accept: {reply}\r\n\r\n').encode())
    await writer.drain()
    return WebSocket(reader, writer, path, query, origin, limit)


# ---------- render nodes in the network (farm.cpp) ----------

def origin_of(url):
    o = urlsplit(url)
    return f'{o.scheme}://{o.netloc}'.lower() if o.scheme and o.netloc else ''


def origin_matches(origin, patterns):
    origin = origin.lower()
    for p in patterns:
        p = p.lower().rstrip('/')
        if p.endswith(':*'):
            host = p[:-2]
            if origin == host or re.fullmatch(re.escape(host) + r':\d+', origin):
                return True
        elif origin == p:
            return True
    return False


def proof(password, text):
    return hmac.new(password.encode(), text.encode(), hashlib.sha256).hexdigest()


async def read_line(reader, timeout):
    line = await asyncio.wait_for(reader.readuntil(b'\n'), timeout)
    return line[:-1].decode()


class NodeSearch(asyncio.DatagramProtocol):
    """a viewer's (or the manager's) search: every 2 s the whole network and this computer; nodes unseen 7 s are gone"""

    def __init__(self, on_nodes):
        self.on_nodes, self.nodes, self.last = on_nodes, {}, None

    def connection_made(self, transport):
        self.transport = transport

    def datagram_received(self, data, addr):
        try:
            h = json.loads(data)
        except ValueError:
            return
        if not isinstance(h, dict) or h.get('rindr') != 1:
            return
        n = self.nodes.setdefault(h.get('id', ''), {})
        # (a node of this computer answers twice – the network's address wins over 127.0.0.1)
        if not n.get('address') or n['address'] == '127.0.0.1':
            n['address'] = addr[0]
        n.update(id=h.get('id', ''), name=h.get('name', ''), gpu=h.get('gpu', ''), rt=bool(h.get('rt')),
                 locked=bool(h.get('locked')), busy=bool(h.get('busy')), seen=time.monotonic())
        self.report()

    def report(self):
        now = time.monotonic()
        for k in [k for k, n in self.nodes.items() if now - n['seen'] > 7]:
            del self.nodes[k]
        lst = [{k: n[k] for k in ('id', 'name', 'gpu', 'address', 'rt', 'locked', 'busy')}
               for _, n in sorted(self.nodes.items())]
        if lst != self.last:
            self.last = lst
            self.on_nodes(lst)

    async def run(self):
        while True:
            for to in ('255.255.255.255', '127.0.0.1'):
                try:
                    self.transport.sendto(FIND, (to, FARM_PORT))
                except OSError:
                    pass   # (no network)
            self.report()
            await asyncio.sleep(2)


async def watch(on_nodes):
    loop = asyncio.get_running_loop()
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
    # (no bind: the search only sends, the system gives it a free port for the answers with the first message)
    _, search = await loop.create_datagram_endpoint(lambda: NodeSearch(on_nodes), sock=s)
    await search.run()


async def pair(address, offer, password):
    """the master's offer to a node, its answer code back: (answer, error)"""
    try:
        socket.inet_aton(address)
    except OSError:
        return '', 'bad address'
    try:
        reader, writer = await asyncio.wait_for(asyncio.open_connection(address, FARM_PORT), 10)
    except Exception:
        return '', 'unreachable'
    try:
        req = {'op': 'pair', 'offer': offer}
        if password:
            req['auth'] = proof(password, offer)
        writer.write((json.dumps(req) + '\n').encode())
        await writer.drain()
        h = json.loads(await read_line(reader, 90))
        if h.get('error'):
            return '', h['error']
        return (h.get('answer', ''), '') if h.get('answer') else ('', 'no answer')
    except Exception:
        return '', 'no answer'
    finally:
        writer.close()


class NodeAnswers(asyncio.DatagramProtocol):
    def __init__(self, me):
        self.me = me

    def connection_made(self, transport):
        self.transport = transport

    def datagram_received(self, data, addr):
        if data.startswith(FIND):
            self.transport.sendto(json.dumps(dict(self.me(), rindr=1)).encode(), addr)


# ---------- the program ----------

def accelerator_command(base):
    origins = list(TRUSTED) + [origin_of(base or PUBLIC)]
    return [ACCELERATOR] + [x for o in origins if o for x in ('--allow-origin', o)]


class Program:
    def __init__(self, args):
        self.a = args
        self.windows = []          # browser processes
        self.pages = set()         # the pages' message sockets
        self.started = time.monotonic()
        self.token = secrets.token_hex(16)
        self.port = 0
        self.origins = set()
        self.watching = False
        self.nodes = None          # the nodes found (farm.watch)
        self.offers = {}           # node: id → future of the page's answer
        self.next_offer = 1
        self.node_busy = False
        self.manager_page = None   # the manager page's channel "relay"
        self.ever_attached = False
        self.viewers = {}          # manager: viewer id → WebSocket
        self.next_viewer = 1
        self.accelerator = None    # the process of accel/rindr-accel (hardware ray tracing available)

    # --- HQ accelerator ---
    async def start_accelerator(self):
        """accel/rindr-accel: up when it names its port; it ends by itself without ray tracing cores (code 3)"""
        if self.a.no_accelerator or not os.access(ACCELERATOR, os.X_OK):
            return
        cmd = accelerator_command(self.a.base) + ['--parent']
        try:
            proc = await asyncio.create_subprocess_exec(*cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                                        stderr=subprocess.STDOUT, start_new_session=not console)
        except OSError as e:
            log(f'HQ accelerator: could not start ({e})')
            return
        self.accelerator = proc
        ready = asyncio.get_running_loop().create_future()

        async def output():
            async for line in proc.stdout:
                text = line.decode(errors='replace').rstrip()
                log(text)
                if text.startswith('Browser tabs:') and not ready.done():
                    ready.set_result(True)
            await proc.wait()
            self.accelerator = None
            if not ready.done():
                ready.set_result(False)
            else:
                log('HQ accelerator ended - HQ goes on in the browser')
        self.accelerator_output = asyncio.create_task(output())
        try:
            up = await asyncio.wait_for(asyncio.shield(ready), 10)
        except asyncio.TimeoutError:
            up = False
            proc.terminate()
        if not up:
            self.accelerator = None
            log('HQ accelerator not available - HQ in the browser')

    # --- windows ---
    def url_with_bridge(self, url):
        base, _, tail = url.partition('#')
        base += ('&' if '?' in base else '?') + ('native&' if self.accelerator else '') + f'bridge={self.port}.{self.token}'
        return base + ('#' + tail if tail else '')

    def pairing_page(self, line):
        """a pasted line: (url, kind) of its window, or ('', '') when it is no pairing link"""
        line = re.sub(r'\s+', '', line)
        client = 'render-client' in line
        engine = not client and 'engine' in line
        if not (client or engine) or '#pair=' not in line:
            return '', ''
        kind = 'client' if client else 'engine'
        # --base: the same pairing code on the page of that address; a link of an unknown address: only its code, on the
        # own RINDR address (a link must not open any site in a window of this program – its pages reach the program and,
        # without the browser's question, the local network)
        if self.a.base or not self.trusted(origin_of(line)):
            app = self.a.base or PUBLIC
            b = app + ('&' if '?' in app else '?') + ('render-client' if client else 'engine')
            if self.a.base and '?' in self.a.base:
                b = self.a.base
            line = b + line[line.index('#pair='):]
        return line, kind

    def trusted(self, origin):
        return bool(origin) and (origin_matches(origin, TRUSTED) or origin == origin_of(self.a.base or PUBLIC))

    def command(self, url, kind):
        profile = os.path.join(DATA, kind)
        cmd = [self.browser, f'--user-data-dir={profile}', f'--app={url}',
               # WebGPU over Vulkan (Chromium 159: enough without --enable-unsafe-webgpu, which puts a warning bar into every
               # window – only with --unsafe-webgpu, for browsers that need it)
               '--enable-features=Vulkan,AggressiveShaderCacheLimits', '--ignore-gpu-blocklist',
               '--force_high_performance_gpu', '--use-webgpu-power-preference=default-high-performance',
               '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling',
               # (the page reaches this program on 127.0.0.1 – no question to the user in this window of its own)
               '--disable-features=LocalNetworkAccessChecks',
               '--gpu-disk-cache-size-kb=3072',   # WebGPU's shader cache: see notes/render-split.md (WebView2 of the exe)
               '--no-first-run', '--no-default-browser-check', '--window-size=1600,900']
        # a Wayland session: the window over X11 (XWayland) – the browser's Wayland windows and Vulkan do not go together
        # (empty window, garbage when moved; the browser says so: "--ozone-platform=wayland is not compatible with Vulkan")
        if os.environ.get('WAYLAND_DISPLAY') and os.environ.get('DISPLAY'):
            cmd.append('--ozone-platform=x11')
        if self.a.unsafe_webgpu:
            cmd.append('--enable-unsafe-webgpu')
        if self.a.debug_port:
            cmd.append(f'--remote-debugging-port={self.a.debug_port}')
        return cmd

    def open(self, url, kind):
        # (the program's token only to RINDR pages – pairing_page sees to it; --base may name an address of its own)
        if self.trusted(origin_of(url)):
            url = self.url_with_bridge(url)
            self.origins.add(origin_of(url))
        os.makedirs(os.path.join(DATA, kind), exist_ok=True)
        try:
            out = None if console else sys.stdout   # (no terminal: the browser's messages into the log as well)
            self.windows.append(subprocess.Popen(self.command(url, kind), stdin=subprocess.DEVNULL, stdout=out, stderr=out,
                                                 start_new_session=not console))
        except OSError as e:
            fail(f'Could not start the browser ({e}).')
            return False
        return True

    # --- the pages ---
    def accept_page(self, path, query, origin):
        known = origin.lower() in self.origins
        if not hmac.compare_digest(query.get('token', [''])[0].encode(), self.token.encode()) or not known:
            if not known:
                print(f'refused a page of {origin or "unknown origin"} (not an opened address)', file=sys.stderr)
            return 0
        return BRIDGE_MAX if path.startswith('/rindr-host') else 0

    async def serve_page(self, reader, writer):
        ws = await handshake(reader, writer, self.accept_page)
        if not ws:
            return
        name = ws.path[len('/rindr-host/'):] if ws.path.startswith('/rindr-host/') else ''
        if name == 'relay':
            await self.attach_manager_page(ws)
            return
        if name:
            await ws.close()
            return
        self.pages.add(ws)
        try:
            while (m := await ws.recv()) is not None:
                if not m[0]:
                    try:
                        h = json.loads(m[1])
                    except ValueError:
                        continue
                    if isinstance(h, dict):
                        asyncio.create_task(self.on_message(ws, h))
        finally:
            self.pages.discard(ws)

    def on_nodes(self, nodes):
        self.nodes = nodes
        asyncio.create_task(self.broadcast({'op': 'farm.nodes', 'nodes': nodes}))

    async def post(self, ws, msg):
        await ws.send_text(json.dumps(msg))

    async def broadcast(self, msg):
        for ws in list(self.pages):
            await self.post(ws, msg)

    async def on_message(self, ws, h):
        op = h.get('op')
        if op == 'open':
            url, kind = self.pairing_page(str(h.get('url', '')))
            r = {'op': 'opened', 'req': h.get('req')}
            if not url:
                r['error'] = 'invalid'
            elif self.open(url, kind):
                r['kind'] = kind
                log(f'{"Render client" if kind == "client" else "Engine"} window opened')
            else:
                r['error'] = 'browser'
            await self.post(ws, r)
        elif op == 'farm.watch':
            if not self.watching:
                self.watching = True
                asyncio.create_task(watch(self.on_nodes))
            elif self.nodes is not None:   # (a page loaded anew: the list now, not only at the next change)
                await self.post(ws, {'op': 'farm.nodes', 'nodes': self.nodes})
        elif op == 'farm.pair':
            answer, error = await pair(str(h.get('address', '')), str(h.get('offer', '')), self.a.farm)
            r = {'op': 'farm.paired', 'req': h.get('req')}
            r.update({'error': error} if error else {'answer': answer})
            await self.post(ws, r)
        elif op == 'farm.answer':
            f = self.offers.pop(h.get('id'), None)
            if f and not f.done():
                f.set_result((str(h.get('answer') or ''), str(h.get('error') or '')))
        elif op == 'farm.busy':
            self.node_busy = bool(h.get('busy'))

    # --- render node ---
    async def serve_node(self, gpu):
        loop = asyncio.get_running_loop()
        me = lambda: {'id': node_id, 'name': self.name, 'gpu': gpu, 'rt': bool(self.accelerator), 'locked': bool(self.a.farm), 'busy': self.node_busy}
        node_id = secrets.token_hex(6)
        try:
            await loop.create_datagram_endpoint(lambda: NodeAnswers(me), local_addr=('0.0.0.0', FARM_PORT))
            # (TCP with SO_REUSEADDR: a restart right after a pairing finds the port in TIME_WAIT; Linux allows no second
            # listener anyway – a second node fails at the UDP port before)
            await asyncio.start_server(self.serve_pairing, '0.0.0.0', FARM_PORT, reuse_address=True)
        except OSError:
            return False
        return True

    async def serve_pairing(self, reader, writer):
        def reply(answer, error):
            writer.write((json.dumps({'error': error} if error else {'answer': answer}) + '\n').encode())
        try:
            h = json.loads(await read_line(reader, 120))
            offer = str(h.get('offer') or '')
            if h.get('op') != 'pair' or not offer:
                reply('', 'bad request')
            elif self.a.farm and not hmac.compare_digest(str(h.get('auth') or ''), proof(self.a.farm, offer)):
                reply('', 'password')
            elif self.node_busy:
                reply('', 'busy')
            elif not self.pages:
                reply('', 'no page')
            else:
                oid = self.next_offer
                self.next_offer += 1
                f = asyncio.get_running_loop().create_future()
                self.offers[oid] = f
                await self.broadcast({'op': 'farm.pair', 'id': oid, 'offer': offer})
                try:
                    answer, error = await asyncio.wait_for(f, 60)
                except asyncio.TimeoutError:
                    self.offers.pop(oid, None)
                    answer, error = '', 'timeout'
                reply(answer, error)
                peer = writer.get_extra_info('peername')
                log(f'Pairing from {peer[0] if peer else "?"}: ' + ('answered' if answer else error))
            await writer.drain()
        except Exception as e:
            try:
                reply('', str(e) or 'bad request')
                await writer.drain()
            except Exception:
                pass
        finally:
            writer.close()

    # --- render manager (manager.cpp) ---
    async def to_page(self, vid, kind, payload=b''):
        p = self.manager_page
        return bool(p) and await p.send_binary(struct.pack('<IB', vid, kind) + payload)

    async def serve_viewer(self, reader, writer):
        ws = await handshake(reader, writer, lambda path, q, o: MANAGER_MAX if path == '/rindr-manager' else 0)
        if not ws:
            return
        if not self.manager_page:   # no manager page: starting, reloading – or its RINDR knows no manager page (--base)
            never = not self.ever_attached and time.monotonic() - self.started > PAGE_WAIT
            await ws.send_text('{"type":"unavailable","reason":"no-page"}' if never else '{"type":"unavailable"}')
            await ws.close()
            return
        vid = self.next_viewer
        self.next_viewer += 1
        self.viewers[vid] = ws
        origin = ''.join(c for c in ws.origin if c not in '"\\' and ord(c) >= 0x20)
        await self.to_page(vid, 0, json.dumps({'address': ws.address, 'origin': origin}).encode())
        while (m := await ws.recv()) is not None:
            await self.to_page(vid, 2 if m[0] else 1, m[1])
        self.viewers.pop(vid, None)
        await self.to_page(vid, 3)
        await ws.close()

    async def attach_manager_page(self, page):
        self.manager_page = page
        self.ever_attached = True
        for ws in list(self.viewers.values()):   # (connected before a reload: they connect anew)
            await ws.close()
        while (m := await page.recv()) is not None:
            f = m[1]
            if len(f) < 5:
                continue
            vid, kind = struct.unpack('<IB', f[:5])
            ws = self.viewers.get(vid)
            if not ws:
                continue   # (gone meanwhile)
            if kind == 1:
                await ws.send_text(f[5:].decode(errors='replace'))
            elif kind == 2:
                await ws.send_binary(f[5:])
            elif kind == 3:
                await ws.close()
        if self.manager_page is page:
            self.manager_page = None

    async def page_wait(self):
        await asyncio.sleep(PAGE_WAIT)
        if not self.ever_attached:
            print('render manager: the manager page did not connect - does the RINDR at --base have the render manager?', file=sys.stderr)

    # --- run ---
    async def run(self, first_url, first_kind):
        server = await asyncio.start_server(self.serve_page, '127.0.0.1', 0)
        self.port = server.sockets[0].getsockname()[1]
        await self.start_accelerator()
        if self.a.node:
            if not await self.serve_node(self.gpu):
                return fail(f'Another render node runs on this computer already (port {FARM_PORT} taken).')
            log(f'Render node "{self.name}" ({self.gpu or "GPU unknown"}) - viewers in this network find it '
                f'(Settings > Distributed Rendering). '
                + ('Farm password set.' if self.a.farm else 'No farm password: every RINDR in this network may use it.'))
        elif self.a.manager:
            try:
                await asyncio.start_server(self.serve_viewer, '0.0.0.0', MANAGER_PORT, reuse_address=True)
            except OSError:
                return fail(f'Another render manager runs on this computer already (port {MANAGER_PORT} taken).')
            asyncio.create_task(self.page_wait())
            log(f'Render manager - viewers in this network send their jobs to this computer, port {MANAGER_PORT}.')
        if not self.open(first_url, first_kind):
            return 1
        log({'app': 'RINDR', 'client': 'Render client', 'engine': 'Engine', 'node': 'Render node',
             'manager': 'Render manager'}[first_kind] + f' window opened ({self.browser}).')
        if console:
            log('More pairing links can be pasted here. Ctrl+C or closing the windows ends it.')
            threading.Thread(target=self.read_links, args=(asyncio.get_running_loop(),), daemon=True).start()
        # closing the last window ends the program (a browser already running with that profile takes the window over
        # and its process ends at once: then the pages' connections count)
        while True:
            await asyncio.sleep(1)
            self.windows = [w for w in self.windows if w.poll() is None]
            if not self.windows and not self.pages and not self.manager_page and time.monotonic() - self.started > GRACE:
                return 0

    def read_links(self, loop):
        for line in sys.stdin:
            if not line.strip():
                continue
            url, kind = self.pairing_page(line)
            if not url:
                log('Not a pairing link (it contains ?engine or ?render-client and #pair=).')
            else:
                loop.call_soon_threadsafe(self.open, url, kind)


def main():
    argv = sys.argv[1:]

    class A:
        link = base = farm = debug_port = ''
        node = manager = print = list_gpus = unsafe_webgpu = no_accelerator = service = False
    a = A()
    i = 0
    while i < len(argv):
        x = argv[i]
        nxt = argv[i + 1] if i + 1 < len(argv) else ''
        if x == '--gpus':
            a.list_gpus = True
        elif x == '--print':
            a.print = True
        elif x == '--node':
            a.node = True
        elif x == '--manager':
            a.manager = True
        elif x == '--unsafe-webgpu':
            a.unsafe_webgpu = True
        elif x == '--service':
            a.service = True
        elif x == '--no-accelerator':
            a.no_accelerator = True
        elif x == '--viewer':
            pass
        elif x in ('--base', '--farm', '--debug-port'):
            setattr(a, x[2:].replace('-', '_'), nxt)
            i += 1
        elif x in ('-h', '--help'):
            head = open(__file__, encoding='utf-8').read().split('\nimport ', 1)[0].splitlines()[1:]
            log('\n'.join(l[2:] for l in head))
            return 0
        else:
            a.link = x
        i += 1

    if a.service:
        if not os.access(ACCELERATOR, os.X_OK):
            return fail('The HQ accelerator is not built (clients/linux/native/build.sh).')
        os.execv(ACCELERATOR, accelerator_command(a.base))

    # (double click: no terminal – the output into the log, one per role: a node and RINDR may run at the same time)
    if not console and not a.print and not a.list_gpus:
        os.makedirs(DATA, exist_ok=True)
        role = '-node' if a.node else '-manager' if a.manager else ''
        sys.stdout = sys.stderr = open(os.path.join(DATA, f'log{role}.txt'), 'w', buffering=1, encoding='utf-8')
    gpu = '' if a.print else gpus()
    if a.list_gpus:
        return 0

    p = Program(a)
    p.gpu, p.name = gpu, socket.gethostname()
    p.browser = os.environ.get('RINDR_BROWSER') or next((b for b in BROWSERS if shutil.which(b)), '')
    if not p.browser:
        return fail('RINDR needs a Chromium-based browser with WebGPU - none was found (or set RINDR_BROWSER).')

    app = a.base or PUBLIC
    q = '&' if '?' in app else '?'
    if a.link:
        url, kind = p.pairing_page(a.link)
        if not url:
            return fail('This is not a pairing link (it contains ?engine or ?render-client and #pair=).')
    elif a.node:
        url, kind = app + q + 'render-client=' + re.sub(r'[^\w.-]', '-', p.name) + '&node', 'node'
    elif a.manager:
        url, kind = app + q + 'manager', 'manager'
    else:
        url, kind = app, 'app'
    if a.print:
        p.port = 0
        log(' '.join(shlex.quote(c) for c in p.command(p.url_with_bridge(url), kind)))
        return 0
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    try:
        code = asyncio.run(p.run(url, kind))
    except KeyboardInterrupt:
        code = 0
    finally:
        for w in p.windows:
            if w.poll() is None:
                w.terminate()
        if p.accelerator:
            try:
                p.accelerator.terminate()
            except ProcessLookupError:
                pass
    return code


if __name__ == '__main__':
    sys.exit(main())
