"""Interactive 360° panorama preview node.

Unlike a SaveImage node, this node never writes the incoming panorama to disk.
It previews the IMAGE in an embedded iframe; screenshots / videos taken in the
viewer are delivered through the node's IMAGE / VIDEO output sockets so the
user can connect SaveImage / SaveVideo nodes downstream.
"""

from __future__ import annotations

import io
import logging
import time

import numpy as np
import torch
from PIL import Image

from . import panorama_state as state

logger = logging.getLogger("IocUI.360Pic")

try:
    from comfy_execution.graph_utils import ExecutionBlocker
except Exception:  # pragma: no cover - older ComfyUI
    ExecutionBlocker = None  # type: ignore[assignment]


def _blocked():
    if ExecutionBlocker is not None:
        return ExecutionBlocker(None)
    return None


def _video_payload(data: bytes):
    """Wrap raw MP4/WebM bytes in ComfyUI's native VIDEO payload in memory."""
    try:
        from comfy_api.latest import InputImpl

        if hasattr(InputImpl, "VideoFromFile"):
            return InputImpl.VideoFromFile(io.BytesIO(data))
    except Exception as error:  # pragma: no cover - version dependent
        logger.debug("VideoFromFile unavailable: %s", error)
    return None


class IocUI360PanoramaSave:
    """在节点内预览全景图，并把用户截取的画面/视频作为输出交给下游节点。"""

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "images": ("IMAGE",),
            },
            "hidden": {
                "node_id": "UNIQUE_ID",
            },
        }

    RETURN_TYPES = ("IMAGE", "VIDEO")
    RETURN_NAMES = ("images", "video")
    FUNCTION = "preview_panorama"
    OUTPUT_NODE = True
    CATEGORY = "IocUI/360"

    @classmethod
    def IS_CHANGED(cls, images, node_id=""):
        # Retained captures/video must be re-emitted on EVERY graph run so a
        # plain Queue Prompt also saves them.  Returning a changing value keeps
        # this node out of ComfyUI's cache; without it, an unchanged graph would
        # skip the node and the downstream SaveImage / SaveVideo would not run.
        return ("iocui360-live", state.snapshot(node_id)["version"], time.time_ns())

    def preview_panorama(self, images, node_id=""):
        node_id = str(node_id or "default")

        # State BEFORE this run emits anything.  The frontend uses it to decide
        # whether the run already delivered a video (and therefore must not
        # start a recording).
        before = state.snapshot(node_id)

        # Keep the incoming panorama only in memory for the iframe preview.
        # Nothing is written to the output directory by this node.
        if images is not None and len(images):
            try:
                array = np.clip(255.0 * images[0].cpu().numpy(), 0, 255).astype(np.uint8)
                buffer = io.BytesIO()
                Image.fromarray(array).save(buffer, format="JPEG", quality=92)
                state.set_preview(node_id, buffer.getvalue(), "image/jpeg")
            except Exception as error:
                logger.debug("Could not prepare panorama preview: %s", error)

        # Retained (not consumed): every graph run re-emits the latest capture
        # so a plain Queue Prompt also writes through the downstream SaveImage.
        # A new button action replaces old data.
        #
        # A capture is only valid for the panorama it was shot from.  When the
        # input IMAGE changes, the old capture is stale: block that output
        # instead of letting SaveImage write a screenshot of the previous
        # panorama.  The viewer re-shoots automatically once the new panorama
        # is on screen, which unlocks the output again.
        captures = state.peek_captures(node_id)
        if captures and state.captures_are_fresh(node_id):
            image_output = torch.cat(captures, dim=0)
        else:
            image_output = _blocked()

        # A video, unlike a screenshot, is delivered exactly ONCE.  Re-emitting
        # the retained clip on every run is what made "Run Save Video" write the
        # previous clip first and then the freshly recorded one: the run only
        # has something to save when the viewer has recorded a new clip.
        video_output = _blocked()
        video_delivered = False
        raw_video = state.peek_video(node_id)
        if raw_video and state.video_pending(node_id):
            payload = _video_payload(raw_video)
            if payload is not None:
                video_output = payload
                video_delivered = True
                state.mark_video_delivered(node_id)

        ui = dict(before)
        ui["video_delivered"] = video_delivered
        ui["video_pending"] = state.video_pending(node_id)
        # ComfyUI flattens every `ui` value one level:
        # `ui = {k: [y for x in uis for y in x[k]] for k in uis[0].keys()}`.
        # A bare dict would therefore reach the frontend as the list of its own
        # key names; wrapping it in a one-item list keeps the snapshot intact
        # (`ui.iocui360[0]` on the frontend).
        return {"ui": {"iocui360": [ui]}, "result": (image_output, video_output)}
