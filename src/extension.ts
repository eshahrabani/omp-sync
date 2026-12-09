import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureToken, loadConfig, saveConfig, type SyncConfig } from "./shared/config";
import { type ControlRequest, controlEndpoint, requestControl } from "./shared/control-client";
import { createExcludeMatcher } from "./shared/exclude";
import { type Layout, resolveLayout, type RootId, safeRelPath } from "./shared/paths";
import { isIgnoredPeer, splitHostPort } from "./daemon/peers";
import { normalizeIp, Tailscale } from "./daemon/tailscale";
import {
	dashboardActionForInput,
	dashboardStatusLine,
	dashboardWidget,
	renderDashboard,
	type DashboardConflict,
	type DashboardPanel,
	type DashboardPeer,
	type DashboardSnapshot,
	type DashboardTheme,
} from "./ui/dashboard";
import { scanForSecretFields } from "./shared/secret-scan";
import { VERSION } from "./shared/version";

interface ZodType {
	optional(): ZodType;
	describe(text: string): ZodType;
}

interface SyncPi {
	on(
		event: "session_start" | "session_shutdown" | "input",
		handler: (event: unknown, ctx: SyncContext) => unknown,
	): void;
	registerCommand(
		name: string,
		definition: {
			description: string;
			handler: (args: string, ctx: SyncContext) => Promise<void> | void;
		},
	): void;
	registerTool(definition: {
		name: string;
		label: string;
		description: string;
		parameters: unknown;
		approval: "read";
		execute(
			toolCallId: string,
			params: { conflicts?: boolean },
			signal?: unknown,
			onUpdate?: unknown,
			ctx?: SyncContext,
		): Promise<{ content: { type: "text"; text: string }[]; details: unknown }>;
	}): void;
	zod: {
		object(shape: Record<string, ZodType>): unknown;
		boolean(): ZodType;
	};
}

interface SyncContext {
	agent?: { kind?: string };
	mode?: string;
	hasUI?: boolean;
	ui: {
		notify(message: string, type?: "info" | "warning" | "error"): void;
		select?(title: string, options: string[]): Promise<string | undefined>;
		confirm?(title: string, message: string): Promise<boolean>;
		input?(title: string, placeholder?: string): Promise<string | undefined>;
		setStatus?(key: string, text: string | undefined): void;
		setWidget?(key: string, content: readonly string[] | undefined): void;
		custom?<T>(
			factory: (
				ui: { requestRender(): void; size(): { columns: number; rows: number } },
				theme: DashboardTheme,
				keybindings: unknown,
				done: (result: T) => void,
			) => unknown,
			options?: { overlay?: boolean; fullscreen?: boolean; mouse?: "off" | "click" | "drag" | "any" },
		): Promise<T>;
	};
	setTimeout(handler: () => void | Promise<void>, ms: number): unknown;
	setInterval(handler: () => void | Promise<void>, ms: number): unknown;
	clearTimer(handle: unknown): void;
}

interface DaemonStatusShape {
	version?: string;
	daemonVersion?: string;
	nodeId?: string;
	paused?: boolean;
	auth?: string;
	bind?: string;
	peers?: { nodeId: string; name: string; address: string; connected: boolean; lastSeen: number; lastError: string | null }[];
	sync?: { files: number; bytes: number; pending: number; applied: number; conflicts: number };
	history?: { key: string; digest: string; rows: number }[];
	lastError?: string | null;
}

interface Runner {
	cmd: string;
	argsPrefix: string[];
	env: NodeJS.ProcessEnv;
}

let runnerCache: Runner | null | undefined;
let daemonStart: Promise<DaemonStatusShape | null> | null = null;

function here(): string {
	const dir = (import.meta as unknown as { dir?: string }).dir;
	if (dir) return dir;
	return path.dirname(new URL(import.meta.url).pathname);
}

function daemonEntry(): string {
	return path.join(here(), "daemon", "main.ts");
}

function looksLikeBunVersion(version: string | null): boolean {
	return version !== null && /^\d+\.\d+\.\d+/.test(version.trim());
}

function commandVersion(cmd: string, args: string[], env: NodeJS.ProcessEnv): string | null {
	try {
		const result = spawnSync(cmd, args, { env, timeout: 3000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
		if (result.status !== 0 || typeof result.stdout !== "string") return null;
		return result.stdout;
	} catch {
		return null;
	}
}

/**
 * The daemon needs Bun for bun:sqlite and Bun.CryptoHasher. Try the running
 * omp binary in Bun mode, then a bun on PATH, then an omp on PATH.
 */
export async function resolveRunner(): Promise<Runner | null> {
	if (runnerCache !== undefined) return runnerCache;
	const candidates: Runner[] = [
		{ cmd: process.execPath, argsPrefix: [], env: { ...process.env, BUN_BE_BUN: "1" } },
		{ cmd: "bun", argsPrefix: [], env: { ...process.env } },
		{ cmd: "omp", argsPrefix: [], env: { ...process.env, BUN_BE_BUN: "1" } },
	];
	for (const candidate of candidates) {
		if (looksLikeBunVersion(commandVersion(candidate.cmd, ["--version"], candidate.env))) {
			runnerCache = candidate;
			return candidate;
		}
	}
	runnerCache = null;
	return null;
}

function notify(ctx: SyncContext, message: string, type: "info" | "warning" | "error" = "info"): void {
	try {
		ctx.ui.notify(message, type);
	} catch {
		// Not every mode accepts notifications.
	}
}

function sleep(ms: number): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, ms);
	return promise;
}

async function queryDaemon(layout: Layout, timeoutMs = 1500): Promise<DaemonStatusShape | null> {
	const response = await requestControl(controlEndpoint(layout.stateDir, layout.configRoot), { id: `ext-${Date.now()}`, op: "status" }, timeoutMs);
	return response?.ok ? (response.data as DaemonStatusShape) : null;
}

async function control(layout: Layout, request: Omit<ControlRequest, "id">) {
	return requestControl(controlEndpoint(layout.stateDir, layout.configRoot), { id: `ext-${Date.now()}`, ...request }, 5000);
}

async function waitUntilDown(layout: Layout, timeoutMs: number): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if ((await queryDaemon(layout, 300)) === null) return;
		await sleep(150);
	}
}

