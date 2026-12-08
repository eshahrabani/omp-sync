import { describe, expect, test } from "bun:test";
import {
	dashboardActionForInput,
	dashboardStatusLine,
	dashboardWidget,
	formatAge,
	formatBytes,
	renderDashboard,
	type DashboardSnapshot,
} from "../src/ui/dashboard";

const ANSI = /\x1b\[[0-9;]*m/g;
const strip = (text: string) => text.replace(ANSI, "");
const visible = (text: string) => [...strip(text)].length;

function snapshot(overrides: Partial<DashboardSnapshot> = {}): DashboardSnapshot {
	return {
		running: true,
		paused: false,
		version: "0.1.0",
		nodeId: "dae9df79-f389-4d7a-973b-4ec8229970f1",
		nodeName: "elan-desktop-omen",
		auth: "auto",
		bind: "100.72.59.94:38471",
		portZero: false,
		files: 18121,
		bytes: 1_902_273_478,
		pending: 0,
		applied: 4,
		conflicts: 1,
		historyRows: 1144,
		lastError: null,
		peers: [
			{ name: "thinkpad", address: "100.71.35.45:38471", connected: true, lastSeen: Date.now() - 5000, lastError: null, kind: "configured" },
			{ name: "server", address: "100.93.118.94:38471", connected: false, lastSeen: Date.now() - 90000, lastError: "timeout", kind: "auto" },
			{ name: "blocked", address: "100.64.0.9", connected: false, lastSeen: 0, lastError: null, kind: "ignored" },
		],
		conflictsList: [
			{ root: "config", path: "agent/config.yml", localHash: "a".repeat(12), remoteHash: "b".repeat(12), copyPath: "agent/config.sync-conflict-b.yml", createdAt: Date.now() - 60000, pending: 1 },
		],
		logLines: ["12:00:00 WARN peer_ws_error address=100.71.35.45:0"],
		...overrides,
	};
}

const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };

describe("dashboard renderer", () => {
	test("renders a width-safe status window", () => {
		const lines = renderDashboard({ snapshot: snapshot(), width: 80, theme, panel: "main" });
		for (const line of lines) expect(visible(line)).toBeLessThanOrEqual(80);
		const text = lines.map(strip).join("\n");
		expect(text).toContain("omp-sync");
		expect(text).toContain("RUNNING");
		expect(text).toContain("elan-desktop-omen");
		expect(text).toContain("PEERS");
		expect(text).toContain("1 unresolved conflict");
		expect(text).toContain("thinkpad");
		expect(text).toContain("server");
		expect(text).toContain("blocked");
		expect(text).toContain("[w] setup");
	});

	test("surfaces stopped state and the port-0 warning", () => {
		const lines = renderDashboard({ snapshot: snapshot({ running: false, portZero: true, lastError: "bind failed" }), width: 60, theme, panel: "main" });
		const text = lines.map(strip).join("\n");
		expect(text).toContain("STOPPED");
		expect(text).toContain("Port 0 is ephemeral");
		expect(text).toContain("bind failed");
		for (const line of lines) expect(visible(line)).toBeLessThanOrEqual(60);
	});

	test("switches to conflict and log panels", () => {
		const conflicts = renderDashboard({ snapshot: snapshot(), width: 80, theme, panel: "conflicts" }).map(strip).join("\n");
		expect(conflicts).toContain("CONFLICTS · 1 open");
		expect(conflicts).toContain("config:agent/config.yml");
		const logs = renderDashboard({ snapshot: snapshot(), width: 80, theme, panel: "logs" }).map(strip).join("\n");
		expect(logs).toContain("LOG ·");
		expect(logs).toContain("peer_ws_error");
	});

	test("keeps very narrow windows within bounds", () => {
		const lines = renderDashboard({ snapshot: snapshot(), width: 36, theme, panel: "main" });
		for (const line of lines) expect(visible(line)).toBeLessThanOrEqual(36);
	});
});

describe("dashboard helpers", () => {
	test("format bytes and ages", () => {
		expect(formatBytes(0)).toBe("0 B");
		expect(formatBytes(1024)).toBe("1.0 KiB");
		expect(formatBytes(1_902_273_478)).toMatch(/GiB$/);
		expect(formatAge(0)).toBe("never");
		expect(formatAge(Date.now() - 5000)).toBe("5s ago");
	});

	test("status line and attention widget", () => {
		expect(dashboardStatusLine(snapshot({ running: false }))).toBe("sync ○ off");
		expect(dashboardStatusLine(snapshot({ conflicts: 0, pending: 0 }))).toBe("sync ● 1 peer");
		expect(dashboardStatusLine(snapshot({ conflicts: 2 }))).toBe("sync ⚠ 2 conflicts");
		expect(dashboardWidget(snapshot({ conflicts: 0 }))).toBeNull();
		expect(dashboardWidget(snapshot({ conflicts: 1 }))?.[0]).toContain("1 unresolved conflict");
		expect(dashboardWidget(snapshot({ running: false }))?.[0]).toContain("daemon stopped");
		expect(dashboardWidget(snapshot({ conflicts: 0, portZero: true }))?.[0]).toContain("no fixed port");
	});

	test("maps raw keys to dashboard actions", () => {
		expect(dashboardActionForInput("q")).toBe("close");
		expect(dashboardActionForInput("\x1b")).toBe("close");
		expect(dashboardActionForInput("s")).toBe("toggle");
		expect(dashboardActionForInput("n")).toBe("sync-now");
		expect(dashboardActionForInput("c")).toBe("conflicts");
		expect(dashboardActionForInput("l")).toBe("logs");
		expect(dashboardActionForInput("w")).toBe("setup");
		expect(dashboardActionForInput("z")).toBeNull();
	});
});
