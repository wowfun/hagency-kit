from __future__ import annotations

import argparse
import asyncio
import contextlib
import logging
import os
import signal
import sys
import time
from collections.abc import Callable
from pathlib import Path

from aiohttp import web

from .config import config_paths, load_proxy_configs, validate_loopback_host
from .daemon import (
    LOG_ROTATION_BACKUPS,
    LOG_ROTATION_BYTES,
    STARTUP_NONCE_ENV,
    ServicePaths,
    ServiceState,
    process_identity,
    remove_service_state,
    service_paths,
    write_service_state,
)
from .debug import LOGS_KEY, SERVICE_LOG_KEY, SafeAccessLogger, ServiceLog
from .server import create_model_proxy_app


async def serve(
    app: web.Application,
    config_path: tuple[Path, ...],
    paths: ServicePaths,
    host: str,
    port: int,
    startup_nonce: str,
    *,
    on_ready: Callable[[], None] | None = None,
) -> None:
    validate_loopback_host(host)
    runner = web.AppRunner(
        app,
        access_log=(
            None
            if SERVICE_LOG_KEY in app
            else logging.getLogger("hagency.model_proxy.access")
        ),
        access_log_class=SafeAccessLogger,
    )
    pid = os.getpid()
    registered_signals = []
    loop = asyncio.get_running_loop()
    try:
        await runner.setup()
        site = web.TCPSite(runner, host=host, port=port)
        await site.start()

        identity = process_identity(pid)
        if identity is None:
            raise RuntimeError("could not determine model proxy process identity")
        write_service_state(
            paths.state,
            ServiceState(
                pid=pid,
                config=config_path,
                host=host,
                port=port,
                started_at=time.time(),
                process_identity=identity,
                startup_nonce=startup_nonce,
                debug=LOGS_KEY in app,
            ),
        )
        if on_ready is not None:
            on_ready()
        stopping = asyncio.Event()
        for event in (signal.SIGINT, signal.SIGTERM):
            try:
                loop.add_signal_handler(event, stopping.set)
                registered_signals.append(event)
            except (NotImplementedError, RuntimeError):
                pass
        await stopping.wait()
    finally:
        for event in registered_signals:
            loop.remove_signal_handler(event)
        try:
            await runner.cleanup()
        finally:
            remove_service_state(paths.state, pid=pid)


def main() -> None:
    parser = argparse.ArgumentParser(description="Hagency model proxy worker")
    parser.add_argument("--config", type=Path, action="append", required=True)
    parser.add_argument("--host", required=True)
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--debug", action="store_true")
    args = parser.parse_args()
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s %(message)s",
    )
    validate_loopback_host(args.host)
    config_path = config_paths(args.config)
    startup_nonce = os.environ.get(STARTUP_NONCE_ENV)
    if not startup_nonce:
        raise RuntimeError("missing model proxy startup nonce")
    paths = service_paths(config_path)
    config = load_proxy_configs(config_path)
    service_log = ServiceLog(paths.log, LOG_ROTATION_BYTES, LOG_ROTATION_BACKUPS)

    def release_startup_capture() -> None:
        with open(os.devnull, "wb") as detached:
            for stream in (sys.stdout, sys.stderr):
                if stream is not None:
                    stream.flush()
                    os.dup2(detached.fileno(), stream.fileno())
        with contextlib.suppress(OSError):
            (paths.directory / "startup.log").unlink()

    async def run() -> None:
        logger = logging.getLogger("hagency.model_proxy")
        logger.addHandler(service_log.handler)
        logger.propagate = False
        try:
            app = create_model_proxy_app(
                config,
                debug_directory=paths.debug_directory
                if args.debug or config.debug
                else None,
                service_log=service_log,
            )
            await serve(
                app,
                config_path,
                paths,
                args.host,
                args.port,
                startup_nonce,
                on_ready=release_startup_capture,
            )
        except Exception as exc:
            logger.error("worker failed: %s", exc)
            raise
        finally:
            logger.removeHandler(service_log.handler)
            await service_log.close()

    asyncio.run(run())


if __name__ == "__main__":
    main()
