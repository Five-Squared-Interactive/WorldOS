# Copyright (c) 2019-2026 Five Squared Interactive
# SPDX-License-Identifier: MIT
"""The process:python runner: the program the host starts for a Python plugin.

It reads one start line from standard input, connects to the plugin bus with
that launch's credential, builds the plugin's context, imports the entry
module and calls its start(ctx). When start has returned and every
subscription it made is in force, it announces the plugin ready.

Standard input stays open after the start line. When it closes, the host is
gone, and the runner exits rather than outlive it.

Everything here is the standard library, the MQTT client included, so a
plugin with no requirements needs nothing installed and its environment can
be made with no network. The client speaks only what the plugin bus uses:
MQTT 3.1.1, clean session, QoS 0, no will, no retained messages.

A handler is a plain function. Each call runs on a thread of its own, so a
handler that waits on a long computation does not hold up the next request
or the plugin's own calls to the host.
"""

import base64
import importlib.util
import json
import os
import secrets
import socket
import struct
import sys
import threading
import time
from urllib.parse import urlparse

# The largest payload the bus carries, envelope included.
MAX_MESSAGE_BYTES = 12 * 1024 * 1024
# The most bytes a plugin holds for visitors under one name: what crosses the bus in one message, as base64.
MAX_DATA_BYTES = 8 * 1024 * 1024
# How often standard input is looked at, on Windows, to learn that the host has gone.
STDIN_LOOK_S = 0.2
# How long a call to the host's world may take.
WORLD_TIMEOUT_MS = 30_000
DEFAULT_TIMEOUT_MS = 30_000
KEEPALIVE_S = 60

_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz"


def new_id():
    """128 random bits in [a-z0-9]: unguessable, and safe as a topic segment."""
    n = secrets.randbits(128)
    out = ""
    while n:
        n, r = divmod(n, 36)
        out = _ALPHABET[r] + out
    return out.rjust(25, "0")


class BusError(Exception):
    """An error reply, as the asker sees it."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def _encode_default(value):
    if isinstance(value, (bytes, bytearray, memoryview)):
        return {"$bytes": base64.b64encode(bytes(value)).decode("ascii")}
    raise TypeError("the plugin bus carries JSON; a %s does not survive it" % type(value).__name__)


def _decode_hook(obj):
    if len(obj) == 1 and isinstance(obj.get("$bytes"), str):
        return base64.b64decode(obj["$bytes"])
    return obj


def to_wire(envelope):
    payload = json.dumps(envelope, default=_encode_default, separators=(",", ":"), allow_nan=False).encode("utf-8")
    if len(payload) > MAX_MESSAGE_BYTES:
        raise BusError("INVALID_RECORD", "a message on the plugin bus is at most %d bytes" % MAX_MESSAGE_BYTES)
    return payload


def from_wire(payload):
    return json.loads(payload.decode("utf-8"), object_hook=_decode_hook)


def topic_matches(pattern, topic):
    """MQTT topic-filter matching: + is one segment, a final # is the rest."""
    f = pattern.split("/")
    t = topic.split("/")
    for i, seg in enumerate(f):
        if seg == "#":
            return i == len(f) - 1
        if i >= len(t):
            return False
        if seg != "+" and seg != t[i]:
            return False
    return len(f) == len(t)


def _string(text):
    raw = text.encode("utf-8")
    return struct.pack("!H", len(raw)) + raw


def _packet(first_byte, body):
    n = len(body)
    length = bytearray()
    while True:
        digit = n % 128
        n //= 128
        length.append(digit | 0x80 if n else digit)
        if not n:
            break
    return bytes([first_byte]) + bytes(length) + body


