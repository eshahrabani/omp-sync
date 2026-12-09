import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import extension, {
	addPeerConfig,
	buildSetupConfig,
	configuredEntryForLive,
	configuredEntryForMachine,
	effectivePort,
	parsePairPayload,
	parseResolveArgs,
	peerLabel,
	removePeerConfig,
	repairPeerPorts,
	resolveRunner,
	runCommand,
	samePeer,
	unignorePeerConfig,
} from "../src/extension";
import { defaultConfig, loadConfig, saveConfig } from "../src/shared/config";
import { VERSION } from "../src/shared/version";

interface FakeContext {
	agent: { kind: string };
	hasUI?: boolean;
	mode?: string;
	ui: {
		notify(message: string, type?: string): void;
		select?(title: string, options: string[]): Promise<string | undefined>;
		confirm?(title: string, message: string): Promise<boolean>;
		input?(title: string, placeholder?: string): Promise<string | undefined>;
	};
	setTimeout(handler: () => void | Promise<void>, ms: number): unknown;
	setInterval(handler: () => void | Promise<void>, ms: number): unknown;
	clearTimer(handle: unknown): void;
}

function fakePi() {
	const commands = new Map<string, { description: string; handler: (args: string, ctx: unknown) => unknown }>();
	const tools = new Map<string, { name: string; label: string; description: string; approval: string }>();
	const events: string[] = [];
	const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>();
	const pi = {
		on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
			events.push(event);
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		registerCommand(name: string, definition: { description: string; handler: (args: string, ctx: unknown) => unknown }) {
			commands.set(name, definition);
		},
		registerTool(definition: { name: string; label: string; description: string; approval: string }) {
			tools.set(definition.name, definition);
		},
		zod: {
			object(shape: Record<string, unknown>) {
				return { shape };
			},
			boolean() {
				const type = {
					optional() {
						return type;
					},
					describe() {
						return type;
					},
				};
				return type;
			},
		},
	};
	return { pi, commands, tools, events, handlers };
}

function scriptedContext(
	notifications: string[],
	script: { select?: (string | undefined)[]; confirm?: boolean[]; input?: (string | undefined)[] },
): FakeContext & { timers: unknown[] } {
	const ctx = fakeContext(notifications);
	ctx.hasUI = true;
	const selects = [...(script.select ?? [])];
	const confirms = [...(script.confirm ?? [])];
	const inputs = [...(script.input ?? [])];
	ctx.ui.select = async () => selects.shift();
	ctx.ui.confirm = async () => confirms.shift() ?? false;
	ctx.ui.input = async () => inputs.shift();
	return ctx;
}

function fakeContext(notifications: string[], kind = "main"): FakeContext & { timers: unknown[] } {
	const timers: unknown[] = [];
	return {
		agent: { kind },
		ui: { notify: (message: string) => notifications.push(message) },
		setTimeout: (handler) => {
			const handle = setTimeout(handler, 0);
			handle.unref?.();
			timers.push(handle);
			return handle;
		},
		setInterval: (handler) => {
			const handle = setInterval(handler, 1000);
			handle.unref?.();
			timers.push(handle);
			return handle;
		},
		clearTimer: (handle) => clearTimeout(handle as NodeJS.Timeout),
		timers,
	};
}

