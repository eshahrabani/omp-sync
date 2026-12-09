import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import type { SyncConfig } from "../shared/config";
import { ensureNodeId, ensureToken, loadConfig, saveConfig, tokenPath } from "../shared/config";
import { createExcludeMatcher } from "../shared/exclude";
import { scanForSecretFields } from "../shared/secret-scan";
import { type Layout, resolveLayout, type RootId, type RootSpec, rootDir } from "../shared/paths";
import type { ClientMessage, FileEntry, ServerMessage } from "../shared/protocol";
import { VERSION } from "../shared/version";
import { startControlServer, type ControlRequest, type ControlServer } from "./control";
import { HistorySync } from "./history";
import { sha256Bytes } from "./hash";
import { StateDb, StateDbNewerError } from "./index";
import { createLogger, type DaemonLogger } from "./log";
import { ObjectStore } from "./objects";
import { isIgnoredPeer, PeerManager, type Peer } from "./peers";
import { Reconciler } from "./reconcile";
import { type LocalChange, Scanner } from "./scanner";
import { SyncServer } from "./server";
import { type DaemonStatus, type PeerStatus, writeStatus } from "./status";
import { Tailscale } from "./tailscale";

interface Flags {
	configRoot?: string;
	stateDir?: string;
	port?: number;
	bind?: string;
	auth?: "auto" | "tailscale" | "token";
	token?: string;
	peers: string[];
	discover?: boolean;
	roots: RootSpec[];
	once: boolean;
	verbose: boolean;
}

function parseArgs(argv: string[]): Flags {
	const flags: Flags = { peers: [], roots: [], once: false, verbose: false };
	for (let i = 0; i < argv.length; i++) {
		let arg = argv[i];
		let inline: string | undefined;
		const eq = arg.indexOf("=");
		if (arg.startsWith("--") && eq > 0) {
			inline = arg.slice(eq + 1);
			arg = arg.slice(0, eq);
		}
		const next = () => {
			if (inline !== undefined) return inline;
			i += 1;
			return argv[i];
		};
		switch (arg) {
			case "--config-root":
				flags.configRoot = next();
				break;
			case "--state-dir":
				flags.stateDir = next();
				break;
			case "--port": {
				const value = Number(next());
				if (Number.isInteger(value) && value >= 0 && value <= 65535) flags.port = value;
				break;
			}
			case "--bind":
				flags.bind = next();
				break;
			case "--auth": {
				const value = next();
				if (value === "auto" || value === "tailscale" || value === "token") flags.auth = value;
				break;
			}
			case "--token":
				flags.token = next();
				break;
			case "--peer": {
				const value = next();
				if (value) flags.peers.push(value);
				break;
			}
			case "--discover":
				flags.discover = next() !== "0";
				break;
			case "--root": {
				const value = next();
				const split = value?.indexOf("=") ?? -1;
				if (value && split > 0) {
					const id = value.slice(0, split);
					if (id === "config" || id === "data" || id === "agent") {
						flags.roots.push({ id, dir: path.resolve(value.slice(split + 1)) });
					}
				}
				break;
			}
			case "--once":
				flags.once = true;
				break;
			case "--verbose":
				flags.verbose = true;
				break;
			default:
				break;
		}
	}
	return flags;
}

function buildLayout(flags: Flags): Layout {
	const base = resolveLayout(process.env, os.homedir());
	const configRoot = flags.configRoot ? path.resolve(flags.configRoot) : base.configRoot;
	const stateDir = flags.stateDir ? path.resolve(flags.stateDir) : path.join(configRoot, "sync");
	try {
		fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
	} catch {
		// Reported by status.
	}
	if (flags.roots.length === 0) return { ...base, configRoot, stateDir };
	const roots = [...flags.roots];
	if (!roots.some((root) => root.id === "config")) roots.unshift({ id: "config", dir: configRoot });
	if (!roots.some((root) => root.id === "data")) {
		roots.push({ id: "data", dir: rootDir(roots, "config") ?? configRoot });
	}
	return {
		home: os.homedir(),
		configRoot,
		dataRoot: rootDir(roots, "data") ?? configRoot,
		stateDir,
		roots,
	};
}

function mergeConfig(loaded: SyncConfig, flags: Flags): SyncConfig {
	const config = { ...loaded, peers: [...loaded.peers] };
	if (flags.port !== undefined) config.port = flags.port;
	if (flags.bind !== undefined) config.bind = flags.bind;
	if (flags.auth !== undefined) config.auth = flags.auth;
	if (flags.discover !== undefined) config.discover = flags.discover;
	for (const peer of flags.peers) {
		if (!config.peers.includes(peer)) config.peers.push(peer);
	}
	return config;
}

