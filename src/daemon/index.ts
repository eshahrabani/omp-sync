import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import type { FileEntry, RootId } from "../shared/protocol";

export interface FileRecord extends FileEntry {
	ino: string | null;
	headHash: string | null;
	tailHash: string | null;
	conflict: boolean;
	updatedAt: number;
}

export interface ConflictRecord {
	id: number;
	root: RootId;
	path: string;
	localHash: string;
	remoteHash: string;
	pendingHashes: string[];
	remoteNode: string | null;
	copyPath: string | null;
	backupPath: string | null;
	createdAt: number;
	resolved: boolean;
}

export interface PeerRecord {
	nodeId: string;
	name: string | null;
	address: string | null;
	lastSeen: number | null;
	lastError: string | null;
}

export interface LocalEdit {
	root: RootId;
	path: string;
	hash: string;
	size: number;
	mtimeMs: number;
	ino: string | null;
	mode: number | null;
	ancestors: string[];
	hlc: string;
	headHash?: string | null;
	tailHash?: string | null;
}

export class StateDbNewerError extends Error {
	constructor(readonly userVersion: number) {
		super(`state.db schema ${userVersion} is newer than supported version 1`);
		this.name = "StateDbNewerError";
	}
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS files (
  root TEXT NOT NULL,
  path TEXT NOT NULL,
  hash TEXT NOT NULL,
  size INTEGER NOT NULL,
  mtime_ms INTEGER NOT NULL,
  ino TEXT,
  mode INTEGER,
  deleted INTEGER NOT NULL DEFAULT 0,
  ancestors TEXT NOT NULL DEFAULT '[]',
  hlc TEXT NOT NULL,
  head_hash TEXT,
  tail_hash TEXT,
  conflict INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (root, path)
);
CREATE TABLE IF NOT EXISTS conflicts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  root TEXT NOT NULL,
  path TEXT NOT NULL,
  local_hash TEXT NOT NULL,
  remote_hash TEXT NOT NULL,
  pending_hashes TEXT NOT NULL DEFAULT '[]',
  remote_node TEXT,
  copy_path TEXT,
  backup_path TEXT,
  created_at INTEGER NOT NULL,
  resolved INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS conflicts_open ON conflicts(resolved, created_at);
CREATE TABLE IF NOT EXISTS objects (hash TEXT PRIMARY KEY, size INTEGER NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS peers (node_id TEXT PRIMARY KEY, name TEXT, address TEXT, last_seen INTEGER, last_error TEXT);
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

interface RawFileRow {
	root: string;
	path: string;
	hash: string;
	size: number;
	mtime_ms: number;
	ino: string | null;
	mode: number | null;
	deleted: number;
	ancestors: string;
	hlc: string;
	head_hash: string | null;
	tail_hash: string | null;
	conflict: number;
	updated_at: number;
}

interface RawConflictRow {
	id: number;
	root: string;
	path: string;
	local_hash: string;
	remote_hash: string;
	pending_hashes: string;
	remote_node: string | null;
	copy_path: string | null;
	backup_path: string | null;
	created_at: number;
	resolved: number;
}

interface RawPeerRow {
	node_id: string;
	name: string | null;
	address: string | null;
	last_seen: number | null;
	last_error: string | null;
}

export function formatHlc(ms: number, counter: number, nodeId: string): string {
	return `${String(ms).padStart(14, "0")}-${String(counter).padStart(4, "0")}-${nodeId}`;
}

function parseAncestors(raw: string): string[] {
	try {
		const parsed = JSON.parse(raw) as unknown;
		return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
	} catch {
		return [];
	}
}

function rowToRecord(row: RawFileRow): FileRecord {
	return {
		root: row.root as RootId,
		path: row.path,
		hash: row.hash,
		size: row.size,
		mtimeMs: row.mtime_ms,
		mode: row.mode ?? 0o644,
		deleted: row.deleted === 1,
		ancestors: parseAncestors(row.ancestors),
		hlc: row.hlc,
		ino: row.ino,
		headHash: row.head_hash,
		tailHash: row.tail_hash,
		conflict: row.conflict === 1,
		updatedAt: row.updated_at,
	};
}

function rowToConflict(row: RawConflictRow): ConflictRecord {
	return {
		id: row.id,
		root: row.root as RootId,
		path: row.path,
		localHash: row.local_hash,
		remoteHash: row.remote_hash,
		pendingHashes: parseAncestors(row.pending_hashes),
		remoteNode: row.remote_node,
		copyPath: row.copy_path,
		backupPath: row.backup_path,
		createdAt: row.created_at,
		resolved: row.resolved === 1,
	};
}

/** Build a bounded ancestor chain for a local edit. */
export function computeAncestors(prev: { hash: string; ancestors: string[] } | null, newHash: string, max: number): string[] {
	if (!prev) return [];
	const out: string[] = [];
	for (const hash of [prev.hash, ...prev.ancestors]) {
		if (hash === newHash || out.includes(hash)) continue;
		out.push(hash);
		if (out.length >= max) break;
	}
	return out;
}

export class StateDb {
	private readonly db: Database;
	private lastMs = 0;
	private counter = 0;
	readonly filePath: string;
	private readonly maxAncestors: number;
	readonly nodeId: string;

	constructor(filePath: string, options: { nodeId?: string; maxAncestors?: number } = {}) {
		this.filePath = filePath;
		this.maxAncestors = options.maxAncestors ?? 8;
		this.nodeId = options.nodeId ?? "node";
		try {
			fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
		} catch {
			// open below reports the failure
		}
		this.db = this.open(filePath);
	}

	private open(filePath: string): Database {
		let lastError: unknown = null;
		for (let attempt = 0; attempt < 2; attempt++) {
			let db: Database | null = null;
			try {
				db = new Database(filePath);
				db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;");
				const row = db.query("PRAGMA user_version").get() as { user_version?: number } | null;
				const version = row?.user_version ?? 0;
				if (version > 1) {
					db.close();
					throw new StateDbNewerError(version);
				}
				db.exec(SCHEMA);
				if (version !== 1) db.exec("PRAGMA user_version=1");
				return db;
			} catch (err) {
				lastError = err;
				if (err instanceof StateDbNewerError) throw err;
				try {
					db?.close();
				} catch {
					// already closed
				}
				const message = err instanceof Error ? err.message : String(err);
				const corrupt = /not a database|malformed|corrupt|disk image/i.test(message);
				if (attempt === 0 && corrupt) {
					this.quarantine(filePath);
					continue;
				}
				throw err;
			}
		}
		throw lastError instanceof Error ? lastError : new Error(String(lastError));
	}

	private quarantine(filePath: string): void {
		const stamp = `${filePath}.corrupt-${Date.now()}`;
		try {
			fs.renameSync(filePath, stamp);
		} catch {
			// If the file cannot be moved, opening below will fail loudly.
		}
		for (const suffix of ["-wal", "-shm"]) {
			try {
				if (fs.existsSync(filePath + suffix)) fs.renameSync(filePath + suffix, stamp + suffix);
			} catch {
				// best effort
			}
		}
	}

	nextHlc(now = Date.now()): string {
		if (now > this.lastMs) {
			this.lastMs = now;
			this.counter = 0;
		} else {
			this.counter += 1;
		}
		return formatHlc(this.lastMs, this.counter, this.nodeId);
	}

	private boundedAncestors(ancestors: string[]): string[] {
		const out: string[] = [];
		for (const hash of ancestors) {
			if (typeof hash !== "string" || hash === "" || out.includes(hash)) continue;
			out.push(hash);
			if (out.length >= this.maxAncestors) break;
		}
		return out;
	}

	get(root: RootId, relPath: string): FileRecord | null {
		const row = this.db.query("SELECT * FROM files WHERE root=? AND path=?").get(root, relPath) as RawFileRow | null;
		return row ? rowToRecord(row) : null;
	}

	all(root: RootId): FileRecord[] {
		const rows = this.db.query("SELECT * FROM files WHERE root=? ORDER BY path").all(root) as RawFileRow[];
		return rows.map(rowToRecord);
	}

	listManifest(root: RootId, after: string | null = null, limit = 1000): FileRecord[] {
		const rows =
			after === null
				? (this.db.query("SELECT * FROM files WHERE root=? ORDER BY path LIMIT ?").all(root, limit) as RawFileRow[])
				: (this.db.query("SELECT * FROM files WHERE root=? AND path>? ORDER BY path LIMIT ?").all(root, after, limit) as RawFileRow[]);
		return rows.map(rowToRecord);
	}

	private upsertFile(edit: LocalEdit, deleted: boolean): FileRecord {
		const ancestors = JSON.stringify(this.boundedAncestors(edit.ancestors));
		const now = Date.now();
		this.db
			.query(
				`INSERT INTO files (root,path,hash,size,mtime_ms,ino,mode,deleted,ancestors,hlc,head_hash,tail_hash,conflict,updated_at)
				 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,0,?)
				 ON CONFLICT(root,path) DO UPDATE SET
				   hash=excluded.hash, size=excluded.size, mtime_ms=excluded.mtime_ms, ino=COALESCE(excluded.ino, files.ino),
				   mode=excluded.mode, deleted=excluded.deleted, ancestors=excluded.ancestors, hlc=excluded.hlc,
				   head_hash=excluded.head_hash, tail_hash=excluded.tail_hash, updated_at=excluded.updated_at`,
			)
			.run(
				edit.root,
				edit.path,
				edit.hash,
				edit.size,
				Math.trunc(edit.mtimeMs),
				edit.ino,
				edit.mode,
				deleted ? 1 : 0,
				ancestors,
				edit.hlc,
				edit.headHash ?? null,
				edit.tailHash ?? null,
				now,
			);
		const record = this.get(edit.root, edit.path);
		if (!record) throw new Error(`failed to persist ${edit.root}:${edit.path}`);
		return record;
	}

	recordLocal(edit: LocalEdit): FileRecord {
		return this.upsertFile(edit, false);
	}

	recordDelete(root: RootId, relPath: string, hlc: string): FileRecord | null {
		const existing = this.get(root, relPath);
		if (!existing) return null;
		this.db.query("UPDATE files SET deleted=1, hlc=?, updated_at=? WHERE root=? AND path=?").run(hlc, Date.now(), root, relPath);
		return this.get(root, relPath);
	}

	touchStat(
		root: RootId,
		relPath: string,
		stat: { size: number; mtimeMs: number; ino: string | null; mode: number | null; hlc: string },
	): FileRecord | null {
		this.db
			.query("UPDATE files SET size=?, mtime_ms=?, ino=?, mode=?, hlc=?, updated_at=? WHERE root=? AND path=?")
			.run(Math.trunc(stat.size), Math.trunc(stat.mtimeMs), stat.ino, stat.mode, stat.hlc, Date.now(), root, relPath);
		return this.get(root, relPath);
	}

	applyRemote(entry: FileEntry): FileRecord {
		return this.upsertFile(
			{
				root: entry.root,
				path: entry.path,
				hash: entry.hash,
				size: entry.size,
				mtimeMs: entry.mtimeMs,
				ino: null,
				mode: entry.mode,
				ancestors: entry.ancestors,
				hlc: entry.hlc,
			},
			entry.deleted,
		);
	}

	markConflict(root: RootId, relPath: string, flag: boolean): void {
		this.db.query("UPDATE files SET conflict=? WHERE root=? AND path=?").run(flag ? 1 : 0, root, relPath);
	}

	insertConflict(input: {
		root: RootId;
		path: string;
		localHash: string;
		remoteHash: string;
		remoteNode: string | null;
		copyPath: string | null;
		backupPath: string | null;
		pendingHashes?: string[];
	}): number {
		const result = this.db
			.query(
				`INSERT INTO conflicts (root,path,local_hash,remote_hash,pending_hashes,remote_node,copy_path,backup_path,created_at,resolved)
				 VALUES (?,?,?,?,?,?,?,?,?,0)`,
			)
			.run(
				input.root,
				input.path,
				input.localHash,
				input.remoteHash,
				JSON.stringify(input.pendingHashes ?? []),
				input.remoteNode,
				input.copyPath,
				input.backupPath,
				Date.now(),
			);
		this.markConflict(input.root, input.path, true);
		return Number(result.lastInsertRowid);
	}

	openConflicts(): ConflictRecord[] {
		const rows = this.db.query("SELECT * FROM conflicts WHERE resolved=0 ORDER BY created_at").all() as RawConflictRow[];
		return rows.map(rowToConflict);
	}

	conflictsFor(root: RootId, relPath: string): ConflictRecord[] {
		const rows = this.db
			.query("SELECT * FROM conflicts WHERE resolved=0 AND root=? AND path=? ORDER BY created_at")
			.all(root, relPath) as RawConflictRow[];
		return rows.map(rowToConflict);
	}

	getConflict(id: number): ConflictRecord | null {
		const row = this.db.query("SELECT * FROM conflicts WHERE id=?").get(id) as RawConflictRow | null;
		return row ? rowToConflict(row) : null;
	}

	setPendingHashes(id: number, hashes: string[]): void {
		this.db.query("UPDATE conflicts SET pending_hashes=? WHERE id=?").run(JSON.stringify(this.boundedAncestors(hashes)), id);
	}

	resolveConflict(id: number, opts: { canonicalHash?: string } = {}): ConflictRecord | null {
		const conflict = this.getConflict(id);
		if (!conflict) return null;
		this.db.query("UPDATE conflicts SET resolved=1 WHERE id=?").run(id);
		this.markConflict(conflict.root, conflict.path, false);
		if (opts.canonicalHash) {
			this.db
				.query("UPDATE files SET hash=?, deleted=0, updated_at=? WHERE root=? AND path=?")
				.run(opts.canonicalHash, Date.now(), conflict.root, conflict.path);
		}
		return this.getConflict(id);
	}

	stats(): { files: number; bytes: number; conflicts: number } {
		const files = this.db.query("SELECT COUNT(*) AS n, COALESCE(SUM(size),0) AS b FROM files WHERE deleted=0").get() as {
			n: number;
			b: number;
		};
		const conflicts = this.db.query("SELECT COUNT(*) AS n FROM conflicts WHERE resolved=0").get() as { n: number };
		return { files: files.n, bytes: files.b, conflicts: conflicts.n };
	}

	upsertPeer(peer: PeerRecord): void {
		this.db
			.query(
				`INSERT INTO peers (node_id,name,address,last_seen,last_error) VALUES (?,?,?,?,?)
				 ON CONFLICT(node_id) DO UPDATE SET name=excluded.name, address=excluded.address,
				   last_seen=excluded.last_seen, last_error=excluded.last_error`,
			)
			.run(peer.nodeId, peer.name, peer.address, peer.lastSeen, peer.lastError);
	}

	allPeers(): PeerRecord[] {
		const rows = this.db.query("SELECT * FROM peers ORDER BY node_id").all() as RawPeerRow[];
		return rows.map((r) => ({
			nodeId: r.node_id,
			name: r.name,
			address: r.address,
			lastSeen: r.last_seen,
			lastError: r.last_error,
		}));
	}

	recordObject(hash: string, size: number): void {
		this.db.query("INSERT OR IGNORE INTO objects (hash,size,created_at) VALUES (?,?,?)").run(hash, size, Date.now());
	}

	objectRows(): { hash: string; size: number; createdAt: number }[] {
		const rows = this.db.query("SELECT hash,size,created_at FROM objects").all() as {
			hash: string;
			size: number;
			created_at: number;
		}[];
		return rows.map((r) => ({ hash: r.hash, size: r.size, createdAt: r.created_at }));
	}

	referenceHashes(): string[] {
		const rows = this.db.query("SELECT hash, ancestors, local_hash FROM files JOIN conflicts ON conflicts.resolved=0 AND files.root=conflicts.root AND files.path=conflicts.path").all() as {
			hash: string;
			ancestors: string;
			local_hash: string;
		}[];
		const out: string[] = [];
		const seen = new Set<string>();
		const add = (h: string) => {
			if (h && !seen.has(h)) {
				seen.add(h);
				out.push(h);
			}
		};
		for (const row of rows) {
			add(row.hash);
			add(row.local_hash);
			for (const a of parseAncestors(row.ancestors)) add(a);
		}
		const allRows = this.db.query("SELECT hash, ancestors FROM files").all() as { hash: string; ancestors: string }[];
		for (const row of allRows) {
			add(row.hash);
			for (const a of parseAncestors(row.ancestors)) add(a);
		}
		const conflictRows = this.db.query("SELECT pending_hashes FROM conflicts WHERE resolved=0").all() as { pending_hashes: string }[];
		for (const row of conflictRows) for (const h of parseAncestors(row.pending_hashes)) add(h);
		return out;
	}

	deleteObjectRow(hash: string): void {
		this.db.query("DELETE FROM objects WHERE hash=?").run(hash);
	}

	close(): void {
		try {
			this.db.close();
		} catch {
			// idempotent close
		}
	}
}