describe("extension registration", () => {
	test("plugin version matches the daemon constant", () => {
		const manifest = JSON.parse(fs.readFileSync(path.join(import.meta.dir, "..", "package.json"), "utf8")) as { version: string };
		expect(manifest.version).toBe(VERSION);
	});

	test("registers the sync command, status tool, and session hooks", () => {
		const { pi, commands, tools, events } = fakePi();
		extension(pi as never);
		expect([...commands.keys()].sort()).toEqual(["omp-sync", "sync"]);
		expect([...tools.keys()]).toEqual(["sync_status"]);
		expect(tools.get("sync_status")?.approval).toBe("read");
		expect(events).toContain("session_start");
		expect(events).toContain("session_shutdown");
	});

	test("ignores subagent sessions", async () => {
		const { pi, handlers } = fakePi();
		extension(pi as never);
		const notifications: string[] = [];
		const ctx = fakeContext(notifications, "sub");
		for (const handler of handlers.get("session_start") ?? []) await handler({ type: "session_start" }, ctx);
		expect(ctx.timers).toHaveLength(0);
		expect(notifications).toHaveLength(0);
	});

	test("intercepts /sync before built-in command expansion", async () => {
		const home = fs.mkdtempSync(path.join(os.tmpdir(), "omp-sync-ext-input-"));
		const configRoot = path.join(home, ".omp");
		fs.mkdirSync(path.join(configRoot, "sync"), { recursive: true });
		fs.writeFileSync(path.join(configRoot, "sync", "config.json"), JSON.stringify({ autostart: false }));
		const originalEnv = process.env.PI_CONFIG_DIR;
		process.env.PI_CONFIG_DIR = configRoot;
		try {
			const { pi, handlers } = fakePi();
			extension(pi as never);
			const notifications: string[] = [];
			const ctx = fakeContext(notifications);
			const inputHandler = (handlers.get("input") ?? [])[0];
			expect(inputHandler).toBeTruthy();
			const ignored = await inputHandler({ type: "input", text: "hello" }, ctx);
			expect(ignored).toBeUndefined();
			const handled = await inputHandler({ type: "input", text: "/sync peers" }, ctx);
			expect(handled).toEqual({ handled: true });
			expect(notifications.join(" ")).toContain("no peers known");
		} finally {
			if (originalEnv === undefined) delete process.env.PI_CONFIG_DIR;
			else process.env.PI_CONFIG_DIR = originalEnv;
		}
	});

	test("main session with autostart disabled reports without scheduling timers", async () => {
		const home = fs.mkdtempSync(path.join(os.tmpdir(), "omp-sync-ext-home-"));
		const configRoot = path.join(home, ".omp");
		fs.mkdirSync(path.join(configRoot, "sync"), { recursive: true });
		fs.writeFileSync(path.join(configRoot, "sync", "config.json"), JSON.stringify({ autostart: false }));
		const originalEnv = process.env.PI_CONFIG_DIR;
		process.env.PI_CONFIG_DIR = configRoot;
		try {
			const { pi, handlers } = fakePi();
			extension(pi as never);
			const notifications: string[] = [];
			const ctx = fakeContext(notifications);
			for (const handler of handlers.get("session_start") ?? []) await handler({ type: "session_start" }, ctx);
			expect(ctx.timers).toHaveLength(0);
		} finally {
			if (originalEnv === undefined) delete process.env.PI_CONFIG_DIR;
			else process.env.PI_CONFIG_DIR = originalEnv;
		}
	});
});

describe("dashboard routing", () => {
	test("bare /sync opens the fullscreen dashboard in TUI mode", async () => {
		const home = fs.mkdtempSync(path.join(os.tmpdir(), "omp-sync-ext-dash-"));
		const configRoot = path.join(home, ".omp");
		const stateDir = path.join(configRoot, "sync");
		saveConfig(stateDir, { ...defaultConfig(), autostart: false });
		const originalEnv = process.env.PI_CONFIG_DIR;
		process.env.PI_CONFIG_DIR = configRoot;
		try {
			const notifications: string[] = [];
			const ctx = fakeContext(notifications);
			ctx.mode = "tui";
			let calls = 0;
			let options: { overlay?: boolean; fullscreen?: boolean } | undefined;
			ctx.ui.custom = async (_factory, opts) => {
				calls += 1;
				options = opts;
				return undefined as never;
			};
			await runCommand(ctx, "");
			expect(calls).toBe(1);
			expect(options?.fullscreen).toBe(true);
			expect(options?.overlay).toBe(true);
		} finally {
			if (originalEnv === undefined) delete process.env.PI_CONFIG_DIR;
			else process.env.PI_CONFIG_DIR = originalEnv;
		}
	});
});