class Daemon {
	private readonly flags: Flags;
	private readonly layout: Layout;
	private config: SyncConfig;
	private readonly log: DaemonLogger;
	private readonly tailscale: Tailscale;
	private db: StateDb | null = null;
	private objects: ObjectStore | null = null;
	private reconciler: Reconciler | null = null;
	private server: SyncServer | null = null;
	private scanner: Scanner | null = null;
	private peers: PeerManager | null = null;
	private history: HistorySync | null = null;
	private control: ControlServer | null = null;
	private token: string | null;
	private nodeId = "";
	private readonly startedAt = Date.now();
	private applied = 0;
	private pending = 0;
	private paused = false;
	private lastError: string | null = null;
	private initError: string | null = null;
	private shuttingDown = false;
	private scanTimer: NodeJS.Timeout | null = null;
	private statusTimer: NodeJS.Timeout | null = null;
	private statusSoonTimer: NodeJS.Timeout | null = null;
	private gcTimer: NodeJS.Timeout | null = null;
	private bindTimer: NodeJS.Timeout | null = null;
	private bindChecking = false;
	private configWatcher: fs.FSWatcher | null = null;
	private configReloadTimer: NodeJS.Timeout | null = null;
	private suppressConfigWatchUntil = 0;
	private readonly reconciling = new Set<string>();
	private readonly done = Promise.withResolvers<number>();

	constructor(flags: Flags) {
		this.flags = flags;
		this.layout = buildLayout(flags);
		this.log = createLogger(this.layout.stateDir, flags.verbose);
		const loaded = loadConfig(this.layout.stateDir);
		this.lastError = loaded.error;
		this.config = mergeConfig(loaded.config, flags);
		if (flags.port === undefined && this.config.port === 0) {
			// Port 0 is test-only; a mesh needs a stable, discoverable port.
			this.config.port = 38471;
			try {
				saveConfig(this.layout.stateDir, this.config);
			} catch {
				// Status reports an unwritable state dir.
			}
		}
		const fileToken = ensureToken(this.layout.stateDir);
		this.token = flags.token ?? fileToken;
		if (flags.token && flags.token !== fileToken) {
			try {
				fs.writeFileSync(tokenPath(this.layout.stateDir), `${flags.token}\n`, { mode: 0o600 });
				fs.chmodSync(tokenPath(this.layout.stateDir), 0o600);
			} catch (err) {
				this.lastError = `token write: ${String(err)}`;
			}
		}
		const identity = ensureNodeId(this.layout.stateDir);
		if (!identity) {
			this.initError = "cannot create node identity";
		} else {
			this.nodeId = identity.id;
		}
		try {
			this.db = new StateDb(path.join(this.layout.stateDir, "state.db"), {
				nodeId: this.nodeId || "node",
				maxAncestors: this.config.maxAncestors,
			});
			this.objects = new ObjectStore(this.layout.stateDir, this.db, (event, fields) => this.log.log("debug", event, fields));
		} catch (err) {
			this.initError = err instanceof StateDbNewerError ? err.message : `state db: ${String(err)}`;
			this.db = null;
		}
		this.tailscale = new Tailscale({ log: (event, fields) => this.log.log("debug", event, fields) });
	}

	async run(): Promise<number> {
		this.installSignals();
		if (this.initError || !this.db) {
			this.lastError = this.initError ?? "state database unavailable";
			this.writeStatusNow();
			await this.shutdown(1);
			return 1;
		}
		try {
			this.control = await startControlServer({
				stateDir: this.layout.stateDir,
				configRoot: this.layout.configRoot,
				handler: (request) => this.handleControl(request),
			});
		} catch (err) {
			this.lastError = `control socket: ${String(err)}`;
			this.log.log("error", "control_failed", { error: err });
			this.writeStatusNow();
			await this.shutdown(1);
			return 1;
		}
		if (this.control.status === "existing") {
			this.log.log("info", "daemon_already_running", {});
			await this.shutdown(0);
			return 0;
		}
		try {
			await this.startRuntime();
		} catch (err) {
			this.lastError = `startup: ${String(err)}`;
			this.log.log("error", "startup_failed", { error: err });
			this.writeStatusNow();
			await this.shutdown(1);
			return 1;
		}
		if (this.flags.once) {
			const timer = setTimeout(() => void this.shutdown(0), 1500);
			timer.unref?.();
		}
		return this.done.promise;
	}

