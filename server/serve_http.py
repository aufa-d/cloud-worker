"""
GGXView stdlib ThreadingHTTPServer -> ASGI server runner.
Uses Python's standard http.server.ThreadingHTTPServer (same blocking TCP socket
stack as `python -m http.server`) with explicit Content-Length & Connection: close,
avoiding uvicorn / Windows ProactorEventLoop IOCP / HTTP keep-alive stalls on
external WAN networks while preserving full FastAPI/Starlette compatibility
(including HTTP 206 byte-range audio/video seeking, HEAD, ETag/304, and streaming).
"""

from __future__ import annotations

import argparse
import asyncio
import http.server
import os
import queue
import signal
import socket
import sys
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import unquote

ROOT_DIR = Path(__file__).resolve().parent.parent
SERVER_DIR = Path(__file__).resolve().parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))
if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))

from server.app import app as asgi_app

_HOP_BY_HOP = frozenset({
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailers",
    "transfer-encoding",
    "upgrade",
})
_WRITE_CHUNK_SIZE = 32768
_SENTINEL = object()


class _ASGILoopRunner:
    """Runs FastAPI/Starlette ASGI coroutines on a dedicated SelectorEventLoop thread."""

    def __init__(self, app: Any) -> None:
        self.app = app
        self.loop = asyncio.SelectorEventLoop()
        self._thread = threading.Thread(target=self._run_loop, name="ggx-asgi-loop", daemon=True)
        self._startup_done = threading.Event()
        self._startup_err: Optional[BaseException] = None
        self._shutdown_event: Optional[asyncio.Event] = None
        self._lifespan_task: Optional[asyncio.Future] = None

    def _run_loop(self) -> None:
        asyncio.set_event_loop(self.loop)
        self.loop.run_forever()

    def start(self) -> None:
        self._thread.start()
        self._lifespan_task = asyncio.run_coroutine_threadsafe(self._run_lifespan(), self.loop)
        if not self._startup_done.wait(timeout=30):
            raise TimeoutError("ASGI lifespan startup timed out")
        if self._startup_err is not None:
            raise self._startup_err

    async def _run_lifespan(self) -> None:
        self._shutdown_event = asyncio.Event()
        in_queue: asyncio.Queue = asyncio.Queue()
        await in_queue.put({"type": "lifespan.startup"})

        async def receive() -> Dict[str, Any]:
            return await in_queue.get()

        async def send(msg: Dict[str, Any]) -> None:
            mtype = msg.get("type")
            if mtype == "lifespan.startup.complete":
                self._startup_done.set()
            elif mtype == "lifespan.startup.failed":
                self._startup_err = RuntimeError(msg.get("message") or "ASGI startup failed")
                self._startup_done.set()
            elif mtype == "lifespan.shutdown.complete":
                pass

        scope = {"type": "lifespan", "asgi": {"version": "3.0", "spec_version": "2.0"}}
        try:
            task = asyncio.create_task(self.app(scope, receive, send))
            await self._shutdown_event.wait()
            await in_queue.put({"type": "lifespan.shutdown"})
            await asyncio.wait_for(task, timeout=10)
        except Exception as exc:
            if not self._startup_done.is_set():
                self._startup_err = exc
                self._startup_done.set()

    def stop(self) -> None:
        try:
            if self._shutdown_event is not None:
                self.loop.call_soon_threadsafe(self._shutdown_event.set)
            if self._lifespan_task is not None:
                self._lifespan_task.result(timeout=5)
        except Exception:
            pass
        try:
            self.loop.call_soon_threadsafe(self.loop.stop)
            self._thread.join(timeout=3)
        except Exception:
            pass


