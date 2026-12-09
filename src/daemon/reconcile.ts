import fs from "node:fs";
import path from "node:path";
import type { SyncConfig } from "../shared/config";
import { canonicalRoot, type Layout, type RootId, rootDir, safeRelPath } from "../shared/paths";
import type { FileEntry, ServerMessage } from "../shared/protocol";
import { applyBytes, deleteLocal, writeFileAtomic } from "./apply";
import { ConflictManager, conflictCopyRel, isConflictCopyPath } from "./conflicts";
import { HashCache, sha256Bytes } from "./hash";
import { computeAncestors, type ConflictRecord, type FileRecord, StateDb } from "./index";
import type { ObjectStore } from "./objects";
import { forkSessionBytes, mergeSessions, parseSession, tryAppendSession } from "./session-merge";
import type { LocalChange, SyncLogger } from "./scanner";
import { threeWayMerge } from "./text-merge";

export type Decision = "SAME" | "FAST_FORWARD" | "IGNORE" | "DIVERGED";

export interface PullPeer {
	nodeId: string;
	fetchFile(entry: FileEntry): Promise<Buffer | null>;
	fetchSuffix(entry: FileEntry, from: number, to: number): Promise<Buffer | null>;
	fetchObject(hash: string): Promise<Buffer | null>;
}

export interface ReconcilerOptions {
	layout: Layout;
	config: SyncConfig;
	db: StateDb;
	objects: ObjectStore;
	exclude: (rel: string) => boolean;
	stateDir: string;
	nodeId: string;
	version?: string;
	log?: SyncLogger;
	broadcast: (msg: ServerMessage) => void;
	onConflict?: (record: ConflictRecord) => void;
	fetchObjectFromPeers?: (hash: string) => Promise<Buffer | null>;
	sessionQuiescenceMs?: number;
	sessionMaxWaitMs?: number;
}

type PullResult = "APPLIED" | "CHANGED" | "IGNORED" | "FAILED" | "CONFLICTED" | "RETRY";

const SESSION_RE = /(?:^|\/)agent\/sessions\//;
const LOCKED_CONFIGS: Record<string, true> = { "config.yml": true, "mcp.json": true, "models.yml": true };

function isSessionPath(rel: string): boolean {
	return SESSION_RE.test(rel);
}

function sleep(ms: number): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, ms);
	return promise;
}

function compareTuple(mtimeMs: number, hash: string, otherMtimeMs: number, otherHash: string): number {
	if (mtimeMs !== otherMtimeMs) return mtimeMs - otherMtimeMs;
	return hash.localeCompare(otherHash);
}

/** Pure reconcile decision used by every apply path and by the tests. */
export function decide(local: FileEntry | null, remote: FileEntry): Decision {
	if (!local) return remote.deleted ? "IGNORE" : "FAST_FORWARD";
	const sameHash = local.hash === remote.hash;
	if (sameHash) return "SAME";
	if (remote.ancestors.includes(local.hash)) return "FAST_FORWARD";
	if (local.ancestors.includes(remote.hash)) return "IGNORE";
	return "DIVERGED";
}

export class Reconciler {
	private readonly opts: ReconcilerOptions;
	private readonly db: StateDb;
	private readonly log: SyncLogger;
	private readonly hashCache = new HashCache();
	private readonly chains = new Map<string, Promise<unknown>>();
	private readonly mergeSeen = new Map<string, string>();
	/** Hashes already adjudicated for a path, so late in-flight frames cannot start a new conflict. */
	private readonly resolvedGuards = new Map<string, { baseline: string; hashes: Set<string> }>();
	readonly conflicts: ConflictManager;

	constructor(opts: ReconcilerOptions) {
		this.opts = opts;
		this.db = opts.db;
		this.log = opts.log ?? (() => {});
		this.conflicts = new ConflictManager({ db: opts.db, layout: opts.layout, stateDir: opts.stateDir, log: opts.log });
	}

	/** Serialize every apply/merge/resolve for one path. */
	runExclusive<T>(root: RootId, rel: string, fn: () => Promise<T>): Promise<T> {
		const key = `${root}\u0000${rel}`;
		const previous = this.chains.get(key) ?? Promise.resolve();
		const next = previous.catch(() => undefined).then(fn);
		const guard = next.catch(() => undefined);
		this.chains.set(key, guard);
		void guard.finally(() => {
			if (this.chains.get(key) === guard) this.chains.delete(key);
		});
		return next;
	}

