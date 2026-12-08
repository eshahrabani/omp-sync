import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type RootId = "config" | "data" | "agent";

export interface RootSpec {
	id: RootId;
	dir: string;
}

export interface Layout {
	home: string;
	configRoot: string;
	dataRoot: string;
	stateDir: string;
	roots: RootSpec[];
}

const DATA_FILE_PREFIXES = [
	"agent/sessions/",
	"agent/blobs/",
	"agent/agent.db",
	"agent/history.db",
	"agent/models.db",
	"agent/skill-descriptions.db",
	"agent/stats.db",
	"agent/cache/",
	"agent/predict/",
	"agent/terminal-sessions/",
	"plugins/",
	"marketplaces.json",
];

function isDir(p: string): boolean {
	try {
		return fs.statSync(p).isDirectory();
	} catch {
		return false;
	}
}

function realOrResolved(p: string): string {
	try {
		return fs.realpathSync(p);
	} catch {
		return path.resolve(p);
	}
}

function isInside(child: string, parent: string): boolean {
	const c = realOrResolved(child);
	const p = realOrResolved(parent);
	const norm = process.platform === "win32" ? (s: string) => s.toLowerCase() : (s: string) => s;
	const cc = norm(c);
	const pp = norm(p);
	return cc === pp || cc.startsWith(pp.endsWith(path.sep) ? pp : pp + path.sep);
}

function sameDir(a: string, b: string): boolean {
	return realOrResolved(a) === realOrResolved(b);
}

/**
 * Resolve the on-disk layout of omp user state for this machine.
 * Creates the sync state directory (mode 0700) but never creates the roots.
 */
export function resolveLayout(env: NodeJS.ProcessEnv, home: string): Layout {
	const configRoot = path.resolve(env.PI_CONFIG_DIR || path.join(home, ".omp"));
	const xdgBase = path.resolve(env.XDG_DATA_HOME || path.join(home, ".local/share"));
	const xdgCandidate = path.join(xdgBase, "omp");
	const dataRoot = isDir(xdgCandidate) ? xdgCandidate : configRoot;
	const stateDir = path.join(configRoot, "sync");
	try {
		fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
	} catch {
		// Reported later by status; a missing state dir must not crash the extension.
	}

	const roots: RootSpec[] = [
		{ id: "config", dir: configRoot },
		{ id: "data", dir: dataRoot },
	];
	const agentDir = env.PI_CODING_AGENT_DIR;
	if (agentDir && agentDir.trim() !== "") {
		const resolved = path.resolve(agentDir);
		if (!isInside(resolved, configRoot) && !isInside(resolved, dataRoot)) {
			roots.push({ id: "agent", dir: resolved });
		}
	}
	return { home, configRoot, dataRoot, stateDir, roots };
}

export function rootDir(roots: RootSpec[], id: RootId): string | undefined {
	return roots.find((r) => r.id === id)?.dir;
}

/** A valid relative path is POSIX, non-empty, and cannot escape its root. */
export function safeRelPath(rel: string): string | null {
	if (typeof rel !== "string" || rel.length === 0 || rel.length > 4096) return null;
	if (rel.includes("\0") || rel.includes("\\")) return null;
	if (rel.startsWith("/")) return null;
	if (/^[A-Za-z]:/.test(rel)) return null;
	const parts = rel.split("/");
	for (const part of parts) {
		if (part === "" || part === "." || part === "..") return null;
	}
	return parts.join("/");
}

/**
 * Resolve `rel` inside `root` and verify containment after creating the parent
 * directory (so realpath reflects the final location). Returns null when the
 * root is absent, the path is unsafe, or the parent escapes the root.
 */
export function resolveInside(root: string, rel: string): string | null {
	const safe = safeRelPath(rel);
	if (!safe) return null;
	if (!isDir(root)) return null;
	const target = path.resolve(root, ...safe.split("/"));
	const parent = path.dirname(target);
	try {
		fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
	} catch {
		return null;
	}
	const realRoot = realOrResolved(root);
	const realParent = realOrResolved(parent);
	const norm = process.platform === "win32" ? (s: string) => s.toLowerCase() : (s: string) => s;
	const inside =
		norm(realParent) === norm(realRoot) ||
		norm(realParent).startsWith(norm(realRoot).endsWith(path.sep) ? norm(realRoot) : norm(realRoot) + path.sep);
	return inside ? target : null;
}

function matchesAny(rel: string, prefixes: string[]): boolean {
	return prefixes.some((p) => {
		if (p.endsWith("/")) return rel.startsWith(p) || rel === p.slice(0, -1);
		if (rel === p || rel.startsWith(`${p}/`)) return true;
		// SQLite sidecars: history.db, history.db-wal, history.db-shm.
		return p.endsWith(".db") && rel.startsWith(`${p}-`);
	});
}

/** Semantic role of a user-data path: machine-local state lives under data. */
export function roleForPath(rel: string): "config" | "data" {
	const safe = safeRelPath(rel);
	if (!safe) return "config";
	if (matchesAny(safe, DATA_FILE_PREFIXES)) return "data";
	const m = /^profiles\/[^/]+\/(.+)$/.exec(safe);
	if (m && matchesAny(m[1], DATA_FILE_PREFIXES)) return "data";
	return "config";
}

/**
 * Pick the label a path should be indexed under locally. Collapses the
 * config/data labels when both resolve to one shared directory, and refuses
 * paths whose only roots are missing.
 */
export function canonicalRoot(roots: RootSpec[], incoming: RootId, rel: string): RootId | null {
	const safe = safeRelPath(rel);
	if (!safe) return null;
	const role = roleForPath(safe);
	const incomingDir = rootDir(roots, incoming);
	const roleDir = rootDir(roots, role);
	const incomingExists = incomingDir !== undefined && isDir(incomingDir);
	const roleExists = roleDir !== undefined && isDir(roleDir);
	if (incoming === "agent" && incomingExists) return "agent";
	if (incomingExists && roleExists && sameDir(incomingDir, roleDir)) return role;
	// The path's semantic role wins on a machine whose roots are split.
	if (roleExists) return role;
	if (incomingExists) return incoming;
	return null;
}

export function controlSocketPath(stateDir: string, configRoot: string): string {
	const preferred = path.join(stateDir, "daemon.sock");
	if (Buffer.byteLength(preferred, "utf8") <= 90) return preferred;
	const digest = createHash("sha256").update(configRoot).digest("hex").slice(0, 16);
	return path.join(os.tmpdir(), `omp-sync-${digest}.sock`);
}