class Mqtt:
    """The part of MQTT 3.1.1 the plugin bus uses, over one TCP connection."""

    def __init__(self, url, username, password, on_message, on_lost):
        target = urlparse(url)
        self._sock = socket.create_connection((target.hostname, target.port or 1883), timeout=10)
        self._sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        self._write = threading.Lock()
        self._on_message = on_message
        self._on_lost = on_lost
        self._acks = {}
        self._next_packet_id = 1
        self._closed = False
        # Clean session, a username and a password, and no will: the broker refuses a client that has one.
        flags = 0x02 | 0x80 | 0x40
        body = _string("MQTT") + bytes([4, flags]) + struct.pack("!H", KEEPALIVE_S) + _string(username) + _string(username) + _string(password)
        self._sock.sendall(_packet(0x10, body))
        kind, ack = self._read_packet()
        if kind != 0x20 or len(ack) < 2 or ack[1] != 0:
            raise ConnectionError("the plugin bus refused the connection (code %s)" % (ack[1] if len(ack) > 1 else "?"))
        self._sock.settimeout(None)
        threading.Thread(target=self._read_loop, name="bus-reader", daemon=True).start()
        threading.Thread(target=self._ping_loop, name="bus-keepalive", daemon=True).start()

    def _read_exactly(self, n):
        chunks = []
        while n > 0:
            chunk = self._sock.recv(min(n, 1 << 16))
            if not chunk:
                raise ConnectionError("the plugin bus closed the connection")
            chunks.append(chunk)
            n -= len(chunk)
        return b"".join(chunks)

    def _read_packet(self):
        first = self._read_exactly(1)[0]
        length = 0
        shift = 0
        while True:
            digit = self._read_exactly(1)[0]
            length |= (digit & 0x7F) << shift
            if not digit & 0x80:
                break
            shift += 7
            if shift > 21:
                raise ConnectionError("a malformed packet length")
        if length > MAX_MESSAGE_BYTES + 65536:
            raise ConnectionError("a packet larger than the bus carries")
        return first & 0xF0, (self._read_exactly(length) if length else b"")

    def _read_loop(self):
        try:
            while True:
                kind, body = self._read_packet()
                if kind == 0x30:
                    n = struct.unpack("!H", body[:2])[0]
                    self._on_message(body[2 : 2 + n].decode("utf-8"), body[2 + n :])
                elif kind == 0x90:
                    packet_id = struct.unpack("!H", body[:2])[0]
                    waiter = self._acks.pop(packet_id, None)
                    if waiter:
                        waiter["granted"] = list(body[2:])
                        waiter["event"].set()
        except Exception as error:  # the connection is gone, whatever the reason
            if not self._closed:
                self._on_lost(error)

    def _ping_loop(self):
        while not self._closed:
            time.sleep(KEEPALIVE_S / 3)
            try:
                self._send(_packet(0xC0, b""))
            except OSError:
                return

    def _send(self, data):
        with self._write:
            self._sock.sendall(data)

    def publish(self, topic, payload):
        self._send(_packet(0x30, _string(topic) + payload))

    def subscribe(self, pattern, timeout_s=10):
        """Subscribes and waits for the broker's answer. Raises if it is refused."""
        with self._write:
            packet_id = self._next_packet_id
            self._next_packet_id = packet_id % 0xFFFF + 1
            waiter = {"event": threading.Event(), "granted": None}
            self._acks[packet_id] = waiter
            self._sock.sendall(_packet(0x82, struct.pack("!H", packet_id) + _string(pattern) + b"\x00"))
        if not waiter["event"].wait(timeout_s):
            raise TimeoutError("the plugin bus did not answer a subscription to %s" % pattern)
        if 0x80 in (waiter["granted"] or [0x80]):
            raise PermissionError("the plugin bus refused a subscription to %s" % pattern)

    def close(self):
        self._closed = True
        try:
            self._send(_packet(0xE0, b""))
        except OSError:
            pass
        try:
            self._sock.close()
        except OSError:
            pass