async function spawnDaemon(ctx: SyncContext, layout: Layout): Promise<DaemonStatusShape | null> {
	const runner = await resolveRunner();
	if (!runner) {
		notify(ctx, "omp-sync: Bun runtime not found; /sync doctor for details", "error");
		return null;
	}
	const child = spawn(runner.cmd, [...runner.argsPrefix, daemonEntry()], {
		detached: true,
		stdio: "ignore",
		cwd: os.homedir(),
		env: { ...process.env, ...runner.env },
	});
	child.unref();
	const deadline = Date.now() + 5000;
	while (Date.now() < deadline) {
		await sleep(250);
		const status = await queryDaemon(layout, 500);
		if (status) return status;
	}
	notify(ctx, "omp-sync: daemon did not start; /sync doctor for details", "error");
	return null;
}

async function ensureDaemon(ctx: SyncContext, layout: Layout, force = false): Promise<DaemonStatusShape | null> {
	const live = await queryDaemon(layout);
	if (live && live.daemonVersion === VERSION) return live;
	if (daemonStart) return daemonStart;
	daemonStart = (async () => {
		if (live && live.daemonVersion !== VERSION) {
			await control(layout, { op: "stop" });
			await waitUntilDown(layout, 2000);
		}
		return spawnDaemon(ctx, layout);
	})().finally(() => {
		daemonStart = null;
	});
	return daemonStart;
}

function formatAge(ms: number): string {
	const seconds = Math.max(0, Math.round((Date.now() - ms) / 1000));
	if (seconds < 60) return `${seconds}s`;
	if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
	if (seconds < 86400) return `${Math.round(seconds / 3600)}h`;
	return `${Math.round(seconds / 86400)}d`;
}

function summarize(status: DaemonStatusShape | null): string {
	if (!status) return "omp-sync: daemon not running; /sync start";
	const peers = status.peers ?? [];
	const connected = peers.filter((peer) => peer.connected).length;
	const sync = status.sync ?? { files: 0, bytes: 0, pending: 0, applied: 0, conflicts: 0 };
	const parts = [
		`omp-sync ${status.daemonVersion ?? VERSION} ${status.paused ? "paused" : "running"}`,
		`node ${(status.nodeId ?? "").slice(0, 8) || "unknown"}`,
		`${status.auth ?? "auto"}/${status.bind || "unbound"}`,
		`peers ${connected}/${peers.length}`,
		`pending ${sync.pending}`,
		`conflicts ${sync.conflicts}`,
	];
	if (status.lastError) parts.push(`error: ${status.lastError}`);
	return parts.join("; ");
}

export function parseResolveArgs(input: string): { root: RootId; path: string; resolution: "keep-local" | "take-remote" | "keep-both" } | null {
	const trimmed = input.trim();
	const lastSpace = trimmed.lastIndexOf(" ");
	if (lastSpace < 0) return null;
	const resolution = trimmed.slice(lastSpace + 1);
	if (resolution !== "keep-local" && resolution !== "take-remote" && resolution !== "keep-both") return null;
	const address = trimmed.slice(0, lastSpace).trim();
	const colon = address.indexOf(":");
	if (colon <= 0) return null;
	const root = address.slice(0, colon);
	if (root !== "config" && root !== "data" && root !== "agent") return null;
	const rel = address.slice(colon + 1);
	if (safeRelPath(rel) === null) return null;
	return { root, path: rel, resolution };
}

export function parsePairPayload(input: string): { host: string; port: number; token: string } | null {
	let raw = input.trim();
	if (raw.startsWith("omp-sync://")) raw = raw.slice("omp-sync://".length);
	try {
		const decoded = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as {
			host?: unknown;
			port?: unknown;
			token?: unknown;
		};
		if (typeof decoded.host !== "string" || typeof decoded.token !== "string") return null;
		if (typeof decoded.port !== "number" || !Number.isInteger(decoded.port) || decoded.port < 1 || decoded.port > 65535) return null;
		return { host: decoded.host, port: decoded.port, token: decoded.token };
	} catch {
		return null;
	}
}

function peerAddress(host: string, port: number): string {
	return host.includes(":") && !host.startsWith("[") ? `[${host}]:${port}` : `${host}:${port}`;
}

function tailLog(layout: Layout, lines: number): string[] {
	try {
		const content = fs.readFileSync(path.join(layout.stateDir, "logs", "daemon.log"), "utf8").trimEnd();
		return content === "" ? [] : content.split("\n").slice(-Math.max(1, lines));
	} catch {
		return [];
	}
}

async function localDoctorChecks(layout: Layout, config: SyncConfig): Promise<string[]> {
	const checks: string[] = [];
	const loaded = loadConfig(layout.stateDir);
	checks.push(`config: ${loaded.error ? `FAIL (${loaded.error})` : "ok"}`);
	try {
		fs.accessSync(layout.stateDir, fs.constants.W_OK);
		checks.push("state-dir: ok");
	} catch (err) {
		checks.push(`state-dir: FAIL (${String(err)})`);
	}
	const runner = await resolveRunner();
	checks.push(`bun-runner: ${runner ? `ok (${runner.cmd})` : "FAIL (no Bun runtime found)"}`);
	const git = spawnSync("git", ["--version"], { timeout: 2000, encoding: "utf8" });
	checks.push(`git-merge-file: ${git.status === 0 ? "ok" : "FAIL (git not found; conflicts fall back to copies)"}`);
	for (const root of layout.roots) {
		checks.push(`root-${root.id}: ${fs.existsSync(root.dir) ? "ok" : `FAIL (missing ${root.dir})`}`);
	}
	const secretFiles = scanForSecretFields(layout.roots, createExcludeMatcher(config.exclude, config.includeSecrets));
	checks.push(
		secretFiles.length === 0
			? "secret-values: none of apiKey/Authorization/token found"
			: `secret-values: WARN ${secretFiles.join(", ")} sync as-is`,
	);
	return checks;
}


interface DiscoveredMachine {
	/** Human-readable Tailscale hostname. */
	hostname: string;
	/** Stable short machine name suitable for connection specs. */
	name: string;
	address: string;
	ip: string;
}

export interface SetupAnswers {
	mode: "tailscale" | "token";
	port: number;
	autostart: boolean;
	syncHistory: boolean;
	tokenFallback?: boolean;
	bind?: string;
}

const discovery = new Tailscale();

function cloneConfig(config: SyncConfig): SyncConfig {
	return {
		...config,
		peers: [...config.peers],
		peerNames: { ...config.peerNames },
		ignorePeers: [...config.ignorePeers],
		exclude: [...config.exclude],
	};
}

