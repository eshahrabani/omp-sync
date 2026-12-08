import { describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import { controlEndpoint, requestControl } from "../src/daemon/control";
import { HistorySync, serializeExport } from "../src/daemon/history";
import { sha256Bytes } from "../src/daemon/hash";
import type { Layout } from "../src/shared/paths";

const MAIN = path.resolve(import.meta.dir, "..", "src", "daemon", "main.ts");
const TEST_TIMEOUT = 60_000;
const TOKEN = "integration-token";

interface Side {
	root: string;
	port: number;
	child: ChildProcess | null;
}

function tmp(prefix: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function freePort(): Promise<number> {
	const { promise, resolve } = Promise.withResolvers<number>();
	const server = net.createServer();
	server.listen(0, "127.0.0.1", () => {
		const address = server.address();
		const port = typeof address === "object" && address ? address.port : 0;
		server.close(() => resolve(port));
	});
	return promise;
}

function writeConfig(root: string, port: number, peerPort: number): void {
	fs.mkdirSync(path.join(root, "sync"), { recursive: true });
	const config = {
		version: 1,
		port,
		bind: "loopback",
		discover: false,
		peers: [`127.0.0.1:${peerPort}`],
		auth: "token",
		scanIntervalMs: 200,
		debounceMs: 20,
	};
	fs.writeFileSync(path.join(root, "sync", "config.json"), `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
}

function spawnSide(side: Side): ChildProcess {
	// The peer flag above is overridden by config peers; spawn with the real port only.
	return spawn(
		process.execPath,
		[
			MAIN,
			"--config-root",
			side.root,
			"--root",
			`config=${side.root}`,
			"--root",
			`data=${side.root}`,
			"--port",
			String(side.port),
			"--token",
			TOKEN,
			"--discover",
			"0",
		],
		{ env: { ...process.env, BUN_BE_BUN: "1" }, stdio: "ignore" },
	);
}

async function controlOf(side: Side, op: "status" | "conflicts" | "sync_now", extra: Record<string, unknown> = {}) {
	const response = await requestControl(controlEndpoint(path.join(side.root, "sync"), side.root), { id: "t", op, ...extra } as Parameters<typeof requestControl>[1], 3000);
	return response;
}

async function statusOf(side: Side): Promise<Record<string, unknown> | null> {
	const response = await controlOf(side, "status");
	return response?.ok ? (response.data as Record<string, unknown>) : null;
}

async function waitFor<T>(fn: () => Promise<T | null> | T | null, timeoutMs = 15000, label = "condition"): Promise<T> {
	const started = Date.now();
	for (;;) {
		try {
			const value = await fn();
			if (value !== null && value !== undefined) return value;
		} catch {
			// keep polling
		}
		if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
		await new Promise<void>((resolve) => setTimeout(resolve, 50));
	}
}

async function waitReady(side: Side): Promise<void> {
	await waitFor(() => statusOf(side), 15000, `${side.root} status`);
	await waitFor(
		async () => {
			const status = await statusOf(side);
			const peers = (status?.peers as { connected: boolean }[] | undefined) ?? [];
			return peers.some((peer) => peer.connected) ? status : null;
		},
		15000,
		`${side.root} peer connection`,
	);
}

async function stopSide(side: Side): Promise<void> {
	const child = side.child;
	if (!child || child.exitCode !== null) return;
	child.kill("SIGTERM");
	const exited = await Promise.race([
		new Promise<boolean>((resolve) => child.once("exit", () => resolve(true))),
		new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5000)),
	]);
	if (!exited) child.kill("SIGKILL");
	side.child = null;
}

async function startSide(side: Side, awaitPeer = true): Promise<void> {
	side.child = spawnSide(side);
	if (awaitPeer) {
		await waitReady(side);
	} else {
		await waitFor(() => statusOf(side), 15000, `${side.root} status`);
	}
}

async function stopAll(sides: Side[]): Promise<void> {
	for (const side of sides) await stopSide(side);
}

function pathOf(side: Side, rel: string): string {
	return path.join(side.root, ...rel.split("/"));
}

function writeFile(side: Side, rel: string, content: string | Buffer, mode?: number): void {
	const file = pathOf(side, rel);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, content);
	if (mode !== undefined) fs.chmodSync(file, mode);
}

async function waitForContent(side: Side, rel: string, expected: Buffer | string, timeoutMs = 15000): Promise<void> {
	const bytes = Buffer.isBuffer(expected) ? expected : Buffer.from(expected);
	await waitFor(() => {
		try {
			return fs.readFileSync(pathOf(side, rel)).equals(bytes) ? true : null;
		} catch {
			return null;
		}
	}, timeoutMs, `${rel} on ${side.root}`);
}

async function waitForMissing(side: Side, rel: string, timeoutMs = 15000): Promise<void> {
	await waitFor(() => (fs.existsSync(pathOf(side, rel)) ? null : true), timeoutMs, `${rel} removed on ${side.root}`);
}

function titleSlot(title: string, updatedAt: string): Buffer {
	const base = JSON.stringify({ type: "title", v: 1, title, source: "auto", updatedAt, pad: "" });
	const pad = 256 - 1 - base.length;
	return Buffer.from(`${JSON.stringify({ type: "title", v: 1, title, source: "auto", updatedAt, pad: " ".repeat(pad) })}\n`);
}

function entryLine(id: string, parentId: string | null, timestamp: string, text: string): string {
	return JSON.stringify({ id, parentId, timestamp, type: "message", text });
}

function sessionBytes(entries: string[], title = "Session", updatedAt = "2026-01-01T00:00:00.000Z"): Buffer {
	const header = JSON.stringify({ type: "session", version: 3, id: "session-1", cwd: "/work" });
	const parts: Buffer[] = [titleSlot(title, updatedAt), Buffer.from(`${header}\n`)];
	for (const entry of entries) parts.push(Buffer.from(`${entry}\n`));
	return Buffer.concat(parts);
}

function historyLayout(root: string): Layout {
	return { home: root, configRoot: root, dataRoot: root, stateDir: path.join(root, "sync"), roots: [{ id: "config", dir: root }] };
}

function seedHistory(root: string, rows: { prompt: string; created_at: number; use_count: number }[]): void {
	const file = path.join(root, "agent", "history.db");
	if (!fs.existsSync(file)) {
		const history = new HistorySync({ layout: historyLayout(root) });
		history.mergeExport("config:agent/history.db", serializeExport({ version: 1, history: [], titles: [], recaps: [] }));
		history.stop();
	}
	const db = new Database(file);
	try {
		for (const row of rows) {
			db.query("INSERT INTO history (prompt, created_at, cwd, session_id, use_count) VALUES (?,?,?,?,?)").run(
				row.prompt,
				row.created_at,
				"/work",
				null,
				row.use_count,
			);
		}
	} finally {
		db.close();
	}
}

function historyRows(root: string): { prompt: string; use_count: number; created_at: number }[] {
	const file = path.join(root, "agent", "history.db");
	const db = new Database(file);
	try {
		return db.query("SELECT prompt, use_count, created_at FROM history ORDER BY prompt").all() as {
			prompt: string;
			use_count: number;
			created_at: number;
		}[];
	} finally {
		db.close();
	}
}

async function makePair(): Promise<{ a: Side; b: Side }> {
	const [portA, portB] = await Promise.all([freePort(), freePort()]);
	const a: Side = { root: tmp("omp-sync-int-a-"), port: portA, child: null };
	const b: Side = { root: tmp("omp-sync-int-b-"), port: portB, child: null };
	writeConfig(a.root, portA, portB);
	writeConfig(b.root, portB, portA);
	a.child = spawnSide(a);
	b.child = spawnSide(b);
	await waitReady(a);
	await waitReady(b);
	return { a, b };
}

async function conflictCount(side: Side): Promise<number> {
	const response = await controlOf(side, "conflicts");
	return Array.isArray(response?.data) ? (response?.data as unknown[]).length : 0;
}

describe("two-daemon integration", () => {
	test(
		"replicates files, edits, deletions, blobs, and session appends",
		async () => {
			const { a, b } = await makePair();
			try {
				writeFile(a, "agent/config.yml", "model: one\n", 0o600);
				writeFile(a, "agent/skills/demo/SKILL.md", "# Demo\n");
				const blob = Buffer.from("blob payload");
				const blobHash = sha256Bytes(blob);
				writeFile(a, `agent/blobs/${blobHash}`, blob);
				const session = sessionBytes([entryLine("e1", null, "2026-01-01T00:00:01.000Z", "one")]);
				writeFile(a, "agent/sessions/-p/s.jsonl", session);

				await waitForContent(b, "agent/config.yml", "model: one\n");
				await waitForContent(b, "agent/skills/demo/SKILL.md", "# Demo\n");
				await waitForContent(b, `agent/blobs/${blobHash}`, blob);
				await waitForContent(b, "agent/sessions/-p/s.jsonl", session);

				writeFile(a, "agent/config.yml", "model: two\n", 0o600);
				await waitForContent(b, "agent/config.yml", "model: two\n");

				fs.unlinkSync(pathOf(a, "agent/skills/demo/SKILL.md"));
				await waitForMissing(b, "agent/skills/demo/SKILL.md");

				const appended = Buffer.concat([
					session,
					Buffer.from(`${entryLine("e2", "e1", "2026-01-01T00:00:02.000Z", "two")}\n`),
				]);
				fs.appendFileSync(pathOf(a, "agent/sessions/-p/s.jsonl"), appended.subarray(session.length));
				await waitFor(() => {
					try {
						const remote = fs.readFileSync(pathOf(b, "agent/sessions/-p/s.jsonl"), "utf8");
						return remote.includes('"id":"e2"') ? true : null;
					} catch {
						return null;
					}
				}, 15000, "session append");
				const finalStatus = await statusOf(b);
				expect((finalStatus?.sync as { conflicts: number }).conflicts).toBe(0);
			} finally {
				await stopAll([a, b]);
			}
		},
		TEST_TIMEOUT,
	);

	test(
		"creates conflict copies for concurrent edits and converges after resolve",
		async () => {
			const { a, b } = await makePair();
			try {
				writeFile(a, "agent/config.yml", "value: base\n", 0o644);
				await waitForContent(b, "agent/config.yml", "value: base\n");

				await stopSide(b);
				writeFile(a, "agent/config.yml", "value: from-a\n", 0o644);
				writeFile(b, "agent/config.yml", "value: from-b\n", 0o644);
				await startSide(b);

				await waitFor(async () => ((await conflictCount(a)) > 0 ? true : null), 20000, "conflict on A");
				await waitFor(async () => ((await conflictCount(b)) > 0 ? true : null), 20000, "conflict on B");
				const copiesA = fs.readdirSync(path.join(a.root, "agent")).filter((name) => name.includes("sync-conflict"));
				expect(copiesA.length).toBeGreaterThanOrEqual(1);
				expect(copiesA[0]).toMatch(/^config\.sync-conflict-[0-9a-f]{16}\.yml$/);

				const resolved = await requestControl(
					controlEndpoint(path.join(a.root, "sync"), a.root),
					{ id: "r", op: "resolve", root: "config", path: "agent/config.yml", resolution: "keep-local" },
					5000,
				);
				expect(resolved?.ok).toBe(true);
				await waitForContent(b, "agent/config.yml", "value: from-a\n", 20000);
				await waitFor(async () => ((await conflictCount(a)) === 0 && (await conflictCount(b)) === 0 ? true : null), 20000, "conflicts resolved");

				const file = pathOf(a, "agent/config.yml");
				const before = fs.readFileSync(file);
				const copiesBefore = fs.readdirSync(path.join(a.root, "agent")).filter((name) => name.includes("sync-conflict")).length;
				await stopAll([a, b]);
				await startSide(a, false);
				await startSide(b);
				await waitReady(a);
				await waitForContent(b, "agent/config.yml", before);
				await waitFor(async () => ((await conflictCount(a)) === 0 && (await conflictCount(b)) === 0 ? true : null), 20000, "no conflicts after restart");
				const copiesAfter = fs.readdirSync(path.join(a.root, "agent")).filter((name) => name.includes("sync-conflict")).length;
				expect(copiesAfter).toBe(copiesBefore);
				const status = await statusOf(a);
				expect((status?.sync as { pending: number }).pending).toBe(0);
			} finally {
				await stopAll([a, b]);
			}
		},
		TEST_TIMEOUT,
	);


	test(
		"ignoring a machine disconnects it and blocks reconnect until allowed",
		async () => {
			const { a, b } = await makePair();
			try {
				const configPath = path.join(a.root, "sync", "config.json");
				const config = JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>;
				config.ignorePeers = [`127.0.0.1:${b.port}`];
				fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
				const reload = await requestControl(controlEndpoint(path.join(a.root, "sync"), a.root), { id: "r", op: "reload" }, 5000);
				expect(reload?.ok).toBe(true);
				await waitFor(
					async () => {
						const status = await statusOf(a);
						const peers = (status?.peers as { connected: boolean }[] | undefined) ?? [];
						return peers.every((peer) => !peer.connected) ? true : null;
					},
					15000,
					"ignored peer disconnected",
				);
				await new Promise<void>((resolve) => setTimeout(resolve, 1200));
				const blocked = await statusOf(a);
				expect(((blocked?.peers as { connected: boolean }[] | undefined) ?? []).every((peer) => !peer.connected)).toBe(true);

				config.ignorePeers = [];
				fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
				expect((await requestControl(controlEndpoint(path.join(a.root, "sync"), a.root), { id: "r2", op: "reload" }, 5000))?.ok).toBe(true);
				await waitFor(
					async () => {
						const status = await statusOf(a);
						const peers = (status?.peers as { connected: boolean }[] | undefined) ?? [];
						return peers.some((peer) => peer.connected) ? true : null;
					},
					15000,
					"peer reconnects after unblock",
				);
			} finally {
				await stopAll([a, b]);
			}
		},
		TEST_TIMEOUT,
	);

	test(
		"cleanly merges disjoint edits made while disconnected, syncs history, and rejects bad requests",
		async () => {
			const { a, b } = await makePair();
			try {
				const base = "l1\nb2\nl3\nl4\nb5\nl6\n";
				writeFile(a, "agent/config.yml", base);
				await waitForContent(b, "agent/config.yml", base);

				await stopAll([a, b]);
				writeFile(a, "agent/config.yml", "l1\nl2\nl3\nl4\nb5\nl6\n");
				writeFile(b, "agent/config.yml", "l1\nb2\nl3\nl4\nr5\nl6\n");
				await startSide(a, false);
				await startSide(b);
				await waitReady(a);

				const merged = "l1\nl2\nl3\nl4\nr5\nl6\n";
				await waitForContent(a, "agent/config.yml", merged, 20000);
				await waitForContent(b, "agent/config.yml", merged, 20000);
				expect(await conflictCount(a)).toBe(0);
				expect(await conflictCount(b)).toBe(0);

				seedHistory(a.root, [{ prompt: "alpha", created_at: 100, use_count: 1 }]);
				seedHistory(b.root, [{ prompt: "beta", created_at: 50, use_count: 2 }]);
				await waitFor(() => {
					const rowsA = historyRows(a.root).map((row) => row.prompt);
					const rowsB = historyRows(b.root).map((row) => row.prompt);
					return rowsA.includes("alpha") && rowsA.includes("beta") && rowsB.includes("alpha") && rowsB.includes("beta")
						? true
						: null;
				}, 20000, "history merge");
				const db = new Database(path.join(b.root, "agent", "history.db"));
				const match = db.query("SELECT prompt FROM history_fts WHERE history_fts MATCH 'alpha'").all();
				db.close();
				expect(match).toEqual([{ prompt: "alpha" }]);

				const badTraversal = await fetch(
					`http://127.0.0.1:${a.port}/file?root=config&path=${encodeURIComponent("../outside")}&hash=${"a".repeat(64)}`,
					{ headers: { authorization: `Bearer ${TOKEN}` } },
				);
				expect(badTraversal.status).toBe(400);
				const unauthorized = await fetch(`http://127.0.0.1:${a.port}/manifest?root=config`);
				expect(unauthorized.status).toBe(401);
				const wrongToken = await fetch(`http://127.0.0.1:${a.port}/manifest?root=config`, {
					headers: { authorization: "Bearer wrong" },
				});
				expect(wrongToken.status).toBe(401);
				const health = await fetch(`http://127.0.0.1:${a.port}/health`, {
					headers: { authorization: `Bearer ${TOKEN}` },
				});
				expect(health.status).toBe(200);
			} finally {
				await stopAll([a, b]);
			}
		},
		TEST_TIMEOUT,
	);
});

describe("integration harness", () => {
	test("does not leave stray daemons", async () => {
		const { a, b } = await makePair();
		await stopAll([a, b]);
		expect(a.child).toBeNull();
		expect(b.child).toBeNull();
		expect(fs.existsSync(controlEndpoint(path.join(a.root, "sync"), a.root))).toBe(false);
	}, TEST_TIMEOUT);
});
