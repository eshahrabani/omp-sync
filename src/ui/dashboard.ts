export interface DashboardTheme {
	fg?(color: string, text: string): string;
	bold?(text: string): string;
}

export interface DashboardPeer {
	name: string;
	address: string;
	connected: boolean;
	lastSeen: number;
	lastError: string | null;
	kind: "configured" | "auto" | "ignored";
}

export interface DashboardConflict {
	root: string;
	path: string;
	localHash: string;
	remoteHash: string;
	copyPath: string | null;
	createdAt: number;
	pending: number;
}

export interface DashboardSnapshot {
	running: boolean;
	paused: boolean;
	version: string;
	nodeId: string;
	nodeName: string;
	auth: string;
	bind: string;
	portZero: boolean;
	files: number;
	bytes: number;
	pending: number;
	applied: number;
	conflicts: number;
	historyRows: number;
	lastError: string | null;
	peers: DashboardPeer[];
	conflictsList: DashboardConflict[];
	logLines: string[];
}

export type DashboardPanel = "main" | "conflicts" | "logs";

export interface DashboardOptions {
	snapshot: DashboardSnapshot;
	width: number;
	theme: DashboardTheme;
	panel: DashboardPanel;
	message?: string;
	busy?: boolean;
	now?: number;
}

const ANSI_RE = /\x1b\[[0-9;]*m/g;

function stripAnsi(text: string): string {
	return text.replace(ANSI_RE, "");
}

function visibleLength(text: string): number {
	return [...stripAnsi(text)].length;
}

function truncatePlain(text: string, width: number): string {
	if (width <= 0) return "";
	const chars = [...text];
	if (chars.length <= width) return text;
	if (width <= 1) return "…".slice(0, width);
	return `${chars.slice(0, width - 1).join("")}…`;
}

function padPlain(text: string, width: number): string {
	const length = visibleLength(text);
	if (length >= width) return text;
	return `${text}${" ".repeat(width - length)}`;
}

function paint(theme: DashboardTheme, color: string, text: string): string {
	try {
		return theme.fg ? theme.fg(color, text) : text;
	} catch {
		return text;
	}
}

interface Segment {
	text: string;
	color?: string;
	bold?: boolean;
}

function segmentsText(segments: Segment[], width: number, theme: DashboardTheme): string {
	let remaining = width;
	const parts: string[] = [];
	for (const segment of segments) {
		if (remaining <= 0) break;
		const text = truncatePlain(segment.text, remaining);
		if (text === "") continue;
		let styled = segment.color ? paint(theme, segment.color, text) : text;
		if (segment.bold && theme.bold) {
			try {
				styled = theme.bold(styled);
			} catch {
				// Keep unstyled.
			}
		}
		parts.push(styled);
		remaining -= visibleLength(text);
	}
	return padPlain(parts.join(""), width);
}

function borderLine(width: number, left: string, right: string, fill: string, theme: DashboardTheme): string {
	const inner = Math.max(0, width - 2);
	return paint(theme, "muted", `${left}${fill.repeat(inner)}${right}`);
}

function contentLine(width: number, segments: Segment[], theme: DashboardTheme): string {
	const inner = Math.max(1, width - 4);
	return `${paint(theme, "muted", "│")} ${segmentsText(segments, inner, theme)} ${paint(theme, "muted", "│")}`;
}

function section(width: number, theme: DashboardTheme): string {
	return contentLine(width, [{ text: "─".repeat(Math.max(1, width - 4)), color: "muted" }], theme);
}

export function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
	const units = ["B", "KiB", "MiB", "GiB", "TiB"];
	let value = bytes;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit += 1;
	}
	return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

export function formatAge(ms: number, now = Date.now()): string {
	if (!Number.isFinite(ms) || ms <= 0) return "never";
	const seconds = Math.max(0, Math.round((now - ms) / 1000));
	if (seconds < 60) return `${seconds}s ago`;
	if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
	if (seconds < 86400) return `${Math.round(seconds / 3600)}h ago`;
	return `${Math.round(seconds / 86400)}d ago`;
}

function stateBadge(snapshot: DashboardSnapshot, theme: DashboardTheme): Segment[] {
	if (!snapshot.running) return [{ text: "○ STOPPED", color: "error", bold: true }];
	if (snapshot.paused) return [{ text: "Ⅱ PAUSED", color: "warning", bold: true }];
	if (snapshot.pending > 0) return [{ text: "● SYNCING", color: "accent", bold: true }];
	return [{ text: "● RUNNING", color: "success", bold: true }];
}