export function samePeer(a: string, b: string): boolean {
	return isIgnoredPeer([b], a) || isIgnoredPeer([a], b);
}

export function addPeerConfig(config: SyncConfig, peer: string, displayName?: string): SyncConfig {
	const next = cloneConfig(config);
	const target = peer.trim();
	if (target === "") return next;
	const aliasEntry = Object.entries(next.peerNames).find(([, name]) => name.toLowerCase() === target.toLowerCase())?.[0];
	const existing = aliasEntry ?? next.peers.find((entry) => samePeer(entry, target));
	if (existing) {
		if (displayName?.trim()) next.peerNames[existing] = displayName.trim();
		return next;
	}
	next.peers.push(target);
	if (displayName?.trim()) next.peerNames[target] = displayName.trim();
	next.ignorePeers = next.ignorePeers.filter((entry) => !samePeer(entry, target));
	return next;
}

/** Remove a configured peer, unignore an ignored one, or block a new machine. */
export function removePeerConfig(config: SyncConfig, peer: string): SyncConfig {
	const next = cloneConfig(config);
	const requested = peer.trim();
	if (requested === "") return next;
	const aliasMatch = Object.entries(next.peerNames).find(([, name]) => name.toLowerCase() === requested.toLowerCase())?.[0];
	const target = aliasMatch ?? requested;
	const configured = next.peers.filter((entry) => samePeer(entry, target));
	if (configured.length > 0) {
		next.peers = next.peers.filter((entry) => !samePeer(entry, target));
		// Removal must also stop auto-discovery from immediately reconnecting.
		if (!next.ignorePeers.some((entry) => samePeer(entry, target))) next.ignorePeers.push(target);
		return next;
	}
	const ignored = next.ignorePeers.filter((entry) => samePeer(entry, target));
	if (ignored.length > 0) {
		next.ignorePeers = next.ignorePeers.filter((entry) => !samePeer(entry, target));
		return next;
	}
	next.ignorePeers.push(target);
	return next;
}

export function unignorePeerConfig(config: SyncConfig, peer: string): SyncConfig {
	const next = cloneConfig(config);
	next.ignorePeers = next.ignorePeers.filter((entry) => !samePeer(entry, peer));
	return next;
}

export function effectivePort(config: SyncConfig, live: DaemonStatusShape | null): number {
	if (config.port > 0) return config.port;
	const bound = live?.bind ? Number(live.bind.slice(live.bind.lastIndexOf(":") + 1)) : 0;
	return Number.isInteger(bound) && bound > 0 ? bound : 38471;
}

export function persistentPort(config: SyncConfig): number {
	return config.port > 0 ? config.port : 38471;
}

/** Rewrite test-era `host:0` peers to the stable port before persisting. */
export function repairPeerPorts(config: SyncConfig, port: number): SyncConfig {
	const next = cloneConfig(config);
	next.peers = next.peers.map((peer) => peer.replace(/:0$/, `:${port}`));
	next.ignorePeers = next.ignorePeers.map((peer) => peer.replace(/:0$/, `:${port}`));
	next.peerNames = Object.fromEntries(
		Object.entries(next.peerNames).map(([peer, name]) => [peer.replace(/:0$/, `:${port}`), name]),
	);
	return next;
}

/** Readable display label for a configured peer, including its address when known. */
export function peerLabel(config: SyncConfig, peer: string): string {
	const name = config.peerNames[peer];
	return name ? `${name} (${peer})` : peer;
}

/** Find the configured peer entry that corresponds to a live peer or machine. */
export function configuredEntryForLive(
	config: SyncConfig,
	live: { address: string; name: string },
): string | null {
	const liveName = live.name.toLowerCase();
	for (const entry of config.peers) {
		if (samePeer(entry, live.address)) return entry;
		const alias = config.peerNames[entry]?.toLowerCase();
		if (alias && (alias === liveName || alias === live.address.toLowerCase())) return entry;
		const parsed = splitHostPort(entry, config.port > 0 ? config.port : 38471);
		const host = (parsed?.host ?? entry).toLowerCase();
		if (host === liveName || host === live.address.toLowerCase()) return entry;
	}
	return null;
}

export function configuredEntryForMachine(
	config: SyncConfig,
	machine: { hostname: string; name: string; address: string },
): string | null {
	for (const entry of config.peers) {
		if (samePeer(entry, machine.address)) return entry;
		const alias = config.peerNames[entry]?.toLowerCase();
		if (alias && (alias === machine.hostname.toLowerCase() || alias === machine.name.toLowerCase())) return entry;
		const parsed = splitHostPort(entry, config.port > 0 ? config.port : 38471);
		const host = (parsed?.host ?? entry).toLowerCase();
		if (host === machine.hostname.toLowerCase() || host === machine.name.toLowerCase()) return entry;
	}
	return null;
}

async function resolvePeerAlias(config: SyncConfig, peer: string): Promise<string | null> {
	const existing = config.peerNames[peer];
	if (existing) return existing;
	const parsed = splitHostPort(peer, config.port > 0 ? config.port : 38471);
	if (!parsed) return null;
	try {
		const identity = await discovery.identityForHost(parsed.host);
		return identity?.displayName ?? null;
	} catch {
		return null;
	}
}

/** Fill missing display names for configured/ignored machines from Tailscale status. */
async function ensurePeerAliases(layout: Layout): Promise<SyncConfig> {
	const loaded = loadConfig(layout.stateDir);
	if (loaded.error) return loaded.config;
	const next = cloneConfig(loaded.config);
	let changed = false;
	for (const peer of [...next.peers, ...next.ignorePeers]) {
		if (next.peerNames[peer]) continue;
		const alias = await resolvePeerAlias(next, peer);
		if (!alias) continue;
		next.peerNames[peer] = alias;
		changed = true;
	}
	if (changed) {
		try {
			saveConfig(layout.stateDir, next);
		} catch {
			// Display names are best-effort.
		}
	}
	return next;
}

export function buildSetupConfig(base: SyncConfig, answers: SetupAnswers): SyncConfig {
	const next = cloneConfig(base);
	next.port = Number.isInteger(answers.port) && answers.port > 0 ? answers.port : persistentPort(base);
	next.autostart = answers.autostart;
	next.syncHistory = answers.syncHistory;
	if (answers.mode === "tailscale") {
		next.auth = answers.tokenFallback === false ? "tailscale" : "auto";
		next.bind = "auto";
		next.discover = true;
	} else {
		next.auth = "token";
		next.bind = answers.bind ?? "all";
		next.discover = false;
	}
	return next;
}