	private async startRuntime(): Promise<void> {
		if (!this.db || !this.objects) throw new Error("state unavailable");
		const exclude = createExcludeMatcher(this.config.exclude, this.config.includeSecrets);
		this.reconciler = new Reconciler({
			layout: this.layout,
			config: this.config,
			db: this.db,
			objects: this.objects,
			exclude,
			stateDir: this.layout.stateDir,
			nodeId: this.nodeId,
			log: this.log.sink(),
			broadcast: (msg) => this.broadcast(msg),
			onConflict: () => this.writeStatusSoon(),
			fetchObjectFromPeers: (hash) => this.fetchObjectFromPeers(hash),
		});
		this.history = new HistorySync({
			layout: this.layout,
			log: this.log.sink(),
			onChanged: (key, digest) => {
				this.broadcast({ type: "history_changed", key, digest });
				this.writeStatusSoon();
			},
		});
		this.server = new SyncServer({
			layout: this.layout,
			config: this.config,
			db: this.db,
			nodeId: this.nodeId,
			nodeName: os.hostname(),
			token: this.token,
			version: VERSION,
			tailscale: this.tailscale,
			objects: this.objects,
			log: this.log.sink(),
			onHello: (conn) => this.peers?.onInboundHello(conn),
			onMessage: (conn, msg) => this.peers?.onInboundMessage(conn, msg),
			onClose: (conn) => this.peers?.onInboundClose(conn),
			historyKeys: async () => this.history?.keys() ?? [],
			historyExport: async (key) => this.history?.exportForKey(key)?.bytes ?? null,
		});
		await this.server.start();
		this.scanner = new Scanner({
			layout: this.layout,
			config: this.config,
			db: this.db,
			exclude,
			log: this.log.sink(),
			onLocal: (change) => {
				void this.handleLocal(change);
			},
		});
		await this.scanner.scanAll();
		this.scanner.startWatching();
		this.peers = new PeerManager({
			server: this.server,
			config: this.config,
			db: this.db,
			nodeId: this.nodeId,
			nodeName: os.hostname(),
			version: VERSION,
			token: this.token,
			tailscale: this.tailscale,
			roots: this.layout.roots.map((root) => root.id),
			log: this.log.sink(),
			onMessage: (peer, msg) => this.handlePeerMessage(peer, msg),
			onReady: (peer) => this.handlePeerReady(peer),
			onDisconnect: () => this.writeStatusSoon(),
		});
		await this.peers.start();
		this.history.start();
		this.resetScanTimer();
		this.startTimers();
		this.watchConfig();
		this.startupGc();
		this.writeStatusNow();
		this.log.log("info", "daemon_started", {
			nodeId: this.nodeId,
			port: this.server.address?.port ?? null,
			roots: this.layout.roots,
		});
	}

	private async stopRuntime(): Promise<void> {
		clearInterval(this.scanTimer);
		this.scanTimer = null;
		clearInterval(this.statusTimer);
		this.statusTimer = null;
		clearInterval(this.gcTimer);
		this.gcTimer = null;
		clearInterval(this.bindTimer);
		this.bindTimer = null;
		clearTimeout(this.configReloadTimer);
		this.configReloadTimer = null;
		try {
			this.configWatcher?.close();
		} catch {
			// already closed
		}
		this.configWatcher = null;
		this.scanner?.stop();
		this.scanner = null;
		this.peers?.stop();
		this.peers = null;
		this.server?.stop();
		this.server = null;
		this.history?.stop();
		this.history = null;
		this.reconciler = null;
	}

	private installSignals(): void {
		const signal = () => void this.shutdown(0);
		process.once("SIGINT", signal);
		process.once("SIGTERM", signal);
		process.on("uncaughtException", (err) => {
			this.lastError = `uncaught: ${err.message}`;
			this.log.log("error", "uncaught_exception", { error: err });
			this.writeStatusNow();
			void this.shutdown(1);
		});
		process.on("unhandledRejection", (reason) => {
			this.lastError = `unhandled rejection: ${String(reason)}`;
			this.log.log("error", "unhandled_rejection", { error: String(reason) });
		});
	}

	private async shutdown(code: number): Promise<void> {
		if (this.shuttingDown) return;
		this.shuttingDown = true;
		this.log.log("info", "daemon_stopping", { code });
		await this.stopRuntime();
		this.control?.stop();
		this.control = null;
		this.writeStatusNow();
		try {
			this.db?.close();
		} catch {
			// already closed
		}
		this.db = null;
		this.done.resolve(code);
	}

	private async handleLocal(change: LocalChange): Promise<void> {
		if (!this.reconciler) return;
		this.pending += 1;
		try {
			await this.reconciler.handleLocal(change);
		} catch (err) {
			this.log.log("warn", "local_broadcast_failed", { error: err });
		} finally {
			this.pending = Math.max(0, this.pending - 1);
		}
	}

