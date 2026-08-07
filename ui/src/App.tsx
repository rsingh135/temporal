import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { IpcRequest } from "./gen/IpcRequest";
import type { IpcResponse } from "./gen/IpcResponse";
import type { QueryCandidate } from "./gen/QueryCandidate";
import type { WindowNode } from "./gen/WindowNode";
import type { AdapterKind } from "./gen/AdapterKind";
import type { PreflightNode } from "./gen/PreflightNode";
import type { BanishTarget } from "./gen/BanishTarget";
import { relativeAge, scorePercent } from "./format";

// ---------------------------------------------------------------------------
// Daemon plumbing (the Tauri shell ferries opaque JSON frames)
// ---------------------------------------------------------------------------

async function sendRequest(request: IpcRequest): Promise<IpcResponse[]> {
    const frames = await invoke<string[]>("daemon_request", {
        requestJson: JSON.stringify(request),
    });
    return frames.map((frame) => JSON.parse(frame) as IpcResponse);
}

function hidePanel(): void {
    void invoke("hide_panel");
}

// ---------------------------------------------------------------------------
// View helpers
// ---------------------------------------------------------------------------

const ADAPTER_GLYPHS: Record<AdapterKind, string> = {
    chrome: "🌐",
    "terminal-app": "🖥",
    vscode: "📝",
    cursor: "📝",
    generic: "▫️",
};

/** Detail line for a speculative (not-yet-open) node. A deep-linked catalog
 *  launch is a one-tab browser node — show its target so the user sees the
 *  exact page that will open, not just "will open". */
function speculativeDetail(node: WindowNode): string {
    if (node.payload.kind === "browser" && node.payload.tabs.length === 1) {
        return node.payload.tabs[0].url;
    }
    return "not currently running";
}

/** Short human label for a node's captured state, shown in the staging list. */
function nodeDetail(node: WindowNode): string {
    const p = node.payload;
    switch (p.kind) {
        case "browser":
            return p.tabs.length === 1 ? "1 tab" : `${p.tabs.length} tabs`;
        case "terminal":
            return p.tabs.length === 1 ? p.tabs[0].cwd : `${p.tabs.length} terminal tabs`;
        case "editor":
            return p.folderPath;
        case "generic":
            return node.windowTitle;
    }
}

function speculativeDetail(node: WindowNode): string {
    return nodeDetail(node);
}

/** One expandable child of a window: a browser tab, a terminal working dir, or
 *  an editor open file. `secondary` is the muted second line (the URL / tty /
 *  full path). */
type SubItem = { primary: string; secondary?: string };

/** The children worth revealing when a window is expanded — the individual
 *  tabs of a browser, the shells of a terminal, the open files of an editor.
 *  Empty for windows with nothing to drill into (generic, an editor with no
 *  captured files), which is how NodeRow decides whether it's expandable. */
function nodeSubItems(node: WindowNode): SubItem[] {
    const p = node.payload;
    switch (p.kind) {
        case "browser":
            return p.tabs.map((t) => ({ primary: t.title.trim() || t.url, secondary: t.url }));
        case "terminal":
            return p.tabs.map((t) => ({ primary: t.cwd, secondary: t.tty }));
        case "editor":
            return p.openFiles.map((f) => ({ primary: baseName(f), secondary: f }));
        case "generic":
            return [];
    }
}

/** Last path segment of a `/`-separated path, for a compact open-file label. */
function baseName(path: string): string {
    const trimmed = path.replace(/\/+$/, "");
    return trimmed.slice(trimmed.lastIndexOf("/") + 1) || trimmed;
}

function permissionBannerText(p: { screenRecording: boolean; accessibility: boolean }): string | null {
    const missing: string[] = [];
    if (!p.screenRecording) missing.push("Screen Recording");
    if (!p.accessibility) missing.push("Accessibility");
    if (missing.length === 0) return null;
    return `${missing.join(" & ")} permission needed — enable in System Settings → Privacy & Security.`;
}

type NodeStatus = {
    nodeId: string;
    appName: string;
    state: "pending" | "ok" | "err";
    message?: string;
};

