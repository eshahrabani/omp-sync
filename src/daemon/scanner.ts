import fs from "node:fs";
import path from "node:path";
import type { SyncConfig } from "../shared/config";
import { canonicalRoot, type Layout, type RootId, rootDir, type RootSpec } from "../shared/paths";
import type { FileEntry } from "../shared/protocol";
import { HashCache, type HashResult } from "./hash";
import { computeAncestors, type FileRecord, type StateDb } from "./index";

export interface LocalChange {
	kind: "local";
	entry: FileEntry;
	appendOnly: boolean;
	baseSize: number | null;
	metadataOnly?: boolean;
}

export type LogLevel = "debug" | "info" | "warn" | "error";
export type SyncLogger = (level: LogLevel, event: string, fields?: Record<string, unknown>) => void;

export interface ScannerOptions {
	layout: Layout;
	config: SyncConfig;
	db: StateDb;
	exclude: (rel: string) => boolean;
	onLocal: (change: LocalChange) => void;
	log?: SyncLogger;
	hashCache?: HashCache;
	/** Tests disable the 1s quiescence window for freshly written JSONL. */
	deferYoungJsonl?: boolean;
}

interface RootGroup {
	dir: string;
	realDir: string;
	labels: RootId[];
}

const BLOB_RE = /(?:^|\/)agent\/blobs\/([^/]+)$/;

function toEntry(record: FileRecord): FileEntry {
	return {
		root: record.root,
		path: record.path,
		hash: record.hash,
		size: record.size,
		mtimeMs: record.mtimeMs,
		mode: record.mode,
		deleted: record.deleted,
		ancestors: record.ancestors,
		hlc: record.hlc,
	};
}