	/** Cache content versions for merges, then announce the change. */
	async handleLocal(change: LocalChange): Promise<void> {
		const entry = change.entry;
		if (this.opts.exclude(entry.path)) return;
		if (!entry.deleted && !isSessionPath(entry.path) && this.opts.objects.shouldStore(entry.path, entry.size, this.opts.config.maxMergeBytes)) {
			const dir = rootDir(this.opts.layout.roots, entry.root);
			if (dir) {
				const target = path.join(dir, ...entry.path.split("/"));
				try {
					const bytes = await fs.promises.readFile(target);
					if (sha256Bytes(bytes) === entry.hash) this.opts.objects.putObject(entry.hash, bytes);
				} catch {
					// Content may have moved on; the next scan re-indexes.
				}
			}
		}
		this.opts.broadcast({ type: "change", entry, appendOnly: change.appendOnly, baseSize: change.baseSize });
	}

	async applyRemote(peer: PullPeer, rawEntry: FileEntry, appendOnly: boolean, baseSize: number | null): Promise<boolean> {
		const localRoot = canonicalRoot(this.opts.layout.roots, rawEntry.root, rawEntry.path);
		if (!localRoot) {
			this.log("warn", "receive_unknown_root", { root: rawEntry.root, path: rawEntry.path });
			return false;
		}
		if (this.opts.exclude(rawEntry.path)) return false;
		const remote: FileEntry = { ...rawEntry, root: localRoot };
		return this.runExclusive(localRoot, remote.path, async () => {
			for (let attempt = 0; attempt < 2; attempt++) {
				const local = await this.refresh(localRoot, remote.path);
				if (this.isResolvedStale(localRoot, remote.path, local?.hash ?? null, remote.hash)) {
					this.log("debug", "stale_after_resolve", { path: remote.path });
					return false;
				}
				if (this.db.conflictsFor(localRoot, remote.path).length > 0) {
					if (!remote.deleted) await this.preservePending(peer, remote);
					return false;
				}
				const decision = decide(local, remote);
				if (decision === "SAME") {
					const converged = await this.convergeSame(peer, localRoot, local as FileRecord, remote);
					return converged;
				}
				if (decision === "IGNORE") return false;
				if (decision === "FAST_FORWARD") {
					const result = await this.applyRemoteContent(peer, local, remote, appendOnly, baseSize);
					if (result === "RETRY" || result === "CHANGED") continue;
					return result === "APPLIED";
				}
				const result = await this.diverge(peer, local, remote);
				if (result === "RETRY" || result === "CHANGED") continue;
				return result === "APPLIED";
			}
			return false;
		});
	}

	async applyMerge(peer: PullPeer, rawEntry: FileEntry, parents: string[]): Promise<boolean> {
		const localRoot = canonicalRoot(this.opts.layout.roots, rawEntry.root, rawEntry.path);
		if (!localRoot || this.opts.exclude(rawEntry.path)) return false;
		const remote: FileEntry = { ...rawEntry, root: localRoot };
		return this.runExclusive(localRoot, remote.path, async () => {
			const local = await this.refresh(localRoot, remote.path);
			if (this.db.conflictsFor(localRoot, remote.path).length > 0) {
				await this.preservePending(peer, remote);
				return false;
			}
			if (this.isResolvedStale(localRoot, remote.path, local?.hash ?? null, remote.hash)) return false;
			if (local && local.hash === remote.hash) {
				const merged = this.unionEntry(local, remote, remote.hlc);
				this.recordRemoteNoDisk(merged);
				return true;
			}
			if (local && parents.includes(local.hash)) {
				const bytes = await this.fetchFull(peer, remote);
				if (!bytes) return false;
				const result = await this.writeContent(localRoot, remote, bytes, local.hash);
				return result === "APPLIED";
			}
			if (local && parents.some((parent) => local.ancestors.includes(parent))) return false;
			const key = [...parents].sort().join(",");
			const seen = this.mergeSeen.get(key);
			if (seen && seen !== remote.hash) {
				const winner = seen < remote.hash ? seen : remote.hash;
				const loser = winner === seen ? remote.hash : seen;
				if (winner === remote.hash) {
					const bytes = await this.fetchFull(peer, remote);
					if (bytes) await this.writeContent(localRoot, remote, bytes, local?.hash ?? null);
				}
				const loserBytes = await this.loadObject(loser, peer);
				if (loserBytes && local) await this.writeAdoptionCopy(localRoot, remote.path, loserBytes, local.mode, Date.now());
				return true;
			}
			this.mergeSeen.set(key, remote.hash);
			if (!local) return false;
			await this.createConflict(peer, local, remote);
			return false;
		});
	}

