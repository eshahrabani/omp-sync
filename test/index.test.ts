import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { computeAncestors, formatHlc, StateDb, StateDbNewerError } from "../src/daemon/index";

function tmp(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "omp-sync-index-"));
}

function localEdit(overrides: Partial<Parameters<StateDb["recordLocal"]>[0]> = {}): Parameters<StateDb["recordLocal"]>[0] {
	return {
		root: "config",
		path: "agent/config.yml",
		hash: "a".repeat(64),
		size: 10,
		mtimeMs: 1000,
		ino: "1",
		mode: 0o644,
		ancestors: [],
		hlc: formatHlc(1, 0, "n1"),
		...overrides,
	};
}

describe("StateDb files", () => {
	test("records local edits and upserts a single row", () => {
		const dir = tmp();
		const db = new StateDb(path.join(dir, "state.db"), { nodeId: "n1" });
		db.recordLocal(localEdit());
		db.recordLocal(localEdit({ hash: "b".repeat(64), ancestors: ["a".repeat(64)] }));
		const all = db.all("config");
		expect(all).toHaveLength(1);
		expect(all[0].hash).toBe("b".repeat(64));
		expect(all[0].ancestors).toEqual(["a".repeat(64)]);
		expect(db.get("config", "agent/config.yml")?.deleted).toBe(false);
		db.close();
	});

	test("tombstones keep content hash and ancestors", () => {
		const dir = tmp();
		const db = new StateDb(path.join(dir, "state.db"), { nodeId: "n1" });
		db.recordLocal(localEdit({ ancestors: ["c".repeat(64)] }));
		const deleted = db.recordDelete("config", "agent/config.yml", formatHlc(2, 0, "n1"));
		expect(deleted?.deleted).toBe(true);
		expect(deleted?.hash).toBe("a".repeat(64));
		expect(deleted?.ancestors).toEqual(["c".repeat(64)]);
		db.close();
	});

	test("applyRemote stores entries and manifest paginates", () => {
		const dir = tmp();
		const db = new StateDb(path.join(dir, "state.db"), { nodeId: "n1" });
		for (const name of ["a", "b", "c"]) {
			db.applyRemote({
				root: "data",
				path: `f/${name}`,
				hash: name.repeat(64),
				size: 1,
				mtimeMs: 1,
				mode: 0o644,
				deleted: false,
				ancestors: [],
				hlc: formatHlc(1, 0, "n2"),
			});
		}
		const page = db.listManifest("data", null, 2);
		expect(page.map((e) => e.path)).toEqual(["f/a", "f/b"]);
		const next = db.listManifest("data", "f/b", 2);
		expect(next.map((e) => e.path)).toEqual(["f/c"]);
		db.close();
	});

	test("applyRemote preserves the local inode", () => {
		const dir = tmp();
		const db = new StateDb(path.join(dir, "state.db"), { nodeId: "n1" });
		const local = db.recordLocal(localEdit({ ino: "42" }));
		db.applyRemote({
			root: "config",
			path: "agent/config.yml",
			hash: "b".repeat(64),
			size: 11,
			mtimeMs: 2000,
			mode: 0o600,
			deleted: false,
			ancestors: ["a".repeat(64)],
			hlc: formatHlc(2, 0, "n2"),
		});
		const entry = db.get("config", "agent/config.yml");
		expect(entry?.ino).toBe(local.ino);
		expect(entry?.hash).toBe("b".repeat(64));
		db.close();
	});

	test("stats count live files and open conflicts", () => {
		const dir = tmp();
		const db = new StateDb(path.join(dir, "state.db"), { nodeId: "n1" });
		db.recordLocal(localEdit({ size: 7 }));
		db.recordLocal(localEdit({ path: "agent/mcp.json", size: 3 }));
		db.recordDelete("config", "agent/mcp.json", formatHlc(2, 0, "n1"));
		const id = db.insertConflict({
			root: "config",
			path: "agent/config.yml",
			localHash: "a".repeat(64),
			remoteHash: "b".repeat(64),
			remoteNode: "n2",
			copyPath: "agent/config.sync-conflict-b.yml",
			backupPath: null,
		});
		expect(db.stats()).toEqual({ files: 1, bytes: 7, conflicts: 1 });
		expect(db.get("config", "agent/config.yml")?.conflict).toBe(true);
		expect(db.openConflicts().map((c) => c.id)).toEqual([id]);
		db.resolveConflict(id);
		expect(db.openConflicts()).toEqual([]);
		expect(db.get("config", "agent/config.yml")?.conflict).toBe(false);
		db.close();
	});
});

describe("ancestors and HLC", () => {
	test("dedupes and caps the ancestor chain", () => {
		expect(computeAncestors({ hash: "a", ancestors: ["b", "a", "c"] }, "new", 8)).toEqual(["a", "b", "c"]);
		expect(computeAncestors({ hash: "a", ancestors: ["b", "c", "d"] }, "b", 2)).toEqual(["a", "c"]);
		expect(computeAncestors(null, "x", 8)).toEqual([]);
	});

	test("HLC is monotonic, padded, and node-tagged", () => {
		expect(formatHlc(5, 2, "n1")).toBe("00000000000005-0002-n1");
		const dir = tmp();
		const db = new StateDb(path.join(dir, "state.db"), { nodeId: "n1" });
		const first = db.nextHlc(1000);
		const second = db.nextHlc(1000);
		const third = db.nextHlc(2000);
		expect(first < second).toBe(true);
		expect(second < third).toBe(true);
		expect(third.endsWith("-n1")).toBe(true);
		db.close();
	});
});

describe("state database recovery", () => {
	test("refuses a newer schema", () => {
		const dir = tmp();
		const file = path.join(dir, "state.db");
		const raw = new Database(file);
		raw.exec("PRAGMA user_version=2");
		raw.close();
		expect(() => new StateDb(file)).toThrow(StateDbNewerError);
	});

	test("quarantines a corrupt database and starts fresh", () => {
		const dir = tmp();
		const file = path.join(dir, "state.db");
		fs.writeFileSync(file, "this is not sqlite at all, just garbage bytes");
		const db = new StateDb(file, { nodeId: "n1" });
		db.recordLocal(localEdit());
		expect(db.stats().files).toBe(1);
		db.close();
		const files = fs.readdirSync(dir);
		expect(files.some((f) => f.startsWith("state.db.corrupt-"))).toBe(true);
		expect(files).toContain("state.db");
	});
});
