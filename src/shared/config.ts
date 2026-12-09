import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface SyncConfig {
	version: 1;
	port: number;
	bind: "auto" | "tailscale" | "loopback" | "all" | string;
	discover: boolean;
	peers: string[];
	/** Display names keyed by peer address, for readable machine lists. */
	peerNames: Record<string, string>;
	ignorePeers: string[];
	auth: "auto" | "tailscale" | "token";
	autostart: boolean;
	debounceMs: number;
	scanIntervalMs: number;
	maxAncestors: number;
	maxMergeBytes: number;
	includeSecrets: boolean;
	syncHistory: boolean;
	allowLoopback: boolean;
	exclude: string[];
}

export function defaultConfig(): SyncConfig {
	return {
		version: 1,
		port: 38471,
		bind: "auto",
		discover: true,
		peers: [],
		peerNames: {},
		ignorePeers: [],
		auth: "auto",
		autostart: true,
		debounceMs: 300,
		scanIntervalMs: 5000,
		maxAncestors: 8,
		maxMergeBytes: 8 * 1024 * 1024,
		includeSecrets: false,
		syncHistory: true,
		allowLoopback: false,
		exclude: [],
	};
}

export function configPath(stateDir: string): string {
	return path.join(stateDir, "config.json");
}

function clampInt(value: unknown, def: number, min: number, max: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return def;
	return Math.min(max, Math.max(min, Math.trunc(value)));
}

function asBool(value: unknown, def: boolean): boolean {
	return typeof value === "boolean" ? value : def;
}

function asStringArray(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter((v): v is string => typeof v === "string" && v.trim() !== "").map((v) => v.trim());
}

function asStringMap(value: unknown): Record<string, string> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	const out: Record<string, string> = {};
	for (const [key, name] of Object.entries(value as Record<string, unknown>)) {
		if (typeof name !== "string") continue;
		const trimmedKey = key.trim();
		const trimmedName = name.trim();
		if (trimmedKey !== "" && trimmedName !== "") out[trimmedKey] = trimmedName;
		if (Object.keys(out).length >= 256) break;
	}
	return out;
}

/**
 * Normalize a possibly hand-edited JSON object into a SyncConfig. Unknown fields
 * are dropped; out-of-range values are clamped rather than rejected so a single
 * bad edit cannot stop synchronization.
 */
export function normalizeConfig(raw: unknown): SyncConfig {
	const base = defaultConfig();
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
	const r = raw as Record<string, unknown>;
	const auth = r.auth === "tailscale" || r.auth === "token" || r.auth === "auto" ? r.auth : base.auth;
	const bind = typeof r.bind === "string" && r.bind.trim() !== "" ? r.bind.trim() : base.bind;
	return {
		version: 1,
		port: clampInt(r.port, base.port, 0, 65535),
		bind,
		discover: asBool(r.discover, base.discover),
		peers: asStringArray(r.peers).slice(0, 128),
		peerNames: asStringMap(r.peerNames),
		ignorePeers: asStringArray(r.ignorePeers).slice(0, 128),
		auth,
		autostart: asBool(r.autostart, base.autostart),
		debounceMs: clampInt(r.debounceMs, base.debounceMs, 0, 60_000),
		scanIntervalMs: clampInt(r.scanIntervalMs, base.scanIntervalMs, 250, 3_600_000),
		maxAncestors: clampInt(r.maxAncestors, base.maxAncestors, 4, 32),
		maxMergeBytes: clampInt(r.maxMergeBytes, base.maxMergeBytes, 64 * 1024, 256 * 1024 * 1024),
		includeSecrets: asBool(r.includeSecrets, base.includeSecrets),
		syncHistory: asBool(r.syncHistory, base.syncHistory),
		allowLoopback: asBool(r.allowLoopback, base.allowLoopback),
		exclude: asStringArray(r.exclude).slice(0, 512),
	};
}

