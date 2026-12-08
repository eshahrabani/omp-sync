import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveInside, safeRelPath } from "../shared/paths";
import { sha256File } from "./hash";

export type ApplyStatus = "APPLIED" | "CHANGED" | "DEFERRED" | "REJECTED";

export interface ApplyResult {
	status: ApplyStatus;
	target?: string;
	reason?: string;
}

function sleep(ms: number): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, ms);
	return promise;
}

async function lstatOrNull(target: string): Promise<fs.Stats | null> {
	try {
		return await fs.promises.lstat(target);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw err;
	}
}

/**
 * Reject a target whose parent chain below the root contains a symlink. The
 * root itself may be a symlink (PI_CONFIG_DIR pointing at a real directory).
 */
async function hasSymlinkParent(root: string, rel: string): Promise<boolean> {
	const segments = safeRelPath(rel)?.split("/") ?? [];
	let current = root;
	for (const segment of segments) {
		current = path.join(current, segment);
		let stat: fs.Stats;
		try {
			stat = await fs.promises.lstat(current);
		} catch {
			return false;
		}
		if (stat.isSymbolicLink()) return true;
	}
	return false;
}

export interface ApplyBytesOptions {
	rootDir: string;
	rel: string;
	bytes: Uint8Array;
	mode: number;
	mtimeMs: number;
	/** Hash the target must still have for the write to proceed. */
	expectedHash?: string | null;
	/** Wait briefly for an omp `.lock` file held on config files. */
	respectLock?: boolean;
	lockTimeoutMs?: number;
}

async function waitForLock(target: string, timeoutMs: number): Promise<void> {
	const lock = `${target}.lock`;
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		if (!fs.existsSync(lock)) return;
		await sleep(Math.min(100, Math.max(1, timeoutMs - (Date.now() - start))));
	}
}

/**
 * Write one file atomically, after re-validating the local content a reconcile
 * decision was made against. Returns APPLIED, CHANGED (retry required), or
 * REJECTED (unsafe path/target).
 */
export async function applyBytes(opts: ApplyBytesOptions): Promise<ApplyResult> {
	const target = resolveInside(opts.rootDir, opts.rel);
	if (!target) return { status: "REJECTED", reason: "unsafe path" };
	if (await hasSymlinkParent(opts.rootDir, opts.rel)) return { status: "REJECTED", target, reason: "symlink in path" };
	if (opts.respectLock) await waitForLock(target, opts.lockTimeoutMs ?? 5000);
	const existing = await lstatOrNull(target);
	if (existing && !existing.isFile()) return { status: "REJECTED", target, reason: "not a regular file" };
	if (opts.respectLock) await waitForLock(target, opts.lockTimeoutMs ?? 5000);
	const recheck = await lstatOrNull(target);
	if (opts.expectedHash !== undefined && opts.expectedHash !== null) {
		if (!recheck || !recheck.isFile()) return { status: "CHANGED", target, reason: "target disappeared" };
		const current = await sha256File(target);
		if (current !== opts.expectedHash) return { status: "CHANGED", target, reason: "target changed" };
	}
	try {
		await writeFileAtomic(target, opts.bytes, opts.mode, opts.mtimeMs);
	} catch (err) {
		return { status: "REJECTED", target, reason: err instanceof Error ? err.message : String(err) };
	}
	return { status: "APPLIED", target };
}

/**
 * fsync + rename an inode over the target. On Windows, EPERM/EEXIST from
 * rename-over-existing moves the old file aside first.
 */
export async function writeFileAtomic(target: string, bytes: Uint8Array, mode: number, mtimeMs: number): Promise<void> {
	const parent = path.dirname(target);
	await fs.promises.mkdir(parent, { recursive: true, mode: 0o700 });
	const temp = `${target}.omp-sync-tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
	const handle = await fs.promises.open(temp, "wx", mode & 0o777);
	try {
		await handle.writeFile(bytes);
		await handle.sync();
	} finally {
		await handle.close();
	}
	try {
		await fs.promises.rename(temp, target);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (process.platform === "win32" && (code === "EPERM" || code === "EEXIST")) {
			const aside = `${temp}.old`;
			await fs.promises.rename(target, aside);
			try {
				await fs.promises.rename(temp, target);
				await fs.promises.unlink(aside).catch(() => {});
			} catch (renameErr) {
				await fs.promises.rename(aside, target).catch(() => {});
				throw renameErr;
			}
		} else {
			await fs.promises.unlink(temp).catch(() => {});
			throw err;
		}
	}
	if (process.platform !== "win32") {
		try {
			await fs.promises.chmod(target, mode & 0o777);
		} catch {
			// Best effort; the content is already durable.
		}
	}
	const date = new Date(mtimeMs);
	await fs.promises.utimes(target, date, date).catch(() => {});
}

export interface DeleteOptions {
	rootDir: string;
	rel: string;
	expectedHash?: string | null;
	respectLock?: boolean;
	lockTimeoutMs?: number;
}

/** Delete a regular file after the same re-stat check as a write. */
export async function deleteLocal(opts: DeleteOptions): Promise<ApplyResult> {
	const target = resolveInside(opts.rootDir, opts.rel);
	if (!target) return { status: "REJECTED", reason: "unsafe path" };
	if (await hasSymlinkParent(opts.rootDir, opts.rel)) return { status: "REJECTED", target, reason: "symlink in path" };
	if (opts.respectLock) await waitForLock(target, opts.lockTimeoutMs ?? 5000);
	const existing = await lstatOrNull(target);
	if (!existing) return { status: "APPLIED", target };
	if (!existing.isFile()) return { status: "REJECTED", target, reason: "not a regular file" };
	if (opts.expectedHash !== undefined && opts.expectedHash !== null) {
		const current = await sha256File(target);
		if (current !== opts.expectedHash) return { status: "CHANGED", target, reason: "target changed" };
	}
	await fs.promises.unlink(target);
	await removeEmptyParents(opts.rootDir, target);
	return { status: "APPLIED", target };
}

async function removeEmptyParents(root: string, target: string): Promise<void> {
	const rootResolved = path.resolve(root);
	let current = path.dirname(target);
	while (current !== rootResolved && current.startsWith(`${rootResolved}${path.sep}`)) {
		try {
			const entries = await fs.promises.readdir(current);
			if (entries.length > 0) return;
			await fs.promises.rmdir(current);
		} catch {
			return;
		}
		current = path.dirname(current);
	}
}