describe("machine config helpers", () => {
	test("adds, removes, and unignores peers deterministically", () => {
		const base = { ...defaultConfig(), peers: [], ignorePeers: ["100.64.0.9"] };
		const added = addPeerConfig(base, "100.64.0.9:38471");
		expect(added.peers).toEqual(["100.64.0.9:38471"]);
		expect(added.ignorePeers).toEqual([]);
		expect(base.peers).toEqual([]);
		expect(samePeer("100.64.0.9", "100.64.0.9:38471")).toBe(true);
		const removed = removePeerConfig(added, "100.64.0.9");
		expect(removed.peers).toEqual([]);
		expect(removed.ignorePeers).toContain("100.64.0.9");
		const blocked = removePeerConfig(base, "100.64.0.11");
		expect(blocked.peers).toEqual([]);
		expect(blocked.ignorePeers).toContain("100.64.0.11");
		expect(removePeerConfig(blocked, "100.64.0.11").ignorePeers).toEqual(["100.64.0.9"]);
		expect(unignorePeerConfig(base, "100.64.0.9").ignorePeers).toEqual([]);
	});

	test("stores and matches readable machine names", () => {
		const entry = "100.64.0.9:38471";
		let config = addPeerConfig(defaultConfig(), entry, "Elan-Server");
		expect(config.peerNames).toEqual({ [entry]: "Elan-Server" });
		expect(peerLabel(config, entry)).toBe("Elan-Server (100.64.0.9:38471)");
		expect(addPeerConfig(config, "Elan-Server").peers).toEqual([entry]);
		expect(configuredEntryForLive(config, { address: entry, name: "elan-server" })).toBe(entry);
		expect(configuredEntryForMachine(config, { hostname: "Elan-Server", name: "elan-server", address: entry })).toBe(entry);
		const repaired = repairPeerPorts(
			{ ...config, peers: ["100.64.0.9:0"], peerNames: { "100.64.0.9:0": "Elan-Server" } },
			38471,
		);
		expect(repaired.peerNames).toEqual({ [entry]: "Elan-Server" });
		const removed = removePeerConfig(config, "Elan-Server");
		expect(removed.peers).toEqual([]);
		expect(removed.ignorePeers).toEqual([entry]);
	});

	test("repairs ephemeral ports instead of persisting :0 peers", () => {
		const base = {
			...defaultConfig(),
			port: 0,
			peers: ["100.64.0.5:0", "[::1]:0", "host:123"],
			peerNames: { "100.64.0.5:0": "thinkpad" },
			ignorePeers: ["100.64.0.9:0"],
		};
		expect(effectivePort(base, null)).toBe(38471);
		expect(effectivePort(base, { bind: "100.72.59.94:41234" } as never)).toBe(41234);
		const repaired = repairPeerPorts(base, 38471);
		expect(repaired.peers).toEqual(["100.64.0.5:38471", "[::1]:38471", "host:123"]);
		expect(repaired.ignorePeers).toEqual(["100.64.0.9:38471"]);
		expect(repaired.peerNames).toEqual({ "100.64.0.5:38471": "thinkpad" });
		expect(buildSetupConfig(base, { mode: "token", port: 0, autostart: true, syncHistory: true }).port).toBe(38471);
	});

	test("builds tailscale and token setup modes", () => {
		const base = defaultConfig();
		const tailscale = buildSetupConfig(base, { mode: "tailscale", port: 40000, autostart: false, syncHistory: true, tokenFallback: true });
		expect(tailscale.auth).toBe("auto");
		expect(tailscale.bind).toBe("auto");
		expect(tailscale.discover).toBe(true);
		expect(tailscale.port).toBe(40000);
		expect(tailscale.autostart).toBe(false);
		expect(tailscale.syncHistory).toBe(true);
		const strict = buildSetupConfig(base, { mode: "tailscale", port: 40000, autostart: true, syncHistory: true, tokenFallback: false });
		expect(strict.auth).toBe("tailscale");
		const token = buildSetupConfig(base, { mode: "token", port: 40001, autostart: true, syncHistory: false, bind: "loopback" });
		expect(token.auth).toBe("token");
		expect(token.bind).toBe("loopback");
		expect(token.discover).toBe(false);
		expect(token.port).toBe(40001);
	});
});

