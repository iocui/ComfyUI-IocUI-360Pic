/**
 * IocUI 360° panorama preview node — frontend extension.
 *
 * The iframe shows the incoming IMAGE as an equirectangular panorama.  Images
 * / videos the user captures there are pushed into per-node backend state and
 * surfaced on the node's IMAGE / VIDEO outputs.  This extension only:
 *   - injects the iframe and tells it which node it belongs to
 *   - after a capture / recording, re-runs ONLY the output nodes fed by that
 *     socket, so SaveImage and SaveVideo each write their file exactly once
 */

import { app } from "../../../scripts/app.js";

const NODE_TYPE = "IocUI360PanoramaSave";
const EXTENSION = "IocUI.360Pic.Preview";
const PANORAMA_URL = "/extensions/ComfyUI-IocUI-360Pic/panorama.html?_t=202612161243";

const frames = new Set();
// Commits waiting for their follow-up save run, keyed "<nodeId>:<kind>".
const pendingCommits = new Map();
// Last output version already handed to the save nodes for a given key.
const savedVersions = new Map();
let commitTimer = null;
// Suppress the queue triggered by a capture while we are already inside a
// run-triggered capture; the outer run will deliver the outputs.
let suppressQueue = false;
let internalRun = false;
const CAPTURE_TIMEOUT_MS = 6000;
// Our node outputs: slot 0 = IMAGE (screenshots), slot 1 = VIDEO.
const VIDEO_SLOT = 1;
// Marker put into the options of runs this extension fires by itself (the
// button sync run and the follow-up save run).  The module-level `internalRun`
// flag alone is not reliable: other extensions wrap app.queuePrompt and at
// least one defers the original call through `await`, so by the time this
// extension's wrapper finally runs the flag has already been cleared and the
// internal run looks like a run the user started.  The options object travels
// through those wrappers untouched, so it carries the intent instead.
const INTERNAL_OPTION = "__iocui360_internal";
// Nodes that asked for a video export; the recording starts only after the
// node has run, so it records the panorama the run just produced.
const pendingVideoNodes = new Set();
const videoPendingTimers = new Map();
// Viewer buttons first run this node alone so a swapped upstream IMAGE is
// ingested before the shot is taken.  Such a run must never be mistaken for a
// "record the video" run — otherwise pressing 当前视角截图 would also start a
// 20s recording.  Keyed by node id, with a timestamp so a run that never
// reports back cannot leave a stale entry behind.
const syncRuns = new Map();
const SYNC_RUN_TTL_MS = 20000;

function purgeVideoIntent(nodeId) {
    pendingVideoNodes.delete(nodeId);
    clearTimeout(videoPendingTimers.get(nodeId));
    videoPendingTimers.delete(nodeId);
}

function markSyncRun(nodeId) {
    syncRuns.set(String(nodeId), Date.now());
}

// True when the execution being reported belongs to a button sync run.
function consumeSyncRun(nodeId) {
    const key = String(nodeId);
    const at = syncRuns.get(key);
    if (at == null) return false;
    syncRuns.delete(key);
    return Date.now() - at < SYNC_RUN_TTL_MS;
}

function chainCallback(target, method, callback) {
    const original = target[method];
    target[method] = function (...args) {
        const result = original?.apply(this, args);
        callback.apply(this, args);
        return result;
    };
}

function notifyFrame(frame, type, extra = {}) {
    if (!frame?.contentWindow) return;
    try {
        frame.contentWindow.postMessage({ source: "iocui360-extension", type, ...extra }, "*");
    } catch (error) {
        console.warn("[IocUI360] postMessage failed", error);
    }
}

// Node ids are only final after the graph is loaded / configured, so always
// resolve them from the live node object instead of caching the id string.
function frameNodeId(frame) {
    const node = frame?.__iocuiNode;
    if (node && node.id != null) return String(node.id);
    return String(frame?.__iocuiNodeId ?? "");
}

// A frame is live while the node it belongs to is still the one in the graph.
// Re-creating a node (workflow reload, undo/redo) can leave an orphan iframe
// behind; it would answer every request too, recording / capturing twice.
function frameIsLive(frame) {
    const node = frame?.__iocuiNode;
    if (!node) return false;
    if (typeof app.graph?.getNodeById !== "function") return true;
    return findNode(node.id) === node;
}

const sentIds = new WeakMap();