	async applyResolved(peer: PullPeer, rawEntry: FileEntry, chosenHash: string): Promise<boolean> {
		const localRoot = canonicalRoot(this.opts.layout.roots, rawEntry.root, rawEntry.path);
		if (!localRoot) return false;
		return this.runExclusive(localRoot, rawEntry.path, async () => {
			const local = await this.refresh(localRoot, rawEntry.path);
			const open = this.db.conflictsFor(localRoot, rawEntry.path);
			if (local && local.hash === chosenHash) {
				for (const conflict of open) this.db.resolveConflict(conflict.id, { canonicalHash: chosenHash });
				this.recordResolutionGuard(localRoot, rawEntry.path, chosenHash, this.conflictHashes(open, local.hash));
				return true;
			}
			if (open.length === 0) return false;
			const bytes = await this.fetchFull(peer, { ...rawEntry, root: localRoot, hash: chosenHash });
			if (!bytes) return false;
			const result = await this.writeContent(localRoot, { ...rawEntry, root: localRoot, hash: chosenHash }, bytes, local?.hash ?? null);
			if (result === "APPLIED") {
				for (const conflict of open) this.db.resolveConflict(conflict.id, { canonicalHash: chosenHash });
				this.recordResolutionGuard(localRoot, rawEntry.path, chosenHash, this.conflictHashes(open, local?.hash ?? null));
			}
			return result === "APPLIED";
		});
	}

	private async diverge(peer: PullPeer, local: FileRecord | null, remote: FileEntry): Promise<PullResult> {
		if (!local) return this.applyRemoteContent(peer, null, remote, false, null);
		if (isConflictCopyPath(remote.path)) {
			// Preserved copies converge last-writer-wins and are never merged.
			if (remote.hlc <= local.hlc) return "IGNORED";
			return this.applyRemoteContent(peer, local, remote, false, null);
		}
		if (local.deleted && remote.deleted) {
			const winner = local.hlc > remote.hlc ? local : remote;
			this.recordRemoteNoDisk(this.unionEntry(local, remote, winner.hlc));
			return "IGNORED";
		}
		const common = this.commonAncestor(local, remote);
		const firstSync = common === null && (local.ancestors.length === 0 || remote.ancestors.length === 0);
		const localEdited = !local.deleted;
		const remoteEdited = !remote.deleted;
		if (localEdited !== remoteEdited) {
			const edited = localEdited ? local : remote;
			const tombstone = localEdited ? remote : local;
			if (firstSync) {
				this.log("info", "first_sync_resurrect", { path: remote.path });
				return localEdited ? "IGNORED" : this.applyRemoteContent(peer, local, remote, false, null);
			}
			if (edited.ancestors.includes(tombstone.hash)) {
				return localEdited ? "IGNORED" : this.applyRemoteContent(peer, local, remote, false, null);
			}
			if (tombstone.ancestors.includes(edited.hash)) {
				return localEdited ? this.applyRemoteContent(peer, local, remote, false, null) : "IGNORED";
			}
			this.log("warn", "delete_edit_kept_content", { path: remote.path });
			return localEdited ? "IGNORED" : this.applyRemoteContent(peer, local, remote, false, null);
		}
		if (firstSync) {
			if (isSessionPath(remote.path)) {
				const merged = await this.trySessionMerge(peer, local, remote);
				if (merged !== null) return merged;
			}
			return this.firstSyncAdopt(peer, local as FileRecord, remote);
		}
		if (isSessionPath(remote.path)) {
			const merged = await this.trySessionMerge(peer, local, remote);
			if (merged !== null) return merged;
		}
		const text = await this.tryTextMerge(peer, local, remote);
		if (text !== null) return text;
		return this.createConflict(peer, local, remote);
	}

	private commonAncestor(local: FileEntry, remote: FileEntry): string | null {
		const remoteSet = new Set([remote.hash, ...remote.ancestors]);
		for (const hash of [local.hash, ...local.ancestors]) {
			if (hash === local.hash || hash === remote.hash) continue;
			if (remoteSet.has(hash)) return hash;
		}
		return null;
	}

	private ancestorsUnion(local: FileEntry, remote: FileEntry): string[] {
		const out: string[] = [];
		for (const hash of [local.hash, remote.hash, ...local.ancestors, ...remote.ancestors]) {
			if (hash === "" || out.includes(hash)) continue;
			out.push(hash);
			if (out.length >= this.opts.config.maxAncestors) break;
		}
		return out;
	}

	private unionEntry(local: FileEntry, remote: FileEntry, hlc: string): FileEntry {
		const winner = local.hlc >= remote.hlc ? local : remote;
		return {
			...winner,
			root: local.root,
			ancestors: this.ancestorsUnion(local, remote),
			hlc,
		};
	}