	private handlePeerReady(peer: Peer): void {
		peer.send({ type: "manifest_digest", roots: this.server?.rootDigests() ?? {} });
		void this.reconcileWithPeer(peer).catch((err) => this.log.log("warn", "reconcile_failed", { path: null, error: String(err) }));
		void this.syncHistoryWithPeer(peer).catch((err) => this.log.log("warn", "history_sync_failed", { error: String(err) }));
		this.writeStatusSoon();
	}

	private handlePeerMessage(peer: Peer, msg: ClientMessage): void {
		if (this.paused && msg.type !== "ping" && msg.type !== "pong") return;
		switch (msg.type) {
			case "change":
				void this.applyRemote(peer, msg.entry, msg.appendOnly, msg.baseSize);
				break;
			case "merge":
				void this.applyMerge(peer, msg.entry, msg.parents);
				break;
			case "conflict":
				this.log.log("warn", "peer_conflict", { nodeId: peer.nodeId, path: msg.path });
				this.writeStatusSoon();
				break;
			case "resolved":
				void this.applyResolved(peer, msg.root, msg.path, msg.hash, msg.hlc);
				break;
			case "history_changed":
				void this.handleHistoryChanged(peer, msg.key, msg.digest).catch((err) =>
					this.log.log("warn", "history_changed_failed", { key: msg.key, error: String(err) }),
				);
				break;
			case "manifest_digest":
				void this.handleDigest(peer, msg.roots).catch((err) => this.log.log("warn", "digest_failed", { error: String(err) }));
				break;
			default:
				break;
		}
	}

	private async applyRemote(peer: Peer, entry: FileEntry, appendOnly: boolean, baseSize: number | null): Promise<void> {
		if (!this.reconciler) return;
		try {
			const applied = await this.reconciler.applyRemote(peer, entry, appendOnly, baseSize);
			if (applied) this.applied += 1;
			this.writeStatusSoon();
		} catch (err) {
			this.log.log("warn", "apply_remote_failed", { path: entry.path, error: err });
		}
	}

	private async applyMerge(peer: Peer, entry: FileEntry, parents: string[]): Promise<void> {
		if (!this.reconciler) return;
		try {
			const applied = await this.reconciler.applyMerge(peer, entry, parents);
			if (applied) this.applied += 1;
			this.writeStatusSoon();
		} catch (err) {
			this.log.log("warn", "apply_merge_failed", { path: entry.path, error: err });
		}
	}

	private async applyResolved(peer: Peer, root: RootId, rel: string, hash: string, hlc: string): Promise<void> {
		if (!this.reconciler) return;
		const entry: FileEntry = {
			root,
			path: rel,
			hash,
			size: 0,
			mtimeMs: 0,
			mode: 0o644,
			deleted: false,
			ancestors: [],
			hlc,
		};
		try {
			await this.reconciler.applyResolved(peer, entry, hash);
			this.writeStatusSoon();
		} catch (err) {
			this.log.log("warn", "apply_resolved_failed", { path: rel, error: err });
		}
	}

	private async handleDigest(peer: Peer, roots: Record<string, string>): Promise<void> {
		const ours = this.server?.rootDigests() ?? {};
		const keys = new Set([...Object.keys(ours), ...Object.keys(roots)]);
		let differs = false;
		for (const key of keys) if (ours[key] !== roots[key]) differs = true;
		if (!differs) return;
		await this.reconcileWithPeer(peer);
		peer.send({ type: "manifest_digest", roots: this.server?.rootDigests() ?? {} });
	}

	private async reconcileWithPeer(peer: Peer): Promise<void> {
		if (!this.reconciler || !this.server || this.reconciling.has(peer.nodeId)) return;
		this.reconciling.add(peer.nodeId);
		try {
			const roots = [...new Set<RootId>([...this.layout.roots.map((root) => root.id), ...peer.roots])];
			for (let pass = 0; pass < 3; pass++) {
				const seen = new Set<string>();
				const queue: FileEntry[] = [];
				for (const root of roots) {
					let after: string | null = null;
					for (let page = 0; page < 1000; page++) {
						const result = await peer.fetchManifest(root, after);
						if (!result) break;
						for (const entry of result.entries) {
							const key = `${entry.root}\u0000${entry.path}`;
							if (seen.has(key)) continue;
							seen.add(key);
							queue.push(entry);
						}
						after = result.next;
						if (!after) break;
					}
				}
				if (queue.length === 0) break;
				queue.sort((a, b) => a.size - b.size);
				let cursor = 0;
				let applied = 0;
				await Promise.all(
					Array.from({ length: 4 }, async () => {
						for (;;) {
							const index = cursor++;
							if (index >= queue.length) return;
							try {
								if (await this.reconciler?.applyRemote(peer, queue[index], false, null)) applied += 1;
							} catch (err) {
								this.log.log("warn", "pull_failed", { path: queue[index].path, error: err });
							}
						}
					}),
				);
				this.applied += applied;
				this.writeStatusSoon();
				if (applied === 0) break;
			}
			peer.send({ type: "manifest_digest", roots: this.server.rootDigests() });
		} finally {
			this.reconciling.delete(peer.nodeId);
		}
	}

