import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultConfig } from "../src/shared/config";
import { createExcludeMatcher } from "../src/shared/exclude";
import { type Layout } from "../src/shared/paths";
import { Scanner, type LocalChange } from "../src/daemon/scanner";
import { StateDb } from "../src/daemon/index";
import { sha256File } from "../src/daemon/hash";

interface Harness {
	root: string;
	layout: Layout;
	db: StateDb;
	scanner: Scanner;
	events: LocalChange[];
}

function harness(opts: { deferYoungJsonl?: boolean; maxAncestors?: number } = {}): Harness {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-sync-scan-"));
	const stateDir = path.join(root, "sync");
	const layout: Layout = {
		home: root,
		configRoot: root,
		dataRoot: root,
		stateDir,
		roots: [
			{ id: "config", dir: root },
			{ id: "data", dir: root },
		],
	};
	const config = { ...defaultConfig(), maxAncestors: opts.maxAncestors ?? 8, debounceMs: 0 };
	const db = new StateDb(path.join(stateDir, "state.db"), { nodeId: "n1", maxAncestors: config.maxAncestors });
	const events: LocalChange[] = [];
	const scanner = new Scanner({
		layout,
		config,
		db,
		exclude: createExcludeMatcher([], false),
		onLocal: (e) => events.push(e),
		deferYoungJsonl: opts.deferYoungJsonl ?? false,
	});
	return { root, layout, db, scanner, events };
}

function write(root: string, rel: string, content: string | Buffer): string {
	const abs = path.join(root, ...rel.split("/"));
	fs.mkdirSync(path.dirname(abs), { recursive: true });
	fs.writeFileSync(abs, content);
	return abs;
}

function bump(abs: string, secondsAgo: number): void {
	const t = new Date(Date.now() - secondsAgo * 1000);
	fs.utimesSync(abs, t, t);
}

