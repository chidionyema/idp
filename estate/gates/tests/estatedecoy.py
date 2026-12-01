"""A loopback listener the api-port-guard falsifier declares protected.

It accepts and drops every connection, so liveness probes never fill the backlog. The test
runs it under a copy of the interpreter named `estatedecoy`, so pgrep -x, killall and pkill -f
all see that name and a guard bug can only ever reach this process.

It also reaps itself. The test starts it in its own session and tears it down from atexit, and
atexit never runs when the test is killed (the 20 s command ceiling, a timeout, kill -9). On
2026-11-30 that left 177 orphaned decoys and 202 apg-* interpreter copies on the founder's Mac.
So the decoy watches the process that started it: once that parent is gone it removes its own
temp directory (the one holding the interpreter copy) and exits. That holds whatever killed the
parent, because it does not depend on the parent doing anything.
"""

import os
import shutil
import socket
import sys

port = int(sys.argv[1])
parent = int(sys.argv[2]) if len(sys.argv) > 2 else os.getppid()
own_dir = os.path.dirname(os.path.abspath(sys.executable))


def parent_alive():
    if os.getppid() != parent:  # re-parented to launchd/init: the starter is gone
        return False
    try:
        os.kill(parent, 0)
        return True
    except OSError:
        return False


s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(("127.0.0.1", port))
s.listen(16)
s.settimeout(0.5)
while parent_alive():
    try:
        conn, _ = s.accept()
        conn.close()
    except socket.timeout:
        pass
s.close()
# Only a directory the test made for us (tempfile prefix apg-) is ever removed.
if (
    os.path.basename(own_dir).startswith("apg-")
    and os.path.basename(sys.executable) == "estatedecoy"
):
    shutil.rmtree(own_dir, ignore_errors=True)