	private async convergeSame(peer: PullPeer, root: RootId, local: FileRecord, remote: FileEntry): Promise<boolean> {
		if (local.deleted !== remote.deleted) {
			// Same content, opposite tombstone state: the later HLC wins; a tie
			// resolves in favor of deletion.
			const remoteWins = remote.hlc > local.hlc || (remote.hlc === local.hlc && remote.deleted);
			if (!remoteWins) return false;
			const result = await this.applyRemoteContent(peer, local, remote, false, null);
			return result === "APPLIED";
		}
		const winner = local.hlc >= remote.hlc ? local : remote;
		const merged: FileEntry = {
			root,
			path: local.path,
			hash: local.hash,
			size: winner.size,
			mtimeMs: winner.mtimeMs,
			mode: winner.mode,
			deleted: local.deleted,
			ancestors: this.ancestorsUnion(local, remote),
			hlc: winner.hlc,
		};
		const changed =
			local.size !== merged.size ||
			local.mtimeMs !== merged.mtimeMs ||
			local.mode !== merged.mode ||
			local.deleted !== merged.deleted ||
			local.hlc !== merged.hlc ||
			local.ancestors.length !== merged.ancestors.length ||
			local.ancestors.some((hash, index) => hash !== merged.ancestors[index]);
		if (!changed) return false;
		if (winner === remote && !remote.deleted) {
			const dir = rootDir(this.opts.layout.roots, root);
			if (dir) {
				const target = path.join(dir, ...local.path.split("/"));
				try {
					if (process.platform !== "win32") await fs.promises.chmod(target, remote.mode & 0o777);
					const date = new Date(remote.mtimeMs);
					await fs.promises.utimes(target, date, date);
				} catch {
					// The next scan repairs metadata that could not be applied.
				}
			}
		}
		this.db.applyRemote(merged);
		return true;
	}

	private async applyRemoteContent(
		peer: PullPeer,
		local: FileRecord | null,
		remote: FileEntry,
		appendOnly: boolean,
		baseSize: number | null,
	): Promise<PullResult> {
		if (remote.deleted) {
			if (!local || local.deleted) {
				this.recordRemoteNoDisk(remote);
				return "APPLIED";
			}
			const target = path.join(this.rootFor(remote.root), ...remote.path.split("/"));
			if (isSessionPath(remote.path) && !(await this.sessionQuiescent(target))) {
				this.log("warn", "session_delete_deferred", { path: remote.path });
				return "IGNORED";
			}
			const result = await deleteLocal({
				rootDir: this.rootFor(remote.root),
				rel: remote.path,
				expectedHash: local.hash,
				respectLock: LOCKED_CONFIGS[path.posix.basename(remote.path)] === true,
			});
			if (result.status === "APPLIED") {
				this.recordRemoteNoDisk(remote);
				return "APPLIED";
			}
			return result.status === "CHANGED" ? "RETRY" : "FAILED";
		}
		if (isSessionPath(remote.path)) return this.applySession(peer, local, remote, appendOnly, baseSize);
		const bytes = await this.fetchFull(peer, remote);
		if (!bytes) return "FAILED";
		return this.writeContent(remote.root, remote, bytes, local && !local.deleted ? local.hash : null);
	}

	private async writeContent(root: RootId, remote: FileEntry, bytes: Buffer, expectedHash: string | null): Promise<PullResult> {
		const target = path.join(this.rootFor(root), ...remote.path.split("/"));
		const result = await applyBytes({
			rootDir: this.rootFor(root),
			rel: remote.path,
			bytes,
			mode: remote.mode,
			mtimeMs: remote.mtimeMs,
			expectedHash,
			respectLock: LOCKED_CONFIGS[path.posix.basename(remote.path)] === true,
		});
		if (result.status === "CHANGED") return "RETRY";
		if (result.status !== "APPLIED") return "FAILED";
		this.recordRemoteDisk(root, remote, target);
		if (!isSessionPath(remote.path) && sha256Bytes(bytes) === remote.hash) this.opts.objects.putObject(remote.hash, bytes);
		return "APPLIED";
	}

	private async applySession(
		peer: PullPeer,
		local: FileRecord | null,
		remote: FileEntry,
		appendOnly: boolean,
		baseSize: number | null,
	): Promise<PullResult> {
		const dir = this.rootFor(remote.root);
		const target = path.join(dir, ...remote.path.split("/"));
		if (
			appendOnly &&
			local &&
			!local.deleted &&
			baseSize === local.size &&
			remote.size > local.size &&
			remote.ancestors.includes(local.hash)
		) {
			const suffix = await peer.fetchSuffix(remote, local.size, remote.size);
			if (suffix && suffix.length === remote.size - local.size) {
				if (await tryAppendSession(target, local.hash, local.size, remote.hash, remote.size, suffix)) {
					this.recordRemoteDisk(remote.root, remote, target);
					return "APPLIED";
				}
			}
		}
		const remoteBytes = await this.fetchFull(peer, remote);
		if (!remoteBytes) return "FAILED";
		const localBytes = local && !local.deleted ? await this.readLocalBytes(remote.root, remote.path, local.hash) : null;
		if (!localBytes) return this.writeContent(remote.root, remote, remoteBytes, local && !local.deleted ? local.hash : null);
		const merged = await mergeSessions(localBytes, remoteBytes);
		if (!merged.ok) return this.createConflict(peer, local as FileRecord, remote);
		return this.writeMergedSession(remote.root, local as FileRecord, remote, merged.bytes, remoteBytes);
	}

