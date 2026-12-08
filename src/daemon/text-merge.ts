import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface MergeOutcome {
	ok: boolean;
	merged?: Buffer;
	reason?: string;
	conflictPath?: string;
}

function runGit(args: string[], timeoutMs: number): Promise<{ code: number | null; stdout: Buffer; stderr: string }> {
	const { promise, resolve } = Promise.withResolvers<{ code: number | null; stdout: Buffer; stderr: string }>();
	const child = spawn("git", args, { stdio: ["ignore", "pipe", "pipe"] });
	const chunks: Buffer[] = [];
	const errors: Buffer[] = [];
	let settled = false;
	const finish = (code: number | null) => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		resolve({ code, stdout: Buffer.concat(chunks), stderr: Buffer.concat(errors).toString("utf8") });
	};
	const timer = setTimeout(() => {
		try {
			child.kill("SIGKILL");
		} catch {
			// already exited
		}
		finish(null);
	}, timeoutMs);
	child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
	child.stderr?.on("data", (chunk: Buffer) => errors.push(chunk));
	child.on("error", () => finish(null));
	child.on("close", (code) => finish(code));
	return promise;
}

function sanitizeName(name: string): string {
	return name.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80);
}

/**
 * Three-way merge with `git merge-file --diff3`. Clean output is validated as
 * JSON for `.json` targets; conflicts and errors fall back to conflict copies.
 */
export async function threeWayMerge(opts: {
	local: Buffer;
	base: Buffer;
	remote: Buffer;
	rel: string;
	stateDir?: string;
	timeoutMs?: number;
}): Promise<MergeOutcome> {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-sync-merge-"));
	try {
		const localPath = path.join(dir, "local");
		const basePath = path.join(dir, "base");
		const remotePath = path.join(dir, "remote");
		fs.writeFileSync(localPath, opts.local, { mode: 0o600 });
		fs.writeFileSync(basePath, opts.base, { mode: 0o600 });
		fs.writeFileSync(remotePath, opts.remote, { mode: 0o600 });
		const result = await runGit(
			["merge-file", "-p", "--diff3", "-L", "local", "-L", "base", "-L", "remote", localPath, basePath, remotePath],
			opts.timeoutMs ?? 5000,
		);
		if (result.code === 0) {
			if (opts.rel.endsWith(".json")) {
				try {
					JSON.parse(result.stdout.toString("utf8"));
				} catch {
					return { ok: false, reason: "merged JSON is invalid" };
				}
			}
			return { ok: true, merged: result.stdout };
		}
		if (result.code === 1) {
			if (opts.stateDir) {
				try {
					const outDir = path.join(opts.stateDir, "merges");
					fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
					const conflictPath = path.join(outDir, `${Date.now()}-${sanitizeName(path.basename(opts.rel))}.txt`);
					fs.writeFileSync(conflictPath, result.stdout, { mode: 0o600 });
					return { ok: false, reason: "merge conflict", conflictPath };
				} catch {
					// fall through to plain conflict
				}
			}
			return { ok: false, reason: "merge conflict" };
		}
		if (result.code === null) return { ok: false, reason: result.stderr || "git merge-file unavailable or timed out" };
		return { ok: false, reason: `git merge-file exited ${result.code}` };
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}
