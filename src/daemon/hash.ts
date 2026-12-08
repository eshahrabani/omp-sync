import { createHash } from "node:crypto";
import fs from "node:fs";

export const CHUNK = 1024 * 1024;
export const EDGE = 4096;

interface BunHasher {
	update(data: Uint8Array): void;
	digest(encoding: "hex"): string;
	copy(): BunHasher;
}

function newBunHasher(): BunHasher | null {
	// The Bun global is absent from Node's lib types; read it through one narrow shape.
	const bun: { CryptoHasher?: new (algo: string) => unknown } | undefined = (
		globalThis as unknown as { Bun?: { CryptoHasher?: new (algo: string) => unknown } }
	).Bun;
	const Ctor = bun?.CryptoHasher;
	if (typeof Ctor !== "function") return null;
	try {
		return new Ctor("sha256") as BunHasher;
	} catch {
		return null;
	}
}

export function sha256Bytes(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

export interface HashStat {
	size: number;
	mtimeMs: number;
	ino: string;
	mode: number;
}

export interface HashResult extends HashStat {
	hash: string;
	headHash: string;
	tailHash: string;
	appendOnly: boolean;
	baseSize: number | null;
}

interface CacheEntry extends HashResult {
	hasher: BunHasher | null;
}

async function readRange(path: string, start: number, end: number): Promise<Buffer> {
	if (end <= start) return Buffer.alloc(0);
	const handle = await fs.promises.open(path, "r");
	try {
		const buf = Buffer.allocUnsafe(end - start);
		let offset = 0;
		while (offset < buf.length) {
			const { bytesRead } = await handle.read(buf, offset, buf.length - offset, start + offset);
			if (bytesRead === 0) break;
			offset += bytesRead;
		}
		return offset === buf.length ? buf : buf.subarray(0, offset);
	} finally {
		await handle.close();
	}
}

interface FullHash {
	hash: string;
	headHash: string;
	tailHash: string;
	hasher: BunHasher | null;
	size: number;
	stat: fs.Stats;
}

async function hashFull(path: string, keepHasher: boolean): Promise<FullHash> {
	for (let attempt = 0; attempt < 3; attempt++) {
		const before = await fs.promises.lstat(path);
		const nodeHash = createHash("sha256");
		const bunHasher = keepHasher ? newBunHasher() : null;
		let head = Buffer.alloc(0);
		let tail = Buffer.alloc(0);
		let total = 0;
		const handle = await fs.promises.open(path, "r");
		try {
			const buf = Buffer.allocUnsafe(CHUNK);
			for (;;) {
				const { bytesRead } = await handle.read(buf, 0, CHUNK, null);
				if (bytesRead === 0) break;
				const chunk = buf.subarray(0, bytesRead);
				nodeHash.update(chunk);
				bunHasher?.update(chunk);
				if (head.length < EDGE) head = Buffer.concat([head, chunk.subarray(0, EDGE - head.length)]);
				if (chunk.length >= EDGE) {
					tail = Buffer.from(chunk.subarray(chunk.length - EDGE));
				} else {
					tail = Buffer.concat([tail, chunk]);
					if (tail.length > EDGE) tail = tail.subarray(tail.length - EDGE);
				}
				total += bytesRead;
			}
		} finally {
			await handle.close();
		}
		const after = await fs.promises.lstat(path);
		const stable = after.size === total && after.ino === before.ino;
		if (!stable && attempt < 2) continue;
		return {
			hash: nodeHash.digest("hex"),
			headHash: sha256Bytes(head),
			tailHash: sha256Bytes(tail),
			hasher: bunHasher,
			size: total,
			stat: after,
		};
	}
	throw new Error(`unstable file while hashing: ${path}`);
}

function toIno(stat: fs.Stats): string {
	return String(stat.ino);
}

/**
 * Content-addressed hash cache with a resumable append path for JSONL session
 * files. Every digest is taken from a copy of the hasher; the retained hasher
 * can be extended by a later append.
 */
export class HashCache {
	private readonly entries = new Map<string, CacheEntry>();

	get size(): number {
		return this.entries.size;
	}

	/** Stat-level equality against the cached result (no read needed). */
	lookup(path: string, stat: fs.Stats): HashResult | null {
		const prev = this.entries.get(path);
		if (!prev) return null;
		if (prev.size !== stat.size || prev.ino !== toIno(stat)) return null;
		if (prev.mtimeMs !== Math.trunc(stat.mtimeMs)) return null;
		// The content is identical; surface the current stat so callers never
		// persist a stale mode.
		return { ...prev, size: stat.size, mtimeMs: Math.trunc(stat.mtimeMs), ino: toIno(stat), mode: stat.mode & 0o777 };
	}

	async hashFile(path: string, stat?: fs.Stats): Promise<HashResult> {
		const st = stat ?? (await fs.promises.lstat(path));
		const cached = this.lookup(path, st);
		if (cached) return { ...cached, appendOnly: false, baseSize: null };
		const prev = this.entries.get(path);
		const isJsonl = path.endsWith(".jsonl");
		if (isJsonl && prev && prev.hasher && prev.size < st.size && prev.ino === toIno(st) && prev.size >= 0) {
			const appended = await this.tryAppend(path, prev, st);
			if (appended) return appended;
		}
		const full = await hashFull(path, isJsonl);
		const result: HashResult = {
			hash: full.hash,
			headHash: full.headHash,
			tailHash: full.tailHash,
			size: full.size,
			mtimeMs: Math.trunc(full.stat.mtimeMs),
			ino: toIno(full.stat),
			mode: full.stat.mode & 0o777,
			appendOnly: false,
			baseSize: null,
		};
		this.entries.set(path, { ...result, hasher: full.hasher });
		return result;
	}

	private async tryAppend(path: string, prev: CacheEntry, st: fs.Stats): Promise<HashResult | null> {
		try {
			const headLen = Math.min(EDGE, prev.size);
			if (headLen > 0) {
				const head = await readRange(path, 0, headLen);
				if (sha256Bytes(head) !== prev.headHash) return null;
				const tailStart = prev.size - headLen;
				const tail = await readRange(path, tailStart, prev.size);
				if (sha256Bytes(tail) !== prev.tailHash) return null;
			}
			const hasher = prev.hasher?.copy();
			if (!hasher) return null;
			const handle = await fs.promises.open(path, "r");
			let pos = prev.size;
			try {
				const buf = Buffer.allocUnsafe(CHUNK);
				while (pos < st.size) {
					const want = Math.min(CHUNK, st.size - pos);
					const { bytesRead } = await handle.read(buf, 0, want, pos);
					if (bytesRead === 0) break;
					hasher.update(buf.subarray(0, bytesRead));
					pos += bytesRead;
				}
			} finally {
				await handle.close();
			}
			const digest = hasher.copy().digest("hex");
			const tailStart = Math.max(0, st.size - EDGE);
			const tail = await readRange(path, tailStart, st.size);
			const result: HashResult = {
				hash: digest,
				headHash: prev.headHash,
				tailHash: sha256Bytes(tail),
				size: st.size,
				mtimeMs: Math.trunc(st.mtimeMs),
				ino: toIno(st),
				mode: st.mode & 0o777,
				appendOnly: true,
				baseSize: prev.size,
			};
			this.entries.set(path, { ...result, hasher });
			return result;
		} catch {
			return null;
		}
	}
}

export async function sha256File(path: string): Promise<string> {
	return (await hashFull(path, false)).hash;
}