	private async trySessionMerge(peer: PullPeer, local: FileRecord, remote: FileEntry): Promise<PullResult | null> {
		const remoteBytes = await this.fetchFull(peer, remote);
		if (!remoteBytes) return null;
		const localBytes = await this.readLocalBytes(remote.root, remote.path, local.hash);
		if (!localBytes) return null;
		const remoteSession = parseSession(remoteBytes);
		const localSession = parseSession(localBytes);
		if (!remoteSession || !localSession || remoteSession.headerId !== localSession.headerId) return null;
		const merged = await mergeSessions(localBytes, remoteBytes);
		if (!merged.ok) return null;
		return this.writeMergedSession(remote.root, local, remote, merged.bytes, remoteBytes);
	}

	/** Wait until a session file stops changing, up to the 30s safety valve. */
	private async sessionQuiescent(target: string): Promise<boolean> {
		const quiescence = this.opts.sessionQuiescenceMs ?? 1000;
		const maxWait = this.opts.sessionMaxWaitMs ?? 30_000;
		const deadline = Date.now() + maxWait;
		for (;;) {
			let active = false;
			try {
				active = Date.now() - (await fs.promises.lstat(target)).mtimeMs < quiescence;
			} catch {
				active = false;
			}
			if (!active) return true;
			if (Date.now() >= deadline) return false;
			await sleep(Math.min(250, Math.max(1, deadline - Date.now())));
		}
	}

	private async writeMergedSession(
		root: RootId,
		local: FileRecord,
		remote: FileEntry,
		mergedBytes: Buffer,
		remoteBytes: Buffer,
	): Promise<PullResult> {
		const dir = this.rootFor(root);
		const target = path.join(dir, ...remote.path.split("/"));
		if (!(await this.sessionQuiescent(target))) {
			this.log("warn", "session_still_active", { path: remote.path });
			await this.createConflict(null, local, remote, remoteBytes);
			return "CONFLICTED";
		}
		const mergedHash = sha256Bytes(mergedBytes);
		const ancestors = [local.hash, remote.hash, ...local.ancestors, ...remote.ancestors].filter(
			(hash, index, all) => hash !== mergedHash && all.indexOf(hash) === index,
		).slice(0, this.opts.config.maxAncestors);
		const entry: FileEntry = {
			root,
			path: remote.path,
			hash: mergedHash,
			size: mergedBytes.length,
			mtimeMs: Date.now(),
			mode: local.mode,
			deleted: false,
			ancestors,
			hlc: this.db.nextHlc(),
		};
		const result = await applyBytes({
			rootDir: dir,
			rel: remote.path,
			bytes: mergedBytes,
			mode: local.mode,
			mtimeMs: entry.mtimeMs,
			expectedHash: local.hash,
		});
		if (result.status === "CHANGED") return "RETRY";
		if (result.status !== "APPLIED") return "FAILED";
		this.recordRemoteDisk(root, entry, target);
		this.opts.broadcast({ type: "merge", entry, parents: [local.hash, remote.hash] });
		return "APPLIED";
	}

