"""Shared test setup: a real MongoDB (a throwaway container) and a unique database per test.

Set MIRZA_CORE_TEST_MONGO_URL to use an existing MongoDB instead of starting one.
Tests never touch production services; every outside service is a fake or a
throwaway local instance.
"""

import os
import subprocess
import time
import uuid

import pymongo
import pytest


def _wait_until_ready(url: str, timeout: float = 60.0) -> None:
    deadline = time.monotonic() + timeout
    while True:
        try:
            with pymongo.MongoClient(url, serverSelectionTimeoutMS=2000) as client:
                client.admin.command("ping")
                return
        except pymongo.errors.PyMongoError:
            if time.monotonic() > deadline:
                raise
            time.sleep(0.5)


@pytest.fixture(scope="session")
def mongo_url():
    external = os.environ.get("MIRZA_CORE_TEST_MONGO_URL")
    if external:
        yield external
        return
    container = subprocess.run(
        ["docker", "run", "-d", "--rm", "-p", "127.0.0.1::27017", "mongo:7.0"],
        capture_output=True,
        text=True,
        check=True,
    ).stdout.strip()
    try:
        port_line = subprocess.run(
            ["docker", "port", container, "27017/tcp"],
            capture_output=True,
            text=True,
            check=True,
        ).stdout.splitlines()[0]
        url = f"mongodb://127.0.0.1:{port_line.rsplit(':', 1)[1]}"
        _wait_until_ready(url)
        yield url
    finally:
        subprocess.run(["docker", "stop", container], capture_output=True, check=False)


@pytest.fixture
def db_name() -> str:
    return f"core_test_{uuid.uuid4().hex[:12]}"
