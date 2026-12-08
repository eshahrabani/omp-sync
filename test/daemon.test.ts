import { describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { controlEndpoint, requestControl } from "../src/daemon/control";
import { readStatus } from "../src/daemon/status";
import { VERSION } from "../src/shared/version";

const MAIN = path.resolve(import.meta.dir, "..", "src", "daemon", "main.ts");
const TEST_TIMEOUT = 60_000;

function tmp(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "omp-sync-daemon-"));
}

function writeConfig(root: string, overrides: Record<string, unknown> = {}): void {
	const stateDir = path.join(root, "sync");
	fs.mkdirSync(stateDir, { recursive: true });
	const config = {
		version: 1,
		port: 0,
		bind: "loopback",
		auth: "token",
		discover: false,
		peers: [],
		scanIntervalMs: 250,
		debounceMs: 50,
		...overrides,
	};
	fs.writeFileSync(path.join(stateDir, "config.json"), `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
}

function spawnDaemon(root: string, extra: string[] = [], token = "test-token"): ChildProcess {
	return spawn(
		process.execPath,
		[
			MAIN,
			"--config-root",
			root,
			"--root",
			`config=${root}`,
			"--root",
			`data=${root}`,
			"--token",
			token,
			"--port",
			"0",
			...extra,
		],
		{ env: { ...process.env, BUN_BE_BUN: "1" }, stdio: "ignore" },
	);
}

/** Real process startup needs polling; keep the interval short and bounded. */
async function waitFor<T>(fn: () => Promise<T | null> | T | null, timeoutMs = 10_000): Promise<T> {
	const started = Date.now();
	for (;;) {
		try {
			const value = await fn();
			if (value !== null && value !== undefined) return value;
		} catch {
			// keep polling
		}
		if (Date.now() - started > timeoutMs) throw new Error("timed out waiting for daemon");
		await new Promise<void>((resolve) => setTimeout(resolve, 50));
	}
}

async function status(root: string): Promise<Record<string, unknown> | null> {
	const response = await requestControl(controlEndpoint(path.join(root, "sync"), root), { id: "t", op: "status" }, 800);
	return response?.ok ? (response.data as Record<string, unknown>) : null;
}

async function control(root: string, op: Parameters<typeof requestControl>[1]["op"], extra: Record<string, unknown> = {}) {
	const response = await requestControl(
		controlEndpoint(path.join(root, "sync"), root),
		{ id: "t", op, ...extra } as Parameters<typeof requestControl>[1],
		5000,
	);
	return response;
}

async function stopChild(child: ChildProcess): Promise<void> {
	if (child.exitCode !== null) return;
	child.kill("SIGTERM");
	const exited = await Promise.race([
		new Promise<boolean>((resolve) => child.once("exit", () => resolve(true))),
		new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5000)),
	]);
	if (!exited) child.kill("SIGKILL");
}

describe("daemon lifecycle", () => {
	test(
		"starts, reports status, and acts as a singleton",
		async () => {
			const root = tmp();
			writeConfig(root);
			const first = spawnDaemon(root);
			try {
				const live = await waitFor(() => status(root));
				expect(live.pid).toBe(first.pid as number);
				expect(live.version).toBe(VERSION);
				expect(live.bind).toMatch(/^127\.0\.0\.1:\d+$/);

				const second = spawnDaemon(root);
				const code = await new Promise<number | null>((resolve) => second.once("exit", (value) => resolve(value)));
				expect(code).toBe(0);
				expect((await status(root))?.pid).toBe(first.pid as number);
			} finally {
				await stopChild(first);
			}
		},
		TEST_TIMEOUT,
	);

	test(
		"supports control operations and clean shutdown",
		async () => {
			const root = tmp();
			writeConfig(root);
			const child = spawnDaemon(root, [], "shared-token");
			try {
				await waitFor(() => status(root));
				const pair = await control(root, "pair");
				expect(pair?.ok).toBe(true);
				const payload = (pair?.data as { payload: string }).payload;
				expect(payload.startsWith("omp-sync://")).toBe(true);
				const decoded = JSON.parse(Buffer.from(payload.slice("omp-sync://".length), "base64url").toString()) as {
					token: string;
					host: string;
					port: number;
				};
				expect(decoded.token).toBe("shared-token");
				expect(decoded.port).toBeGreaterThan(0);

				expect((await control(root, "conflicts"))?.data).toEqual([]);
				expect((await control(root, "resolve", { root: "config", path: "nope", resolution: "keep-local" }))?.ok).toBe(false);
				expect((await control(root, "sync_now"))?.ok).toBe(true);

				expect((await control(root, "pause"))?.ok).toBe(true);
				expect((await status(root))?.paused).toBe(true);
				expect((await control(root, "resume"))?.ok).toBe(true);
				expect((await status(root))?.paused).toBe(false);

				const doctor = await control(root, "doctor");
				expect(doctor?.ok).toBe(true);
				const checks = doctor?.data as { check: string; ok: boolean }[];
				expect(checks.some((check) => check.check === "config" && check.ok)).toBe(true);
				expect(checks.some((check) => check.check === "state-dir" && check.ok)).toBe(true);

				const stop = await control(root, "stop");
				expect(stop?.ok).toBe(true);
				const code = await new Promise<number | null>((resolve) => child.once("exit", (value) => resolve(value)));
				expect(code).toBe(0);
				expect(fs.existsSync(controlEndpoint(path.join(root, "sync"), root))).toBe(false);
			} finally {
				await stopChild(child);
			}
		},
		TEST_TIMEOUT,
	);

	test(
		"config reload keeps serving on valid changes and reports parse errors",
		async () => {
			const root = tmp();
			writeConfig(root);
			const child = spawnDaemon(root);
			try {
				await waitFor(() => status(root));
				fs.writeFileSync(path.join(root, "sync", "config.json"), "{ not json");
				const bad = await control(root, "reload");
				expect(bad?.ok).toBe(false);
				expect(String(bad?.error)).toContain("config parse");
				expect(await status(root)).not.toBeNull();

				writeConfig(root, { scanIntervalMs: 333, debounceMs: 25 });
				const good = await control(root, "reload");
				expect(good?.ok).toBe(true);
				await waitFor(() => status(root));
			} finally {
				await stopChild(child);
			}
		},
		TEST_TIMEOUT,
	);

	test(
		"restart preserves the index and creates no duplicate conflicts",
		async () => {
			const root = tmp();
			writeConfig(root);
			let child = spawnDaemon(root);
			try {
				await waitFor(() => status(root));
				const file = path.join(root, "agent", "config.yml");
				fs.mkdirSync(path.dirname(file), { recursive: true });
				fs.writeFileSync(file, "model: x\n");
				await waitFor(async () => {
					const live = await status(root);
					return (live?.sync as { files?: number } | undefined)?.files ? live : null;
				});
				const before = await status(root);
				const files = (before?.sync as { files: number }).files;
				expect(files).toBeGreaterThanOrEqual(1);
				await stopChild(child);

				child = spawnDaemon(root);
				const after = await waitFor(() => status(root));
				expect((after.sync as { files: number }).files).toBe(files);
				expect((after.sync as { conflicts: number }).conflicts).toBe(0);
				expect((after.peers as unknown[]).length).toBe(0);
			} finally {
				await stopChild(child);
			}
		},
		TEST_TIMEOUT,
	);

	test(
		"the status file is readable and matches the control view",
		async () => {
			const root = tmp();
			writeConfig(root);
			const child = spawnDaemon(root);
			try {
				const live = await waitFor(() => status(root));
				const file = readStatus(path.join(root, "sync"));
				expect(file?.pid).toBe(live.pid as number);
				expect(file?.nodeId).toBe(live.nodeId as string);
			} finally {
				await stopChild(child);
			}
		},
		TEST_TIMEOUT,
	);
});