	private async syncHistoryWithPeer(peer: Peer): Promise<void> {
		if (!this.history) return;
		const peerKeys = await peer.fetchHistoryKeys();
		if (!peerKeys) return;
		const ours = new Map(this.history.keys().map((row) => [row.key, row.digest]));
		for (const key of peerKeys) {
			if (ours.get(key.key) === key.digest) continue;
			const bytes = await peer.fetchHistoryExport(key.key);
			if (!bytes) continue;
			const outcome = this.history.mergeExport(key.key, bytes);
			if (outcome.ok && outcome.digest && outcome.digest !== key.digest) {
				this.broadcast({ type: "history_changed", key: key.key, digest: outcome.digest });
			}
		}
		const peerKeySet = new Set(peerKeys.map((row) => row.key));
		for (const [key, digest] of ours) {
			const remote = peerKeys.find((row) => row.key === key);
			if (!peerKeySet.has(key) || remote?.digest !== digest) peer.send({ type: "history_changed", key, digest });
		}
		this.writeStatusSoon();
	}

	private async handleHistoryChanged(peer: Peer, key: string, digest: string): Promise<void> {
		if (!this.history) return;
		const local = this.history.keys().find((row) => row.key === key);
		if (local?.digest === digest) return;
		const bytes = await peer.fetchHistoryExport(key);
		if (!bytes) return;
		const outcome = this.history.mergeExport(key, bytes);
		if (!outcome.ok) return;
		const after = this.history.exportForKey(key)?.digest;
		if (after && after !== digest) this.broadcast({ type: "history_changed", key, digest: after });
		this.writeStatusSoon();
	}

	/** Local changes must travel over outbound WebSockets too, not just inbound ones. */
	private broadcast(msg: ServerMessage): void {
		if (this.peers) {
			this.peers.broadcast(msg);
			return;
		}
		this.server?.broadcast(msg);
	}

	private async fetchObjectFromPeers(hash: string): Promise<Buffer | null> {
		if (!this.objects) return null;
		const peers = this.peers?.allPeers() ?? [];
		return this.objects.fetchObjectFromPeers(
			hash,
			peers.map((peer) => ({ url: `http://${peer.address}`, headers: this.token ? { authorization: `Bearer ${this.token}` } : {} })),
		);
	}

	private resetScanTimer(): void {
		clearInterval(this.scanTimer);
		this.scanTimer = setInterval(() => {
			if (this.paused) return;
			void this.scanner?.scanAll().catch((err: unknown) => this.log.log("warn", "scan_failed", { error: err }));
		}, this.config.scanIntervalMs);
		this.scanTimer.unref?.();
	}

	private startTimers(): void {
		this.statusTimer = setInterval(() => this.writeStatusNow(), 2000);
		this.statusTimer.unref?.();
		this.gcTimer = setInterval(() => this.startupGc(), 24 * 60 * 60 * 1000);
		this.gcTimer.unref?.();
		this.bindTimer = setInterval(() => void this.checkBind(), 60_000);
		this.bindTimer.unref?.();
	}

	private watchConfig(): void {
		try {
			this.configWatcher = fs.watch(this.layout.stateDir, (_event, filename) => {
				if (filename?.toString() !== "config.json") return;
				if (Date.now() < this.suppressConfigWatchUntil) return;
				clearTimeout(this.configReloadTimer);
				this.configReloadTimer = setTimeout(() => {
					void this.reloadConfig().then((result) => {
						if (!result.ok) this.log.log("warn", "config_reload_failed", { error: result.error });
					});
				}, 300);
				this.configReloadTimer.unref?.();
			});
			this.configWatcher.unref?.();
		} catch (err) {
			this.log.log("warn", "config_watch_failed", { error: err });
		}
	}

