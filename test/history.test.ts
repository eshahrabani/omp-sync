import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Layout } from "../src/shared/paths";
import { HistorySync, parseExport, serializeExport, type HistoryExport } from "../src/daemon/history";

function tmp(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "omp-sync-history-"));
}

function layoutFor(root: string): Layout {
	return {
		home: root,
		configRoot: root,
		dataRoot: root,
		stateDir: path.join(root, "sync"),
		roots: [{ id: "config", dir: root }],
	};
}

function emptyExport(): HistoryExport {
	return { version: 1, history: [], titles: [], recaps: [] };
}

function seed(file: string, data: Partial<HistoryExport>): void {
	const db = new Database(file);
	try {
		db.exec("PRAGMA busy_timeout=2000");
		for (const row of data.history ?? []) {
			db.query("INSERT INTO history (prompt, created_at, cwd, session_id, use_count) VALUES (?,?,?,?,?)").run(
				row.prompt,
				row.created_at,
				row.cwd,
				row.session_id,
				row.use_count,
			);
		}
		for (const row of data.titles ?? []) {
			db.query("INSERT INTO session_titles (session_id, title, updated_at) VALUES (?,?,?)").run(
				row.session_id,
				row.title,
				row.updated_at,
			);
		}
		for (const row of data.recaps ?? []) {
			db.query("INSERT INTO session_recaps (session_id, cwd, recap, created_at) VALUES (?,?,?,?)").run(
				row.session_id,
				row.cwd,
				row.recap,
				row.created_at,
			);
		}
	} finally {
		db.close();
	}
}