function writeFileAtomicSync(target: string, data: string, mode: number): void {
	const tmp = `${target}.omp-sync-tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
	const fd = fs.openSync(tmp, "wx", mode);
	try {
		fs.writeFileSync(fd, data);
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
	fs.renameSync(tmp, target);
	try {
		fs.chmodSync(target, mode);
	} catch {
		// Windows has no POSIX modes.
	}
}

export interface LoadConfigResult {
	config: SyncConfig;
	error: string | null;
}

/** Read config.json, materializing defaults on first run. Never throws. */
export function loadConfig(stateDir: string): LoadConfigResult {
	const file = configPath(stateDir);
	try {
		fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
	} catch (err) {
		return { config: defaultConfig(), error: `state dir: ${err instanceof Error ? err.message : String(err)}` };
	}
	let text: string | null = null;
	try {
		const fd = fs.openSync(file, "wx", 0o600);
		try {
			const defaults = defaultConfig();
			fs.writeFileSync(fd, `${JSON.stringify(defaults, null, 2)}\n`);
			fs.fsyncSync(fd);
			text = JSON.stringify(defaults);
		} finally {
			fs.closeSync(fd);
		}
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
			return { config: defaultConfig(), error: `config: ${err instanceof Error ? err.message : String(err)}` };
		}
		try {
			text = fs.readFileSync(file, "utf8");
		} catch (readErr) {
			return { config: defaultConfig(), error: `config read: ${readErr instanceof Error ? readErr.message : String(readErr)}` };
		}
	}
	try {
		const parsed = JSON.parse(text) as unknown;
		return { config: normalizeConfig(parsed), error: null };
	} catch (err) {
		return { config: defaultConfig(), error: `config parse: ${err instanceof Error ? err.message : String(err)}` };
	}
}

export function ensureConfig(stateDir: string): SyncConfig {
	return loadConfig(stateDir).config;
}

/** Atomically persist config with mode 0600 (temp file + rename). */
export function saveConfig(stateDir: string, config: SyncConfig): void {
	fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
	writeFileAtomicSync(configPath(stateDir), `${JSON.stringify(config, null, 2)}\n`, 0o600);
}

export function tokenPath(stateDir: string): string {
	return path.join(stateDir, "token");
}

/** Read or create the shared pairing token. Returns null when unreadable. */
export function ensureToken(stateDir: string): string | null {
	const file = tokenPath(stateDir);
	try {
		fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
		const existing = fs.readFileSync(file, "utf8").trim();
		if (existing !== "") return existing;
	} catch {
		// Fall through to create.
	}
	const token = randomBytes(32).toString("base64url");
	try {
		const fd = fs.openSync(file, "wx", 0o600);
		try {
			fs.writeFileSync(fd, `${token}\n`);
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		return token;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "EEXIST") {
			try {
				const existing = fs.readFileSync(file, "utf8").trim();
				return existing === "" ? null : existing;
			} catch {
				return null;
			}
		}
		return null;
	}
}

export function readToken(stateDir: string): string | null {
	try {
		const token = fs.readFileSync(tokenPath(stateDir), "utf8").trim();
		return token === "" ? null : token;
	} catch {
		return null;
	}
}

export interface NodeIdentity {
	id: string;
	createdAt: string;
}

export function nodePath(stateDir: string): string {
	return path.join(stateDir, "node.json");
}

/** Read or create the stable node identity. Returns null when unreadable. */
export function ensureNodeId(stateDir: string): NodeIdentity | null {
	const file = nodePath(stateDir);
	try {
		const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<NodeIdentity>;
		if (typeof parsed.id === "string" && parsed.id !== "") {
			return { id: parsed.id, createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : new Date().toISOString() };
		}
	} catch {
		// Create below.
	}
	const identity: NodeIdentity = { id: randomUUID(), createdAt: new Date().toISOString() };
	try {
		fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
		const fd = fs.openSync(file, "wx", 0o600);
		try {
			fs.writeFileSync(fd, `${JSON.stringify(identity, null, 2)}\n`);
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		return identity;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "EEXIST") {
			try {
				const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<NodeIdentity>;
				if (typeof parsed.id === "string" && parsed.id !== "") {
					return { id: parsed.id, createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : new Date().toISOString() };
				}
			} catch {
				return null;
			}
		}
		return null;
	}
}
