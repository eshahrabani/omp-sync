import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyBytes, deleteLocal, writeFileAtomic } from "../src/daemon/apply";
import { sha256Bytes, sha256File } from "../src/daemon/hash";
import { StateDb } from "../src/daemon/index";
import { ObjectStore } from "../src/daemon/objects";

function tmp(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "omp-sync-apply-"));
}

function write(root: string, rel: string, content: string): string {
	const abs = path.join(root, ...rel.split("/"));
	fs.mkdirSync(path.dirname(abs), { recursive: true });
	fs.writeFileSync(abs, content);
	return abs;
}

const MTIME = 1_700_000_000_123;

describe("applyBytes", () => {
	test("writes atomically and preserves mode and mtime", async () => {
		const root = tmp();
		const result = await applyBytes({
			rootDir: root,
			rel: "agent/config.yml",
			bytes: Buffer.from("model: x\n"),
			mode: 0o640,
			mtimeMs: MTIME,
		});
		expect(result.status).toBe("APPLIED");
		const target = path.join(root, "agent", "config.yml");
		expect(fs.readFileSync(target, "utf8")).toBe("model: x\n");
		const stat = fs.statSync(target);
		if (process.platform !== "win32") expect(stat.mode & 0o777).toBe(0o640);
		expect(Math.trunc(stat.mtimeMs)).toBe(MTIME);
		expect(fs.readdirSync(path.dirname(target)).some((f) => f.includes(".omp-sync-tmp-"))).toBe(false);
	});

	test("rejects traversal without touching the outside", async () => {
		const root = tmp();
		const outside = path.join(root, "..", `escaped-${process.pid}.txt`);
		const result = await applyBytes({ rootDir: root, rel: "../escaped.txt", bytes: Buffer.from("x"), mode: 0o644, mtimeMs: MTIME });
		expect(result.status).toBe("REJECTED");
		expect(fs.existsSync(outside)).toBe(false);
	});

	test("rejects a symlinked parent and a symlinked target", async () => {
		const root = tmp();
		const outside = tmp();
		fs.mkdirSync(path.join(root, "agent"), { recursive: true });
		fs.symlinkSync(outside, path.join(root, "agent", "link"));
		const viaParent = await applyBytes({
			rootDir: root,
			rel: "agent/link/file.txt",
			bytes: Buffer.from("x"),
			mode: 0o644,
			mtimeMs: MTIME,
		});
		expect(viaParent.status).toBe("REJECTED");
		expect(fs.existsSync(path.join(outside, "file.txt"))).toBe(false);

		const target = write(root, "agent/real.txt", "one");
		fs.unlinkSync(target);
		fs.symlinkSync(path.join(outside, "victim"), target);
		const viaTarget = await applyBytes({ rootDir: root, rel: "agent/real.txt", bytes: Buffer.from("two"), mode: 0o644, mtimeMs: MTIME });
		expect(viaTarget.status).toBe("REJECTED");
		expect(fs.existsSync(path.join(outside, "victim"))).toBe(false);
	});

	test("returns CHANGED when the target no longer matches the decision", async () => {
		const root = tmp();
		const target = write(root, "agent/config.yml", "changed underneath\n");
		const result = await applyBytes({
			rootDir: root,
			rel: "agent/config.yml",
			bytes: Buffer.from("replacement\n"),
			mode: 0o644,
			mtimeMs: MTIME,
			expectedHash: sha256Bytes(Buffer.from("decision-time\n")),
		});
		expect(result.status).toBe("CHANGED");
		expect(fs.readFileSync(target, "utf8")).toBe("changed underneath\n");
	});

	test("writes when the target still matches the expected hash", async () => {
		const root = tmp();
		const target = write(root, "agent/config.yml", "old\n");
		const result = await applyBytes({
			rootDir: root,
			rel: "agent/config.yml",
			bytes: Buffer.from("new\n"),
			mode: 0o644,
			mtimeMs: MTIME,
			expectedHash: await sha256File(target),
		});
		expect(result.status).toBe("APPLIED");
		expect(fs.readFileSync(target, "utf8")).toBe("new\n");
	});

	test("honors a lock file until its timeout, then proceeds", async () => {
		const root = tmp();
		const target = write(root, "agent/mcp.json", "{}\n");
		fs.writeFileSync(`${target}.lock`, String(process.pid));
		const result = await applyBytes({
			rootDir: root,
			rel: "agent/mcp.json",
			bytes: Buffer.from('{"a":1}\n'),
			mode: 0o644,
			mtimeMs: MTIME,
			respectLock: true,
			lockTimeoutMs: 5,
		});
		expect(result.status).toBe("APPLIED");
	});
});