class GGXThreadingHTTPServer(http.server.ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True
    request_queue_size = 128

    def __init__(
        self,
        server_address: Tuple[str, int],
        handler_cls: Any,
        asgi_runner: _ASGILoopRunner,
        bind_host: str,
        bind_port: int,
        protocol_version: str = "HTTP/1.1",
        quiet: bool = False,
    ) -> None:
        self.asgi_runner = asgi_runner
        self.bind_host = bind_host
        self.bind_port = bind_port
        self.http_protocol_version = protocol_version
        self.quiet = quiet
        super().__init__(server_address, handler_cls)


class GGXASGIRequestHandler(http.server.BaseHTTPRequestHandler):
    disable_nagle_algorithm = True
    timeout = 30

    def setup(self) -> None:
        self.protocol_version = getattr(self.server, "http_protocol_version", "HTTP/1.1")
        super().setup()

    def log_message(self, format: str, *args: Any) -> None:
        # Suppress default stderr spam; we print clean access lines in _handle_asgi.
        return

    def _read_request_body(self) -> bytes:
        cl_raw = self.headers.get("Content-Length")
        if not cl_raw:
            return b""
        try:
            length = max(0, int(cl_raw.strip()))
        except ValueError:
            return b""
        if length == 0:
            return b""
        chunks: List[bytes] = []
        remaining = length
        while remaining > 0:
            chunk = self.rfile.read(min(65536, remaining))
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
        return b"".join(chunks)

    def _handle_asgi(self) -> None:
        self.close_connection = True
        method = self.command.upper()
        raw_target = self.path or "/"
        raw_path_s, _, query_s = raw_target.partition("?")
        raw_path_bytes = raw_path_s.encode("latin1")
        query_bytes = query_s.encode("latin1")
        decoded_path = unquote(raw_path_s)

        req_headers: List[Tuple[bytes, bytes]] = [
            (k.strip().lower().encode("latin1"), v.strip().encode("latin1"))
            for k, v in self.headers.items()
        ]
        req_body = self._read_request_body()

        http_ver = "1.0" if self.request_version.endswith("1.0") else "1.1"
        client_addr = (str(self.client_address[0]), int(self.client_address[1]))
        server_addr = (self.server.bind_host, int(self.server.bind_port))

        scope: Dict[str, Any] = {
            "type": "http",
            "asgi": {"version": "3.0", "spec_version": "2.3"},
            "http_version": http_ver,
            "method": method,
            "scheme": "http",
            "path": decoded_path,
            "raw_path": raw_path_bytes,
            "query_string": query_bytes,
            "root_path": "",
            "headers": req_headers,
            "client": client_addr,
            "server": server_addr,
        }

        out_q: queue.Queue = queue.Queue(maxsize=32)
        disconnected = threading.Event()
        runner: _ASGILoopRunner = self.server.asgi_runner

        body_sent = False

        async def receive() -> Dict[str, Any]:
            nonlocal body_sent
            if disconnected.is_set():
                return {"type": "http.disconnect"}
            if not body_sent:
                body_sent = True
                return {"type": "http.request", "body": req_body, "more_body": False}
            while not disconnected.is_set():
                await asyncio.sleep(0.05)
            return {"type": "http.disconnect"}

        async def send(message: Dict[str, Any]) -> None:
            if disconnected.is_set():
                return
            while not disconnected.is_set():
                try:
                    out_q.put_nowait(message)
                    return
                except queue.Full:
                    await asyncio.sleep(0.005)

        async def run_app() -> None:
            try:
                await runner.app(scope, receive, send)
            except BaseException as exc:
                if not disconnected.is_set():
                    try:
                        out_q.put(("__error__", exc), timeout=2)
                    except Exception:
                        pass
            finally:
                try:
                    out_q.put(_SENTINEL, timeout=2)
                except Exception:
                    pass

        fut = asyncio.run_coroutine_threadsafe(run_app(), runner.loop)

        status_code = 500
        response_started = False
        bytes_written = 0
        is_head = method == "HEAD"

        try:
            while True:
                item = out_q.get()
                if item is _SENTINEL:
                    break
                if isinstance(item, tuple) and len(item) == 2 and item[0] == "__error__":
                    exc = item[1]
                    sys.stderr.write(f"[GGXHTTP] ASGI error on {method} {raw_target}: {exc!r}\n")
                    sys.stderr.flush()
                    if not response_started:
                        err_body = b"Internal Server Error"
                        self.send_response_only(500, "Internal Server Error")
                        self.send_header("Content-Type", "text/plain; charset=utf-8")
                        self.send_header("Content-Length", str(len(err_body)))
                        self.send_header("Connection", "close")
                        self.end_headers()
                        if not is_head:
                            self.wfile.write(err_body)
                            self.wfile.flush()
                        response_started = True
                    break

                mtype = item.get("type")
                if mtype == "http.response.start":
                    status_code = int(item.get("status", 200))
                    raw_hdrs = item.get("headers") or []
                    self.send_response_only(status_code)
                    has_date = False
                    has_server = False
                    for hk_b, hv_b in raw_hdrs:
                        hk = hk_b.decode("latin1")
                        hv = hv_b.decode("latin1")
                        lk = hk.lower()
                        if lk in _HOP_BY_HOP:
                            continue
                        if lk == "date":
                            has_date = True
                        elif lk == "server":
                            has_server = True
                        self.send_header(hk, hv)
                    if not has_date:
                        self.send_header("Date", self.date_time_string())
                    if not has_server:
                        self.send_header("Server", "GGXHTTP/1.0")
                    self.send_header("Connection", "close")
                    self.end_headers()
                    self.wfile.flush()
                    response_started = True
                elif mtype == "http.response.body":
                    body = item.get("body") or b""
                    if body and not is_head:
                        mv = memoryview(body)
                        pos = 0
                        total = len(mv)
                        while pos < total:
                            end = min(pos + _WRITE_CHUNK_SIZE, total)
                            self.wfile.write(mv[pos:end])
                            pos = end
                        bytes_written += total
                    if not item.get("more_body", False):
                        self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, socket.timeout, OSError):
            disconnected.set()
        finally:
            disconnected.set()
            try:
                fut.result(timeout=2)
            except Exception:
                pass
            if not getattr(self.server, "quiet", False):
                sys.stdout.write(
                    f'{client_addr[0]}:{client_addr[1]} - "{method} {raw_target} {self.request_version}" {status_code} ({bytes_written} B)\n'
                )
                sys.stdout.flush()

    def do_GET(self) -> None:
        self._handle_asgi()

    def do_HEAD(self) -> None:
        self._handle_asgi()

    def do_POST(self) -> None:
        self._handle_asgi()

    def do_PUT(self) -> None:
        self._handle_asgi()

    def do_PATCH(self) -> None:
        self._handle_asgi()

    def do_DELETE(self) -> None:
        self._handle_asgi()

    def do_OPTIONS(self) -> None:
        self._handle_asgi()


