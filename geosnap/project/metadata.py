# Copyright (c) 2026 ot2i7ba
# https://github.com/ot2i7ba/
# This code is licensed under the MIT License (see LICENSE for details).

"""Hashing of output files and the metadata.json record of one project run."""

from __future__ import annotations

import hashlib
import json
import os
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from tempfile import mkstemp
from typing import TextIO


def sha256_of_file(path: Path, chunk_bytes: int = 1_048_576) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as source_file:
        for chunk in iter(lambda: source_file.read(chunk_bytes), b""):
            digest.update(chunk)
    return digest.hexdigest()


@contextmanager
def atomic_text_output(path: Path) -> Iterator[TextIO]:
    """Stream large outputs without leaving a partial file if encoding or writing fails."""
    descriptor, name = mkstemp(dir=path.parent)
    temporary = Path(name)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as stream:
            yield stream
        os.replace(temporary, path)
    except BaseException:
        temporary.unlink(missing_ok=True)
        raise


def write_metadata(path: Path, document: dict[str, object]) -> None:
    """Persist strictly valid JSON without materialising a second copy of the analysis."""
    with atomic_text_output(path) as output:
        json.dump(document, output, indent=2, sort_keys=True, ensure_ascii=False, allow_nan=False)
        output.write("\n")