type Phase =
    | { kind: "searching" }
    | { kind: "staging"; candidate: QueryCandidate }
    | { kind: "banish-confirm"; keep: string[]; closing: BanishTarget[]; candidate: QueryCandidate }
    | { kind: "busy"; label: string; nodes?: NodeStatus[]; percent?: number }
    | { kind: "feedback"; ok: boolean; message: string };

/** Distinct, non-empty bundle ids of the nodes the user is keeping (not
 *  excluded) — the set banish must spare. */
function keepBundleIds(candidate: QueryCandidate, excluded: Set<string>): string[] {
    const ids = candidate.workspace.nodes
        .filter((n) => !excluded.has(n.nodeId) && n.bundleId.length > 0)
        .map((n) => n.bundleId);
    return [...new Set(ids)];
}

// ---------------------------------------------------------------------------
// Components
// ---------------------------------------------------------------------------

function CandidateRow(props: {
    candidate: QueryCandidate;
    selected: boolean;
    onPick: () => void;
}) {
    const w = props.candidate.workspace;
    const kind = props.candidate.kind;
    const classes = ["candidate", kind !== "workspace" && kind, props.selected && "selected"]
        .filter(Boolean)
        .join(" ");
    return (
        <div className={classes} onClick={props.onPick}>
            <div className="candidate-main">
                <span className="candidate-summary">
                    {kind === "group" && <span className="candidate-glyph">↳</span>}
                    {kind === "assembled" && <span className="candidate-glyph">✦</span>}
                    {kind === "summoned" && <span className="candidate-glyph">✨</span>}
                    {w.summary}
                </span>
                <span className="candidate-meta">
                    {relativeAge(Date.now(), w.capturedAtUnixMs)} · {w.nodes.length} windows ·{" "}
                    {scorePercent(props.candidate.score)}
                </span>
            </div>
            <div className="candidate-tags">{w.tags.slice(0, 6).join("  ")}</div>
        </div>
    );
}

