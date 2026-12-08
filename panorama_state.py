"""In-memory per-node state for the interactive 360° panorama preview node.

The node itself is *not* a save node: it previews the incoming equirectangular
IMAGE inside an iframe.  Screenshots / videos taken in that iframe are parsed
by the HTTP routes in ``__init__.py`` into tensors / video payloads and
retained here, keyed by the node's UNIQUE_ID.  Screenshots are re-emitted on
every execution so a plain "Queue Prompt" also writes them through SaveImage; a
video, on the other hand, is emitted exactly once (see mark_video_delivered) so
a later run cannot save the previous clip a second time.
"""

from __future__ import annotations

import hashlib
import io
import logging
import threading
from dataclasses import dataclass, field
from typing import Any

import numpy as np
import torch

logger = logging.getLogger("IocUI.360Pic")


@dataclass
class NodeState:
    node_id: str
    version: int = 0
    preview_version: int = 0
    # Original 360° panorama from the input IMAGE socket, as JPEG bytes.
    # Only used to render the iframe viewer; never written to disk.
    preview: bytes | None = None
    preview_mime: str = "image/jpeg"
    # Short content hash of ``preview``.  Cheap identity for "is this a new
    # panorama?" that stays valid across plugin reloads / version counter
    # restarts, so the viewer always reloads when the source image changes.
    preview_sig: str = ""
    # Retained screenshots from the most recent capture batch, shaped [1,H,W,3].
    captures: list[torch.Tensor] = field(default_factory=list)
    # Most recent exported video (raw MP4/WebM bytes).
    video: bytes | None = None
    video_mime: str = "video/webm"
    # A capture only reflects the panorama it was shot from.  Whenever a NEW
    # panorama arrives these flags drop, so the node refuses to emit a stale
    # screenshot / video and downstream SaveImage never writes the old angle.
    captures_fresh: bool = False
    video_fresh: bool = False
    # Monotonic per-output counters.  The commit broadcast carries them so the
    # frontend can tell "this exact capture was already handed to the save
    # node" apart from "a new one just landed" and never queue a second save
    # run for data that is already on disk.
    capture_version: int = 0
    video_version: int = 0
    # Highest video version already handed to the save nodes.  A video is
    # delivered exactly once: re-emitting the retained clip on every later run
    # made "Run Save Video" write the previous clip first and the freshly
    # recorded one right after it.
    delivered_video_version: int = 0

    def bump(self) -> None:
        self.version += 1


_states: dict[str, NodeState] = {}
_lock = threading.RLock()


def get(node_id: str | None) -> NodeState:
    key = str(node_id or "default")
    with _lock:
        state = _states.get(key)
        if state is None:
            state = NodeState(node_id=key)
            _states[key] = state
        return state


def set_preview(node_id: str | None, data: bytes, mime: str = "image/jpeg") -> None:
    """Store the panorama for the iframe viewer.

    Re-encoding an unchanged input produces identical bytes.  Skip the version
    bump then, so a plain Queue Prompt does not reload the viewer and reset the
    user's current camera angle.
    """
    state = get(node_id)
    with _lock:
        if state.preview == data and state.preview_mime == mime:
            return
        state.preview = data
        state.preview_mime = mime
        state.preview_sig = hashlib.sha1(data).hexdigest()[:16]
        state.preview_version += 1
        # Previous captures / videos belong to the old panorama.
        state.captures_fresh = False
        state.video_fresh = False


def add_capture(node_id: str | None, data: bytes, reset: bool = False) -> None:
    """Decode a screenshot into an IMAGE tensor and retain it as node output.

    ``reset`` marks the first frame of a new capture batch (single shot or the
    8-shot ring), replacing the previously retained batch.
    """
    from PIL import Image

    state = get(node_id)
    with Image.open(io.BytesIO(data)) as image:
        image = image.convert("RGB")
        array = np.asarray(image, dtype=np.float32) / 255.0
    tensor = torch.from_numpy(array).unsqueeze(0)
    with _lock:
        if reset:
            state.captures.clear()
        state.captures.append(tensor)
        state.captures_fresh = True
        state.capture_version += 1
        state.bump()


def set_video(node_id: str | None, data: bytes, mime: str = "video/webm") -> None:
    """Retain the most recent exported video as the node's VIDEO output."""
    state = get(node_id)
    with _lock:
        state.video = data
        state.video_mime = mime
        state.video_fresh = True
        state.video_version += 1
        state.bump()


def captures_are_fresh(node_id: str | None) -> bool:
    """True when the retained screenshots were shot from the current panorama."""
    state = get(node_id)
    with _lock:
        return bool(state.captures) and state.captures_fresh


def video_pending(node_id: str | None) -> bool:
    """True when a fresh video has not been handed to Save Video yet."""
    state = get(node_id)
    with _lock:
        return (
            bool(state.video)
            and state.video_fresh
            and state.video_version > state.delivered_video_version
        )


def mark_video_delivered(node_id: str | None) -> None:
    """Remember that the current video was emitted, so later runs skip it."""
    state = get(node_id)
    with _lock:
        state.delivered_video_version = state.video_version


def peek_captures(node_id: str | None) -> list[torch.Tensor]:
    """Return the retained screenshot batch without consuming it."""
    state = get(node_id)
    with _lock:
        return list(state.captures)


def peek_video(node_id: str | None) -> bytes | None:
    """Return the retained video without consuming it."""
    state = get(node_id)
    with _lock:
        return state.video


def snapshot(node_id: str | None) -> dict[str, Any]:
    state = get(node_id)
    with _lock:
        return {
            "node_id": state.node_id,
            "version": state.version,
            "preview_version": state.preview_version,
            "preview_sig": state.preview_sig,
            "has_preview": bool(state.preview),
            "capture_count": len(state.captures),
            "captures_fresh": bool(state.captures) and state.captures_fresh,
            "capture_version": state.capture_version,
            "has_video": bool(state.video),
            "video_fresh": bool(state.video) and state.video_fresh,
            "video_version": state.video_version,
            "video_pending": (
                bool(state.video)
                and state.video_fresh
                and state.video_version > state.delivered_video_version
            ),
        }