class Bus:
    """The plugin's side of the bus's wire convention."""

    def __init__(self, start, on_lost):
        self.username = start["bus"]["username"]
        self._me = self.username.replace(":", "-")
        self._subscribers = []
        self._handlers = {}
        self._pending = {}
        self._lock = threading.Lock()
        self._mqtt = Mqtt(start["bus"]["url"], self.username, start["bus"]["password"], self._on_message, on_lost)
        # The inbox first, by wildcard, so no reply can arrive before its subscription.
        self._inbox = "wos/reply/%s/+" % self._me
        self._mqtt.subscribe(self._inbox)

    def _on_message(self, topic, payload):
        try:
            env = from_wire(payload)
        except ValueError:
            return
        if not isinstance(env, dict):
            return
        if isinstance(env.get("ok"), bool) and isinstance(env.get("id"), str):
            if not topic_matches(self._inbox, topic):
                return
            with self._lock:
                waiter = self._pending.pop(env["id"], None)
            if waiter:
                waiter["reply"] = env
                waiter["event"].set()
            return
        if isinstance(env.get("id"), str) and isinstance(env.get("reply_to"), str):
            with self._lock:
                fn = next((f for pattern, f in self._handlers.items() if topic_matches(pattern, topic)), None)
            if fn:
                threading.Thread(target=self._answer, args=(fn, env), daemon=True).start()
            return
        if "body" in env:
            with self._lock:
                listeners = [cb for pattern, cb in self._subscribers if topic_matches(pattern, topic)]
            for cb in listeners:
                threading.Thread(target=cb, args=(env["body"],), daemon=True).start()

    def _answer(self, fn, env):
        try:
            reply = {"id": env["id"], "ok": True, "body": fn(env.get("body"))}
            payload = to_wire(reply)
        except Exception as error:
            # A coded error keeps its code, so a handler relaying the world's FORBIDDEN is answered FORBIDDEN.
            code = getattr(error, "code", None)
            payload = to_wire({"id": env["id"], "ok": False, "error": {"code": code if isinstance(code, str) else "PLUGIN_ERROR", "message": str(error)}})
        self._mqtt.publish(env["reply_to"], payload)

    def publish(self, topic, body=None):
        self._mqtt.publish(topic, to_wire({"body": body}))

    def subscribe(self, topic, cb):
        entry = (topic, cb)
        with self._lock:
            self._subscribers.append(entry)
        self._mqtt.subscribe(topic)

        def cancel():
            with self._lock:
                if entry in self._subscribers:
                    self._subscribers.remove(entry)

        return cancel

    def request(self, topic, body=None, timeout_ms=DEFAULT_TIMEOUT_MS):
        request_id = new_id()
        waiter = {"event": threading.Event(), "reply": None}
        payload = to_wire({"id": request_id, "reply_to": "wos/reply/%s/%s" % (self._me, request_id), "body": body})
        with self._lock:
            self._pending[request_id] = waiter
        self._mqtt.publish(topic, payload)
        if not waiter["event"].wait(timeout_ms / 1000):
            with self._lock:
                self._pending.pop(request_id, None)
            raise BusError("TIMEOUT", "request to %s timed out after %d ms" % (topic, timeout_ms))
        reply = waiter["reply"]
        if reply["ok"]:
            return reply.get("body")
        error = reply.get("error") or {}
        raise BusError(str(error.get("code", "PLUGIN_ERROR")), str(error.get("message", "")))

    def handle(self, topic, fn):
        with self._lock:
            if topic in self._handlers:
                raise ValueError("%s already has a handler in this plugin" % topic)
            self._handlers[topic] = fn
        self._mqtt.subscribe(topic)

        def cancel():
            with self._lock:
                self._handlers.pop(topic, None)

        return cancel

    def close(self):
        self._mqtt.close()


class _Log:
    def __init__(self):
        self._lock = threading.Lock()

    def _line(self, level, msg, detail):
        entry = {"level": level, "msg": str(msg)}
        if detail is not None:
            entry["detail"] = detail
        with self._lock:
            sys.stdout.write(json.dumps(entry, default=str) + "\n")
            sys.stdout.flush()

    def debug(self, msg, detail=None):
        self._line("debug", msg, detail)

    def info(self, msg, detail=None):
        self._line("info", msg, detail)

    def warn(self, msg, detail=None):
        self._line("warn", msg, detail)

    def error(self, msg, detail=None):
        self._line("error", msg, detail)


class _World:
    def __init__(self, bus):
        self._bus = bus

    def snapshot(self):
        return self._bus.request("wos/host/world/snapshot", {}, WORLD_TIMEOUT_MS)

    def put(self, path, record, precondition=None):
        body = {"path": path, "record": record}
        if precondition is not None:
            body["precondition"] = precondition
        return self._bus.request("wos/host/world/put", body, WORLD_TIMEOUT_MS)

    def delete(self, path, precondition=None):
        body = {"path": path}
        if precondition is not None:
            body["precondition"] = precondition
        return self._bus.request("wos/host/world/delete", body, WORLD_TIMEOUT_MS)


class _Requests:
    def __init__(self, bus, name):
        self._bus = bus
        self._name = name

    def handle(self, verb, fn):
        """Answers visitors' requests for one verb: fn(request) returns {"status": ..., "body": ...}."""
        return self._bus.handle("wos/plugin/%s/request/%s" % (self._name, verb), fn)


class _Visitors:
    def __init__(self, bus):
        self._bus = bus

    def publish(self, topic, body=None):
        return self._bus.request("wos/host/visitors/publish", {"topic": topic, "body": body}, WORLD_TIMEOUT_MS)


class _Files:
    def __init__(self, bus):
        self._bus = bus

    def put(self, name, data, kind):
        """Publishes a file. kind is one of json, csv, txt, png, jpg, webp, glb. Returns {"ref", "sha256", "size"}."""
        if not isinstance(data, (bytes, bytearray, memoryview)):
            raise TypeError("a published file's bytes are bytes, not %s" % type(data).__name__)
        return self._bus.request("wos/host/files/put", {"name": str(name), "type": kind, "bytes": bytes(data)}, WORLD_TIMEOUT_MS)