// Push the (possibly late-assigned) node id into each viewer.
function syncConfig() {
    frames.forEach((frame) => {
        const id = frameNodeId(frame);
        if (!id || id === "undefined" || id === "null") return;
        if (sentIds.get(frame) === id) return;
        sentIds.set(frame, id);
        notifyFrame(frame, "config", { nodeId: id, host: location.origin });
    });
}

function scheduleRun(kind = "image", nodeId = "", version = null) {
    if (suppressQueue) return;
    const key = `${nodeId}:${kind}`;
    // The same capture / video must be saved exactly once.  A second commit
    // event for an already-saved version would otherwise queue a second run
    // that writes a duplicate file.  The window keeps a restart (which resets
    // the counters) from swallowing a genuinely new capture.
    if (version != null) {
        const seen = savedVersions.get(key);
        if (seen && seen.version === version && Date.now() - seen.at < 8000) return;
        savedVersions.set(key, { version, at: Date.now() });
    }
    pendingCommits.set(key, { nodeId, kind });
    clearTimeout(commitTimer);
    commitTimer = setTimeout(flushCommits, 80);
}

// One commit = one partial run that targets ONLY the output nodes fed by the
// slot that changed.  Running the whole graph here (or replaying the scope the
// user started) re-executes the other branch's save node as well, which is
// exactly how Save Video ended up writing the same clip twice.
function flushCommits() {
    commitTimer = null;
    const jobs = [...pendingCommits.values()];
    pendingCommits.clear();
    jobs.forEach((job) => {
        const slot = job.kind === "video" ? VIDEO_SLOT : 0;
        const targets = runTargetsForSlot(job.nodeId, slot);
        // Nothing connected downstream — nothing to save.
        if (!targets.length) return;
        try {
            internalRun = true;
            app.queuePrompt(0, 1, { queueNodeIds: targets, [INTERNAL_OPTION]: true });
        } catch (error) {
            console.warn("[IocUI360] follow-up save run failed", error);
        } finally {
            internalRun = false;
        }
    });
}

function requestFrameCapture(frame) {
    if (!frame?.contentWindow) return Promise.resolve(false);
    return new Promise((resolve) => {
        let settled = false;
        const timer = setTimeout(() => finish(false), CAPTURE_TIMEOUT_MS);
        function onMessage(event) {
            if (event.source !== frame.contentWindow) return;
            const data = event.data;
            if (!data || data.source !== "iocui360-panorama" || data.type !== "capture_done") return;
            finish(!!data.ok);
        }
        function finish(ok) {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            window.removeEventListener("message", onMessage);
            resolve(ok);
        }
        window.addEventListener("message", onMessage);
        notifyFrame(frame, "request_capture");
    });
}

function readLink(graph, input) {
    if (!input || input.link == null) return null;
    if (typeof input.link === "object") return input.link;
    const links = graph?.links;
    if (!links) return null;
    if (typeof links.get === "function") return links.get(input.link);
    return links[input.link];
}

function findNode(id) {
    const graph = app.graph;
    if (!graph?.getNodeById) return null;
    return graph.getNodeById(id) || graph.getNodeById(Number(id));
}

// Resolve a link id (number / object) to the link record.
function linkById(graph, linkId) {
    if (linkId == null) return null;
    if (typeof linkId === "object") return linkId;
    const links = graph?.links;
    if (!links) return null;
    if (typeof links.get === "function") return links.get(linkId);
    return links[linkId];
}

// Every node reachable downstream of one of our output slots (string ids).
function downstreamNodeIds(startId, slot) {
    const graph = app.graph;
    const start = findNode(startId);
    if (!graph || !start) return [];
    const seen = new Set();
    const queue = [];
    const pushOutputs = (node) => {
        (node.outputs || []).forEach((output) => {
            for (const linkId of output?.links || []) {
                const link = linkById(graph, linkId);
                const target = link?.target_id;
                if (target != null) queue.push(String(target));
            }
        });
    };
    (start.outputs?.[slot]?.links || []).forEach((linkId) => {
        const link = linkById(graph, linkId);
        if (link?.target_id != null) queue.push(String(link.target_id));
    });
    while (queue.length) {
        const id = queue.shift();
        if (seen.has(id)) continue;
        seen.add(id);
        const node = findNode(id);
        if (node) pushOutputs(node);
    }
    return [...seen];
}

function frameHasVideoDownstream(frame) {
    return downstreamNodeIds(frameNodeId(frame), VIDEO_SLOT).length > 0;
}