async function askSelect(ctx: SyncContext, title: string, options: string[]): Promise<string | undefined> {
	if (ctx.hasUI === false || !ctx.ui.select) return undefined;
	try {
		return await ctx.ui.select(title, options);
	} catch {
		return undefined;
	}
}

async function askConfirm(ctx: SyncContext, title: string, message: string, fallback: boolean): Promise<boolean> {
	if (ctx.hasUI === false || !ctx.ui.confirm) return fallback;
	try {
		return await ctx.ui.confirm(title, message);
	} catch {
		return fallback;
	}
}

async function askInput(ctx: SyncContext, title: string, placeholder: string): Promise<string | undefined> {
	if (ctx.hasUI === false || !ctx.ui.input) return undefined;
	try {
		return await ctx.ui.input(title, placeholder);
	} catch {
		return undefined;
	}
}

async function mutateConfig(ctx: SyncContext, layout: Layout, mutate: (config: SyncConfig) => SyncConfig): Promise<SyncConfig | null> {
	const loaded = loadConfig(layout.stateDir);
	if (loaded.error) {
		notify(ctx, `omp-sync: ${loaded.error}`, "warning");
		return null;
	}
	const live = await queryDaemon(layout);
	const port = persistentPort(loaded.config);
	let next = mutate(cloneConfig(loaded.config));
	if (next.port <= 0) next.port = port;
	next = repairPeerPorts(next, next.port);
	try {
		saveConfig(layout.stateDir, next);
	} catch (err) {
		notify(ctx, `omp-sync: config save failed: ${String(err)}`, "error");
		return null;
	}
	if (live) {
		const response = await control(layout, { op: "reload" });
		if (!response?.ok) notify(ctx, `omp-sync: reload failed: ${response?.error ?? "daemon unreachable"}`, "warning");
	}
	return next;
}

async function discoveredMachines(port: number): Promise<DiscoveredMachine[]> {
	try {
		return await discovery.discoverPeerEntries(port, true);
	} catch {
		return [];
	}
}

async function pairPayload(layout: Layout, config: SyncConfig): Promise<string | null> {
	const token = ensureToken(layout.stateDir);
	if (!token) return null;
	let host = os.hostname();
	try {
		const status = await discovery.status(true);
		const ip = status?.self.ips.map(normalizeIp).find((value) => /^\d+\.\d+\.\d+\.\d+$/.test(value));
		if (ip) host = ip;
	} catch {
		// Keep the hostname fallback.
	}
	const live = await queryDaemon(layout);
	const payload = Buffer.from(JSON.stringify({ host, port: effectivePort(config, live), token })).toString("base64url");
	return `omp-sync://${payload}`;
}

interface MachineRow {
	label: string;
	kind: "configured" | "auto" | "ignored" | "discovered";
	value: string;
	name?: string;
}

function machineLabel(name: string, address: string): string {
	if (!name) return address;
	return name === address ? name : `${name} ${address}`;
}

async function machineRows(layout: Layout, config: SyncConfig): Promise<MachineRow[]> {
	const live = await queryDaemon(layout);
	const connected = live?.peers ?? [];
	const discovered = await discoveredMachines(persistentPort(config));
	const rows: MachineRow[] = [];
	const seen = new Set<string>();
	for (const peer of config.peers) {
		const match = connected.find((entry) => configuredEntryForLive(config, entry) === peer);
		const alias = config.peerNames[peer] ?? "";
		const name = match?.name ?? alias;
		const address = match?.address ?? peer;
		rows.push({
			label: `${machineLabel(name, address)} [configured${match?.connected ? ", connected" : ""}]`,
			kind: "configured",
			value: peer,
			name: name || undefined,
		});
		seen.add(peer);
		seen.add(address);
	}
	for (const peer of connected) {
		if (configuredEntryForLive(config, peer)) continue;
		if (isIgnoredPeer(config.ignorePeers, peer.address, peer.name)) continue;
		if (seen.has(peer.address)) continue;
		rows.push({
			label: `${machineLabel(peer.name, peer.address)} [auto-discovered, connected]`,
			kind: "auto",
			value: peer.address,
			name: peer.name,
		});
		seen.add(peer.address);
	}
	for (const machine of discovered) {
		if (configuredEntryForMachine(config, machine)) continue;
		if (isIgnoredPeer(config.ignorePeers, machine.address, machine.hostname)) continue;
		if (seen.has(machine.address)) continue;
		const displayName = machine.hostname || machine.name;
		rows.push({
			label: `${machineLabel(displayName, machine.address)} [discovered]`,
			kind: "discovered",
			value: machine.address,
			name: displayName,
		});
		seen.add(machine.address);
	}
	for (const entry of config.ignorePeers) {
		const alias = config.peerNames[entry];
		rows.push({ label: `${alias ? `${alias} (${entry})` : entry} [ignored]`, kind: "ignored", value: entry });
	}
	return rows;
}

async function addMachine(ctx: SyncContext, layout: Layout, raw: string): Promise<void> {
	const target = raw.trim();
	if (target !== "") {
		const current = await ensurePeerAliases(layout);
		const parsed = splitHostPort(target, persistentPort(current));
		let alias: string | undefined;
		if (parsed) {
			try {
				alias = (await discovery.identityForHost(parsed.host))?.displayName;
			} catch {
				// Keep the address-only label.
			}
		}
		const next = await mutateConfig(ctx, layout, (config) => addPeerConfig(config, target, alias));
		if (next) notify(ctx, `omp-sync: added ${alias ? `${alias} (${target})` : target}; peers ${next.peers.length}`, "info");
		return;
	}
	const config = await ensurePeerAliases(layout);
	const rows = (await machineRows(layout, config)).filter((row) => row.kind === "auto" || row.kind === "discovered");
	if (rows.length === 0) {
		notify(ctx, "omp-sync: no new machines discovered; use /sync add <host[:port]> or /sync pair", "info");
		return;
	}
	if (ctx.hasUI === false || !ctx.ui.select) {
		notify(ctx, `omp-sync: discovered ${rows.length}: ${rows.map((row) => row.label).join(", ")}; add one with /sync add <host[:port]>`, "info");
		return;
	}
	for (;;) {
		const choice = await askSelect(ctx, "Add a machine to sync", ["Cancel", ...rows.map((row) => row.label)]);
		if (!choice || choice === "Cancel") return;
		const row = rows.find((entry) => entry.label === choice);
		if (!row) return;
		const next = await mutateConfig(ctx, layout, (config) => addPeerConfig(config, row.value, row.name));
		if (next) notify(ctx, `omp-sync: added ${row.name ? `${row.name} (${row.value})` : row.value}`, "info");
		if (!(await askConfirm(ctx, "Add another machine?", "", false))) return;
	}
}