function peerSegments(peer: DashboardPeer, now: number): Segment[] {
	const dot = peer.connected ? "●" : peer.kind === "ignored" ? "⊘" : "○";
	const color = peer.connected ? "success" : peer.kind === "ignored" ? "error" : "muted";
	const suffix =
		peer.kind === "ignored"
			? "ignored"
			: peer.connected
				? `connected · ${formatAge(peer.lastSeen, now)}`
				: peer.lastError
					? `error: ${peer.lastError}`
					: `offline · ${formatAge(peer.lastSeen, now)}`;
	const name = peer.name && peer.name !== peer.address ? peer.name : "";
	return [
		{ text: `${dot} `, color },
		...(name ? [{ text: name, color: peer.connected ? undefined : "muted", bold: peer.connected }] : []),
		{ text: name ? `  ${peer.address}  ` : `${peer.address}  `, color: "muted" },
		{ text: suffix, color: peer.connected ? "success" : peer.kind === "ignored" ? "error" : "muted" },
	];
}

/** Render a full-screen dashboard as width-safe rows. */
export function renderDashboard(options: DashboardOptions): string[] {
	const { snapshot, theme } = options;
	const width = Math.max(36, options.width);
	const now = options.now ?? Date.now();
	const lines: string[] = [];
	lines.push(borderLine(width, "┌", "┐", "─", theme));
	lines.push(
		contentLine(
			width,
			[
				{ text: snapshot.running ? "omp-sync" : "omp-sync", color: "accent", bold: true },
				{ text: `  ${snapshot.version}`, color: "muted" },
				{ text: "   " },
				...stateBadge(snapshot, theme),
			],
			theme,
		),
	);
	lines.push(
		contentLine(
			width,
			[
				{ text: snapshot.nodeName || "unknown host", bold: true },
				{ text: `  ${snapshot.auth || "auto"} · ${snapshot.bind || "not bound"}`, color: "muted" },
			],
			theme,
		),
	);
	lines.push(contentLine(width, [{ text: `node ${snapshot.nodeId.slice(0, 8) || "unknown"}`, color: "muted" }], theme));
	lines.push(section(width, theme));

	lines.push(
		contentLine(
			width,
			[
				{ text: "FILES ", color: "muted" },
				{ text: snapshot.files.toLocaleString(), bold: true },
				{ text: "   DATA ", color: "muted" },
				{ text: formatBytes(snapshot.bytes), bold: true },
				{ text: "   PENDING ", color: "muted" },
				{ text: String(snapshot.pending), color: snapshot.pending > 0 ? "warning" : undefined },
				{ text: "   APPLIED ", color: "muted" },
				{ text: String(snapshot.applied) },
			],
			theme,
		),
	);
	lines.push(
		contentLine(
			width,
			[
				{ text: "CONFLICTS ", color: "muted" },
				{ text: String(snapshot.conflicts), color: snapshot.conflicts > 0 ? "error" : "success", bold: snapshot.conflicts > 0 },
				{ text: "   HISTORY ", color: "muted" },
				{ text: `${snapshot.historyRows.toLocaleString()} rows` },
			],
			theme,
		),
	);

	if (snapshot.portZero) {
		lines.push(section(width, theme));
		lines.push(
			contentLine(
				width,
				[
					{ text: "⚠ ", color: "warning" },
					{ text: "Port 0 is ephemeral; peers cannot discover this daemon. Press ", color: "warning" },
					{ text: "w", color: "accent", bold: true },
					{ text: " to choose a fixed port.", color: "warning" },
				],
				theme,
			),
		);
	}
	if (snapshot.lastError) {
		lines.push(
			contentLine(
				width,
				[
					{ text: "✖ ", color: "error" },
					{ text: snapshot.lastError, color: "error" },
				],
				theme,
			),
		);
	}

	lines.push(section(width, theme));
	if (options.panel === "logs") {
		lines.push(contentLine(width, [{ text: `LOG · ${snapshot.logLines.length} recent lines`, color: "accent", bold: true }], theme));
		const logs = snapshot.logLines.slice(-8);
		if (logs.length === 0) lines.push(contentLine(width, [{ text: "No log lines yet.", color: "muted" }], theme));
		for (const line of logs) lines.push(contentLine(width, [{ text: line, color: "muted" }], theme));
	} else if (options.panel === "conflicts") {
		lines.push(contentLine(width, [{ text: `CONFLICTS · ${snapshot.conflictsList.length} open`, color: "error", bold: true }], theme));
		if (snapshot.conflictsList.length === 0) {
			lines.push(contentLine(width, [{ text: "No conflicts. Everything is merged.", color: "success" }], theme));
		}
		for (const conflict of snapshot.conflictsList.slice(0, 8)) {
			lines.push(
				contentLine(
					width,
					[
						{ text: "⚠ ", color: "warning" },
						{ text: `${conflict.root}:${conflict.path}` },
						{ text: `  pending ${conflict.pending} · ${formatAge(conflict.createdAt, now)}`, color: "muted" },
					],
					theme,
				),
			);
		}
	} else {
		const connected = snapshot.peers.filter((peer) => peer.connected).length;
		lines.push(
			contentLine(
				width,
				[
					{ text: "PEERS ", color: "muted" },
					{ text: `${connected} connected`, color: connected > 0 ? "success" : "warning", bold: true },
					{ text: ` / ${snapshot.peers.length} known`, color: "muted" },
				],
				theme,
			),
		);
		if (snapshot.peers.length === 0) {
			lines.push(
				contentLine(
					width,
					[{ text: "No peers yet — same-user Tailscale machines connect automatically; press a to add one.", color: "muted" }],
					theme,
				),
			);
		}
		const ordered = [...snapshot.peers].sort((a, b) => Number(b.connected) - Number(a.connected) || a.name.localeCompare(b.name));
		for (const peer of ordered.slice(0, 5)) lines.push(contentLine(width, peerSegments(peer, now), theme));
		if (ordered.length > 5) {
			lines.push(contentLine(width, [{ text: `… ${ordered.length - 5} more; run /sync machines`, color: "muted" }], theme));
		}
		if (snapshot.conflicts > 0) {
			lines.push(
				contentLine(
					width,
					[
						{ text: "⚠ ", color: "warning" },
						{ text: `${snapshot.conflicts} unresolved conflict(s); press `, color: "warning" },
						{ text: "c", color: "accent", bold: true },
						{ text: " to inspect.", color: "warning" },
					],
					theme,
				),
			);
		}
	}

	if (options.message) {
		lines.push(section(width, theme));
		lines.push(
			contentLine(
				width,
				[
					{ text: options.busy ? "… " : "» ", color: options.busy ? "warning" : "accent" },
					{ text: options.message, color: options.busy ? "warning" : undefined },
				],
				theme,
			),
		);
	}
	lines.push(section(width, theme));
	lines.push(
		contentLine(
			width,
			[
				{ text: "[s]", color: "accent", bold: true },
				{ text: " start/stop  ", color: "muted" },
				{ text: "[n]", color: "accent", bold: true },
				{ text: " sync now  ", color: "muted" },
				{ text: "[r]", color: "accent", bold: true },
				{ text: " refresh  ", color: "muted" },
				{ text: "[c]", color: "accent", bold: true },
				{ text: " conflicts  ", color: "muted" },
				{ text: "[l]", color: "accent", bold: true },
				{ text: " log", color: "muted" },
			],
			theme,
		),
	);
	lines.push(
		contentLine(
			width,
			[
				{ text: "[w]", color: "accent", bold: true },
				{ text: " setup  ", color: "muted" },
				{ text: "[a]", color: "accent", bold: true },
				{ text: " add  ", color: "muted" },
				{ text: "[x]", color: "accent", bold: true },
				{ text: " remove  ", color: "muted" },
				{ text: "[q]", color: "accent", bold: true },
				{ text: " close", color: "muted" },
			],
			theme,
		),
	);
	lines.push(borderLine(width, "└", "┘", "─", theme));
	return lines.map((line) => truncateAnsiSafe(line, width));
}

