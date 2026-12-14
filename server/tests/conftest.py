"""Shared pytest configuration for the server test suite.

Ensures the `server/` directory is importable (modules use flat imports such
as `from config import ...` / `from services.log_store import LogStore`).
"""

import os
import sys

SERVER_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if SERVER_DIR not in sys.path:
    sys.path.insert(0, SERVER_DIR)
