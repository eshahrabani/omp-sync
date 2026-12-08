import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import type { Layout, RootId } from "../shared/paths";
import { safeRelPath } from "../shared/paths";
import type { SyncLogger } from "./scanner";
import { sha256Bytes } from "./hash";

export interface HistoryRow {
	prompt: string;
	created_at: number;
	cwd: string | null;
	session_id: string | null;
	use_count: number;
}

export interface TitleRow {
	session_id: string;
	title: string;
	updated_at: number;
}

export interface RecapRow {
	session_id: string;
	cwd: string;
	recap: string;
	created_at: number;
}

export interface HistoryExport {
	version: 1;
	history: HistoryRow[];
	titles: TitleRow[];
	recaps: RecapRow[];
}

export interface HistoryTarget {
	key: string;
	root: RootId;
	rel: string;
	file: string;
}

export interface HistoryDigest {
	key: string;
	digest: string;
}

export interface MergeOutcome {
	ok: boolean;
	digest?: string;
	error?: string;
}

const CORE_DDL = `
CREATE TABLE IF NOT EXISTS history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  prompt TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
  cwd TEXT,
  session_id TEXT,
  use_count INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_history_created_at ON history(created_at DESC);
CREATE TABLE IF NOT EXISTS session_titles (
  session_id TEXT PRIMARY KEY, title TEXT NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER))
);
CREATE TABLE IF NOT EXISTS session_recaps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL, cwd TEXT NOT NULL, recap TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER))
);
CREATE INDEX IF NOT EXISTS idx_session_recaps_session ON session_recaps(session_id, created_at);
`;

const FTS_DDL = `
CREATE VIRTUAL TABLE IF NOT EXISTS history_fts USING fts5(prompt, content='history', content_rowid='id');
CREATE TRIGGER IF NOT EXISTS history_ai AFTER INSERT ON history BEGIN
  INSERT INTO history_fts(rowid, prompt) VALUES (new.id, new.prompt);
END;
CREATE TRIGGER IF NOT EXISTS history_ad AFTER DELETE ON history BEGIN
  INSERT INTO history_fts(history_fts, rowid, prompt) VALUES ('delete', old.id, old.prompt);
END;
`;

const HISTORY_REL = /^(?:agent\/history\.db|profiles\/[^/]+\/agent\/history\.db)$/;
const MAX_EXPORT_BYTES = 64 * 1024 * 1024;

interface RawHistory {
	prompt: string;
	created_at: number | string;
	cwd: string | null;
	session_id: string | null;
	use_count: number | string;
}

function asNumber(value: unknown, fallback = 0): number {
	const num = typeof value === "number" ? value : Number(value);
	return Number.isFinite(num) ? Math.trunc(num) : fallback;
}

function asNullableString(value: unknown): string | null {
	return typeof value === "string" ? value : null;
}

function normalizeExport(raw: unknown): HistoryExport {
	if (typeof raw !== "object" || raw === null) throw new Error("history export is not an object");
	const obj = raw as Record<string, unknown>;
	if (obj.version !== 1) throw new Error(`unsupported history export version ${String(obj.version)}`);
	const historyRaw = Array.isArray(obj.history) ? obj.history : [];
	const titlesRaw = Array.isArray(obj.titles) ? obj.titles : [];
	const recapsRaw = Array.isArray(obj.recaps) ? obj.recaps : [];
	const history: HistoryRow[] = [];
	for (const row of historyRaw) {
		if (typeof row !== "object" || row === null) continue;
		const r = row as Record<string, unknown>;
		if (typeof r.prompt !== "string") continue;
		history.push({
			prompt: r.prompt,
			created_at: asNumber(r.created_at),
			cwd: asNullableString(r.cwd),
			session_id: asNullableString(r.session_id),
			use_count: Math.max(1, asNumber(r.use_count, 1)),
		});
	}
	const titles: TitleRow[] = [];
	for (const row of titlesRaw) {
		if (typeof row !== "object" || row === null) continue;
		const r = row as Record<string, unknown>;
		if (typeof r.session_id !== "string" || typeof r.title !== "string") continue;
		titles.push({ session_id: r.session_id, title: r.title, updated_at: asNumber(r.updated_at) });
	}
	const recaps: RecapRow[] = [];
	for (const row of recapsRaw) {
		if (typeof row !== "object" || row === null) continue;
		const r = row as Record<string, unknown>;
		if (typeof r.session_id !== "string" || typeof r.cwd !== "string" || typeof r.recap !== "string") continue;
		recaps.push({
			session_id: r.session_id,
			cwd: r.cwd,
			recap: r.recap,
			created_at: asNumber(r.created_at),
		});
	}
	return { version: 1, history, titles, recaps };
}

