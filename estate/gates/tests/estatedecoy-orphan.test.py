#!/usr/bin/env python3
"""Falsifier: a decoy whose starter is killed with SIGKILL must not outlive it.

Class: orphaned test fixtures. api-port-guard.test.py starts estatedecoy in its own session and
tears it down from atexit; atexit never runs under kill -9 or a timeout, and on 2026-11-30 that
left 177 orphaned decoys on the founder's Mac. The decoy now watches its parent.

  known-good: while the starter lives, the decoy is alive and accepts connections.
  known-bad:  after the starter is SIGKILLed, the decoy is gone within 5 s.
Against the old estatedecoy.py (no parent watch) the second check fails: the decoy lives on.
"""

import os
import signal
import socket
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
DECOY = os.path.join(HERE, "estatedecoy.py")


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


def listening(port):
    try:
        socket.create_connection(("127.0.0.1", port), timeout=0.3).close()
        return True
    except OSError:
        return False


def alive(pid):
    try:
        os.kill(pid, 0)
    except OSError:
        return False
    # a zombie still answers kill -0; ps tells a reaped or defunct process apart
    st = subprocess.run(
        ["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True
    ).stdout.strip()
    return bool(st) and not st.startswith("Z")


failures = []


def check(name, ok):
    print(("PASS " if ok else "FAIL ") + name)
    if not ok:
        failures.append(name)


port = free_port()
# The starter mirrors api-port-guard.test.py: it starts the decoy in a new session, prints its
# pid, then waits to be killed.
starter_src = (
    "import subprocess,sys,time\n"
    f"p=subprocess.Popen([sys.executable,'-I',{DECOY!r},'{port}'],start_new_session=True,"
    "stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)\n"
    "print(p.pid,flush=True)\n"
    "time.sleep(120)\n"
)
starter = subprocess.Popen(
    [sys.executable, "-I", "-c", starter_src], stdout=subprocess.PIPE, text=True
)
decoy_pid = int(starter.stdout.readline())
try:
    for _ in range(60):
        if listening(port):
            break
        time.sleep(0.05)
    check("decoy listens while its starter lives", listening(port) and alive(decoy_pid))

    os.kill(starter.pid, signal.SIGKILL)
    starter.wait()
    deadline = time.time() + 5
    while time.time() < deadline and alive(decoy_pid):
        time.sleep(0.1)
    outlived = alive(decoy_pid)
    check("decoy exits within 5 s of its starter's SIGKILL", not outlived)
finally:
    if alive(decoy_pid):
        os.kill(decoy_pid, signal.SIGKILL)

if "--optimus" in sys.argv:
    # optimus gates.decoys_outliving_their_starter: decoys alive 5 s after the starter's SIGKILL
    print(int(outlived))
    sys.exit(0)
sys.exit(1 if failures else 0)