describe("deleteLocal", () => {
	test("deletes a regular file and prunes empty parents", async () => {
		const root = tmp();
		const target = write(root, "agent/skills/demo/SKILL.md", "x");
		const result = await deleteLocal({ rootDir: root, rel: "agent/skills/demo/SKILL.md", expectedHash: await sha256File(target) });
		expect(result.status).toBe("APPLIED");
		expect(fs.existsSync(target)).toBe(false);
		expect(fs.existsSync(path.join(root, "agent", "skills", "demo"))).toBe(false);
	});

	test("refuses to delete when the content changed", async () => {
		const root = tmp();
		const target = write(root, "agent/a.txt", "now");
		const result = await deleteLocal({ rootDir: root, rel: "agent/a.txt", expectedHash: sha256Bytes(Buffer.from("then")) });
		expect(result.status).toBe("CHANGED");
		expect(fs.existsSync(target)).toBe(true);
	});

	test("rejects a symlinked target", async () => {
		const root = tmp();
		const outside = path.join(tmp(), "victim.txt");
		fs.writeFileSync(outside, "keep");
		fs.symlinkSync(outside, path.join(root, "link.txt"));
		const result = await deleteLocal({ rootDir: root, rel: "link.txt" });
		expect(result.status).toBe("REJECTED");
		expect(fs.existsSync(outside)).toBe(true);
	});
});

describe("ObjectStore", () => {
	test("puts, deduplicates, and reads objects", () => {
		const state = tmp();
		const db = new StateDb(path.join(state, "state.db"));
		const store = new ObjectStore(state, db);
		const bytes = Buffer.from("base content");
		const hash = sha256Bytes(bytes);
		store.putObject(hash, bytes);
		store.putObject(hash, bytes);
		expect(store.getObject(hash)?.toString()).toBe("base content");
		expect(store.hasObject(hash)).toBe(true);
		expect(db.objectRows()).toHaveLength(1);
		db.close();
	});

	test("fetches a missing object from a peer and verifies its hash", async () => {
		const state = tmp();
		const db = new StateDb(path.join(state, "state.db"));
		const bytes = Buffer.from("remote base");
		const hash = sha256Bytes(bytes);
		let goodCalls = 0;
		const server = Bun.serve({
			port: 0,
			fetch(req) {
				const url = new URL(req.url);
				if (url.pathname === "/object" && url.searchParams.get("hash") === hash) {
					goodCalls += 1;
					return new Response(bytes);
				}
				return new Response("nope", { status: 404 });
			},
		});
		try {
			const store = new ObjectStore(state, db);
			const fetched = await store.fetchObjectFromPeers(hash, [{ url: `http://127.0.0.1:${server.port}` }]);
			expect(fetched?.toString()).toBe("remote base");
			expect(goodCalls).toBe(1);
			expect(store.getObject(hash)?.toString()).toBe("remote base");
		} finally {
			server.stop(true);
			db.close();
		}
	});

	test("gc keeps referenced objects and evicts unreferenced ones", () => {
		const state = tmp();
		const db = new StateDb(path.join(state, "state.db"), { nodeId: "n1" });
		db.recordLocal({
			root: "config",
			path: "agent/config.yml",
			hash: "a".repeat(64),
			size: 4,
			mtimeMs: 1,
			ino: "1",
			mode: 0o644,
			ancestors: [],
			hlc: "00000000000001-0000-n1",
		});
		const store = new ObjectStore(state, db);
		store.putObject("a".repeat(64), Buffer.from("keep"));
		store.putObject("b".repeat(64), Buffer.from("drop"));
		const future = Date.now() + 31 * 24 * 60 * 60 * 1000;
		const result = store.gc({ now: future });
		expect(result.deleted).toBe(1);
		expect(store.hasObject("a".repeat(64))).toBe(true);
		expect(store.hasObject("b".repeat(64))).toBe(false);
		db.close();
	});

	test("gc enforces the byte cap without dropping referenced content", () => {
		const state = tmp();
		const db = new StateDb(path.join(state, "state.db"), { nodeId: "n1" });
		db.recordLocal({
			root: "config",
			path: "agent/config.yml",
			hash: "a".repeat(64),
			size: 100,
			mtimeMs: 1,
			ino: "1",
			mode: 0o644,
			ancestors: [],
			hlc: "00000000000001-0000-n1",
		});
		const store = new ObjectStore(state, db);
		store.putObject("a".repeat(64), Buffer.from("referenced"));
		store.putObject("b".repeat(64), Buffer.from("unreferenced"));
		const result = store.gc({ maxBytes: 1, ttlMs: 365 * 24 * 60 * 60 * 1000 });
		expect(result.deleted).toBe(1);
		expect(store.hasObject("a".repeat(64))).toBe(true);
		expect(store.hasObject("b".repeat(64))).toBe(false);
		db.close();
	});
});

describe("writeFileAtomic", () => {
	test("creates missing parent directories with 0700", async () => {
		const root = tmp();
		const target = path.join(root, "deep", "nested", "file.txt");
		await writeFileAtomic(target, Buffer.from("x"), 0o600, MTIME);
		expect(fs.readFileSync(target, "utf8")).toBe("x");
		if (process.platform !== "win32") expect(fs.statSync(path.dirname(target)).mode & 0o777).toBe(0o700);
	});
});