function statIno(stat: fs.Stats): string {
	return String(stat.ino);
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

export class Scanner {
	private readonly layout: Layout;
	private readonly config: SyncConfig;
	private readonly db: StateDb;
	private readonly exclude: (rel: string) => boolean;
	private readonly onLocal: (change: LocalChange) => void;
	private readonly log: SyncLogger;
	private readonly hashCache: HashCache;
	private readonly deferYoungJsonl: boolean;
	private readonly roots: RootSpec[];
	private watchers: fs.FSWatcher[] = [];
	private debounceTimers = new Map<string, NodeJS.Timeout>();
	private rescanTimer: NodeJS.Timeout | null = null;
	private closed = false;
	private watching = false;
	private watchersDisabled = false;
	private fallbackDone = new Set<string>();

	constructor(opts: ScannerOptions) {
		this.layout = opts.layout;
		this.config = opts.config;
		this.db = opts.db;
		this.exclude = opts.exclude;
		this.onLocal = opts.onLocal;
		this.log = opts.log ?? (() => {});
		this.hashCache = opts.hashCache ?? new HashCache();
		this.deferYoungJsonl = opts.deferYoungJsonl ?? true;
		this.roots = opts.layout.roots;
	}

	private groups(): RootGroup[] {
		const byReal = new Map<string, RootGroup>();
		for (const spec of this.roots) {
			if (!isDir(spec.dir)) continue;
			const real = realpath(spec.dir);
			const existing = byReal.get(real);
			if (existing) {
				if (!existing.labels.includes(spec.id)) existing.labels.push(spec.id);
				continue;
			}
			byReal.set(real, { dir: spec.dir, realDir: real, labels: [spec.id] });
		}
		return [...byReal.values()];
	}

	private blobStem(rel: string): string | null {
		const match = BLOB_RE.exec(rel);
		if (!match) return null;
		const stem = match[1].split(".")[0];
		return /^[0-9a-f]{64}$/.test(stem) ? stem : null;
	}

	/** Full reconciliation scan. Returns the number of files examined. */
	async scanAll(opts: { reconcileDeletes?: boolean } = {}): Promise<{ files: number; changes: number }> {
		if (this.closed) return { files: 0, changes: 0 };
		let examined = 0;
		let changes = 0;
		for (const group of this.groups()) {
			const seen = new Set<string>();
			let incomplete = false;
			let sinceYield = 0;
			const walk = async (absDir: string, relDir: string): Promise<void> => {
				let dir: fs.Dir;
				try {
					dir = await fs.promises.opendir(absDir);
				} catch (err) {
					incomplete = true;
					this.log("warn", "scan_dir_failed", { dir: absDir, error: String(err) });
					return;
				}
				try {
					for await (const dirent of dir) {
						const rel = relDir === "" ? dirent.name : `${relDir}/${dirent.name}`;
						if (rel.includes(".omp-sync-tmp-")) continue;
						const abs = path.join(absDir, dirent.name);
						let stat: fs.Stats;
						try {
							stat = await fs.promises.lstat(abs);
						} catch {
							incomplete = true;
							continue;
						}
						if (stat.isSymbolicLink()) {
							this.log("debug", "scan_skip_symlink", { path: rel });
							continue;
						}
						if (stat.isDirectory()) {
							if (this.exclude(`${rel}/`)) continue;
							await walk(abs, rel);
							continue;
						}
						if (!stat.isFile()) continue;
						if (this.exclude(rel)) continue;
						examined += 1;
						const label = canonicalRoot(this.roots, group.labels[0], rel);
						if (!label) continue;
						const labelDir = rootDir(this.roots, label);
						if (!labelDir || realpath(labelDir) !== group.realDir) {
							// The file physically lives in a root this label does not map to.
							continue;
						}
						seen.add(`${label}\u0000${rel}`);
						changes += (await this.processFile(label, rel, abs, stat)) ? 1 : 0;
						sinceYield += 1;
						if (sinceYield >= 32) {
							sinceYield = 0;
							const yielded = Promise.withResolvers<void>();
							setTimeout(yielded.resolve, 0);
							await yielded.promise;
						}
					}
				} catch (err: unknown) {
					incomplete = true;
					this.log("warn", "scan_read_failed", { dir: absDir, error: String(err) });
				} finally {
					await dir.close().catch(() => {});
				}
			};
			await walk(group.dir, "");
			if (incomplete) {
				this.log("warn", "scan_incomplete_no_deletes", { dir: group.dir });
				continue;
			}
			if (opts.reconcileDeletes === false) continue;
			for (const label of group.labels) {
				for (const record of this.db.all(label)) {
					if (record.deleted) continue;
					if (seen.has(`${label}\u0000${record.path}`)) continue;
					if (this.exclude(record.path)) continue;
					const deleted = this.db.recordDelete(label, record.path, this.db.nextHlc());
					if (!deleted) continue;
					changes += 1;
					this.onLocal({ kind: "local", entry: toEntry(deleted), appendOnly: false, baseSize: null });
				}
			}
		}
		return { files: examined, changes };
	}

	private scheduleRescan(): void {
		if (this.closed || this.rescanTimer) return;
		this.rescanTimer = setTimeout(() => {
			this.rescanTimer = null;
			void this.scanAll();
		}, 1000);
		this.rescanTimer.unref?.();
	}

	private async processFile(label: RootId, rel: string, abs: string, stat: fs.Stats): Promise<boolean> {
		const prev = this.db.get(label, rel);
		const ino = statIno(stat);
		const mode = stat.mode & 0o777;
		const mtimeMs = Math.trunc(stat.mtimeMs);
		if (
			prev &&
			!prev.deleted &&
			prev.size === stat.size &&
			prev.mtimeMs === mtimeMs &&
			prev.ino === ino &&
			prev.mode === mode
		) {
			return false;
		}
		if (this.deferYoungJsonl && stat.size > 0 && rel.endsWith(".jsonl") && Date.now() - stat.mtimeMs < 1000) {
			this.scheduleRescan();
			return false;
		}
		let result: HashResult;
		try {
			result = await this.hashCache.hashFile(abs, stat);
		} catch (err) {
			this.log("warn", "hash_failed", { path: rel, error: String(err) });
			return false;
		}
		const stem = this.blobStem(rel);
		if (stem && result.hash !== stem) {
			this.log("warn", "blob_incomplete", { path: rel });
			return false;
		}
		const nextMode = mode;
		if (prev && !prev.deleted && prev.hash === result.hash) {
			const updated = this.db.touchStat(label, rel, {
				size: result.size,
				mtimeMs: result.mtimeMs,
				ino: result.ino,
				mode: nextMode,
				hlc: this.db.nextHlc(),
			});
			if (updated) {
				this.onLocal({ kind: "local", entry: toEntry(updated), appendOnly: false, baseSize: null, metadataOnly: true });
				return true;
			}
			return false;
		}
		const ancestors = computeAncestors(prev, result.hash, this.config.maxAncestors);
		const record = this.db.recordLocal({
			root: label,
			path: rel,
			hash: result.hash,
			size: result.size,
			mtimeMs: result.mtimeMs,
			ino: result.ino,
			mode: nextMode,
			ancestors,
			hlc: this.db.nextHlc(),
			headHash: result.headHash,
			tailHash: result.tailHash,
		});
		const appendOnly = result.appendOnly && prev !== null && !prev.deleted;
		this.onLocal({
			kind: "local",
			entry: toEntry(record),
			appendOnly,
			baseSize: appendOnly ? result.baseSize : null,
		});
		return true;
	}

	/** Start filesystem watchers. Correctness still relies on periodic scanAll. */
	startWatching(): void {
		if (this.closed || this.watching || this.watchersDisabled) return;
		this.watching = true;
		for (const group of this.groups()) this.watchGroup(group);
	}

	private watchGroup(group: RootGroup): void {
		try {
			const watcher = fs.watch(group.dir, { recursive: true }, (event, filename) => {
				this.onWatchEvent(group, event, filename);
			});
			watcher.on("error", (err: NodeJS.ErrnoException) => {
				this.log("warn", "watch_failed", { dir: group.dir, error: String(err), code: err.code ?? null });
				this.closeWatcher(watcher);
				if (err.code === "ENOSPC") {
					this.disableWatchers();
					return;
				}
				this.fallbackPerDirectory(group);
			});
			watcher.unref?.();
			this.watchers.push(watcher);
		} catch (err) {
			this.log("warn", "watch_unavailable", { dir: group.dir, error: String(err) });
			this.fallbackPerDirectory(group);
		}
	}

	private disableWatchers(): void {
		this.log("warn", "watch_disabled_enospc", {});
		this.watchersDisabled = true;
		for (const watcher of this.watchers) {
			try {
				watcher.close();
			} catch {
				// already closed
			}
		}
		this.watchers = [];
	}

	private closeWatcher(watcher: fs.FSWatcher): void {
		try {
			watcher.close();
		} catch {
			// already closed
		}
		this.watchers = this.watchers.filter((w) => w !== watcher);
	}

	private fallbackPerDirectory(group: RootGroup): void {
		if (this.closed || this.fallbackDone.has(group.realDir)) return;
		this.fallbackDone.add(group.realDir);
		const walk = (dir: string): void => {
			let dirents: fs.Dirent[];
			try {
				dirents = fs.readdirSync(dir, { withFileTypes: true });
			} catch {
				return;
			}
			if (dirents.length === 0 || dirents.some((d) => d.isDirectory())) {
				try {
					const watcher = fs.watch(dir, (event, filename) => {
						this.onWatchEvent(group, event, filename);
					});
					watcher.on("error", (err: NodeJS.ErrnoException) => {
						this.log("warn", "watch_dir_failed", { dir, error: String(err) });
						if (err.code === "ENOSPC") this.disableWatchers();
					});
					watcher.unref?.();
					this.watchers.push(watcher);
				} catch (err) {
					this.log("warn", "watch_dir_unavailable", { dir, error: String(err) });
				}
			}
			const relBase = path.relative(group.dir, dir).split(path.sep).join("/");
			for (const dirent of dirents) {
				if (!dirent.isDirectory()) continue;
				const rel = relBase === "" ? dirent.name : `${relBase}/${dirent.name}`;
				if (this.exclude(`${rel}/`)) continue;
				walk(path.join(dir, dirent.name));
			}
		};
		walk(group.dir);
	}

	private onWatchEvent(group: RootGroup, _event: string, filename: string | Buffer | null): void {
		if (this.closed || filename === null) {
			this.scheduleRescan();
			return;
		}
		const rel = path.normalize(filename.toString()).split(path.sep).join("/");
		if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return;
		if (rel.includes(".omp-sync-tmp-")) return;
		if (this.exclude(rel) || this.exclude(`${rel}/`)) return;
		const abs = path.join(group.dir, rel);
		clearTimeout(this.debounceTimers.get(abs));
		const timer = setTimeout(() => {
			this.debounceTimers.delete(abs);
			void this.handleWatchPath(group, rel);
		}, this.config.debounceMs);
		timer.unref?.();
		this.debounceTimers.set(abs, timer);
	}

	private async handleWatchPath(group: RootGroup, rel: string): Promise<void> {
		const label = canonicalRoot(this.roots, group.labels[0], rel);
		if (!label) return;
		const labelDir = rootDir(this.roots, label);
		if (!labelDir || realpath(labelDir) !== group.realDir) return;
		let stat: fs.Stats;
		try {
			stat = await fs.promises.lstat(path.join(group.dir, rel));
		} catch {
			// Deletions are only reconciled by a full scan.
			return;
		}
		if (!stat.isFile()) return;
		await this.processFile(label, rel, path.join(group.dir, rel), stat);
	}

	stop(): void {
		this.closed = true;
		for (const watcher of this.watchers) {
			try {
				watcher.close();
			} catch {
				// already closed
			}
		}
		this.watchers = [];
		for (const timer of this.debounceTimers.values()) clearTimeout(timer);
		this.debounceTimers.clear();
		clearTimeout(this.rescanTimer);
		this.rescanTimer = null;
	}

	get stateDir(): string {
		return this.layout.stateDir;
	}
}