def main() -> None:
    parser = argparse.ArgumentParser(description="GGXView ThreadingHTTPServer ASGI runner")
    parser.add_argument("--host", default="0.0.0.0", help="Bind host (default: 0.0.0.0)")
    parser.add_argument("--port", type=int, default=9000, help="Bind port (default: 9000)")
    parser.add_argument(
        "--protocol",
        default=os.environ.get("GGX_HTTP_PROTOCOL", "HTTP/1.1"),
        choices=["HTTP/1.0", "HTTP/1.1"],
        help="HTTP response protocol version (default: HTTP/1.1 with Connection: close)",
    )
    parser.add_argument("--quiet", action="store_true", help="Disable per-request access logging")
    args = parser.parse_args()

    runner = _ASGILoopRunner(asgi_app)
    runner.start()

    httpd = GGXThreadingHTTPServer(
        (args.host, args.port),
        GGXASGIRequestHandler,
        asgi_runner=runner,
        bind_host=args.host,
        bind_port=args.port,
        protocol_version=args.protocol,
        quiet=args.quiet,
    )

    def _handle_sig(_signum: int, _frame: Any) -> None:
        threading.Thread(target=httpd.shutdown, daemon=True).start()

    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            signal.signal(sig, _handle_sig)
        except Exception:
            pass

    sys.stdout.write(
        f"GGXView HTTP server running on http://{args.host}:{args.port} "
        f"(ThreadingHTTPServer {args.protocol}, Connection: close, Press CTRL+C to quit)\n"
    )
    sys.stdout.flush()

    try:
        httpd.serve_forever(poll_interval=0.25)
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()
        runner.stop()


if __name__ == "__main__":
    main()
