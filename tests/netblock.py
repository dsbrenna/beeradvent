"""No Python unit test may use the network. Every tests/test_*.py imports this
module first (tests/test_netblock.py checks that), which replaces socket
connections and urllib.request.urlopen for the whole test process.

The replacement raises NetworkBlocked, a BaseException, so code under test that
catches network errors (URLError, OSError, Exception) cannot swallow it: the
test fails loudly instead of passing on a fallback path. Tests that need HTTP
pass a fake opener or patch urlopen themselves.
"""

import socket
import urllib.request


class NetworkBlocked(BaseException):
    pass


def _refuse(*args, **kwargs):
    raise NetworkBlocked("a unit test tried to use the network")


socket.socket.connect = _refuse
socket.socket.connect_ex = _refuse
socket.create_connection = _refuse
urllib.request.urlopen = _refuse
BLOCKED = _refuse