// Viewers that still belong to the node currently in the graph.
function liveFrames() {
    return [...frames].filter((frame) => {
        if (frameIsLive(frame)) return true;
        frames.delete(frame);
        return false;
    });
}

// Output nodes fed by one of our slots — the exact list a follow-up save run
// may target.  Only real output nodes are returned: the backend rejects a
// partial run whose target list contains no output node.
function runTargetsForSlot(nodeId, slot) {
    const targets = new Set();
    frames.forEach((frame) => {
        const id = frameNodeId(frame);
        if (!id) return;
        if (nodeId && id !== nodeId) return;
        downstreamNodeIds(id, slot).forEach((target) => {
            if (isOutputNode(findNode(target))) targets.add(target);
        });
    });
    return [...targets];
}

function isOutputNode(node) {
    if (!node) return false;
    const data = node.constructor?.nodeData;
    if (data && typeof data.output_node === "boolean") return data.output_node;
    return node.isOutputNode === true;
}

function reachesOurNodeViaOutput(targetIds, ourNodeId, slot) {
    const graph = app.graph;
    if (!graph?.getNodeById) return false;
    const visited = new Set();
    const stack = [...targetIds];
    while (stack.length) {
        const id = stack.pop();
        if (visited.has(id)) continue;
        visited.add(id);
        const node = findNode(id);
        if (!node) continue;
        for (const input of node.inputs || []) {
            const link = readLink(graph, input);
            if (link?.origin_id == null) continue;
            if (String(link.origin_id) === String(ourNodeId)
                && Number(link.origin_slot) === slot) return true;
            stack.push(String(link.origin_id));
        }
    }
    return false;
}

function actionTargetsForQueue(args) {
    const result = { shots: [], videos: [] };
    if (internalRun || suppressQueue || !frames.size) return result;
    const options = args[2];
    const intent = Array.isArray(options) ? undefined : options?.intent;
    // Auto-queue from other extensions should not silently create output.
    if (intent?.trigger_source === "auto_queue") return result;

    const ids = Array.isArray(options)
        ? options.map(String)
        : Array.isArray(options?.queueNodeIds)
            ? options.queueNodeIds.map(String)
            : [];

    const viewers = liveFrames();

    if (ids.length) {
        // A partial run belongs to SOME nodes only.  Every viewer that is not
        // part of it must stay completely silent — otherwise running one
        // panorama node (or one of its save nodes) makes all the other
        // panoramas re-shoot their current view.
        const targetSet = new Set(ids);
        for (const frame of viewers) {
            const nodeId = frameNodeId(frame);
            if (!nodeId) continue;
            // The viewer's own node is the run target (local run of one node).
            if (targetSet.has(nodeId)) {
                result.shots.push(frame);
                continue;
            }
            // Check both sockets independently — a run may target SaveImage and
            // Save Video at the same time, and the target list may or may not
            // include our own (output) node as well.
            if (reachesOurNodeViaOutput(ids, nodeId, VIDEO_SLOT)) result.videos.push(frame);
            if (reachesOurNodeViaOutput(ids, nodeId, 0)) result.shots.push(frame);
        }
        // Fallback for frontends whose link / target format we could not read:
        // resolve forwards from each viewer's sockets instead of assuming the
        // whole graph.  Never fall back to "shoot every viewer" — that turns a
        // partial run into a global one.
        if (!result.shots.length && !result.videos.length) {
            for (const frame of viewers) {
                const nodeId = frameNodeId(frame);
                if (!nodeId) continue;
                if (downstreamNodeIds(nodeId, 0).some((id) => targetSet.has(id))) {
                    result.shots.push(frame);
                }
                if (downstreamNodeIds(nodeId, VIDEO_SLOT).some((id) => targetSet.has(id))) {
                    result.videos.push(frame);
                }
            }
        }
    } else {
        // Full graph run (the top "运行" button / Ctrl+Enter) — grab every open
        // viewer, and also queue a video export for the viewers that actually
        // feed a Save Video node.  The recording itself starts after this run
        // has finished (onExecuted), because only then is the new panorama on
        // screen.
        result.shots = viewers;
        result.videos = viewers.filter(frameHasVideoDownstream);
    }
    if (ids.length) {
        console.debug("[IocUI360] queue targets", {
            ids,
            shots: result.shots.map(frameNodeId),
            videos: result.videos.map(frameNodeId),
        });
    }
    return result;
}