describe("machine commands without a daemon", () => {
	test("add, remove, block, and unblock update config.json", async () => {
		const home = fs.mkdtempSync(path.join(os.tmpdir(), "omp-sync-ext-machines-"));
		const configRoot = path.join(home, ".omp");
		const stateDir = path.join(configRoot, "sync");
		saveConfig(stateDir, { ...defaultConfig(), autostart: false });
		const originalEnv = process.env.PI_CONFIG_DIR;
		process.env.PI_CONFIG_DIR = configRoot;
		try {
			const notifications: string[] = [];
			const ctx = fakeContext(notifications);
			await runCommand(ctx, "add 100.64.0.9");
			expect(loadConfig(stateDir).config.peers).toEqual(["100.64.0.9"]);
			await runCommand(ctx, "remove 100.64.0.9");
			expect(loadConfig(stateDir).config.peers).toEqual([]);
			expect(loadConfig(stateDir).config.ignorePeers).toContain("100.64.0.9");
			await runCommand(ctx, "remove 100.64.0.10");
			expect(loadConfig(stateDir).config.ignorePeers).toContain("100.64.0.10");
			await runCommand(ctx, "add 100.64.0.10");
			const config = loadConfig(stateDir).config;
			expect(config.ignorePeers).not.toContain("100.64.0.10");
			expect(config.peers).toEqual(["100.64.0.10"]);
		} finally {
			if (originalEnv === undefined) delete process.env.PI_CONFIG_DIR;
			else process.env.PI_CONFIG_DIR = originalEnv;
		}
	});

	test("the setup wizard keeps a fixed port when input is empty", async () => {
		const home = fs.mkdtempSync(path.join(os.tmpdir(), "omp-sync-ext-wizard-port-"));
		const configRoot = path.join(home, ".omp");
		const stateDir = path.join(configRoot, "sync");
		saveConfig(stateDir, { ...defaultConfig(), autostart: false, port: 0, peers: ["100.64.0.5:0"] });
		const originalEnv = process.env.PI_CONFIG_DIR;
		process.env.PI_CONFIG_DIR = configRoot;
		try {
			const { pi, handlers } = fakePi();
			extension(pi as never);
			const ctx = scriptedContext([], {
				select: ["Pairing token: LAN or manual pairing", "All interfaces (LAN/Tailscale)"],
				input: [""],
				confirm: [false, true],
			});
			await (handlers.get("input") ?? [])[0]({ type: "input", text: "/sync setup" }, ctx);
			const config = loadConfig(stateDir).config;
			expect(config.port).toBe(38471);
			expect(config.peers).toEqual(["100.64.0.5:38471"]);
		} finally {
			if (originalEnv === undefined) delete process.env.PI_CONFIG_DIR;
			else process.env.PI_CONFIG_DIR = originalEnv;
		}
	});

	test("the setup wizard writes a working token config", async () => {
		const home = fs.mkdtempSync(path.join(os.tmpdir(), "omp-sync-ext-wizard-"));
		const configRoot = path.join(home, ".omp");
		const stateDir = path.join(configRoot, "sync");
		saveConfig(stateDir, { ...defaultConfig(), autostart: false });
		const originalEnv = process.env.PI_CONFIG_DIR;
		process.env.PI_CONFIG_DIR = configRoot;
		try {
			const { pi, handlers } = fakePi();
			extension(pi as never);
			const notifications: string[] = [];
			const ctx = scriptedContext(notifications, {
				select: ["Pairing token: LAN or manual pairing", "Loopback only"],
				input: ["41000"],
				confirm: [false, true],
			});
			const handler = (handlers.get("input") ?? [])[0];
			const result = await handler({ type: "input", text: "/sync setup" }, ctx);
			expect(result).toEqual({ handled: true });
			const config = loadConfig(stateDir).config;
			expect(config.auth).toBe("token");
			expect(config.bind).toBe("loopback");
			expect(config.port).toBe(41000);
			expect(config.autostart).toBe(false);
			expect(config.syncHistory).toBe(true);
			expect(config.discover).toBe(false);
			expect(fs.existsSync(path.join(stateDir, "token"))).toBe(true);
			expect(notifications.join("\n")).toContain("omp-sync configured: token/loopback");
			expect(notifications.join("\n")).toContain("omp-sync pairing payload: omp-sync://");
		} finally {
			if (originalEnv === undefined) delete process.env.PI_CONFIG_DIR;
			else process.env.PI_CONFIG_DIR = originalEnv;
		}
	});
});

describe("command parsing", () => {
	test("parses resolve paths that contain spaces", () => {
		expect(parseResolveArgs("config:agent/skills/demo/SKILL.md keep-local")).toEqual({
			root: "config",
			path: "agent/skills/demo/SKILL.md",
			resolution: "keep-local",
		});
		expect(parseResolveArgs("data:agent/sessions/-p/2026-01-01_my session.jsonl take-remote")).toEqual({
			root: "data",
			path: "agent/sessions/-p/2026-01-01_my session.jsonl",
			resolution: "take-remote",
		});
		expect(parseResolveArgs(" config:agent/a.yml keep-both ")).toEqual({
			root: "config",
			path: "agent/a.yml",
			resolution: "keep-both",
		});
	});

	test("rejects malformed resolve arguments", () => {
		for (const bad of [
			"",
			"keep-local",
			"config:agent/a.yml",
			"config:../escape keep-local",
			"other:agent/a.yml keep-local",
			"config:a\\b keep-local",
			"config:agent/a.yml nope",
		]) {
			expect(parseResolveArgs(bad)).toBeNull();
		}
	});

	test("round-trips a pairing payload", () => {
		const payload = Buffer.from(JSON.stringify({ host: "100.64.0.2", port: 38471, token: "abc" })).toString("base64url");
		expect(parsePairPayload(`omp-sync://${payload}`)).toEqual({ host: "100.64.0.2", port: 38471, token: "abc" });
		expect(parsePairPayload(payload)).toEqual({ host: "100.64.0.2", port: 38471, token: "abc" });
		expect(parsePairPayload("omp-sync://not-base64!!")).toBeNull();
		expect(parsePairPayload(Buffer.from(JSON.stringify({ host: 1 })).toString("base64url"))).toBeNull();
	});

	test("resolves a Bun runner on this host", async () => {
		const runner = await resolveRunner();
		expect(runner).not.toBeNull();
		expect(runner?.cmd.length).toBeGreaterThan(0);
	});
});