export function serializeExport(data: HistoryExport): Buffer {
	const ordered: HistoryExport = {
		version: 1,
		history: [...data.history].sort((a, b) => (a.prompt < b.prompt ? -1 : a.prompt > b.prompt ? 1 : 0)),
		titles: [...data.titles].sort((a, b) => (a.session_id < b.session_id ? -1 : a.session_id > b.session_id ? 1 : 0)),
		recaps: [...data.recaps].sort((a, b) => {
			if (a.session_id !== b.session_id) return a.session_id < b.session_id ? -1 : 1;
			if (a.created_at !== b.created_at) return a.created_at - b.created_at;
			return a.recap < b.recap ? -1 : a.recap > b.recap ? 1 : 0;
		}),
	};
	return Buffer.from(JSON.stringify(ordered));
}

export function parseExport(bytes: Uint8Array): HistoryExport {
	if (bytes.byteLength > MAX_EXPORT_BYTES) throw new Error("history export too large");
	return normalizeExport(JSON.parse(Buffer.from(bytes).toString("utf8")));
}

interface CachedDb {
	db: Database;
	lastVersion: number;
	/** Digest last announced to peers via onChanged. */
	lastDigest: string | null;
	/** Digest cached for cheap keys() reads; never suppresses an announcement. */
	cachedDigest: string | null;
	fts: boolean;
}

export interface HistorySyncOptions {
	layout: Layout;
	log?: SyncLogger;
	debounceMs?: number;
	busyTimeoutMs?: number;
	onChanged?: (key: string, digest: string) => void;
}

export class HistorySync {
	private readonly opts: HistorySyncOptions;
	private readonly log: SyncLogger;
	private readonly connections = new Map<string, CachedDb>();
	private readonly dirtyAt = new Map<string, number>();
	private timer: NodeJS.Timeout | null = null;
	private fallbackAt = 0;
	private readonly debounceMs: number;
	private readonly busyTimeoutMs: number;

	constructor(opts: HistorySyncOptions) {
		this.opts = opts;
		this.log = opts.log ?? (() => {});
		this.debounceMs = opts.debounceMs ?? 1000;
		this.busyTimeoutMs = opts.busyTimeoutMs ?? 5000;
	}

	/** Existing history databases under every configured root. */
	discover(): HistoryTarget[] {
		const out: HistoryTarget[] = [];
		const seen = new Set<string>();
		for (const spec of this.opts.layout.roots) {
			if (!isDir(spec.dir)) continue;
			const candidates = [path.join(spec.dir, "agent", "history.db")];
			const profiles = path.join(spec.dir, "profiles");
			let entries: fs.Dirent[] = [];
			try {
				entries = fs.readdirSync(profiles, { withFileTypes: true });
			} catch {
				entries = [];
			}
			for (const entry of entries) {
				if (!entry.isDirectory()) continue;
				candidates.push(path.join(profiles, entry.name, "agent", "history.db"));
			}
			for (const file of candidates) {
				if (!fs.existsSync(file)) continue;
				const real = realpath(file);
				if (seen.has(real)) continue;
				seen.add(real);
				const rel = path.relative(spec.dir, file).split(path.sep).join("/");
				const key = `${spec.id}:${rel}`;
				out.push({ key, root: spec.id, rel, file });
			}
		}
		return out.sort((a, b) => a.key.localeCompare(b.key));
	}

