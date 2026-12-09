"""Lets the macOS development backend run in tests."""

import os

os.environ.setdefault('SANDBOX_ALLOW_DEV_MACOS', '1')