async function removeMachine(ctx: SyncContext, layout: Layout, raw: string): Promise<void> {
	const target = raw.trim();
	if (target !== "") {
		const before = await ensurePeerAliases(layout);
		const aliasEntry = Object.entries(before.peerNames).find(([, name]) => name.toLowerCase() === target.toLowerCase())?.[0];
		const effective = aliasEntry ?? target;
		const wasConfigured = before.peers.some((entry) => samePeer(entry, effective));
		const wasIgnored = before.ignorePeers.some((entry) => samePeer(entry, effective));
		const next = await mutateConfig(ctx, layout, (config) => removePeerConfig(config, target));
		if (!next) return;
		const label = peerLabel(before, effective);
		if (wasConfigured) notify(ctx, `omp-sync: removed and blocked ${label}`, "info");
		else if (wasIgnored) notify(ctx, `omp-sync: unblocked ${label}`, "info");
		else notify(ctx, `omp-sync: blocked ${label} from auto-discovery`, "info");
		return;
	}
	const config = await ensurePeerAliases(layout);
	const rows = await machineRows(layout, config);
	if (rows.length === 0) {
		notify(ctx, "omp-sync: no machines configured or discovered", "info");
		return;
	}
	if (ctx.hasUI === false || !ctx.ui.select) {
		notify(ctx, `omp-sync: machines: ${rows.map((row) => row.label).join("; ")}; remove one with /sync remove <host[:port]>`, "info");
		return;
	}
	for (;;) {
		const choice = await askSelect(ctx, "Remove or block a machine", ["Cancel", ...rows.map((row) => row.label)]);
		if (!choice || choice === "Cancel") return;
		const row = rows.find((entry) => entry.label === choice);
		if (!row) return;
		const next = await mutateConfig(ctx, layout, (config) =>
			row.kind === "ignored" ? unignorePeerConfig(config, row.value) : removePeerConfig(config, row.value),
		);
		if (next) {
			notify(ctx, row.kind === "ignored" ? `omp-sync: unblocked ${row.value}` : `omp-sync: removed/blocked ${row.value}`, "info");
		}
		if (!(await askConfirm(ctx, "Remove another machine?", "", false))) return;
	}
}

async function showMachines(ctx: SyncContext, layout: Layout): Promise<void> {
	const config = await ensurePeerAliases(layout);
	const rows = await machineRows(layout, config);
	if (rows.length === 0) {
		notify(ctx, "omp-sync: no machines yet; /sync setup or /sync add", "info");
		return;
	}
	notify(ctx, rows.map((row) => row.label).join("\n"), "info");
}

async function runSetup(ctx: SyncContext, layout: Layout): Promise<void> {
	const config = await ensurePeerAliases(layout);
	if (ctx.hasUI === false || !ctx.ui.select || !ctx.ui.confirm || !ctx.ui.input) {
		notify(
			ctx,
			`omp-sync: current mode ${config.auth}/${config.bind}, port ${config.port}, discover ${config.discover ? "on" : "off"}; run /sync setup in an interactive session to change it`,
			"info",
		);
		return;
	}
	const modeLabel = await askSelect(ctx, "omp-sync setup: how should machines connect?", [
		"Tailscale (recommended): same-user machines auto-connect",
		"Pairing token: LAN or manual pairing",
		"Cancel",
	]);
	if (!modeLabel || modeLabel === "Cancel") return;
	const mode: SetupAnswers["mode"] = modeLabel.startsWith("Tailscale") ? "tailscale" : "token";
	const defaultPort = persistentPort(config);
	const portRaw = await askInput(ctx, "Daemon port", String(defaultPort));
	const trimmedPort = (portRaw ?? "").trim();
	const parsedPort = trimmedPort === "" ? defaultPort : Number(trimmedPort);
	const port = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : defaultPort;
	let bind = "all";
	if (mode === "token") {
		const bindLabel = await askSelect(ctx, "Listen on", ["All interfaces (LAN/Tailscale)", "Loopback only"]);
		bind = bindLabel === "Loopback only" ? "loopback" : "all";
	}
	const autostart = await askConfirm(ctx, "Start the daemon automatically with omp?", "", config.autostart);
	const syncHistory = await askConfirm(ctx, "Sync prompt history across machines?", "", config.syncHistory);
	let tokenFallback = true;
	let next = buildSetupConfig(config, { mode, port, autostart, syncHistory, bind, tokenFallback });
	next = repairPeerPorts(next, port);
	if (mode === "tailscale") {
		tokenFallback = await askConfirm(ctx, "Allow token fallback when Tailscale whois is unavailable?", "", true);
		next = buildSetupConfig(config, { mode, port, autostart, syncHistory, bind, tokenFallback });
		next = repairPeerPorts(next, port);
		const discovered = await discoveredMachines(port);
		const candidates = discovered.filter(
			(machine) =>
				!configuredEntryForMachine(config, machine) &&
				!isIgnoredPeer(config.ignorePeers, machine.address, machine.hostname),
		);
		if (
			candidates.length > 0 &&
			(await askConfirm(
				ctx,
				`Pin ${candidates.length} discovered machine(s)?`,
				candidates.map((machine) => `${machine.hostname} (${machine.address})`).join(", "),
				false,
			))
		) {
			for (const machine of candidates) next = addPeerConfig(next, machine.address, machine.hostname || machine.name);
		}
	}
	try {
		saveConfig(layout.stateDir, next);
	} catch (err) {
		notify(ctx, `omp-sync: config save failed: ${String(err)}`, "error");
		return;
	}
	const live = await queryDaemon(layout);
	if (live) {
		const response = await control(layout, { op: "reload" });
		if (!response?.ok) notify(ctx, `omp-sync: reload failed: ${response?.error ?? "daemon unreachable"}`, "warning");
	}
	if (next.autostart && !live) await ensureDaemon(ctx, layout, true);
	let payload: string | null = null;
	if (next.auth !== "tailscale") payload = await pairPayload(layout, next);
	const summary = [
		`omp-sync configured: ${next.auth}/${next.bind}`,
		`port ${next.port}`,
		`discovery ${next.discover ? "on" : "off"}`,
		`autostart ${next.autostart ? "on" : "off"}`,
		`history ${next.syncHistory ? "on" : "off"}`,
		`peers ${next.peers.length}`,
	].join("; ");
	notify(ctx, summary, "info");
	if (next.bind === "loopback") notify(ctx, "omp-sync: loopback-only means other machines cannot connect; rerun /sync setup and choose all interfaces to sync", "warning");
	if (payload) notify(ctx, `omp-sync pairing payload: ${payload}`, "info");
}