function readExport(file: string): HistoryExport {
	const db = new Database(file);
	try {
		const history = db.query("SELECT prompt, created_at, cwd, session_id, use_count FROM history").all() as {
			prompt: string;
			created_at: number;
			cwd: string | null;
			session_id: string | null;
			use_count: number;
		}[];
		const names = new Set(
			(db.query("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((row) => row.name),
		);
		const titles = names.has("session_titles")
			? (db.query("SELECT session_id, title, updated_at FROM session_titles").all() as {
					session_id: string;
					title: string;
					updated_at: number;
				}[])
			: [];
		const recaps = names.has("session_recaps")
			? (db.query("SELECT session_id, cwd, recap, created_at FROM session_recaps").all() as {
					session_id: string;
					cwd: string;
					recap: string;
					created_at: number;
				}[])
			: [];
		return { version: 1, history, titles, recaps };
	} finally {
		db.close();
	}
}

describe("history discovery and export", () => {
	test("discovers the main and profile databases", () => {
		const root = tmp();
		const main = path.join(root, "agent", "history.db");
		const profile = path.join(root, "profiles", "work", "agent", "history.db");
		fs.mkdirSync(path.dirname(main), { recursive: true });
		fs.mkdirSync(path.dirname(profile), { recursive: true });
		const sync = new HistorySync({ layout: layoutFor(root) });
		expect(sync.mergeExport("config:agent/history.db", serializeExport(emptyExport())).ok).toBe(true);
		expect(sync.mergeExport("config:profiles/work/agent/history.db", serializeExport(emptyExport())).ok).toBe(true);
		expect(sync.discover().map((t) => t.key)).toEqual([
			"config:agent/history.db",
			"config:profiles/work/agent/history.db",
		]);
		sync.stop();
	});

	test("export order and digest are stable regardless of insert order", () => {
		const root = tmp();
		const a = new HistorySync({ layout: layoutFor(root) });
		const b = new HistorySync({ layout: layoutFor(root) });
		const keyA = "config:profiles/a/agent/history.db";
		const keyB = "config:profiles/b/agent/history.db";
		a.mergeExport(keyA, serializeExport(emptyExport()));
		b.mergeExport(keyB, serializeExport(emptyExport()));
		const rows = [
			{ prompt: "zebra", created_at: 5, cwd: null, session_id: null, use_count: 1 },
			{ prompt: "alpha", created_at: 7, cwd: "/x", session_id: "s", use_count: 2 },
		];
		seed(path.join(root, "profiles", "a", "agent", "history.db"), { history: rows });
		seed(path.join(root, "profiles", "b", "agent", "history.db"), {
			history: [rows[1], rows[0]],
			titles: [
				{ session_id: "b", title: "B", updated_at: 2 },
				{ session_id: "a", title: "A", updated_at: 1 },
			],
		});
		const digestA = a.exportForKey(keyA)?.digest;
		const digestB = b.exportForKey(keyB)?.digest;
		expect(digestA).toBeTruthy();
		const parsed = parseExport(a.exportForKey(keyA)?.bytes as Buffer);
		expect(parsed.history.map((r) => r.prompt)).toEqual(["alpha", "zebra"]);
		expect(digestB).not.toBe(digestA);
		a.stop();
		b.stop();
	});
});

describe("history merge", () => {
	function setup(): { root: string; keyA: string; keyB: string; fileA: string; fileB: string; sync: HistorySync } {
		const root = tmp();
		const sync = new HistorySync({ layout: layoutFor(root) });
		const keyA = "config:profiles/a/agent/history.db";
		const keyB = "config:profiles/b/agent/history.db";
		sync.mergeExport(keyA, serializeExport(emptyExport()));
		sync.mergeExport(keyB, serializeExport(emptyExport()));
		return {
			root,
			keyA,
			keyB,
			fileA: path.join(root, "profiles", "a", "agent", "history.db"),
			fileB: path.join(root, "profiles", "b", "agent", "history.db"),
			sync,
		};
	}

	test("merges rows, titles, and recaps with deterministic conflict rules", () => {
		const { keyA, keyB, fileA, fileB, sync } = setup();
		seed(fileA, {
			history: [
				{ prompt: "alpha", created_at: 100, cwd: "/a", session_id: "s1", use_count: 1 },
				{ prompt: "shared", created_at: 50, cwd: "/z", session_id: "s9", use_count: 2 },
			],
			titles: [{ session_id: "t1", title: "A", updated_at: 100 }],
			recaps: [{ session_id: "s1", cwd: "/a", recap: "same", created_at: 10 }],
		});
		seed(fileB, {
			history: [
				{ prompt: "beta", created_at: 40, cwd: null, session_id: null, use_count: 1 },
				{ prompt: "shared", created_at: 10, cwd: "/b", session_id: "s1", use_count: 5 },
			],
			titles: [
				{ session_id: "t1", title: "B", updated_at: 200 },
				{ session_id: "t2", title: "same-time", updated_at: 5 },
			],
			recaps: [
				{ session_id: "s1", cwd: "/b", recap: "same", created_at: 10 },
				{ session_id: "s2", cwd: "/b", recap: "only-b", created_at: 11 },
			],
		});
		const exported = sync.exportForKey(keyA)?.bytes as Buffer;
		const outcome = sync.mergeExport(keyB, exported);
		expect(outcome.ok).toBe(true);
		const merged = readExport(fileB);
		const shared = merged.history.find((r) => r.prompt === "shared");
		expect(shared).toEqual({ prompt: "shared", created_at: 10, cwd: "/b", session_id: "s1", use_count: 5 });
		expect(merged.history.map((r) => r.prompt).sort()).toEqual(["alpha", "beta", "shared"]);
		expect(merged.titles.find((t) => t.session_id === "t1")).toEqual({ session_id: "t1", title: "B", updated_at: 200 });
		expect(merged.recaps.filter((r) => r.recap === "same")).toHaveLength(1);

		const db = new Database(fileB);
		const match = db.query("SELECT prompt FROM history_fts WHERE history_fts MATCH 'alpha'").all();
		db.close();
		expect(match).toEqual([{ prompt: "alpha" }]);
		const firstDigest = outcome.digest;
		const second = sync.mergeExport(keyB, exported);
		expect(second.digest).toBe(firstDigest);
		expect(sync.exportForKey(keyB)?.digest).toBe(firstDigest);
		sync.stop();
	});

	test("creates a missing database when importing", () => {
		const root = tmp();
		const sync = new HistorySync({ layout: layoutFor(root) });
		const data: HistoryExport = {
			version: 1,
			history: [{ prompt: "created", created_at: 1, cwd: null, session_id: null, use_count: 1 }],
			titles: [],
			recaps: [],
		};
		const outcome = sync.mergeExport("config:profiles/new/agent/history.db", serializeExport(data));
		expect(outcome.ok).toBe(true);
		expect(fs.existsSync(path.join(root, "profiles", "new", "agent", "history.db"))).toBe(true);
		expect(readExport(path.join(root, "profiles", "new", "agent", "history.db")).history).toHaveLength(1);
		sync.stop();
	});

	test("merges only tables that exist in an older database", () => {
		const root = tmp();
		const file = path.join(root, "profiles", "old", "agent", "history.db");
		fs.mkdirSync(path.dirname(file), { recursive: true });
		const db = new Database(file);
		db.exec("CREATE TABLE history (id INTEGER PRIMARY KEY AUTOINCREMENT, prompt TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, cwd TEXT, session_id TEXT, use_count INTEGER NOT NULL DEFAULT 1);");
		db.close();
		const sync = new HistorySync({ layout: layoutFor(root) });
		const outcome = sync.mergeExport("config:profiles/old/agent/history.db", serializeExport({
			version: 1,
			history: [{ prompt: "p", created_at: 1, cwd: null, session_id: null, use_count: 1 }],
			titles: [{ session_id: "s", title: "T", updated_at: 1 }],
			recaps: [{ session_id: "s", cwd: "/x", recap: "R", created_at: 1 }],
		}));
		expect(outcome.ok).toBe(true);
		const read = readExport(file);
		expect(read.history).toHaveLength(1);
		expect(read.titles).toHaveLength(0);
		sync.stop();
	});

	test("refuses a corrupt or newer database without throwing", () => {
		const root = tmp();
		const corrupt = path.join(root, "profiles", "bad", "agent", "history.db");
		fs.mkdirSync(path.dirname(corrupt), { recursive: true });
		fs.writeFileSync(corrupt, "not sqlite");
		const newer = path.join(root, "profiles", "newer", "agent", "history.db");
		fs.mkdirSync(path.dirname(newer), { recursive: true });
		const db = new Database(newer);
		db.exec("PRAGMA user_version=2");
		db.close();
		const sync = new HistorySync({ layout: layoutFor(root) });
		expect(sync.exportForKey("config:profiles/bad/agent/history.db")).toBeNull();
		expect(sync.exportForKey("config:profiles/newer/agent/history.db")).toBeNull();
		expect(sync.mergeExport("config:profiles/bad/agent/history.db", serializeExport(emptyExport())).ok).toBe(false);
		sync.stop();
	});

	test("rejects invalid keys and exports", () => {
		const sync = new HistorySync({ layout: layoutFor(tmp()) });
		expect(sync.mergeExport("config:../../etc/passwd", serializeExport(emptyExport())).ok).toBe(false);
		expect(sync.mergeExport("nope:agent/history.db", serializeExport(emptyExport())).ok).toBe(false);
		expect(sync.mergeExport("config:agent/history.db", Buffer.from("{}")).ok).toBe(false);
		sync.stop();
	});
});

describe("history polling and locking", () => {
	test("emits a change once per digest change", () => {
		const root = tmp();
		const changes: { key: string; digest: string }[] = [];
		const sync = new HistorySync({ layout: layoutFor(root), debounceMs: 0, onChanged: (key, digest) => changes.push({ key, digest }) });
		const key = "config:agent/history.db";
		sync.mergeExport(key, serializeExport(emptyExport()));
		const file = path.join(root, "agent", "history.db");
		seed(file, { history: [{ prompt: "one", created_at: 1, cwd: null, session_id: null, use_count: 1 }] });
		expect(sync.pollOnce(Date.now() + 1)).toHaveLength(1);
		expect(changes).toHaveLength(1);
		expect(sync.pollOnce(Date.now() + 2)).toHaveLength(0);
		seed(file, { history: [{ prompt: "two", created_at: 2, cwd: null, session_id: null, use_count: 1 }] });
		expect(sync.pollOnce(Date.now() + 3)).toHaveLength(1);
		expect(changes).toHaveLength(2);
		sync.stop();
	});

	test("returns busy instead of corrupting when the database is locked", () => {
		const root = tmp();
		const sync = new HistorySync({ layout: layoutFor(root), busyTimeoutMs: 25 });
		const key = "config:agent/history.db";
		sync.mergeExport(key, serializeExport(emptyExport()));
		const file = path.join(root, "agent", "history.db");
		const locker = new Database(file);
		locker.exec("PRAGMA busy_timeout=25; BEGIN IMMEDIATE");
		try {
			const outcome = sync.mergeExport(key, serializeExport({
				version: 1,
				history: [{ prompt: "blocked", created_at: 1, cwd: null, session_id: null, use_count: 1 }],
				titles: [],
				recaps: [],
			}));
			expect(outcome.ok).toBe(false);
		} finally {
			locker.exec("ROLLBACK");
			locker.close();
		}
		const retry = sync.mergeExport(key, serializeExport({
			version: 1,
			history: [{ prompt: "blocked", created_at: 1, cwd: null, session_id: null, use_count: 1 }],
			titles: [],
			recaps: [],
		}));
		expect(retry.ok).toBe(true);
		sync.stop();
	});
});