function truncateAnsiSafe(line: string, width: number): string {
	if (visibleLength(line) <= width) return line;
	// Rows are already padded to width; this is only a defensive cut for
	// malformed wide content. Strip styling rather than risk a broken escape.
	return truncatePlain(stripAnsi(line), width);
}

export function dashboardStatusLine(snapshot: DashboardSnapshot): string {
	if (!snapshot.running) return "sync ○ off";
	if (snapshot.paused) return "sync Ⅱ paused";
	if (snapshot.conflicts > 0) return `sync ⚠ ${snapshot.conflicts} conflict${snapshot.conflicts === 1 ? "" : "s"}`;
	const peers = snapshot.peers.filter((peer) => peer.connected).length;
	return `sync ● ${peers} peer${peers === 1 ? "" : "s"}${snapshot.pending > 0 ? ` · ${snapshot.pending} pending` : ""}`;
}

/** Compact prompt widget shown only when the user needs to act. */
export function dashboardWidget(snapshot: DashboardSnapshot): string[] | null {
	if (!snapshot.running) return ["omp-sync: daemon stopped", "Run /sync to start or /sync setup"];
	if (snapshot.portZero) return ["omp-sync: no fixed port; peers cannot discover this daemon", "Press /sync and then w to fix"];
	if (snapshot.conflicts > 0) {
		return [`omp-sync: ${snapshot.conflicts} unresolved conflict${snapshot.conflicts === 1 ? "" : "s"}`, "Run /sync and press c to inspect"];
	}
	if (snapshot.lastError) return [`omp-sync: ${snapshot.lastError}`, "Run /sync doctor"];
	return null;
}

export type DashboardAction =
	| "close"
	| "refresh"
	| "toggle"
	| "sync-now"
	| "conflicts"
	| "logs"
	| "setup"
	| "add"
	| "remove";

/** Map raw key input from a rows view to a dashboard action. */
export function dashboardActionForInput(data: string): DashboardAction | null {
	if (data === "q" || data === "\x1b" || data === "\x03") return "close";
	switch (data) {
		case "s":
			return "toggle";
		case "n":
			return "sync-now";
		case "r":
			return "refresh";
		case "c":
			return "conflicts";
		case "l":
			return "logs";
		case "w":
			return "setup";
		case "a":
			return "add";
		case "x":
			return "remove";
		default:
			return null;
	}
}