function formatLogLine(line: string): string {
	try {
		const parsed = JSON.parse(line) as Record<string, unknown>;
		const ts = typeof parsed.ts === "string" ? parsed.ts.slice(11, 19) : "";
		const level = typeof parsed.level === "string" ? parsed.level.toUpperCase() : "";
		const event = typeof parsed.event === "string" ? parsed.event : "";
		const details: string[] = [];
		for (const [key, value] of Object.entries(parsed)) {
			if (key === "ts" || key === "level" || key === "event") continue;
			details.push(`${key}=${typeof value === "string" ? value : JSON.stringify(value)}`);
		}
		return [ts, level.padEnd(5), event, details.join(" ")].filter(Boolean).join(" ");
	} catch {
		return line;
	}
}

async function collectDashboardSnapshot(layout: Layout): Promise<DashboardSnapshot> {
	const loaded = loadConfig(layout.stateDir);
	const config = loaded.config;
	const live = await queryDaemon(layout, 1500);
	let conflictsList: DashboardConflict[] = [];
	if (live) {
		const response = await control(layout, { op: "conflicts" });
		if (response?.ok && Array.isArray(response.data)) conflictsList = response.data as DashboardConflict[];
	}
	const peers: DashboardPeer[] = [];
	const matchedConfigured = new Set<string>();
	for (const peer of live?.peers ?? []) {
		const configured = configuredEntryForLive(config, peer);
		if (configured) matchedConfigured.add(configured);
		peers.push({
			name: peer.name,
			address: peer.address,
			connected: peer.connected,
			lastSeen: peer.lastSeen,
			lastError: peer.lastError,
			kind: configured ? "configured" : "auto",
		});
	}
	for (const entry of config.peers) {
		if (matchedConfigured.has(entry)) continue;
		const alias = config.peerNames[entry] ?? "";
		peers.push({ name: alias, address: entry, connected: false, lastSeen: 0, lastError: null, kind: "configured" });
	}
	for (const entry of config.ignorePeers) {
		const alias = config.peerNames[entry] ?? "";
		peers.push({ name: alias, address: entry, connected: false, lastSeen: 0, lastError: null, kind: "ignored" });
	}
	const sync = live?.sync ?? { files: 0, bytes: 0, pending: 0, applied: 0, conflicts: 0 };
	return {
		running: live !== null,
		paused: live?.paused ?? false,
		version: live?.daemonVersion ?? VERSION,
		nodeId: live?.nodeId ?? "",
		nodeName: live?.nodeName ?? os.hostname(),
		auth: live?.auth ?? config.auth,
		bind: live?.bind ?? "",
		portZero: config.port === 0,
		files: sync.files,
		bytes: sync.bytes,
		pending: sync.pending,
		applied: sync.applied,
		conflicts: sync.conflicts,
		historyRows: (live?.history ?? []).reduce((sum, row) => sum + (row.rows ?? 0), 0),
		lastError: live?.lastError ?? loaded.error,
		peers,
		conflictsList,
		logLines: tailLog(layout, 40).map(formatLogLine),
	};
}

async function openDashboard(ctx: SyncContext, layout: Layout): Promise<void> {
	if (ctx.mode !== "tui" || !ctx.ui.custom) {
		const live = await queryDaemon(layout);
		notify(ctx, `${summarize(live)}; dashboard needs the interactive TUI`, "info");
		return;
	}
	await ensurePeerAliases(layout);
	let action: string | undefined;
	try {
		action = await ctx.ui.custom<string | undefined>(async (ui, theme, _keybindings, done) => {
			let snapshot = await collectDashboardSnapshot(layout);
			let panel: DashboardPanel = "main";
			let message = "";
			let busy = false;
			let closed = false;
			const finish = (result: string | undefined) => {
				if (closed) return;
				closed = true;
				clearInterval(timer);
				done(result);
			};
			const refresh = async () => {
				if (closed) return;
				try {
					snapshot = await collectDashboardSnapshot(layout);
				} catch {
					// Keep the last snapshot.
				}
				ui.requestRender();
			};
			const act = async (label: string, run: () => Promise<void>) => {
				if (busy) return;
				busy = true;
				message = label;
				ui.requestRender();
				try {
					await run();
				} catch (err) {
					message = err instanceof Error ? err.message : String(err);
				} finally {
					busy = false;
					await refresh();
				}
			};
			const timer = setInterval(() => void refresh(), 2000);
			return {
				render(width: number): string[] {
					return renderDashboard({ snapshot, width, theme, panel, message, busy });
				},
				handleInput(data: string): void {
					const action = dashboardActionForInput(data);
					if (!action) return;
					switch (action) {
						case "close":
							finish(undefined);
							return;
						case "setup":
						case "add":
						case "remove":
							finish(action);
							return;
						case "refresh":
							void refresh();
							return;
						case "conflicts":
							panel = panel === "conflicts" ? "main" : "conflicts";
							ui.requestRender();
							return;
						case "logs":
							panel = panel === "logs" ? "main" : "logs";
							ui.requestRender();
							return;
						case "sync-now":
							void act("Requesting an immediate sync…", async () => {
								const response = await control(layout, { op: "sync_now" });
								message = response?.ok ? `Scanned ${(response.data as { files?: number })?.files ?? 0} files` : response?.error ?? "sync failed";
							});
							return;
						case "toggle":
							void act(snapshot.running ? "Stopping the daemon…" : "Starting the daemon…", async () => {
								if (snapshot.running) {
									await control(layout, { op: "stop" });
									await waitUntilDown(layout, 2000);
									message = "Daemon stopped";
								} else {
									const live = await ensureDaemon(ctx, layout, true);
									message = live ? "Daemon started" : "Failed to start the daemon";
								}
							});
							return;
						default:
							return;
					}
				},
				dispose(): void {
					closed = true;
					clearInterval(timer);
				},
			};
		}, { overlay: true, fullscreen: true });
	} catch (err) {
		notify(ctx, `omp-sync: dashboard unavailable: ${err instanceof Error ? err.message : String(err)}`, "warning");
		return;
	}
	if (action === "setup") await runSetup(ctx, layout);
	else if (action === "add") await addMachine(ctx, layout, "");
	else if (action === "remove") await removeMachine(ctx, layout, "");
}