	/** Rebind when the Tailscale address appears or disappears under us. */
	private async checkBind(): Promise<void> {
		if (this.bindChecking || this.paused || !this.server) return;
		if (this.config.bind !== "auto" && this.config.bind !== "tailscale") return;
		this.bindChecking = true;
		try {
			this.tailscale.invalidate();
			const ips = await this.tailscale.ips();
			const address = this.server.address;
			const current = address?.hostname ?? null;
			if (ips.length === 0) {
				if (address && this.config.bind === "tailscale") {
					this.log.log("warn", "tailscale_address_lost", { was: current });
					this.server.stop();
					this.writeStatusNow();
				}
				return;
			}
			if (current !== null && ips.includes(current)) return;
			this.log.log("warn", "rebinding", { from: current, to: ips[0] });
			this.server.stop();
			await this.server.start();
			this.writeStatusNow();
		} catch (err) {
			this.log.log("warn", "rebind_failed", { error: err });
		} finally {
			this.bindChecking = false;
		}
	}

	private startupGc(): void {
		try {
			const result = this.objects?.gc();
			if (result && result.deleted > 0) this.log.log("info", "object_gc", result);
		} catch (err) {
			this.log.log("warn", "object_gc_failed", { error: err });
		}
		const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
		for (const sub of ["backups", "merges"]) {
			const dir = path.join(this.layout.stateDir, sub);
			let entries: fs.Dirent[] = [];
			try {
				entries = fs.readdirSync(dir, { withFileTypes: true });
			} catch {
				continue;
			}
			for (const entry of entries) {
				const target = path.join(dir, entry.name);
				try {
					if (fs.statSync(target).mtimeMs < cutoff) fs.rmSync(target, { recursive: true, force: true });
				} catch {
					// best effort
				}
			}
		}
	}

	private async doctorChecks(): Promise<{ check: string; ok: boolean; detail: string }[]> {
		const checks: { check: string; ok: boolean; detail: string }[] = [];
		const loaded = loadConfig(this.layout.stateDir);
		checks.push({ check: "config", ok: loaded.error === null, detail: loaded.error ?? "valid" });
		try {
			fs.accessSync(this.layout.stateDir, fs.constants.W_OK);
			checks.push({ check: "state-dir", ok: true, detail: this.layout.stateDir });
		} catch (err) {
			checks.push({ check: "state-dir", ok: false, detail: String(err) });
		}
		checks.push({ check: "bun-runner", ok: typeof Bun !== "undefined", detail: "embedded Bun" });
		const git = spawnSync("git", ["--version"], { timeout: 2000 });
		checks.push({ check: "git-merge-file", ok: git.status === 0, detail: git.status === 0 ? String(git.stdout).trim() : "git not found" });
		for (const root of this.layout.roots) {
			const exists = fs.existsSync(root.dir);
			checks.push({ check: `root-${root.id}`, ok: exists, detail: root.dir });
		}
		const secretFiles = scanForSecretFields(this.layout.roots, createExcludeMatcher(this.config.exclude, this.config.includeSecrets));
		checks.push({
			check: "secret-values",
			ok: secretFiles.length === 0,
			detail: secretFiles.length === 0 ? "no apiKey/Authorization/token fields found" : `may sync secrets: ${secretFiles.join(", ")}`,
		});
		const tailnet = await this.tailscale.status();
		checks.push({ check: "tailscale", ok: tailnet !== null, detail: tailnet ? `user ${tailnet.self.userId}` : "unavailable" });
		checks.push({ check: "port", ok: this.server?.address !== undefined && this.server.address !== null, detail: this.server?.address ? `${this.server.address.hostname}:${this.server.address.port}` : "not bound" });
		checks.push({ check: "peers", ok: true, detail: `${this.peers?.allPeers().length ?? 0} connected` });
		checks.push({ check: "conflicts", ok: (this.db?.stats().conflicts ?? 0) === 0, detail: `${this.db?.stats().conflicts ?? 0} open` });
		return checks;
	}

	private statusObject(): DaemonStatus {
		const stats = this.db?.stats() ?? { files: 0, bytes: 0, conflicts: 0 };
		const live = this.peers?.peers() ?? [];
		const peers: PeerStatus[] =
			live.length > 0
				? live.map((peer) => ({
						nodeId: peer.nodeId,
						name: peer.name,
						address: peer.address,
						connected: peer.connected,
						lastSeen: peer.lastSeen,
						lastSyncAt: peer.lastSeen,
						lastError: peer.lastError,
					}))
				: (this.db?.allPeers() ?? []).map((peer) => ({
						nodeId: peer.nodeId,
						name: peer.name ?? peer.nodeId,
						address: peer.address ?? "",
						connected: false,
						lastSeen: peer.lastSeen ?? 0,
						lastSyncAt: peer.lastSeen ?? 0,
						lastError: peer.lastError,
					}));
		const historyDigests = this.history?.keys() ?? [];
		const address = this.server?.address;
		return {
			version: VERSION,
			protocol: 1,
			daemonVersion: VERSION,
			nodeId: this.nodeId,
			nodeName: os.hostname(),
			pid: process.pid,
			startedAt: this.startedAt,
			updatedAt: Date.now(),
			paused: this.paused,
			roots: this.layout.roots.map((root) => ({ id: root.id, dir: root.dir })),
			auth: this.config.auth,
			bind: address ? `${address.hostname}:${address.port}` : "",
			peers,
			sync: { files: stats.files, bytes: stats.bytes, pending: this.pending, applied: this.applied, conflicts: stats.conflicts },
			history: historyDigests.map((row) => ({ ...row, rows: this.history?.rowCount(row.key) ?? 0 })),
			lastError: this.lastError,
		};
	}