describe("Scanner", () => {
	test("indexes new files under their semantic root and emits a change", async () => {
		const h = harness();
		const abs = write(h.root, "agent/config.yml", "model: x\n");
		bump(abs, 10);
		const result = await h.scanner.scanAll();
		expect(result.changes).toBe(1);
		expect(h.events).toHaveLength(1);
		expect(h.events[0].entry.root).toBe("config");
		expect(h.events[0].entry.hash).toBe(await sha256File(abs));
		expect(h.db.get("config", "agent/config.yml")?.hash).toBe(h.events[0].entry.hash);
		h.scanner.stop();
		h.db.close();
	});

	test("labels session data as data even on a shared config root", async () => {
		const h = harness();
		const session = write(h.root, "agent/sessions/-p/s.jsonl", '{"type":"session"}\n');
		const config = write(h.root, "agent/config.yml", "a: 1\n");
		bump(session, 10);
		bump(config, 10);
		await h.scanner.scanAll();
		expect(h.db.get("data", "agent/sessions/-p/s.jsonl")?.hash).toBeTruthy();
		expect(h.db.get("config", "agent/config.yml")?.hash).toBeTruthy();
		expect(h.db.all("config").map((r) => r.path)).toEqual(["agent/config.yml"]);
		expect(h.db.all("data").map((r) => r.path)).toEqual(["agent/sessions/-p/s.jsonl"]);
		h.scanner.stop();
		h.db.close();
	});

	test("records the previous hash as an ancestor on modification", async () => {
		const h = harness({ maxAncestors: 4 });
		const abs = write(h.root, "agent/skills/demo/SKILL.md", "one\n");
		bump(abs, 20);
		await h.scanner.scanAll();
		const first = h.db.get("config", "agent/skills/demo/SKILL.md");
		write(h.root, "agent/skills/demo/SKILL.md", "two\n");
		bump(abs, 10);
		await h.scanner.scanAll();
		const second = h.db.get("config", "agent/skills/demo/SKILL.md");
		expect(second?.ancestors[0]).toBe(first?.hash);
		expect(h.events.at(-1)?.entry.hash).toBe(second?.hash as string);
		h.scanner.stop();
		h.db.close();
	});

	test("emits a metadata-only change when mode changes without content", async () => {
		const h = harness();
		const abs = write(h.root, "agent/config.yml", "same\n");
		bump(abs, 10);
		await h.scanner.scanAll();
		const before = h.db.get("config", "agent/config.yml");
		fs.chmodSync(abs, 0o600);
		await h.scanner.scanAll();
		const after = h.db.get("config", "agent/config.yml");
		expect(after?.hash).toBe(before?.hash as string);
		expect(after?.mode).toBe(0o600);
		expect(h.events.at(-1)?.metadataOnly).toBe(true);
		h.scanner.stop();
		h.db.close();
	});

	test("tombstones files deleted between full scans", async () => {
		const h = harness();
		const abs = write(h.root, "agent/mcp.json", "{}\n");
		bump(abs, 10);
		await h.scanner.scanAll();
		fs.unlinkSync(abs);
		await h.scanner.scanAll();
		const row = h.db.get("config", "agent/mcp.json");
		expect(row?.deleted).toBe(true);
		expect(h.events.at(-1)?.entry.deleted).toBe(true);
		h.scanner.stop();
		h.db.close();
	});

	test("an unreadable subtree suppresses deletion reconciliation", async () => {
		if (process.platform === "win32" || process.getuid?.() === 0) return;
		const h = harness();
		const removable = write(h.root, "agent/a.txt", "a\n");
		const nested = write(h.root, "agent/locked/b.txt", "b\n");
		bump(removable, 10);
		bump(nested, 10);
		await h.scanner.scanAll();
		expect(h.db.get("config", "agent/locked/b.txt")).toBeTruthy();
		fs.unlinkSync(removable);
		fs.chmodSync(path.join(h.root, "agent", "locked"), 0o000);
		try {
			await h.scanner.scanAll();
			expect(h.db.get("config", "agent/a.txt")?.deleted).toBe(false);
			expect(h.db.get("config", "agent/locked/b.txt")?.deleted).toBe(false);
		} finally {
			fs.chmodSync(path.join(h.root, "agent", "locked"), 0o700);
		}
		h.scanner.stop();
		h.db.close();
	});

	test("never indexes a blob whose name is not its content hash", async () => {
		const h = harness();
		const good = "a".repeat(64);
		const badPath = write(h.root, `agent/blobs/${good}.png`, "wrong bytes");
		bump(badPath, 10);
		await h.scanner.scanAll();
		expect(h.db.get("data", `agent/blobs/${good}.png`)).toBeNull();
		const content = "right bytes";
		const hash = await sha256File(write(h.root, "tmp-probe", content));
		write(h.root, `agent/blobs/${hash}`, content);
		await h.scanner.scanAll();
		expect(h.db.get("data", `agent/blobs/${hash}`)?.hash).toBe(hash);
		h.scanner.stop();
		h.db.close();
	});

	test("defers young JSONL files until they are quiescent", async () => {
		const h = harness({ deferYoungJsonl: true });
		const abs = write(h.root, "agent/sessions/-p/new.jsonl", '{"a":1}\n');
		await h.scanner.scanAll();
		expect(h.db.get("data", "agent/sessions/-p/new.jsonl")).toBeNull();
		bump(abs, 5);
		await h.scanner.scanAll();
		expect(h.db.get("data", "agent/sessions/-p/new.jsonl")?.hash).toBe(await sha256File(abs));
		h.scanner.stop();
		h.db.close();
	});

	test("reports append-only changes for grown JSONL", async () => {
		const h = harness();
		const abs = write(h.root, "agent/sessions/-p/s.jsonl", '{"id":1}\n');
		bump(abs, 20);
		await h.scanner.scanAll();
		const base = h.db.get("data", "agent/sessions/-p/s.jsonl");
		fs.appendFileSync(abs, '{"id":2}\n');
		bump(abs, 10);
		await h.scanner.scanAll();
		const change = h.events.at(-1);
		expect(change?.appendOnly).toBe(true);
		expect(change?.baseSize).toBe(base?.size as number);
		expect(change?.entry.hash).toBe(await sha256File(abs));
		h.scanner.stop();
		h.db.close();
	});

	test("ignores excluded paths entirely", async () => {
		const h = harness();
		write(h.root, "cache/junk.bin", "x");
		write(h.root, "agent/secrets.yml", "secret");
		write(h.root, "sync/config.json", "{}");
		write(h.root, "agent/config.yml", "ok\n");
		bump(path.join(h.root, "cache/junk.bin"), 10);
		bump(path.join(h.root, "agent/secrets.yml"), 10);
		bump(path.join(h.root, "sync/config.json"), 10);
		bump(path.join(h.root, "agent/config.yml"), 10);
		await h.scanner.scanAll();
		expect(h.db.all("config").map((r) => r.path)).toEqual(["agent/config.yml"]);
		h.scanner.stop();
		h.db.close();
	});
});