// A viewer button was pressed.  Run ONLY this node first (it is itself an
// output node, so the prompt is valid) so a changed upstream IMAGE is ingested
// into the node state before the shot / recording is taken.  Without this the
// payload belongs to the previous panorama, the node drops it, and the button
// appears to need two clicks after the image source is changed.
function runPreviewOnly(nodeId) {
    if (internalRun) return;
    // This run exists only to ingest the newest upstream IMAGE.  Drop any video
    // intent so its execution cannot be mistaken for "record now".
    purgeVideoIntent(String(nodeId));
    markSyncRun(nodeId);
    try {
        internalRun = true;
        app.queuePrompt(0, 1, { queueNodeIds: [String(nodeId)], [INTERNAL_OPTION]: true });
    } catch (error) {
        console.warn("[IocUI360] preview sync run failed", error);
    } finally {
        internalRun = false;
    }
}

function patchQueuePrompt() {
    if (app.__iocui360QueuePromptPatched) return;
    const original = app.queuePrompt;
    if (typeof original !== "function") return;

    app.queuePrompt = async function (...args) {
        const options = args[2];
        const markedInternal = !!options
            && typeof options === "object"
            && !Array.isArray(options)
            && options[INTERNAL_OPTION] === true;
        if (internalRun || markedInternal) return original.apply(this, args);

        const { shots, videos } = actionTargetsForQueue(args);
        if (!shots.length && !videos.length) return original.apply(this, args);

        // Screenshots are cheap, so shoot before queueing: the node blocks a
        // stale shot itself and the viewer re-shoots after the new panorama
        // loads.  Video is expensive (~20s of real-time recording), so it must
        // NOT start before the graph has ingested the new input image —
        // otherwise we would record the previous panorama.  Remember the
        // targets here and record after the node has actually run.
        videos.forEach((frame) => {
            const id = frameNodeId(frame);
            if (!id) return;
            // A real video run outranks any button sync run that never reported
            // back, so a stale mark cannot swallow this intent.
            syncRuns.delete(id);
            pendingVideoNodes.add(id);
            clearTimeout(videoPendingTimers.get(id));
            videoPendingTimers.set(id, setTimeout(() => {
                pendingVideoNodes.delete(id);
                videoPendingTimers.delete(id);
            }, 120000));
        });

        if (shots.length) {
            suppressQueue = true;
            try {
                await Promise.all(shots.map(requestFrameCapture));
            } catch (error) {
                console.warn("[IocUI360] capture before run failed", error);
            } finally {
                suppressQueue = false;
            }
        }

        return original.apply(this, args);
    };
    app.__iocui360QueuePromptPatched = true;
}

patchQueuePrompt();

