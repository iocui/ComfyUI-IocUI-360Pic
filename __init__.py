"""ComfyUI-IocUI-360Pic — interactive 360° panorama preview / source node.

The node previews an incoming equirectangular IMAGE inside an iframe.  It is
NOT a save node: screenshots and videos captured in the viewer are pushed into
per-node in-memory state, surfaced on the node's IMAGE / VIDEO output sockets,
and written to disk only by downstream SaveImage / SaveVideo nodes.
"""

from __future__ import annotations

import logging

from aiohttp import web

from . import panorama_state as state
from .nodes_panorama_save import IocUI360PanoramaSave

logger = logging.getLogger("IocUI.360Pic")

WEB_DIRECTORY = "web"

NODE_CLASS_MAPPINGS = {
    "IocUI360PanoramaSave": IocUI360PanoramaSave,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "IocUI360PanoramaSave": "🖼️ 360全景预览 (截图/视频输出)",
}

__all__ = [
    "NODE_CLASS_MAPPINGS",
    "NODE_DISPLAY_NAME_MAPPINGS",
    "WEB_DIRECTORY",
]


# ── HTTP routes ────────────────────────────────────────────────────────
def register_routes() -> None:
    try:
        from server import PromptServer
    except Exception as error:  # pragma: no cover - only outside ComfyUI
        logger.debug("PromptServer unavailable, media routes skipped: %s", error)
        return

    routes = PromptServer.instance.routes

    @routes.get("/iocui360/preview")
    async def iocui360_preview(request):
        """The incoming panorama, held in memory (never written to disk)."""
        node_state = state.get(request.query.get("node", ""))
        if not node_state.preview:
            return web.json_response({"error": "No panorama preview yet"}, status=404)
        return web.Response(body=node_state.preview, content_type=node_state.preview_mime)

    @routes.get("/iocui360/state")
    async def iocui360_state(request):
        return web.json_response(state.snapshot(request.query.get("node", "")))

    @routes.post("/iocui360/capture")
    async def iocui360_capture(request):
        """Receive a screenshot blob from the iframe and queue it as IMAGE output."""
        try:
            node_id = request.headers.get("X-Iocui360-Node", "")
            reset = request.headers.get("X-Iocui360-Reset", "") == "1"
            data = await request.read()
            if not data:
                return web.json_response({"error": "Empty capture"}, status=400)
            state.add_capture(node_id, data, reset=reset)
            return web.json_response({"ok": True, **state.snapshot(node_id)})
        except Exception as error:
            logger.exception("Capture failed")
            return web.json_response({"error": str(error)}, status=500)

    @routes.post("/iocui360/video")
    async def iocui360_video(request):
        """Receive an exported video blob and queue it as VIDEO output."""
        try:
            node_id = request.headers.get("X-Iocui360-Node", "")
            mime = request.headers.get("X-Iocui360-Mime", "video/webm")
            data = await request.read()
            if not data:
                return web.json_response({"error": "Empty video"}, status=400)
            state.set_video(node_id, data, mime)
            return web.json_response({"ok": True, **state.snapshot(node_id)})
        except Exception as error:
            logger.exception("Video upload failed")
            return web.json_response({"error": str(error)}, status=500)

    @routes.post("/iocui360/commit")
    async def iocui360_commit(request):
        """Tell the frontend to re-run the graph so downstream nodes save outputs."""
        try:
            payload = await request.json()
            node_id = str(payload.get("node", ""))
            kind = str(payload.get("kind") or "image")
            snap = state.snapshot(node_id)
            version = snap.get("video_version" if kind == "video" else "capture_version", 0)
            try:
                PromptServer.instance.send_sync(
                    "iocui360.output_ready",
                    {"node_id": node_id, "kind": kind, "version": version},
                )
            except Exception as error:  # pragma: no cover - best effort
                logger.debug("Could not broadcast output_ready: %s", error)
            return web.json_response({"ok": True, **snap})
        except Exception as error:
            logger.exception("Commit failed")
            return web.json_response({"error": str(error)}, status=500)

    logger.info("360° panorama interactive routes registered")


register_routes()