function startStatusIndicators(ctx: SyncContext, layout: Layout): unknown | null {
	if (ctx.mode !== "tui" || (!ctx.ui.setStatus && !ctx.ui.setWidget)) return null;
	let lastStatus: string | undefined;
	let lastWidget: string | undefined;
	const update = async () => {
		const snapshot = await collectDashboardSnapshot(layout);
		const status = dashboardStatusLine(snapshot);
		if (status !== lastStatus) {
			lastStatus = status;
			ctx.ui.setStatus?.("omp-sync", status);
		}
		const widgetLines = dashboardWidget(snapshot) ?? undefined;
		const widgetKey = widgetLines ? JSON.stringify(widgetLines) : undefined;
		if (widgetKey !== lastWidget) {
			lastWidget = widgetKey;
			ctx.ui.setWidget?.("omp-sync", widgetLines);
		}
	};
	void update();
	return ctx.setInterval(() => void update(), 5000);
}

function usage(): string {
	return [
		"/sync [status] | /sync ui (interactive dashboard)",
		"/sync setup (interactive config wizard)",
		"/sync add [host[:port]] | /sync remove [host[:port]]",
		"/sync machines | /sync peers",
		"/sync start|stop|restart|now",
		"/sync discover on|off",
		"/sync conflicts",
		"/sync resolve <root>:<path> <keep-local|take-remote|keep-both>",
		"/sync pair | /sync join <omp-sync://payload>",
		"/sync doctor | /sync log [n]",
	].join("; ");
}

async function runCommand(ctx: SyncContext, args: string): Promise<void> {
	const layout = resolveLayout(process.env, os.homedir());
	const loaded = loadConfig(layout.stateDir);
	const config = loaded.config;
	const raw = args.trim();
	const tokens = raw === "" ? [] : raw.split(/\s+/);
	const sub = tokens[0] ?? "status";
	const rest = raw.slice(sub.length).trim();

	const status = async () => {
		const live = await queryDaemon(layout);
		notify(ctx, summarize(live), live ? "info" : "warning");
		return live;
	};

	switch (sub) {
		case "status":
			if (raw === "" && ctx.mode === "tui" && ctx.ui.custom) await openDashboard(ctx, layout);
			else await status();
			return;
		case "ui":
		case "dashboard":
		case "tui":
			await openDashboard(ctx, layout);
			return;
		case "setup":
		case "wizard":
		case "init":
			await runSetup(ctx, layout);
			return;
		case "add":
			await addMachine(ctx, layout, rest);
			return;
		case "remove":
		case "rm":
			await removeMachine(ctx, layout, rest);
			return;
		case "machines":
			await showMachines(ctx, layout);
			return;
		case "start": {
			const live = await ensureDaemon(ctx, layout, true);
			notify(ctx, live ? summarize(live) : "omp-sync: failed to start daemon", live ? "info" : "error");
			return;
		}
		case "stop": {
			const response = await control(layout, { op: "stop" });
			notify(ctx, response?.ok ? "omp-sync: daemon stopping" : `omp-sync: ${response?.error ?? "daemon not reachable"}`, response?.ok ? "info" : "warning");
			return;
		}
		case "restart": {
			await control(layout, { op: "stop" });
			await waitUntilDown(layout, 2000);
			const live = await ensureDaemon(ctx, layout, true);
			notify(ctx, live ? summarize(live) : "omp-sync: failed to restart daemon", live ? "info" : "error");
			return;
		}
		case "now": {
			const response = await control(layout, { op: "sync_now" });
			if (!response?.ok) {
				notify(ctx, `omp-sync: ${response?.error ?? "daemon not reachable"}`, "warning");
				return;
			}
			const data = response.data as { files?: number; changes?: number; peers?: number };
			notify(ctx, `omp-sync: scanned ${data.files ?? 0} files; ${data.changes ?? 0} changes; ${data.peers ?? 0} peers`, "info");
			return;
		}
		case "peers": {
			const live = await queryDaemon(layout);
			const peers = live?.peers ?? [];
			if (peers.length === 0) {
				notify(
					ctx,
					config.peers.length > 0
						? `omp-sync: daemon not running; configured peers: ${config.peers.map((peer) => peerLabel(config, peer)).join(", ")}`
						: "omp-sync: no peers known; /sync setup on both machines",
					"info",
				);
				return;
			}
			notify(
				ctx,
				peers
					.map((peer) => `${peer.name} (${peer.address}) ${peer.connected ? "connected" : "disconnected"} last=${formatAge(peer.lastSeen)}${peer.lastError ? ` error=${peer.lastError}` : ""}`)
					.join(" | "),
				"info",
			);
			return;
		}
		case "peer": {
			const action = tokens[1];
			const target = tokens[2] ?? "";
			if (action !== "add" && action !== "remove") {
				notify(ctx, "omp-sync: /sync peer add|remove [host[:port]]", "warning");
				return;
			}
			if (action === "add") await addMachine(ctx, layout, target);
			else await removeMachine(ctx, layout, target);
			return;
		}
		case "discover": {
			const value = tokens[1];
			if (value !== "on" && value !== "off") {
				notify(ctx, "omp-sync: /sync discover on|off", "warning");
				return;
			}
			const next = await mutateConfig(ctx, layout, (current) => ({ ...current, discover: value === "on" }));
			notify(ctx, next ? `omp-sync: discovery ${value}` : "omp-sync: could not update discovery", next ? "info" : "warning");
			return;
		}
		case "conflicts": {
			const response = await control(layout, { op: "conflicts" });
			const rows = Array.isArray(response?.data) ? (response?.data as {
				root: string;
				path: string;
				localHash: string;
				remoteHash: string;
				copyPath: string | null;
				createdAt: number;
				pending: number;
			}[]) : [];
			if (rows.length === 0) {
				notify(ctx, "omp-sync: no open conflicts", "info");
				return;
			}
			const lines = rows.slice(0, 10).map(
				(row) =>
					`${row.root}:${row.path} local=${row.localHash} remote=${row.remoteHash} copy=${row.copyPath ?? "backup"} pending=${row.pending} age=${formatAge(row.createdAt)}`,
			);
			notify(ctx, `${rows.length} conflict(s): ${lines.join(" | ")}`, "warning");
			return;
		}
		case "resolve": {
			const parsed = parseResolveArgs(rest);
			if (!parsed) {
				notify(ctx, "omp-sync: /sync resolve <root>:<path> <keep-local|take-remote|keep-both>", "warning");
				return;
			}
			const response = await control(layout, { op: "resolve", root: parsed.root, path: parsed.path, resolution: parsed.resolution });
			notify(ctx, response?.ok ? `omp-sync: resolved ${parsed.root}:${parsed.path} (${parsed.resolution})` : `omp-sync: ${response?.error ?? "daemon not reachable"}`, response?.ok ? "info" : "warning");
			return;
		}
		case "pair": {
			const response = await control(layout, { op: "pair" });
			if (!response?.ok) {
				notify(ctx, `omp-sync: ${response?.error ?? "daemon not reachable"}`, "warning");
				return;
			}
			const data = response.data as { payload?: string };
			notify(ctx, data.payload ? `omp-sync pairing payload: ${data.payload}` : "omp-sync: no pairing payload", "info");
			return;
		}
		case "join": {
			const parsed = parsePairPayload(rest);
			if (!parsed) {
				notify(ctx, "omp-sync: invalid pairing payload", "error");
				return;
			}
			const peer = peerAddress(parsed.host, parsed.port);
			const response = await control(layout, { op: "join", token: parsed.token, peer });
			notify(ctx, response?.ok ? `omp-sync: joined ${peer}` : `omp-sync: ${response?.error ?? "daemon not reachable"}`, response?.ok ? "info" : "error");
			return;
		}
		case "doctor": {
			const checks = await localDoctorChecks(layout, config);
			const live = await queryDaemon(layout);
			if (live) {
				const response = await control(layout, { op: "doctor" });
				if (response?.ok && Array.isArray(response.data)) {
					for (const check of response.data as { check: string; ok: boolean; detail: string }[]) {
						checks.push(`daemon-${check.check}: ${check.ok ? "ok" : "FAIL"} (${check.detail})`);
					}
				} else {
					checks.push(`daemon-control: FAIL (${response?.error ?? "doctor unavailable"})`);
				}
			} else {
				checks.push("daemon-control: daemon not running");
			}
			notify(ctx, checks.join("\n"), "info");
			return;
		}
		case "log": {
			const count = Number(tokens[1] ?? "20");
			const lines = tailLog(layout, Number.isFinite(count) && count > 0 ? Math.min(500, Math.trunc(count)) : 20);
			notify(ctx, lines.length > 0 ? lines.join("\n") : "omp-sync: no log lines yet", "info");
			return;
		}
		default:
			notify(ctx, usage(), "warning");
	}
}