	private async tryTextMerge(peer: PullPeer, local: FileRecord, remote: FileEntry): Promise<PullResult | null> {
		if (local.size > this.opts.config.maxMergeBytes || remote.size > this.opts.config.maxMergeBytes) return null;
		const localBytes = await this.readLocalBytes(remote.root, remote.path, local.hash);
		if (!localBytes) return null;
		const remoteBytes = await this.fetchFull(peer, remote);
		if (!remoteBytes) return null;
		if (!this.isText(localBytes) || !this.isText(remoteBytes)) return null;
		const baseHash = this.commonAncestor(local, remote);
		if (!baseHash) return null;
		const base = await this.loadObject(baseHash, peer);
		if (!base) return null;
		const outcome = await threeWayMerge({ local: localBytes, base, remote: remoteBytes, rel: remote.path, stateDir: this.opts.stateDir });
		if (!outcome.ok || !outcome.merged) return null;
		const mergedBytes = outcome.merged;
		const mergedHash = sha256Bytes(mergedBytes);
		if (mergedHash === local.hash) return "IGNORED";
		const ancestors = [local.hash, remote.hash, ...local.ancestors, ...remote.ancestors].filter(
			(hash, index, all) => hash !== mergedHash && all.indexOf(hash) === index,
		).slice(0, this.opts.config.maxAncestors);
		const entry: FileEntry = {
			root: remote.root,
			path: remote.path,
			hash: mergedHash,
			size: mergedBytes.length,
			mtimeMs: Date.now(),
			mode: local.mode,
			deleted: false,
			ancestors,
			hlc: this.db.nextHlc(),
		};
		const result = await applyBytes({
			rootDir: this.rootFor(remote.root),
			rel: remote.path,
			bytes: mergedBytes,
			mode: local.mode,
			mtimeMs: entry.mtimeMs,
			expectedHash: local.hash,
			respectLock: LOCKED_CONFIGS[path.posix.basename(remote.path)] === true,
		});
		if (result.status === "CHANGED") return "RETRY";
		if (result.status !== "APPLIED") return "FAILED";
		const target = path.join(this.rootFor(remote.root), ...remote.path.split("/"));
		this.recordRemoteDisk(remote.root, entry, target);
		this.opts.objects.putObject(mergedHash, mergedBytes);
		this.opts.broadcast({ type: "merge", entry, parents: [local.hash, remote.hash] });
		return "APPLIED";
	}

	private async firstSyncAdopt(peer: PullPeer, local: FileRecord, remote: FileEntry): Promise<PullResult> {
		const remoteWins = compareTuple(remote.mtimeMs, remote.hash, local.mtimeMs, local.hash) > 0;
		const localBytes = await this.readLocalBytes(remote.root, remote.path, local.hash);
		const remoteBytes = await this.fetchFull(peer, remote);
		if (remoteWins) {
			if (localBytes) await this.writeAdoptionCopy(remote.root, remote.path, localBytes, local.mode, local.mtimeMs);
			if (!remoteBytes) return "FAILED";
			return this.writeContent(remote.root, remote, remoteBytes, local.hash);
		}
		if (remoteBytes) await this.writeAdoptionCopy(remote.root, remote.path, remoteBytes, remote.mode, remote.mtimeMs);
		this.log("info", "first_sync_winner", { path: remote.path, winner: "local" });
		return "IGNORED";
	}

	/** Write a preserved divergent version under a conflict-copy name. */
	async writeAdoptionCopy(root: RootId, rel: string, bytes: Buffer, mode: number, mtimeMs: number): Promise<string | null> {
		const dir = this.rootFor(root);
		let content = bytes;
		if (parseSession(bytes)) {
			const forked = forkSessionBytes(bytes);
			if (forked) content = forked;
		}
		const hash = sha256Bytes(content);
		const copyRel = conflictCopyRel(rel, hash);
		const target = path.join(dir, ...copyRel.split("/"));
		if (!fs.existsSync(target)) {
			await writeFileAtomic(target, content, mode || 0o644, mtimeMs);
			const entry = this.indexCopy(root, copyRel, hash, content.length, mode, mtimeMs);
			this.opts.broadcast({ type: "change", entry, appendOnly: false, baseSize: null });
			if (!isSessionPath(rel)) this.opts.objects.putObject(hash, content);
		}
		return copyRel;
	}

	private isResolvedStale(root: RootId, rel: string, localHash: string | null, remoteHash: string): boolean {
		const guard = this.resolvedGuards.get(`${root}\u0000${rel}`);
		if (!guard) return false;
		return localHash === guard.baseline && guard.hashes.has(remoteHash);
	}

	private recordResolutionGuard(root: RootId, rel: string, baseline: string, hashes: Iterable<string>): void {
		const guard = this.resolvedGuards.get(`${root}\u0000${rel}`) ?? { baseline, hashes: new Set<string>() };
		guard.baseline = baseline;
		for (const hash of hashes) {
			if (hash) guard.hashes.add(hash);
		}
		this.resolvedGuards.set(`${root}\u0000${rel}`, guard);
	}

	private conflictHashes(open: ConflictRecord[], extra?: string | null): string[] {
		const hashes: string[] = [];
		for (const row of open) {
			hashes.push(row.localHash, row.remoteHash, ...row.pendingHashes);
		}
		if (extra) hashes.push(extra);
		return hashes;
	}

