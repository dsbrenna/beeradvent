"""The Python network block is in force for every test module."""

import re
import socket
import sys
import unittest
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import netblock  # noqa: E402,F401


class NetBlockTests(unittest.TestCase):
    def test_every_test_module_imports_the_block(self):
        missing = []
        for f in sorted(HERE.glob("test_*.py")):
            if not re.search(r"^import netblock\b", f.read_text(encoding="utf-8"), re.M):
                missing.append(f.name)
        self.assertEqual(missing, [], "these test modules do not import netblock")

    def test_urlopen_and_sockets_are_refused_and_cannot_be_swallowed(self):
        with self.assertRaises(netblock.NetworkBlocked):
            urllib.request.urlopen("http://127.0.0.1:9/")
        with self.assertRaises(netblock.NetworkBlocked):
            socket.create_connection(("127.0.0.1", 9))
        s = socket.socket()
        try:
            with self.assertRaises(netblock.NetworkBlocked):
                s.connect(("127.0.0.1", 9))
        finally:
            s.close()
        self.assertFalse(issubclass(netblock.NetworkBlocked, Exception))


if __name__ == "__main__":
    unittest.main()
