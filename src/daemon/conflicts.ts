import fs from "node:fs";
import path from "node:path";
import { type Layout, rootDir, safeRelPath } from "../shared/paths";
import type { RootId } from "../shared/paths";
import { writeFileAtomic } from "./apply";
import { sha256Bytes } from "./hash";
import type { ConflictRecord, StateDb } from "./index";
import type { SyncLogger } from "./scanner";
import { forkSessionBytes, parseSession } from "./session-merge";

export function isConflictCopyPath(rel: string): boolean {
	return path.posix.basename(rel).includes(".sync-conflict-");
}

export function conflictCopyRel(rel: string, hash: string): string {
	const dir = path.posix.dirname(rel);
	const base = path.posix.basename(rel);
	const ext = path.posix.extname(base);
	const stem = ext === "" ? base : base.slice(0, -ext.length);
	const name = `${stem}.sync-conflict-${hash.slice(0, 16)}${ext}`;
	return dir === "." ? name : `${dir}/${name}`;
}

export interface ConflictManagerOptions {
	db: StateDb;
	layout: Layout;
	stateDir: string;
	log?: SyncLogger;
	now?: () => number;
	modeFor?: (root: RootId, rel: string) => number;
}

export interface ConflictCreation {
	root: RootId;
	path: string;
	localHash: string;
	remoteHash: string;
	remoteNode: string | null;
	remoteBytes: Buffer;
	remoteMode: number;
	remoteMtimeMs: number;
}

/**
 * Owns conflict copies and rows. The canonical file always stays untouched;
 * every divergent remote version lands either as a content-hash-named copy or
 * (for sessions) as a forked session with a fresh id plus a backup.
 */
export class ConflictManager {
	private readonly opts: ConflictManagerOptions;
	private readonly db: StateDb;
	private readonly log: SyncLogger;

	constructor(opts: ConflictManagerOptions) {
		this.opts = opts;
		this.db = opts.db;
		this.log = opts.log ?? (() => {});
	}

	private rootPath(root: RootId): string | null {
		const dir = rootDir(this.opts.layout.roots, root);
		return dir ?? null;
	}

	private copyRel(rel: string, hash: string, root: RootId): string {
		const candidate = conflictCopyRel(rel, hash);
		const dir = this.rootPath(root);
		if (!dir) return candidate;
		const abs = path.join(dir, ...candidate.split("/"));
		if (!fs.existsSync(abs)) return candidate;
		try {
			if (sha256Bytes(fs.readFileSync(abs)) === hash) return candidate;
		} catch {
			// Collision handling below.
		}
		const ext = path.posix.extname(candidate);
		return `${candidate.slice(0, candidate.length - ext.length)}-${hash.slice(0, 8)}${ext}`;
	}

	async create(input: ConflictCreation): Promise<{ record: ConflictRecord; copyRel: string; copyHash: string }> {
		const rootDirPath = this.rootPath(input.root);
		if (!rootDirPath) throw new Error(`unknown root ${input.root}`);
		const session = parseSession(input.remoteBytes);
		let copyBytes = input.remoteBytes;
		let copyHash = input.remoteHash;
		let backupPath: string | null = null;
		if (session) {
			const stamp = new Date(this.opts.now?.() ?? Date.now()).toISOString().replace(/[:.]/g, "-");
			const backup = path.join(this.opts.stateDir, "backups", stamp, input.root, ...input.path.split("/"));
			fs.mkdirSync(path.dirname(backup), { recursive: true, mode: 0o700 });
			fs.writeFileSync(backup, input.remoteBytes, { mode: 0o600 });
			backupPath = backup;
			const forked = forkSessionBytes(input.remoteBytes);
			if (forked) {
				copyBytes = forked;
				copyHash = sha256Bytes(forked);
			}
		}
		const copyRel = this.copyRel(input.path, copyHash, input.root);
		const target = path.join(rootDirPath, ...copyRel.split("/"));
		if (!fs.existsSync(target)) {
			await writeFileAtomic(target, copyBytes, input.remoteMode || 0o644, input.remoteMtimeMs);
		}
		this.db.recordLocal({
			root: input.root,
			path: copyRel,
			hash: copyHash,
			size: copyBytes.length,
			mtimeMs: input.remoteMtimeMs,
			ino: String(fs.statSync(target).ino),
			mode: input.remoteMode || 0o644,
			ancestors: [],
			hlc: this.db.nextHlc(),
		});
		const id = this.db.insertConflict({
			root: input.root,
			path: input.path,
			localHash: input.localHash,
			remoteHash: input.remoteHash,
			remoteNode: input.remoteNode,
			copyPath: copyRel,
			backupPath,
		});
		const record = this.db.getConflict(id);
		if (!record) throw new Error("conflict row vanished");
		this.log("warn", "conflict_created", { root: input.root, path: input.path, copy: copyRel });
		return { record, copyRel, copyHash };
	}

	/** Preserve one more remote version while a path is already conflicted. */
	async addPending(input: ConflictCreation): Promise<{ copyHash: string; copyRel: string } | null> {
		const open = this.db.conflictsFor(input.root, input.path);
		if (open.length === 0) return null;
		const record = open[open.length - 1];
		if (record.pendingHashes.length >= 16) {
			this.log("warn", "conflict_pending_overflow", { root: input.root, path: input.path });
			return null;
		}
		const rootDirPath = this.rootPath(input.root);
		if (!rootDirPath) return null;
		let copyBytes = input.remoteBytes;
		let copyHash = input.remoteHash;
		if (parseSession(input.remoteBytes)) {
			const forked = forkSessionBytes(input.remoteBytes);
			if (forked) {
				copyBytes = forked;
				copyHash = sha256Bytes(forked);
			}
		}
		if (record.pendingHashes.includes(input.remoteHash) || record.pendingHashes.includes(copyHash)) return null;
		const copyRel = this.copyRel(input.path, copyHash, input.root);
		const target = path.join(rootDirPath, ...copyRel.split("/"));
		if (!fs.existsSync(target)) {
			await writeFileAtomic(target, copyBytes, input.remoteMode || 0o644, input.remoteMtimeMs);
			this.db.recordLocal({
				root: input.root,
				path: copyRel,
				hash: copyHash,
				size: copyBytes.length,
				mtimeMs: input.remoteMtimeMs,
				ino: String(fs.statSync(target).ino),
				mode: input.remoteMode || 0o644,
				ancestors: [],
				hlc: this.db.nextHlc(),
			});
		}
		this.db.setPendingHashes(record.id, [...record.pendingHashes, copyHash]);
		this.log("warn", "conflict_pending_added", { root: input.root, path: input.path, copy: copyRel });
		return { copyHash, copyRel };
	}

	resolvePath(root: RootId, rel: string): ConflictRecord[] {
		return this.db.conflictsFor(root, rel);
	}

	copyAbsolutePath(root: RootId, copyRel: string): string | null {
		const dir = this.rootPath(root);
		if (!dir || !safeRelPath(copyRel)) return null;
		return path.join(dir, ...copyRel.split("/"));
	}
}