app.registerExtension({
    name: EXTENSION,

    async beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData?.name !== NODE_TYPE) return;

        chainCallback(nodeType.prototype, "onNodeCreated", function () {
            const node = this;

            const iframe = document.createElement("iframe");
            iframe.src = PANORAMA_URL;
            iframe.title = "360° 全景预览";
            iframe.allow = "autoplay; fullscreen; clipboard-read; clipboard-write";
            iframe.setAttribute("sandbox", "allow-scripts allow-same-origin allow-downloads allow-modals allow-popups");
            iframe.style.cssText = "width:100%;height:100%;border:0;display:block;background:#181817;";
            iframe.__iocuiNodeId = node.id;

            // 节点外框最小大小，单位是 LiteGraph 画布像素
            const MIN_NODE_WIDTH = 700;
            const MIN_NODE_HEIGHT = 760;
			node.constructor.min_width = MIN_NODE_WIDTH;
			node.constructor.min_height = MIN_NODE_HEIGHT;
			node.onResize = function (size) {
			  if (size[0] < MIN_NODE_WIDTH) {
				size[0] = MIN_NODE_WIDTH;
			  }
              if (size[1] < MIN_NODE_HEIGHT) {
				size[1] = MIN_NODE_HEIGHT;
			  }
			};

            node.addDOMWidget("全景预览", "iocui360-panorama", iframe, {
                serialize: false,
                hideOnZoom: true,
                getValue() { return ""; },
                setValue() { /* read-only */ },
            });

            // Always-visible entry point: works even when the iframe is hidden
            // on zoom out or blocked by a browser policy.
            node.addWidget("button", "🌐 打开全景预览窗口", null, () => {
                const url = new URL(PANORAMA_URL, location.origin);
                url.searchParams.set("node", String(node.id));
                window.open(url.toString(), "_blank", "noopener");
            }, { serialize: false });

            frames.add(iframe);
            iframe.__iocuiNode = node;
            iframe.addEventListener("load", () => {
                sentIds.delete(iframe);
                syncConfig();
            });
            queueMicrotask(syncConfig);

            const originalOnRemoved = node.onRemoved;
            node.onRemoved = function (...args) {
                frames.delete(iframe);
                iframe.remove();
                return originalOnRemoved?.apply(this, args);
            };

            if (node.size && node.size[0] < MIN_NODE_WIDTH) node.size[0] = MIN_NODE_WIDTH;
            if (node.size && node.size[1] < MIN_NODE_HEIGHT) node.size[1] = MIN_NODE_HEIGHT;
        });

        chainCallback(nodeType.prototype, "onExecuted", function (ui) {
            const nodeId = String(this.id);
            frames.forEach((frame) => {
                if (frameNodeId(frame) !== nodeId) return;
                // Drop viewers that belonged to a replaced instance instead of
                // letting them also answer this run (would record twice).
                if (!frameIsLive(frame)) {
                    frames.delete(frame);
                    return;
                }
                notifyFrame(frame, "node_executed");
                // A button sync run only refreshes the panorama; the viewer
                // takes the shot / starts the recording itself.
                if (consumeSyncRun(nodeId)) {
                    purgeVideoIntent(nodeId);
                    return;
                }
                if (!pendingVideoNodes.has(nodeId)) return;
                pendingVideoNodes.delete(nodeId);
                clearTimeout(videoPendingTimers.get(nodeId));
                videoPendingTimers.delete(nodeId);
                // The run just happened, so the viewer is (or is about to be)
                // showing the panorama this run produced.  `video_delivered`
                // means THIS run already handed a clip to Save Video — nothing
                // to record.  Anything else (no clip, or a clip that was
                // already saved by an earlier run) needs a fresh recording.
                // The old check used video_fresh, i.e. "a clip is cached",
                // which is why every run re-saved the previous clip first.
                const snapshot = Array.isArray(ui?.iocui360) ? ui.iocui360[0] : ui?.iocui360;
                const delivered = snapshot?.video_delivered;
                const alreadySaved = delivered === undefined
                    ? snapshot?.video_fresh === true
                    : delivered === true;
                if (alreadySaved) return;
                notifyFrame(frame, "request_video");
            });
        });
    },

    onExecuted(message) {
        const nodeId = String(message?.node ?? message?.node_id ?? "");
        if (!nodeId) return;
        frames.forEach((frame) => {
            if (frameNodeId(frame) !== nodeId) return;
            if (!frameIsLive(frame)) {
                frames.delete(frame);
                return;
            }
            // Same bookkeeping as the node hook, in case this frontend only
            // fires the extension-level callback.
            if (consumeSyncRun(nodeId)) purgeVideoIntent(nodeId);
            notifyFrame(frame, "node_executed");
        });
    },
});

// The backend emits this after a capture/video is committed.  Re-running just
// the save nodes of that slot delivers the pending payload; the version lets a
// repeated event for the same capture be ignored instead of saving it twice.
app.api?.addEventListener?.("iocui360.output_ready", (event) => {
    const nodeId = String(event?.detail?.node_id ?? "");
    const kind = event?.detail?.kind === "video" ? "video" : "image";
    const rawVersion = Number(event?.detail?.version);
    const version = Number.isFinite(rawVersion) ? rawVersion : null;
    if (!frames.size) return;
    for (const frame of frames) {
        if (!nodeId || frameNodeId(frame) === nodeId) {
            scheduleRun(kind, nodeId, version);
            break;
        }
    }
});

window.addEventListener("message", (event) => {
    const data = event.data;
    if (!data || data.source !== "iocui360-panorama") return;

    if (data.type === "ready") {
        frames.forEach((frame) => {
            if (frame.contentWindow === event.source) {
                sentIds.delete(frame);
                syncConfig();
            }
        });
    } else if (data.type === "request_sync_run") {
        const frame = [...frames].find((item) => item.contentWindow === event.source);
        const id = frameNodeId(frame);
        if (id) runPreviewOnly(id);
    }
});

// Node ids can be reassigned when a workflow is loaded; keep viewers informed.
setInterval(syncConfig, 1000);

console.info(`[${EXTENSION}] panorama preview node loaded`);