function NodeRow(props: {
    node: WindowNode;
    excluded: boolean;
    focused: boolean;
    speculative: boolean;
    expanded: boolean;
    preflight?: PreflightNode;
    onToggle: () => void;
    onToggleExpand: () => void;
}) {
    const issues = props.preflight?.issues ?? [];
    const subItems = nodeSubItems(props.node);
    const expandable = subItems.length > 0;
    const classes = [
        "node",
        props.excluded && "excluded",
        props.focused && "focused",
        props.speculative && "speculative",
        issues.length > 0 && "has-issues",
    ]
        .filter(Boolean)
        .join(" ");
    // A chevron button inside a <label> would otherwise toggle the checkbox;
    // preventDefault stops that so the click only expands/collapses.
    const handleExpand = (e: React.MouseEvent) => {
        e.preventDefault();
        e.stopPropagation();
        props.onToggleExpand();
    };
    return (
        <div className="node-wrap">
            <label className={classes}>
                <input type="checkbox" checked={!props.excluded} onChange={props.onToggle} />
                <span className="node-glyph">{ADAPTER_GLYPHS[props.node.adapter]}</span>
                <div className="node-text">
                    <span className="node-title">
                        {props.speculative || props.node.windowTitle.trim() === ""
                            ? props.node.appName
                            : `${props.node.appName} — ${props.node.windowTitle}`}
                        {props.speculative && <span className="node-badge">＋ will open</span>}
                    </span>
                    <span className="node-detail">
                        {props.speculative ? speculativeDetail(props.node) : nodeDetail(props.node)}
                    </span>
                    {issues.map((issue, i) => (
                        <span className="node-issue" key={i}>
                            ⚠ {issue}
                        </span>
                    ))}
                </div>
                {expandable && (
                    <button
                        type="button"
                        className="node-expand"
                        aria-expanded={props.expanded}
                        aria-label={props.expanded ? "Collapse" : `Show ${subItems.length} items`}
                        title={props.expanded ? "Collapse" : `Show ${subItems.length} items`}
                        onClick={handleExpand}
                    >
                        {props.expanded ? "▾" : "▸"}
                    </button>
                )}
            </label>
            {expandable && props.expanded && (
                <ul className="node-subitems">
                    {subItems.map((item, i) => (
                        <li className="node-subitem" key={i}>
                            <span className="node-subitem-primary">{item.primary}</span>
                            {item.secondary && item.secondary !== item.primary && (
                                <span className="node-subitem-secondary">{item.secondary}</span>
                            )}
                        </li>
                    ))}
                </ul>
            )}
        </div>
    );

function BusyNodeRow(props: { status: NodeStatus }) {
    const icon = props.status.state === "pending" ? "⏳" : props.status.state === "ok" ? "✓" : "✕";
    return (
        <div className={`busy-node ${props.status.state}`}>
            <span className="busy-node-icon">{icon}</span>
            <span className="busy-node-name">{props.status.appName}</span>
            {props.status.message && <span className="busy-node-message">{props.status.message}</span>}
        </div>
    );
}

export function App() {
    const [query, setQuery] = useState("");
    const [candidates, setCandidates] = useState<QueryCandidate[]>([]);
    const [searching, setSearching] = useState(false);
    const [phase, setPhase] = useState<Phase>({ kind: "searching" });
    const [excluded, setExcluded] = useState<Set<string>>(new Set());
    const [expanded, setExpanded] = useState<Set<string>>(new Set());
    const [preview, setPreview] = useState<Map<string, PreflightNode>>(new Map());
    const [selectedIndex, setSelectedIndex] = useState(0);
    const [stagingIndex, setStagingIndex] = useState(0);
    const [permissions, setPermissions] = useState<{
        screenRecording: boolean;
        accessibility: boolean;
    } | null>(null);
    const inputRef = useRef<HTMLInputElement>(null);
    const nodesContainerRef = useRef<HTMLDivElement>(null);

    const checkPermissions = () => {
        sendRequest({ type: "permission-status" })
            .then((responses) => {
                const last = responses.at(-1);
                if (last?.type === "permission-status") {
                    setPermissions({
                        screenRecording: last.screenRecording,
                        accessibility: last.accessibility,
                    });
                }
            })
            .catch(() => {
                // Best-effort diagnostics; a failed check just leaves the banner hidden.
            });
    };

    const runQuery = (text: string) => {
        setSearching(true);
        // Non-empty text is an intent: synthesize a workspace from the live
        // desktop, history, and installed apps. Empty text browses recent
        // snapshots (with their semantic sub-groups).
        const request: IpcRequest =
            text.trim() === ""
                ? { type: "query", text: "", limit: 8 }
                : { type: "summon-intent", text };
        sendRequest(request)
            .then((responses) => {
                setSearching(false);
                const last = responses.at(-1);
                if (last?.type === "query-results") {
                    setCandidates(last.candidates);
                    setSelectedIndex(0);
                } else if (last?.type === "error") {
                    setPhase({ kind: "feedback", ok: false, message: last.message });
                }
            })
            .catch((e) => {
                setSearching(false);
                setPhase({ kind: "feedback", ok: false, message: String(e) });
            });
    };

    // Debounced search-as-you-type.
    useEffect(() => {
        const id = setTimeout(() => runQuery(query), 200);
        return () => clearTimeout(id);
    }, [query]);

    // Panel re-shown via hotkey: reset to a fresh search.
    useEffect(() => {
        const unlisten = listen("panel-shown", () => {
            setPhase({ kind: "searching" });
            setExcluded(new Set());
            setExpanded(new Set());
            setQuery("");
            runQuery("");
            checkPermissions();
            inputRef.current?.focus();
        });
        return () => {
            void unlisten.then((f) => f());
        };
    }, []);

    // Permission status at startup, before the panel is ever shown.
    useEffect(() => {
        checkPermissions();
    }, []);

    // Live per-node rehydration progress, streamed by the daemon as each node
    // starts/finishes; only applied while a "busy" phase is on screen.
    useEffect(() => {
        const unlisten = listen<string>("daemon-response", (event) => {
            let response: IpcResponse;
            try {
                response = JSON.parse(event.payload) as IpcResponse;
            } catch {
                return;
            }
            setPhase((prev) => {
                if (prev.kind !== "busy") return prev;
                if (response.type === "progress") {
                    return { ...prev, label: response.detail || response.stage, percent: response.percent };
                }
                if (response.type === "node-result" && prev.nodes) {
                    const nodes = prev.nodes.map((n) =>
                        n.nodeId === response.nodeId
                            ? {
                                  ...n,
                                  state: (response.ok ? "ok" : "err") as NodeStatus["state"],
                                  message: response.message ?? undefined,
                              }
                            : n,
                    );
                    return { ...prev, nodes };
                }
                return prev;
            });
        });
        return () => {
            void unlisten.then((f) => f());
        };
    }, []);

    // Autofocus the staging list so arrow keys work without a click first.
    useEffect(() => {
        if (phase.kind === "staging") {
            nodesContainerRef.current?.focus();
        }
    }, [phase.kind]);

    const finish = (responses: IpcResponse[]) => {
        const last = responses.at(-1);
        if (last?.type === "done") {
            setPhase({ kind: "feedback", ok: true, message: last.message });
        } else if (last?.type === "error") {
            setPhase({ kind: "feedback", ok: false, message: last.message });
        } else {
            setPhase({ kind: "feedback", ok: false, message: "unexpected daemon response" });
        }
    };

    const freeze = () => {
        setPhase({ kind: "busy", label: "Freezing current desktop…" });
        sendRequest({ type: "freeze" })
            .then(finish)
            .catch((e) => setPhase({ kind: "feedback", ok: false, message: String(e) }));
    };

    const rehydrate = (candidate: QueryCandidate) => {
        const included = candidate.workspace.nodes.filter((n) => !excluded.has(n.nodeId));
        setPhase({
            kind: "busy",
            label: "Rehydrating…",
            percent: 0,
            nodes: included.map((n) => ({ nodeId: n.nodeId, appName: n.appName, state: "pending" })),
        });
        // Only exclusions that still refer to real nodes go to the daemon.
        const valid = candidate.workspace.nodes
            .map((n) => n.nodeId)
            .filter((id) => excluded.has(id));
        sendRequest({
            type: "rehydrate",
            payload: { workspace: candidate.workspace, excludedNodeIds: valid },
        })
            .then(finish)
            .catch((e) => setPhase({ kind: "feedback", ok: false, message: String(e) }));
    };

    // Ask the daemon which running apps a banish would quit for the current
    // keep set, then show a hard confirmation before anything is closed.
    const previewBanish = (candidate: QueryCandidate) => {
        const keep = keepBundleIds(candidate, excluded);
        setPhase({ kind: "busy", label: "Checking what would close…" });
        sendRequest({ type: "banish-preview", keepBundleIds: keep })
            .then((responses) => {
                const result = [...responses]
                    .reverse()
                    .find((r) => r.type === "banish-preview" || r.type === "error");
                if (result?.type === "banish-preview") {
                    if (result.closing.length === 0) {
                        setPhase({
                            kind: "feedback",
                            ok: true,
                            message: "Nothing to banish — no other apps are running.",
                        });
                    } else {
                        setPhase({ kind: "banish-confirm", keep, closing: result.closing, candidate });
                    }
                } else if (result?.type === "error") {
                    setPhase({ kind: "feedback", ok: false, message: result.message });
                } else {
                    setPhase({ kind: "feedback", ok: false, message: "unexpected daemon response" });
                }
            })
            .catch((e) => setPhase({ kind: "feedback", ok: false, message: String(e) }));
    };

    // Destructive: freezes the current desktop (daemon-side), then quits every
    // app outside the keep set. The frozen snapshot id in the result is the undo.
    const runBanish = (keep: string[]) => {
        setPhase({ kind: "busy", label: "Freezing, then quitting apps…", percent: 0 });
        sendRequest({ type: "banish", keepBundleIds: keep })
            .then((responses) => {
                const last = responses.at(-1);
                if (last?.type === "banish-complete") {
                    const closed = last.closed.length;
                    const failed = last.failures.length;
                    const undo = `Undo by rehydrating ${last.frozenWorkspaceId}.`;
                    const summary =
                        failed === 0
                            ? `Banished ${closed} app${closed === 1 ? "" : "s"}. ${undo}`
                            : `Banished ${closed}, ${failed} refused to quit: ${last.failures.join(
                                  "; ",
                              )}. ${undo}`;
                    setPhase({ kind: "feedback", ok: failed === 0, message: summary });
                } else if (last?.type === "error") {
                    setPhase({ kind: "feedback", ok: false, message: last.message });
                } else {
                    setPhase({ kind: "feedback", ok: false, message: "unexpected daemon response" });
                }
            })
            .catch((e) => setPhase({ kind: "feedback", ok: false, message: String(e) }));
    };

    const stage = (candidate: QueryCandidate) => {
        setExcluded(new Set());
        setExpanded(new Set());
        setStagingIndex(0);
        setPreview(new Map());
        setPhase({ kind: "staging", candidate });
        // Dry-run what rehydration would do so the staging list can warn about
        // missing apps / moved windows / skipped tabs. Best-effort: issues are
        // per-node and independent of exclusions, so preview the full set once.
        sendRequest({
            type: "rehydrate-preview",
            payload: { workspace: candidate.workspace, excludedNodeIds: [] },
        })
            .then((responses) => {
                const last = responses[responses.length - 1];
                if (last?.type === "rehydrate-preview") {
                    setPreview(new Map(last.nodes.map((n) => [n.nodeId, n])));
                }
            })
            .catch(() => {
                /* preview is advisory; rehydrate still works without it */
            });
    };

    const toggleExcluded = (nodeId: string) => {
        setExcluded((prev) => {
            const next = new Set(prev);
            if (next.has(nodeId)) next.delete(nodeId);
            else next.add(nodeId);
            return next;
        });
    };

    const setNodeExpanded = (nodeId: string, want: boolean) => {
        setExpanded((prev) => {
            if (prev.has(nodeId) === want) return prev;
            const next = new Set(prev);
            if (want) next.add(nodeId);
            else next.delete(nodeId);
            return next;
        });
    };

    const toggleExpanded = (nodeId: string) => setNodeExpanded(nodeId, !expanded.has(nodeId));

    const onSearchKey = (key: string) => {
        if (key === "Escape") hidePanel();
        else if (key === "ArrowDown") {
            setSelectedIndex((i) => Math.min(i + 1, candidates.length - 1));
        } else if (key === "ArrowUp") {
            setSelectedIndex((i) => Math.max(i - 1, 0));
        } else if (key === "Enter") {
            const candidate = candidates[selectedIndex];
            if (candidate) stage(candidate);
        }
    };

    const onStagingKey = (e: React.KeyboardEvent, nodes: WindowNode[]) => {
        if (e.key === "ArrowDown") {
            e.preventDefault();
            setStagingIndex((i) => Math.min(i + 1, nodes.length - 1));
        } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setStagingIndex((i) => Math.max(i - 1, 0));
        } else if (e.key === " " || e.key === "Enter") {
            e.preventDefault();
            const node = nodes[stagingIndex];
            if (node) toggleExcluded(node.nodeId);
        } else if (e.key === "ArrowRight") {
            e.preventDefault();
            const node = nodes[stagingIndex];
            if (node && nodeSubItems(node).length > 0) setNodeExpanded(node.nodeId, true);
        } else if (e.key === "ArrowLeft") {
            e.preventDefault();
            const node = nodes[stagingIndex];
            if (node) setNodeExpanded(node.nodeId, false);
        } else if (e.key === "Escape") {
            setPhase({ kind: "searching" });
        }
    };

    const permissionBanner = permissions ? permissionBannerText(permissions) : null;

    return (
        <div className="panel">
            {phase.kind === "searching" && (
                <>
                    {permissionBanner && <div className="permission-banner">{permissionBanner}</div>}
                    <input
                        className="omnibar"
                        ref={inputRef}
                        autoFocus
                        placeholder="Summon a workspace…  (⌥Space to dismiss)"
                        value={query}
                        onChange={(e) => setQuery(e.target.value)}
                        onKeyDown={(e) => onSearchKey(e.key)}
                    />
                    <div className="candidates">
                        {!searching && candidates.length === 0 && (
                            <div className="empty-state">
                                {query.trim() === ""
                                    ? "Freeze your first workspace."
                                    : `No workspaces match "${query}".`}
                            </div>
                        )}
                        {candidates.map((candidate, i) => (
                            <CandidateRow
                                key={candidate.workspace.workspaceId}
                                candidate={candidate}
                                selected={i === selectedIndex}
                                onPick={() => stage(candidate)}
                            />
                        ))}
                    </div>
                    <div className="footer">
                        <span className="hint">
                            {searching ? "Searching…" : "↑↓ select · ⏎ stage · esc dismiss"}
                        </span>
                        <button className="freeze" onClick={freeze}>
                            ❄ Freeze now
                        </button>
                    </div>
                </>
            )}
            {phase.kind === "staging" && (
                <>
                    <div className="staging-header">
                        <span className="staging-summary">{phase.candidate.workspace.summary}</span>
                        <span className="staging-meta">
                            {relativeAge(Date.now(), phase.candidate.workspace.capturedAtUnixMs)}
                        </span>
                    </div>
                    <div
                        className="nodes"
                        tabIndex={0}
                        ref={nodesContainerRef}
                        onKeyDown={(e) => onStagingKey(e, phase.candidate.workspace.nodes)}
                    >
                        {phase.candidate.workspace.nodes.map((node, i) => (
                            <NodeRow
                                key={node.nodeId}
                                node={node}
                                excluded={excluded.has(node.nodeId)}
                                focused={i === stagingIndex}
                                speculative={(phase.candidate.speculativeNodeIds ?? []).includes(
                                    node.nodeId,
                                )}
                                expanded={expanded.has(node.nodeId)}
                                preflight={preview.get(node.nodeId)}
                                onToggle={() => toggleExcluded(node.nodeId)}
                                onToggleExpand={() => toggleExpanded(node.nodeId)}
                            />
                        ))}
                    </div>
                    <div className="footer">
                        <button className="back" onClick={() => setPhase({ kind: "searching" })}>
                            ← Back
                        </button>
                        <button
                            className="banish"
                            title="Freeze the current desktop, then quit every app not kept here"
                            onClick={() => previewBanish(phase.candidate)}
                        >
                            ⊘ Banish others
                        </button>
                        <button className="approve" onClick={() => rehydrate(phase.candidate)}>
                            Rehydrate{" "}
                            {
                                phase.candidate.workspace.nodes.filter(
                                    (n) => !excluded.has(n.nodeId),
                                ).length
                            }{" "}
                            windows
                        </button>
                    </div>
                </>
            )}
            {phase.kind === "banish-confirm" && (
                <>
                    <div className="banish-header">
                        <span className="banish-title">
                            Quit {phase.closing.length} app
                            {phase.closing.length === 1 ? "" : "s"}?
                        </span>
                        <span className="banish-subtitle">
                            The current desktop is frozen first — undo by rehydrating that
                            snapshot. Apps with unsaved work will prompt you to save.
                        </span>
                    </div>
                    <div className="banish-list">
                        {phase.closing.map((t) => (
                            <div className="banish-item" key={t.bundleId}>
                                <span className="banish-item-name">{t.appName}</span>
                                <span className="banish-item-id">{t.bundleId}</span>
                            </div>
                        ))}
                    </div>
                    <div className="footer">
                        <button
                            className="back"
                            onClick={() => setPhase({ kind: "staging", candidate: phase.candidate })}
                        >
                            ← Cancel
                        </button>
                        <button className="banish-confirm" onClick={() => runBanish(phase.keep)}>
                            Quit {phase.closing.length} app
                            {phase.closing.length === 1 ? "" : "s"}
                        </button>
                    </div>
                </>
            )}
            {phase.kind === "busy" && (
                <div className="busy">
                    <div className="busy-label">{phase.label}</div>
                    {phase.percent !== undefined && (
                        <div className="busy-bar">
                            <div className="busy-bar-fill" style={{ width: `${phase.percent}%` }} />
                        </div>
                    )}
                    {phase.nodes && (
                        <div className="busy-nodes">
                            {phase.nodes.map((status) => (
                                <BusyNodeRow key={status.nodeId} status={status} />
                            ))}
                        </div>
                    )}
                </div>
            )}
            {phase.kind === "feedback" && (
                <>
                    <div className={phase.ok ? "feedback ok" : "feedback err"}>{phase.message}</div>
                    <div className="footer">
                        <button className="back" onClick={() => setPhase({ kind: "searching" })}>
                            ← Back to search
                        </button>
                    </div>
                </>
            )}
        </div>
    );
}