	private writeStatusNow(): void {
		if (this.statusSoonTimer) {
			clearTimeout(this.statusSoonTimer);
			this.statusSoonTimer = null;
		}
		try {
			writeStatus(this.layout.stateDir, this.statusObject());
		} catch (err) {
			this.log.log("warn", "status_write_failed", { error: err });
		}
	}

	/** Coalesce bursts of apply/progress events into one status write. */
	private writeStatusSoon(): void {
		if (this.statusSoonTimer) return;
		this.statusSoonTimer = setTimeout(() => {
			this.statusSoonTimer = null;
			this.writeStatusNow();
		}, 150);
		this.statusSoonTimer.unref?.();
	}

	private async reloadConfig(): Promise<{ ok: boolean; data?: unknown; error?: string }> {
		const loaded = loadConfig(this.layout.stateDir);
		if (loaded.error) {
			this.lastError = loaded.error;
			this.writeStatusNow();
			return { ok: false, error: loaded.error };
		}
		const next = mergeConfig(loaded.config, this.flags);
		if (JSON.stringify(next) === JSON.stringify(this.config)) {
			this.lastError = null;
			this.writeStatusNow();
			return { ok: true, data: { unchanged: true } };
		}
		this.config = next;
		this.lastError = null;
		try {
			await this.stopRuntime();
			await this.startRuntime();
			return { ok: true, data: { config: this.config } };
		} catch (err) {
			this.lastError = `reload: ${String(err)}`;
			this.writeStatusNow();
			return { ok: false, error: this.lastError };
		}
	}

	private async restartPeers(): Promise<void> {
		if (!this.server || !this.db) return;
		this.peers?.stop();
		this.peers = new PeerManager({
			server: this.server,
			config: this.config,
			db: this.db,
			nodeId: this.nodeId,
			nodeName: os.hostname(),
			version: VERSION,
			token: this.token,
			tailscale: this.tailscale,
			roots: this.layout.roots.map((root) => root.id),
			log: this.log.sink(),
			onMessage: (peer, msg) => this.handlePeerMessage(peer, msg),
			onReady: (peer) => this.handlePeerReady(peer),
			onDisconnect: () => this.writeStatusSoon(),
		});
		await this.peers.start();
	}

	private persistConfig(): void {
		this.suppressConfigWatchUntil = Date.now() + 1500;
		try {
			saveConfig(this.layout.stateDir, this.config);
		} catch (err) {
			this.lastError = `config save: ${String(err)}`;
		}
	}

