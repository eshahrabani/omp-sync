import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureToken, loadConfig, saveConfig, type SyncConfig } from "./shared/config";
import { type ControlRequest, controlEndpoint, requestControl } from "./shared/control-client";
import { createExcludeMatcher } from "./shared/exclude";
import { type Layout, resolveLayout, type RootId, safeRelPath } from "./shared/paths";
import { isIgnoredPeer } from "./daemon/peers";
import { normalizeIp, Tailscale } from "./daemon/tailscale";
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

async function queryDaemon(layout: Layout, timeoutMs = 700): Promise<DaemonStatusShape | null> {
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
	hostname: string;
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
	return { ...config, peers: [...config.peers], ignorePeers: [...config.ignorePeers], exclude: [...config.exclude] };
}

export function samePeer(a: string, b: string): boolean {
	return isIgnoredPeer([b], a) || isIgnoredPeer([a], b);
}

export function addPeerConfig(config: SyncConfig, peer: string): SyncConfig {
	const next = cloneConfig(config);
	const target = peer.trim();
	if (target === "") return next;
	if (!next.peers.includes(target)) next.peers.push(target);
	next.ignorePeers = next.ignorePeers.filter((entry) => !samePeer(entry, target));
	return next;
}

/** Remove a configured peer, unignore an ignored one, or block a new machine. */
export function removePeerConfig(config: SyncConfig, peer: string): SyncConfig {
	const next = cloneConfig(config);
	const target = peer.trim();
	if (target === "") return next;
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

export function buildSetupConfig(base: SyncConfig, answers: SetupAnswers): SyncConfig {
	const next = cloneConfig(base);
	next.port = answers.port;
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
	const next = mutate(cloneConfig(loaded.config));
	try {
		saveConfig(layout.stateDir, next);
	} catch (err) {
		notify(ctx, `omp-sync: config save failed: ${String(err)}`, "error");
		return null;
	}
	const live = await queryDaemon(layout);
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
	const payload = Buffer.from(JSON.stringify({ host, port: config.port, token })).toString("base64url");
	return `omp-sync://${payload}`;
}

interface MachineRow {
	label: string;
	kind: "configured" | "auto" | "ignored" | "discovered";
	value: string;
}

function statusMatches(peers: DaemonStatusShape["peers"], alias: string): boolean {
	return (peers ?? []).some((peer) => samePeer(peer.address, alias) || peer.name.toLowerCase() === alias.toLowerCase());
}

async function machineRows(layout: Layout, config: SyncConfig): Promise<MachineRow[]> {
	const live = await queryDaemon(layout);
	const connected = live?.peers ?? [];
	const discovered = await discoveredMachines(config.port);
	const rows: MachineRow[] = [];
	const seen = new Set<string>();
	for (const peer of config.peers) {
		const match = connected.find((entry) => samePeer(entry.address, peer) || entry.name.toLowerCase() === peer.toLowerCase());
		rows.push({
			label: `${match?.name ?? peer} ${match?.address ?? peer} [configured${match?.connected ? ", connected" : ""}]`,
			kind: "configured",
			value: peer,
		});
		seen.add(peer);
	}
	for (const peer of connected) {
		if (config.peers.some((entry) => samePeer(entry, peer.address) || entry.toLowerCase() === peer.name.toLowerCase())) continue;
		if (isIgnoredPeer(config.ignorePeers, peer.address, peer.name)) continue;
		if (seen.has(peer.address)) continue;
		rows.push({
			label: `${peer.name} ${peer.address} [auto-discovered${peer.connected ? ", connected" : ""}]`,
			kind: "auto",
			value: peer.address,
		});
		seen.add(peer.address);
	}
	for (const machine of discovered) {
		if (config.peers.some((entry) => samePeer(entry, machine.address) || entry.toLowerCase() === machine.hostname.toLowerCase())) continue;
		if (isIgnoredPeer(config.ignorePeers, machine.address, machine.hostname)) continue;
		if (seen.has(machine.address)) continue;
		rows.push({
			label: `${machine.hostname} ${machine.address} [discovered]`,
			kind: "discovered",
			value: machine.address,
		});
		seen.add(machine.address);
	}
	for (const entry of config.ignorePeers) {
		rows.push({ label: `${entry} [ignored]`, kind: "ignored", value: entry });
	}
	return rows;
}

async function addMachine(ctx: SyncContext, layout: Layout, raw: string): Promise<void> {
	const target = raw.trim();
	if (target !== "") {
		const next = await mutateConfig(ctx, layout, (config) => addPeerConfig(config, target));
		if (next) notify(ctx, `omp-sync: added ${target}; peers ${next.peers.length}`, "info");
		return;
	}
	const loaded = loadConfig(layout.stateDir);
	if (loaded.error) {
		notify(ctx, `omp-sync: ${loaded.error}`, "warning");
		return;
	}
	const rows = (await machineRows(layout, loaded.config)).filter((row) => row.kind === "auto" || row.kind === "discovered");
	if (rows.length === 0) {
		notify(ctx, "omp-sync: no new machines discovered; use /sync add <host[:port]> or /sync pair", "info");
		return;
	}
	if (ctx.hasUI === false || !ctx.ui.select) {
		notify(ctx, `omp-sync: discovered ${rows.length}: ${rows.map((row) => row.value).join(", ")}; add one with /sync add <host[:port]>`, "info");
		return;
	}
	for (;;) {
		const choice = await askSelect(ctx, "Add a machine to sync", ["Cancel", ...rows.map((row) => row.label)]);
		if (!choice || choice === "Cancel") return;
		const row = rows.find((entry) => entry.label === choice);
		if (!row) return;
		const next = await mutateConfig(ctx, layout, (config) => addPeerConfig(config, row.value));
		if (next) notify(ctx, `omp-sync: added ${row.value}`, "info");
		if (!(await askConfirm(ctx, "Add another machine?", "", false))) return;
	}
}

async function removeMachine(ctx: SyncContext, layout: Layout, raw: string): Promise<void> {
	const target = raw.trim();
	if (target !== "") {
		const before = loadConfig(layout.stateDir);
		const wasConfigured = before.config.peers.some((entry) => samePeer(entry, target));
		const wasIgnored = before.config.ignorePeers.some((entry) => samePeer(entry, target));
		const next = await mutateConfig(ctx, layout, (config) => removePeerConfig(config, target));
		if (!next) return;
		if (wasConfigured) notify(ctx, `omp-sync: removed and blocked ${target}`, "info");
		else if (wasIgnored) notify(ctx, `omp-sync: unblocked ${target}`, "info");
		else notify(ctx, `omp-sync: blocked ${target} from auto-discovery`, "info");
		return;
	}
	const loaded = loadConfig(layout.stateDir);
	if (loaded.error) {
		notify(ctx, `omp-sync: ${loaded.error}`, "warning");
		return;
	}
	const rows = await machineRows(layout, loaded.config);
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
	const loaded = loadConfig(layout.stateDir);
	if (loaded.error) {
		notify(ctx, `omp-sync: ${loaded.error}`, "warning");
		return;
	}
	const rows = await machineRows(layout, loaded.config);
	if (rows.length === 0) {
		notify(ctx, "omp-sync: no machines yet; /sync setup or /sync add", "info");
		return;
	}
	notify(ctx, rows.map((row) => row.label).join("\n"), "info");
}

async function runSetup(ctx: SyncContext, layout: Layout): Promise<void> {
	const loaded = loadConfig(layout.stateDir);
	if (loaded.error) notify(ctx, `omp-sync: ${loaded.error}`, "warning");
	const config = loaded.config;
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
	const portRaw = await askInput(ctx, "Daemon port", String(config.port));
	const parsedPort = Number(portRaw);
	const port = Number.isInteger(parsedPort) && parsedPort >= 0 && parsedPort <= 65535 ? parsedPort : config.port;
	let bind = "all";
	if (mode === "token") {
		const bindLabel = await askSelect(ctx, "Listen on", ["All interfaces (LAN/Tailscale)", "Loopback only"]);
		bind = bindLabel === "Loopback only" ? "loopback" : "all";
	}
	const autostart = await askConfirm(ctx, "Start the daemon automatically with omp?", "", config.autostart);
	const syncHistory = await askConfirm(ctx, "Sync prompt history across machines?", "", config.syncHistory);
	let tokenFallback = true;
	let next = buildSetupConfig(config, { mode, port, autostart, syncHistory, bind, tokenFallback });
	if (mode === "tailscale") {
		tokenFallback = await askConfirm(ctx, "Allow token fallback when Tailscale whois is unavailable?", "", true);
		next = buildSetupConfig(config, { mode, port, autostart, syncHistory, bind, tokenFallback });
		const discovered = await discoveredMachines(port);
		const candidates = discovered.filter(
			(machine) =>
				!config.peers.some((entry) => samePeer(entry, machine.address) || entry.toLowerCase() === machine.hostname.toLowerCase()) &&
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
			for (const machine of candidates) next = addPeerConfig(next, machine.address);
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

function usage(): string {
	return [
		"/sync [status]",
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
			await status();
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
						? `omp-sync: daemon not running; configured peers: ${config.peers.join(", ")}`
						: "omp-sync: no peers known; /sync setup on both machines",
					"info",
				);
				return;
			}
			notify(
				ctx,
				peers
					.map((peer) => `${peer.name} ${peer.address} ${peer.connected ? "connected" : "disconnected"} last=${formatAge(peer.lastSeen)}${peer.lastError ? ` error=${peer.lastError}` : ""}`)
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
