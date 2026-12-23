# Copyright (c) 2026 ot2i7ba
# https://github.com/ot2i7ba/
# This code is licensed under the MIT License (see LICENSE for details).

"""GEOSnap: offline extraction and mapping of geolocation records."""

import sys
from pathlib import Path

APP_NAME = "GEOSnap"
AUTHOR_NAME = "ot2i7ba"
AUTHOR_PAGE_URL = "https://github.com/ot2i7ba"
COPYRIGHT_YEAR = 2026
__version__ = "0.15.2"
if getattr(sys, "frozen", False) and sys.platform == "win32":
    # The build number belongs to this binary, even after it is moved or renamed.
    __version__ = Path(__file__).with_name("_build_version.txt").read_text(encoding="ascii").strip()

CONFIG_FILE_NAME = "config.toml"
INPUT_DIR_NAME = "input"
OUTPUT_DIR_NAME = "output"
APPLICATION_LOG_NAME = "GEOSnap.log"
PROJECT_LOG_NAME = "GEOSnap.log"