	private async handleControl(request: ControlRequest): Promise<{ ok: boolean; data?: unknown; error?: string }> {
		switch (request.op) {
			case "status":
				this.writeStatusNow();
				return { ok: true, data: this.statusObject() };
			case "sync_now": {
				if (this.paused) return { ok: false, error: "paused" };
				const scan = await this.scanner?.scanAll();
				for (const peer of this.peers?.allPeers() ?? []) await this.reconcileWithPeer(peer);
				for (const peer of this.peers?.allPeers() ?? []) await this.syncHistoryWithPeer(peer);
				this.writeStatusNow();
				return { ok: true, data: { ...scan, peers: this.peers?.allPeers().length ?? 0 } };
			}
			case "reload":
				return this.reloadConfig();
			case "pause":
				this.paused = true;
				this.scanner?.stop();
				clearInterval(this.scanTimer);
				this.scanTimer = null;
				this.writeStatusNow();
				return { ok: true, data: { paused: true } };
			case "resume": {
				this.paused = false;
				if (this.db) {
					this.scanner?.stop();
					this.scanner = new Scanner({
						layout: this.layout,
						config: this.config,
						db: this.db,
						exclude: createExcludeMatcher(this.config.exclude, this.config.includeSecrets),
						log: this.log.sink(),
						onLocal: (change) => {
							void this.handleLocal(change);
						},
					});
					await this.scanner.scanAll();
					this.scanner.startWatching();
				}
				this.resetScanTimer();
				this.writeStatusNow();
				return { ok: true, data: { paused: false } };
			}
			case "stop":
				setTimeout(() => void this.shutdown(0), 10).unref?.();
				return { ok: true, data: { stopping: true } };
			case "conflicts": {
				const rows = this.db?.openConflicts() ?? [];
				return {
					ok: true,
					data: rows.map((row) => ({
						id: row.id,
						root: row.root,
						path: row.path,
						localHash: row.localHash.slice(0, 12),
						remoteHash: row.remoteHash.slice(0, 12),
						copyPath: row.copyPath,
						createdAt: row.createdAt,
						pending: row.pendingHashes.length,
					})),
				};
			}
			case "resolve": {
				if (!request.root || !request.path || !request.resolution) return { ok: false, error: "root, path, and resolution required" };
				if (!this.reconciler) return { ok: false, error: "daemon not ready" };
				try {
					const rows = await this.reconciler.resolveConflict(request.root, request.path, request.resolution);
					this.writeStatusNow();
					return rows.length > 0 ? { ok: true, data: rows } : { ok: false, error: "no open conflict for path" };
				} catch (err) {
					return { ok: false, error: String(err) };
				}
			}
			case "add_peer": {
				if (!request.peer) return { ok: false, error: "peer required" };
				if (!this.config.peers.includes(request.peer)) this.config.peers.push(request.peer);
				this.config.ignorePeers = this.config.ignorePeers.filter((entry) => !isIgnoredPeer([entry], request.peer as string));
				this.persistConfig();
				await this.restartPeers();
				return { ok: true, data: { peers: this.config.peers } };
			}
			case "remove_peer": {
				if (!request.peer) return { ok: false, error: "peer required" };
				this.config.peers = this.config.peers.filter((peer) => peer !== request.peer);
				if (!this.config.ignorePeers.some((entry) => isIgnoredPeer([entry], request.peer as string))) {
					this.config.ignorePeers.push(request.peer);
				}
				this.persistConfig();
				await this.restartPeers();
				return { ok: true, data: { peers: this.config.peers, ignorePeers: this.config.ignorePeers } };
			}
			case "set_discover": {
				this.config.discover = request.discover ?? true;
				this.persistConfig();
				await this.restartPeers();
				return { ok: true, data: { discover: this.config.discover } };
			}
			case "join": {
				if (request.token) {
					try {
						fs.writeFileSync(tokenPath(this.layout.stateDir), `${request.token}\n`, { mode: 0o600 });
						fs.chmodSync(tokenPath(this.layout.stateDir), 0o600);
						this.token = request.token;
					} catch (err) {
						return { ok: false, error: `token write: ${String(err)}` };
					}
				}
				if (request.peer) {
					if (!this.config.peers.includes(request.peer)) this.config.peers.push(request.peer);
					this.config.ignorePeers = this.config.ignorePeers.filter((entry) => !isIgnoredPeer([entry], request.peer as string));
				}
				this.config.auth = "token";
				this.persistConfig();
				const result = await this.reloadConfig();
				return result.ok ? { ok: true, data: { peers: this.config.peers } } : result;
			}
			case "pair": {
				if (this.config.auth === "tailscale") {
					return { ok: false, error: "tailscale auth needs no pairing; same-user peers are discovered automatically" };
				}
				if (!this.token) return { ok: false, error: "no token available" };
				const address = this.server?.address;
				const ips = await this.tailscale.ips();
				const host = ips[0] ?? address?.hostname ?? "127.0.0.1";
				const port = address?.port ?? this.config.port;
				const payload = Buffer.from(JSON.stringify({ host, port, token: this.token })).toString("base64url");
				return { ok: true, data: { payload: `omp-sync://${payload}`, host, port } };
			}
			case "doctor":
				return { ok: true, data: await this.doctorChecks() };
			default:
				return { ok: false, error: `unknown op ${String(request.op)}` };
		}
	}
}

async function main(argv: string[]): Promise<number> {
	const daemon = new Daemon(parseArgs(argv));
	return daemon.run();
}

if (import.meta.main) {
	main(Bun.argv.slice(2))
		.then((code) => process.exit(code))
		.catch((err) => {
			try {
				process.stderr.write(`omp-sync daemon failed: ${String(err)}\n`);
			} catch {
				// stderr closed
			}
			process.exit(1);
		});
}

export { Daemon, parseArgs, buildLayout, mergeConfig };

declare const Bun: { argv: string[]; which?: (cmd: string) => string | null };