class _Data:
    def __init__(self, bus):
        self._bus = bus

    def put(self, name, data):
        """Holds bytes for visitors under a name the manifest declares, in place of what was held. Returns {"size"}."""
        if not isinstance(data, (bytes, bytearray, memoryview)):
            raise TypeError("data is bytes, not %s" % type(data).__name__)
        data = bytes(data)
        # Refused here, with the reason: sent, bytes past the bus's own limit would close this plugin's connection.
        if len(data) > MAX_DATA_BYTES:
            raise BusError("INVALID_RECORD", "data under one name is at most %d bytes, not %d" % (MAX_DATA_BYTES, len(data)))
        return self._bus.request("wos/host/data/put", {"name": str(name), "bytes": data}, WORLD_TIMEOUT_MS)


class Context:
    def __init__(self, start, bus):
        self.log = _Log()
        self.config = start.get("config") or {}
        self.bus = bus
        self.world = _World(bus)
        self.requests = _Requests(bus, start["name"])
        self.visitors = _Visitors(bus)
        self.files = _Files(bus)
        self.data = _Data(bus)


def _load(entry):
    folder = os.path.dirname(entry)
    # The plugin's own folder, so its entry can import the modules beside it.
    sys.path.insert(0, folder)
    spec = importlib.util.spec_from_file_location("plugin_entry", entry)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def run(start):
    def lost(error):
        sys.stderr.write("the plugin bus was lost: %s\n" % error)
        sys.stderr.flush()
        os._exit(1)

    bus = Bus(start, lost)
    module = _load(start["entry"])
    if not callable(getattr(module, "start", None)):
        raise RuntimeError("%s defines no start(ctx)" % start["entry"])

    def stop(_body):
        # The polite stop: run the module's stop(), reply, then leave.
        if callable(getattr(module, "stop", None)):
            module.stop()

        def leave():
            time.sleep(0.05)
            bus.close()
            os._exit(0)

        threading.Thread(target=leave, daemon=True).start()
        return None

    bus.handle("wos/host/stop/%s" % start["name"], stop)
    module.start(Context(start, bus))
    # Every subscription above was acknowledged before its call returned, so the handlers are live.
    bus.publish("wos/host/ready/%s" % start["name"], None)


def _wait_for_stdin_to_close():
    """Returns once standard input is closed, without leaving a read waiting on it.

    A read that waits on standard input holds it against everything else: the C runtime keeps a lock on the
    descriptor for as long as the read waits, and on Windows the system makes other questions about the same pipe
    wait too. A library that only looks at standard input as it is imported (numpy does) would then wait for as
    long as the host stays up, and the plugin would never be ready. So on Windows the pipe is looked at, never
    read while empty: a look answers at once, and fails once the host's end is closed.
    """
    if os.name == "nt":
        try:
            import ctypes
            import msvcrt
            from ctypes import wintypes

            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            kernel32.PeekNamedPipe.argtypes = [wintypes.HANDLE, wintypes.LPVOID, wintypes.DWORD, wintypes.LPDWORD, wintypes.LPDWORD, wintypes.LPDWORD]
            kernel32.PeekNamedPipe.restype = wintypes.BOOL
            kernel32.ReadFile.argtypes = [wintypes.HANDLE, wintypes.LPVOID, wintypes.DWORD, wintypes.LPDWORD, wintypes.LPVOID]
            kernel32.ReadFile.restype = wintypes.BOOL
            handle = msvcrt.get_osfhandle(0)
            waiting = wintypes.DWORD(0)
            if kernel32.PeekNamedPipe(handle, None, 0, None, ctypes.byref(waiting), None):
                while True:
                    if waiting.value:
                        # Whatever the host wrote is read and dropped; these bytes are there, so this does not wait.
                        dropped = ctypes.create_string_buffer(min(waiting.value, 65536))
                        got = wintypes.DWORD(0)
                        if not kernel32.ReadFile(handle, dropped, len(dropped), ctypes.byref(got), None) or got.value == 0:
                            return
                    else:
                        time.sleep(STDIN_LOOK_S)
                    if not kernel32.PeekNamedPipe(handle, None, 0, None, ctypes.byref(waiting), None):
                        return
            # Not a pipe that can be looked at: read it, as elsewhere.
        except Exception:
            pass
    while True:
        try:
            if not os.read(0, 65536):
                return
        except OSError:
            return


def main():
    line = sys.stdin.readline()
    if not line:
        return 0

    def watch_stdin():
        # The host closed our standard input: it stopped or died. Do not outlive it.
        _wait_for_stdin_to_close()
        os._exit(0)

    threading.Thread(target=watch_stdin, name="stdin", daemon=True).start()
    try:
        run(json.loads(line))
    except Exception:
        import traceback

        traceback.print_exc()
        sys.stderr.flush()
        os._exit(1)
    threading.Event().wait()
    return 0


if __name__ == "__main__":
    sys.exit(main())