	private async createConflict(peer: PullPeer | null, local: FileRecord, remote: FileEntry, knownBytes?: Buffer): Promise<PullResult> {
		if (remote.deleted) return "IGNORED";
		const bytes = knownBytes ?? (peer ? await this.fetchFull(peer, remote) : await this.loadObject(remote.hash, null));
		if (!bytes) return "FAILED";
		const created = await this.conflicts.create({
			root: remote.root,
			path: remote.path,
			localHash: local.hash,
			remoteHash: remote.hash,
			remoteNode: peer?.nodeId ?? null,
			remoteBytes: bytes,
			remoteMode: remote.mode,
			remoteMtimeMs: remote.mtimeMs,
		});
		const copy = this.db.get(remote.root, created.copyRel);
		if (copy) {
			this.opts.broadcast({ type: "change", entry: copy, appendOnly: false, baseSize: null });
			if (!isSessionPath(created.copyRel)) {
				const copyBytes = await fs.promises.readFile(path.join(this.rootFor(remote.root), ...created.copyRel.split("/")));
				this.opts.objects.putObject(copy.hash, copyBytes);
			}
		}
		this.opts.broadcast({ type: "conflict", root: remote.root, path: remote.path, hash: remote.hash, nodeId: peer?.nodeId ?? "", hlc: remote.hlc });
		this.opts.onConflict?.(created.record);
		return "CONFLICTED";
	}

	private async preservePending(peer: PullPeer, remote: FileEntry): Promise<void> {
		if (remote.deleted) return;
		const bytes = await this.fetchFull(peer, remote);
		if (!bytes) return;
		const pending = await this.conflicts.addPending({
			root: remote.root,
			path: remote.path,
			localHash: remote.hash,
			remoteHash: remote.hash,
			remoteNode: peer.nodeId,
			remoteBytes: bytes,
			remoteMode: remote.mode,
			remoteMtimeMs: remote.mtimeMs,
		});
		if (pending) {
			const copy = this.db.get(remote.root, pending.copyRel);
			if (copy) this.opts.broadcast({ type: "change", entry: copy, appendOnly: false, baseSize: null });
		}
	}

	async resolveConflict(root: RootId, rel: string, resolution: "keep-local" | "take-remote" | "keep-both"): Promise<ConflictRecord[]> {
		return this.runExclusive(root, rel, async () => {
			const open = this.db.conflictsFor(root, rel);
			if (open.length === 0) return [];
			const record = open[open.length - 1];
			const local = await this.refresh(root, rel);
			const currentHash = local?.hash ?? record.localHash;
			if (resolution === "keep-local" || resolution === "keep-both") {
				const hlc = this.db.nextHlc();
				for (const conflict of open) this.db.resolveConflict(conflict.id, { canonicalHash: currentHash });
				this.recordResolutionGuard(root, rel, currentHash, this.conflictHashes(open));
				this.opts.broadcast({ type: "resolved", root, path: rel, hash: currentHash, hlc });
				return open;
			}
			const chosen = record.pendingHashes.length > 0 ? record.pendingHashes[record.pendingHashes.length - 1] : record.remoteHash;
			const bytes = await this.findConflictContent(root, rel, record, chosen);
			if (!bytes) throw new Error(`conflict content unavailable for ${root}:${rel}`);
			const result = await applyBytes({
				rootDir: this.rootFor(root),
				rel,
				bytes,
				mode: local?.mode ?? 0o644,
				mtimeMs: Date.now(),
				expectedHash: currentHash,
				respectLock: LOCKED_CONFIGS[path.posix.basename(rel)] === true,
			});
			if (result.status !== "APPLIED") return [];
			const entry: FileEntry = {
				root,
				path: rel,
				hash: chosen,
				size: bytes.length,
				mtimeMs: Date.now(),
				mode: local?.mode ?? 0o644,
				deleted: false,
				ancestors: computeAncestors(local, chosen, this.opts.config.maxAncestors),
				hlc: this.db.nextHlc(),
			};
			const target = path.join(this.rootFor(root), ...rel.split("/"));
			this.recordRemoteDisk(root, entry, target);
			if (!isSessionPath(rel)) this.opts.objects.putObject(chosen, bytes);
			for (const conflict of open) this.db.resolveConflict(conflict.id, { canonicalHash: chosen });
			this.recordResolutionGuard(root, rel, chosen, this.conflictHashes(open, currentHash));
			this.opts.broadcast({ type: "resolved", root, path: rel, hash: chosen, hlc: entry.hlc });
			return open;
		});
	}