	targetForKey(key: string, create = false): HistoryTarget | null {
		const colon = key.indexOf(":");
		if (colon <= 0) return null;
		const root = key.slice(0, colon) as RootId;
		const rel = key.slice(colon + 1);
		if (safeRelPath(rel) === null || !HISTORY_REL.test(rel)) return null;
		const spec = this.opts.layout.roots.find((candidate) => candidate.id === root);
		if (!spec) return null;
		const file = path.join(spec.dir, ...rel.split("/"));
		if (create) {
			try {
				fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
			} catch {
				return null;
			}
		} else if (!fs.existsSync(file)) {
			return null;
		}
		return { key, root, rel, file };
	}

	private open(target: HistoryTarget): CachedDb | null {
		const cached = this.connections.get(target.key);
		if (cached) return cached;
		try {
			const db = new Database(target.file);
			db.exec(`PRAGMA busy_timeout=${this.busyTimeoutMs}; PRAGMA journal_mode=WAL;`);
			const row = db.query("PRAGMA user_version").get() as { user_version?: number } | null;
			if ((row?.user_version ?? 0) > 1) {
				this.log("warn", "history_schema_newer", { key: target.key, version: row?.user_version });
				db.close();
				return null;
			}
			const tables = new Set(
				(db.query("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((row) => row.name),
			);
			// A brand-new database gets the full schema. An older existing one is
			// left with its existing tables; merges skip what it lacks.
			if (!tables.has("history") && !tables.has("session_titles")) db.exec(CORE_DDL);
			let fts = true;
			try {
				db.exec(FTS_DDL);
			} catch (err) {
				fts = false;
				this.log("warn", "history_fts_unavailable", { key: target.key, error: String(err) });
			}
			if ((row?.user_version ?? 0) === 0) db.exec("PRAGMA user_version=1");
			const version = this.dataVersion(db);
			const entry: CachedDb = { db, lastVersion: version, lastDigest: null, cachedDigest: null, fts };
			this.connections.set(target.key, entry);
			// A database first seen after it was populated must still be announced.
			this.dirtyAt.set(target.key, Date.now());
			return entry;
		} catch (err) {
			this.log("warn", "history_open_failed", { key: target.key, error: String(err) });
			return null;
		}
	}

	private dataVersion(db: Database): number {
		try {
			const row = db.query("PRAGMA data_version").get() as { data_version?: number } | null;
			return row?.data_version ?? -1;
		} catch {
			return -1;
		}
	}

	exportForKey(key: string): { bytes: Buffer; digest: string; rows: number } | null {
		const target = this.targetForKey(key, false);
		if (!target) return null;
		const cached = this.open(target);
		if (!cached) return null;
		try {
			const bytes = serializeExport(this.readAll(cached.db));
			if (bytes.byteLength > MAX_EXPORT_BYTES) {
				this.log("warn", "history_export_too_large", { key });
				return null;
			}
			const digest = sha256Bytes(bytes);
			cached.cachedDigest = digest;
			return { bytes, digest, rows: (JSON.parse(bytes.toString()) as HistoryExport).history.length };
		} catch (err) {
			this.log("warn", "history_export_failed", { key, error: String(err) });
			return null;
		}
	}

	private tableNames(db: Database): Set<string> {
		return new Set(
			(db.query("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((row) => row.name),
		);
	}

	private readAll(db: Database): HistoryExport {
		const tables = this.tableNames(db);
		const historyRows = tables.has("history")
			? (db.query("SELECT prompt, created_at, cwd, session_id, use_count FROM history").all() as RawHistory[])
			: [];
		const titleRows = tables.has("session_titles")
			? (db.query("SELECT session_id, title, updated_at FROM session_titles").all() as {
					session_id: string;
					title: string;
					updated_at: number;
				}[])
			: [];
		const recapRows = tables.has("session_recaps")
			? (db.query("SELECT session_id, cwd, recap, created_at FROM session_recaps").all() as {
					session_id: string;
					cwd: string;
					recap: string;
					created_at: number;
				}[])
			: [];
		return {
			version: 1,
			history: historyRows.map((row) => ({
				prompt: row.prompt,
				created_at: asNumber(row.created_at),
				cwd: row.cwd,
				session_id: row.session_id,
				use_count: Math.max(1, asNumber(row.use_count, 1)),
			})),
			titles: titleRows.map((row) => ({
				session_id: row.session_id,
				title: row.title,
				updated_at: asNumber(row.updated_at),
			})),
			recaps: recapRows.map((row) => ({
				session_id: row.session_id,
				cwd: row.cwd,
				recap: row.recap,
				created_at: asNumber(row.created_at),
			})),
		};
	}

	rowCount(key: string): number {
		const target = this.targetForKey(key, false);
		if (!target) return 0;
		const cached = this.open(target);
		if (!cached) return 0;
		try {
			if (!this.tableNames(cached.db).has("history")) return 0;
			const row = cached.db.query("SELECT COUNT(*) AS n FROM history").get() as { n: number };
			return row.n;
		} catch {
			return 0;
		}
	}

	keys(): HistoryDigest[] {
		const out: HistoryDigest[] = [];
		for (const target of this.discover()) {
			const cached = this.open(target);
			const cachedDigest = cached?.cachedDigest;
			if (cachedDigest) {
				out.push({ key: target.key, digest: cachedDigest });
				continue;
			}
			const exported = this.exportForKey(target.key);
			if (!exported) continue;
			out.push({ key: target.key, digest: exported.digest });
		}
		return out;
	}

	importUnit(target: HistoryTarget, data: HistoryExport): { changed: number } {
		const cached = this.open(target);
		if (!cached) throw new Error(`cannot open ${target.key}`);
		const db = cached.db;
		const tables = this.tableNames(db);
		const run = db.transaction(() => {
			let changed = 0;
			if (tables.has("history")) {
				const stmt = db.query(
					`INSERT INTO history (prompt, created_at, cwd, session_id, use_count) VALUES (?,?,?,?,?)
					 ON CONFLICT(prompt) DO UPDATE SET
					   created_at = MIN(history.created_at, excluded.created_at),
					   use_count = MAX(history.use_count, excluded.use_count),
					   cwd = CASE
					     WHEN history.cwd IS NULL THEN excluded.cwd
					     WHEN excluded.cwd IS NULL THEN history.cwd
					     WHEN excluded.cwd < history.cwd THEN excluded.cwd
					     ELSE history.cwd END,
					   session_id = CASE
					     WHEN history.session_id IS NULL THEN excluded.session_id
					     WHEN excluded.session_id IS NULL THEN history.session_id
					     WHEN excluded.session_id < history.session_id THEN excluded.session_id
					     ELSE history.session_id END`,
				);
				for (const row of data.history) {
					stmt.run(row.prompt, row.created_at, row.cwd, row.session_id, row.use_count);
					changed += 1;
				}
			}
			if (tables.has("session_titles")) {
				const stmt = db.query(
					`INSERT INTO session_titles (session_id, title, updated_at) VALUES (?,?,?)
					 ON CONFLICT(session_id) DO UPDATE SET
					   title = CASE
					     WHEN excluded.updated_at > session_titles.updated_at THEN excluded.title
					     WHEN excluded.updated_at < session_titles.updated_at THEN session_titles.title
					     WHEN excluded.title > session_titles.title THEN excluded.title
					     ELSE session_titles.title END,
					   updated_at = MAX(session_titles.updated_at, excluded.updated_at)`,
				);
				for (const row of data.titles) {
					stmt.run(row.session_id, row.title, row.updated_at);
					changed += 1;
				}
			}
			if (tables.has("session_recaps")) {
				const stmt = db.query(
					`INSERT INTO session_recaps (session_id, cwd, recap, created_at)
					 SELECT ?,?,?,? WHERE NOT EXISTS (
					   SELECT 1 FROM session_recaps WHERE session_id=? AND created_at=? AND recap=?
					 )`,
				);
				for (const row of data.recaps) {
					stmt.run(row.session_id, row.cwd, row.recap, row.created_at, row.session_id, row.created_at, row.recap);
					changed += 1;
				}
			}
			if (cached.fts) {
				try {
					db.exec("INSERT INTO history_fts(history_fts) VALUES('rebuild')");
				} catch (err) {
					this.log("warn", "history_fts_rebuild_failed", { key: target.key, error: String(err) });
				}
			}
			return changed;
		});
		const changed = run();
		cached.lastVersion = this.dataVersion(db);
		const exported = this.exportForKey(target.key);
		cached.lastDigest = exported?.digest ?? null;
		cached.cachedDigest = exported?.digest ?? null;
		return { changed };
	}

	/** Merge a peer export into the local database, creating it if absent. */
	mergeExport(key: string, bytes: Uint8Array): MergeOutcome {
		const target = this.targetForKey(key, true);
		if (!target) return { ok: false, error: "invalid history key" };
		let data: HistoryExport;
		try {
			data = parseExport(bytes);
		} catch (err) {
			return { ok: false, error: `invalid export: ${String(err)}` };
		}
		try {
			this.importUnit(target, data);
		} catch (err) {
			this.log("warn", "history_merge_failed", { key, error: String(err) });
			return { ok: false, error: String(err) };
		}
		const exported = this.exportForKey(key);
		return exported ? { ok: true, digest: exported.digest } : { ok: false, error: "export after merge failed" };
	}

	/** One poll: emit a callback when a database's canonical digest changes. */
	pollOnce(now = Date.now()): HistoryDigest[] {
		const changed: HistoryDigest[] = [];
		const fallback = now - this.fallbackAt >= 5000;
		if (fallback) this.fallbackAt = now;
		for (const target of this.discover()) {
			const cached = this.open(target);
			if (!cached) continue;
			const version = this.dataVersion(cached.db);
			if (version === -1) {
				if (!fallback) continue;
				this.dirtyAt.set(target.key, now - this.debounceMs);
			} else if (version !== cached.lastVersion) {
				cached.lastVersion = version;
				if (!this.dirtyAt.has(target.key)) this.dirtyAt.set(target.key, now);
			}
			if (!this.dirtyAt.has(target.key)) continue;
			const since = this.dirtyAt.get(target.key) ?? now;
			if (now - since < this.debounceMs) continue;
			const exported = this.exportForKey(target.key);
			if (!exported) continue;
			this.dirtyAt.delete(target.key);
			if (cached.lastDigest === exported.digest) continue;
			cached.lastDigest = exported.digest;
			changed.push({ key: target.key, digest: exported.digest });
			this.opts.onChanged?.(target.key, exported.digest);
		}
		return changed;
	}

	start(intervalMs = 2000): void {
		if (this.timer) return;
		this.timer = setInterval(() => {
			try {
				this.pollOnce();
			} catch (err) {
				this.log("warn", "history_poll_failed", { error: String(err) });
			}
		}, intervalMs);
		this.timer.unref?.();
	}

	stop(): void {
		clearInterval(this.timer);
		this.timer = null;
		for (const cached of this.connections.values()) {
			try {
				cached.db.close();
			} catch {
				// already closed
			}
		}
		this.connections.clear();
	}
}

function isDir(p: string): boolean {
	try {
		return fs.statSync(p).isDirectory();
	} catch {
		return false;
	}
}

function realpath(p: string): string {
	try {
		return fs.realpathSync(p);
	} catch {
		return path.resolve(p);
	}
}
