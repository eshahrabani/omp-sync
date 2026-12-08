import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { StateDb } from "./index";
import { sha256Bytes } from "./hash";

export interface ObjectPeer {
	url: string;
	headers?: Record<string, string>;
}

export interface ObjectGcOptions {
	now?: number;
	ttlMs?: number;
	maxBytes?: number;
}

export interface ObjectGcResult {
	deleted: number;
	kept: number;
	bytes: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_TTL = 30 * DAY_MS;
const DEFAULT_MAX_BYTES = 1024 * 1024 * 1024;

function isSessionPath(rel: string): boolean {
	return /(?:^|\/)agent\/sessions\//.test(rel);
}

/**
 * Content-addressed store of last-known file versions, used as the base for
 * three-way text merges. Only non-session, non-excluded files are eligible.
 */
export class ObjectStore {
	private readonly dir: string;
	private readonly db: StateDb;
	private readonly log: (event: string, fields?: Record<string, unknown>) => void;

	constructor(stateDir: string, db: StateDb, log?: (event: string, fields?: Record<string, unknown>) => void) {
		this.dir = path.join(stateDir, "objects");
		this.db = db;
		this.log = log ?? (() => {});
		fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
	}

	objectPath(hash: string): string {
		return path.join(this.dir, hash.slice(0, 2), hash);
	}

	shouldStore(rel: string, size: number, maxMergeBytes: number): boolean {
		return !isSessionPath(rel) && size <= maxMergeBytes;
	}

	putObject(hash: string, bytes: Uint8Array): void {
		if (!/^[0-9a-f]{64}$/.test(hash)) return;
		const target = this.objectPath(hash);
		if (fs.existsSync(target)) {
			this.db.recordObject(hash, bytes.byteLength);
			return;
		}
		fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
		const temp = `${target}.omp-sync-tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
		const fd = fs.openSync(temp, "wx", 0o600);
		try {
			fs.writeFileSync(fd, bytes);
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		fs.renameSync(temp, target);
		this.db.recordObject(hash, bytes.byteLength);
	}

	async putFile(hash: string, source: string): Promise<void> {
		this.putObject(hash, await fs.promises.readFile(source));
	}

	getObject(hash: string): Buffer | null {
		if (!/^[0-9a-f]{64}$/.test(hash)) return null;
		try {
			return fs.readFileSync(this.objectPath(hash));
		} catch {
			return null;
		}
	}

	hasObject(hash: string): boolean {
		return fs.existsSync(this.objectPath(hash));
	}

	/** Fetch an object from peer HTTP endpoints, verifying its content hash. */
	async fetchObjectFromPeers(hash: string, peers: ObjectPeer[]): Promise<Buffer | null> {
		for (const peer of peers) {
			try {
				const response = await fetch(`${peer.url.replace(/\/$/, "")}/object?hash=${encodeURIComponent(hash)}`, {
					headers: peer.headers,
					signal: AbortSignal.timeout(5000),
				});
				if (!response.ok) continue;
				const bytes = Buffer.from(await response.arrayBuffer());
				if (sha256Bytes(bytes) !== hash) {
					this.log("object_hash_mismatch", { hash, peer: peer.url });
					continue;
				}
				this.putObject(hash, bytes);
				return bytes;
			} catch (err) {
				this.log("object_fetch_failed", { hash, peer: peer.url, error: String(err) });
			}
		}
		return null;
	}

	async getOrFetch(hash: string, peers: ObjectPeer[]): Promise<Buffer | null> {
		const local = this.getObject(hash);
		if (local) return local;
		return this.fetchObjectFromPeers(hash, peers);
	}

	/**
	 * Delete unreferenced objects older than the TTL, then evict the oldest
	 * unreferenced objects until the store fits the byte cap.
	 */
	gc(opts: ObjectGcOptions = {}): ObjectGcResult {
		const now = opts.now ?? Date.now();
		const ttlMs = opts.ttlMs ?? DEFAULT_TTL;
		const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
		const referenced = new Set(this.db.referenceHashes());
		const rows = this.db.objectRows().sort((a, b) => a.createdAt - b.createdAt || a.hash.localeCompare(b.hash));
		let bytes = rows.reduce((sum, row) => sum + row.size, 0);
		let deleted = 0;
		let kept = 0;
		for (const row of rows) {
			const expired = now - row.createdAt > ttlMs;
			const overCap = bytes > maxBytes;
			if (!referenced.has(row.hash) && (expired || overCap)) {
				try {
					fs.unlinkSync(this.objectPath(row.hash));
				} catch {
					// already gone
				}
				this.db.deleteObjectRow(row.hash);
				bytes -= row.size;
				deleted += 1;
			} else {
				kept += 1;
			}
		}
		return { deleted, kept, bytes: Math.max(0, bytes) };
	}
}