	private async findConflictContent(root: RootId, rel: string, record: ConflictRecord, hash: string): Promise<Buffer | null> {
		const candidates: string[] = [];
		if (record.backupPath) candidates.push(record.backupPath);
		if (record.copyPath) {
			const abs = this.conflicts.copyAbsolutePath(root, record.copyPath);
			if (abs) candidates.push(abs);
		}
		const dir = this.rootFor(root);
		const parent = path.dirname(path.join(dir, ...rel.split("/")));
		try {
			for (const name of fs.readdirSync(parent)) {
				if (name.includes(".sync-conflict-")) candidates.push(path.join(parent, name));
			}
		} catch {
			// No sibling copies.
		}
		for (const candidate of candidates) {
			try {
				const bytes = await fs.promises.readFile(candidate);
				if (sha256Bytes(bytes) === hash) return bytes;
			} catch {
				// try next candidate
			}
		}
		const object = this.opts.objects.getObject(hash) ?? (await this.opts.fetchObjectFromPeers?.(hash));
		return object ?? null;
	}

	private async loadObject(hash: string, peer: PullPeer | null): Promise<Buffer | null> {
		const cached = this.opts.objects.getObject(hash);
		if (cached) return cached;
		const fromPeer = peer ? await peer.fetchObject(hash) : null;
		if (fromPeer && sha256Bytes(fromPeer) === hash) {
			this.opts.objects.putObject(hash, fromPeer);
			return fromPeer;
		}
		const fetched = await this.opts.fetchObjectFromPeers?.(hash);
		return fetched ?? null;
	}

	private async fetchFull(peer: PullPeer, entry: FileEntry): Promise<Buffer | null> {
		const bytes = await peer.fetchFile(entry);
		if (!bytes) return null;
		if (sha256Bytes(bytes) !== entry.hash) {
			// Active session files are appended while being served; retry later.
			this.log(isSessionPath(entry.path) ? "debug" : "warn", "peer_bytes_hash_mismatch", { path: entry.path, hash: entry.hash });
			return null;
		}
		return bytes;
	}

	private async readLocalBytes(root: RootId, rel: string, hash: string): Promise<Buffer | null> {
		try {
			const bytes = await fs.promises.readFile(path.join(this.rootFor(root), ...rel.split("/")));
			return sha256Bytes(bytes) === hash ? bytes : null;
		} catch {
			return null;
		}
	}

	private isText(bytes: Buffer): boolean {
		const sample = bytes.subarray(0, Math.min(8192, bytes.length));
		return !sample.includes(0);
	}

	private async refresh(root: RootId, rel: string): Promise<FileRecord | null> {
		const existing = this.db.get(root, rel);
		if (!safeRelPath(rel)) return existing;
		const target = path.join(this.rootFor(root), ...rel.split("/"));
		let stat: fs.Stats;
		try {
			stat = await fs.promises.lstat(target);
		} catch {
			return existing;
		}
		if (!stat.isFile()) return existing;
		const ino = String(stat.ino);
		const mtimeMs = Math.trunc(stat.mtimeMs);
		if (existing && !existing.deleted && existing.size === stat.size && existing.mtimeMs === mtimeMs && existing.ino === ino) {
			return existing;
		}
		let hash: string;
		try {
			hash = (await this.hashCache.hashFile(target, stat)).hash;
		} catch {
			return existing;
		}
		if (existing && !existing.deleted && existing.hash === hash) {
			this.db.touchStat(root, rel, { size: stat.size, mtimeMs, ino, mode: stat.mode & 0o777, hlc: this.db.nextHlc() });
			return this.db.get(root, rel);
		}
		const record = this.db.recordLocal({
			root,
			path: rel,
			hash,
			size: stat.size,
			mtimeMs,
			ino,
			mode: stat.mode & 0o777,
			ancestors: computeAncestors(existing, hash, this.opts.config.maxAncestors),
			hlc: this.db.nextHlc(),
		});
		return record;
	}

	private recordRemoteDisk(root: RootId, entry: FileEntry, target: string): void {
		this.db.applyRemote({ ...entry, root });
		try {
			const st = fs.lstatSync(target);
			this.db.touchStat(root, entry.path, {
				size: st.size,
				mtimeMs: Math.trunc(st.mtimeMs),
				ino: String(st.ino),
				mode: st.mode & 0o777,
				hlc: entry.hlc,
			});
		} catch {
			// Entry remains indexed even if the stat cannot be refreshed.
		}
	}

	private recordRemoteNoDisk(entry: FileEntry): void {
		this.db.applyRemote(entry);
	}

	private indexCopy(root: RootId, rel: string, hash: string, size: number, mode: number, mtimeMs: number): FileEntry {
		const record = this.db.recordLocal({
			root,
			path: rel,
			hash,
			size,
			mtimeMs,
			ino: null,
			mode,
			ancestors: [],
			hlc: this.db.nextHlc(),
		});
		return { ...record };
	}

	private rootFor(root: RootId): string {
		const dir = rootDir(this.opts.layout.roots, root);
		if (!dir) throw new Error(`unknown root ${root}`);
		return dir;
	}
}