export default function ompSyncExtension(pi: SyncPi): void {
	let timers: unknown[] = [];
	let notifiedThisSession = false;

	pi.on("session_start", async (_event, ctx) => {
		if (ctx.agent?.kind !== "main") return;
		const layout = resolveLayout(process.env, os.homedir());
		const loaded = loadConfig(layout.stateDir);
		if (loaded.error) notify(ctx, `omp-sync: ${loaded.error}`, "warning");
		void ensurePeerAliases(layout);
		notifiedThisSession = false;
		const report = async () => {
			if (notifiedThisSession) return;
			const status = await queryDaemon(layout);
			if (!status) return;
			notifiedThisSession = true;
			const conflicts = status.sync?.conflicts ?? 0;
			if (conflicts > 0) notify(ctx, `omp-sync: ${conflicts} unresolved conflicts; /sync conflicts`, "warning");
			else if (status.lastError) notify(ctx, `omp-sync: ${status.lastError}`, "warning");
		};
		if (loaded.config.autostart) {
			void ensureDaemon(ctx, layout).then(report);
			const handle = ctx.setTimeout(report, 2500);
			timers.push(handle);
		} else {
			void report();
		}
		const indicator = startStatusIndicators(ctx, layout);
		if (indicator) timers.push(indicator);
	});

	pi.on("input", async (event, ctx) => {
		if (ctx.agent?.kind !== "main") return;
		const text = typeof (event as { text?: unknown }).text === "string" ? ((event as { text: string }).text as string) : "";
		const trimmed = text.trim();
		const match = /^\/sync(?:\s+([\s\S]*))?$/.exec(trimmed);
		if (!match) return;
		await runCommand(ctx, match[1] ?? "");
		return { handled: true };
	});

	pi.on("session_shutdown", (_event, ctx) => {
		if (ctx.agent?.kind !== "main") return;
		ctx.ui.setStatus?.("omp-sync", undefined);
		ctx.ui.setWidget?.("omp-sync", undefined);
		for (const timer of timers) {
			try {
				ctx.clearTimer(timer);
			} catch {
				// Already cleared by the host.
			}
		}
		timers = [];
	});

	pi.registerCommand("sync", {
		description: "Sync omp user data across your Tailscale/LAN machines",
		handler: async (args, ctx) => {
			try {
				await runCommand(ctx, args);
			} catch (err) {
				notify(ctx, `omp-sync: ${err instanceof Error ? err.message : String(err)}`, "error");
			}
		},
	});

	pi.registerCommand("omp-sync", {
		description: "omp user-data sync (same as /sync)",
		handler: async (args, ctx) => {
			try {
				await runCommand(ctx, args);
			} catch (err) {
				notify(ctx, `omp-sync: ${err instanceof Error ? err.message : String(err)}`, "error");
			}
		},
	});

	pi.registerTool({
		name: "sync_status",
		label: "Sync Status",
		description: "Show omp-sync daemon status, peers, and unresolved conflicts.",
		parameters: pi.zod.object({ conflicts: pi.zod.boolean().optional().describe("Include open conflict rows") }),
		approval: "read",
		async execute(_toolCallId, params) {
			const layout = resolveLayout(process.env, os.homedir());
			const status = await queryDaemon(layout);
			if (!status) {
				return {
					content: [{ type: "text" as const, text: "omp-sync daemon is not running; run /sync start" }],
					details: { running: false },
				};
			}
			let text = summarize(status);
			let conflicts: unknown = undefined;
			if (params.conflicts) {
				const response = await control(layout, { op: "conflicts" });
				conflicts = response?.ok ? response.data : [];
				text += `\nconflicts: ${JSON.stringify(conflicts)}`;
			}
			return { content: [{ type: "text" as const, text }], details: { running: true, status, conflicts } };
		},
	});
}

export { runCommand, tailLog };
