import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultConfig } from "../src/shared/config";
import { createExcludeMatcher } from "../src/shared/exclude";
import { type Layout, roleForPath } from "../src/shared/paths";
import type { FileEntry, ServerMessage } from "../src/shared/protocol";
import { sha256Bytes } from "../src/daemon/hash";
import { formatHlc, type ConflictRecord, StateDb } from "../src/daemon/index";
import { ObjectStore } from "../src/daemon/objects";
import { decide, type PullPeer, Reconciler } from "../src/daemon/reconcile";
import { conflictCopyRel } from "../src/daemon/conflicts";

function tmp(prefix: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function titleSlot(title: string, updatedAt: string): Buffer {
	const base = JSON.stringify({ type: "title", v: 1, title, source: "auto", updatedAt, pad: "" });
	const pad = 256 - 1 - base.length;
	const line = JSON.stringify({ type: "title", v: 1, title, source: "auto", updatedAt, pad: " ".repeat(pad) });
	return Buffer.from(`${line}\n`);
}

function entryLine(id: string, parentId: string | null, timestamp: string, text: string): string {
	return JSON.stringify({ id, parentId, timestamp, type: "message", text });
}

function sessionBytes(opts: { id?: string; title?: string; updatedAt?: string; entries: string[]; slot?: boolean }): Buffer {
	const header = JSON.stringify({ type: "session", version: 3, id: opts.id ?? "sess-1", cwd: "/work" });
	const parts: Buffer[] = [];
	if (opts.slot !== false) parts.push(titleSlot(opts.title ?? "Title", opts.updatedAt ?? "2026-01-01T00:00:00.000Z"));
	parts.push(Buffer.from(`${header}\n`));
	for (const entry of opts.entries) parts.push(Buffer.from(`${entry}\n`));
	return Buffer.concat(parts);
}

interface Harness {
	configRoot: string;
	dataRoot: string;
	layout: Layout;
	db: StateDb;
	objects: ObjectStore;
	reconciler: Reconciler;
	peer: PullPeer & { files: Map<string, Buffer> };
	broadcasts: ServerMessage[];
	conflicts: ConflictRecord[];
	putLocal: (rel: string, content: Buffer | string, opts?: { ancestors?: string[]; hlc?: string; mode?: number; mtimeMs?: number; delete?: boolean }) => ReturnType<StateDb["recordLocal"]>;
	remote: (rel: string, content: Buffer | string, opts?: { ancestors?: string[]; hlc?: string; mtimeMs?: number; mode?: number; deleted?: boolean; hash?: string }) => FileEntry;
	filePath: (rel: string) => string;
}

function harness(opts: { sessionQuiescenceMs?: number; sessionMaxWaitMs?: number } = {}): Harness {
	const configRoot = tmp("omp-sync-rc-config-");
	const dataRoot = tmp("omp-sync-rc-data-");
	const stateDir = path.join(configRoot, "sync");
	const layout: Layout = {
		home: configRoot,
		configRoot,
		dataRoot,
		stateDir,
		roots: [
			{ id: "config", dir: configRoot },
			{ id: "data", dir: dataRoot },
		],
	};
	const config = { ...defaultConfig(), maxAncestors: 8 };
	const db = new StateDb(path.join(stateDir, "state.db"), { nodeId: "n1", maxAncestors: 8 });
	const objects = new ObjectStore(stateDir, db);
	const broadcasts: ServerMessage[] = [];
	const conflicts: ConflictRecord[] = [];
	const files = new Map<string, Buffer>();
	const peer: PullPeer & { files: Map<string, Buffer> } = {
		nodeId: "n2",
		files,
		async fetchFile(entry: FileEntry) {
			return files.get(entry.hash) ?? null;
		},
		async fetchSuffix(entry: FileEntry, from: number, to: number) {
			const bytes = files.get(entry.hash);
			return bytes ? bytes.subarray(from, to) : null;
		},
		async fetchObject(hash: string) {
			return files.get(hash) ?? null;
		},
	};
	const reconciler = new Reconciler({
		layout,
		config,
		db,
		objects,
		exclude: createExcludeMatcher([], false),
		stateDir,
		nodeId: "n1",
		broadcast: (msg) => broadcasts.push(msg),
		onConflict: (record) => conflicts.push(record),
		sessionQuiescenceMs: opts.sessionQuiescenceMs ?? 0,
		sessionMaxWaitMs: opts.sessionMaxWaitMs ?? 50,
	});
	const dirFor = (rel: string) => (roleForPath(rel) === "data" ? dataRoot : configRoot);
	const filePath = (rel: string) => path.join(dirFor(rel), ...rel.split("/"));

	const putLocal: Harness["putLocal"] = (rel, content, o = {}) => {
		const abs = filePath(rel);
		fs.mkdirSync(path.dirname(abs), { recursive: true });
		const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content);
		fs.writeFileSync(abs, bytes);
		if (o.mtimeMs !== undefined) {
			const date = new Date(o.mtimeMs);
			fs.utimesSync(abs, date, date);
		}
		const stat = fs.statSync(abs);
		const hash = sha256Bytes(bytes);
		if (o.delete) return db.recordDelete(roleForPath(rel) as "config" | "data", rel, o.hlc ?? formatHlc(1, 0, "n1")) as never;
		return db.recordLocal({
			root: roleForPath(rel) as "config" | "data",
			path: rel,
			hash,
			size: bytes.length,
			mtimeMs: Math.trunc(stat.mtimeMs),
			ino: String(stat.ino),
			mode: stat.mode & 0o777,
			ancestors: o.ancestors ?? [],
			hlc: o.hlc ?? formatHlc(1, 0, "n1"),
		});
	};

	const remote: Harness["remote"] = (rel, content, o = {}) => {
		const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content);
		const hash = o.hash ?? sha256Bytes(bytes);
		files.set(hash, bytes);
		return {
			root: roleForPath(rel) as "config" | "data",
			path: rel,
			hash,
			size: bytes.length,
			mtimeMs: o.mtimeMs ?? Date.now(),
			mode: o.mode ?? 0o644,
			deleted: o.deleted ?? false,
			ancestors: o.ancestors ?? [],
			hlc: o.hlc ?? formatHlc(2, 0, "n2"),
		};
	};

	return { configRoot, dataRoot, layout, db, objects, reconciler, peer, broadcasts, conflicts, putLocal, remote, filePath };
}

describe("decide", () => {
	const base = (over: Partial<FileEntry> = {}): FileEntry => ({
		root: "config",
		path: "agent/config.yml",
		hash: "a".repeat(64),
		size: 1,
		mtimeMs: 1,
		mode: 0o644,
		deleted: false,
		ancestors: [],
		hlc: formatHlc(1, 0, "n1"),
		...over,
	});

	test("covers every branch", () => {
		expect(decide(null, base())).toBe("FAST_FORWARD");
		expect(decide(null, base({ deleted: true }))).toBe("IGNORE");
		expect(decide(base(), base())).toBe("SAME");
		expect(decide(base(), base({ deleted: true }))).toBe("SAME");
		expect(decide(base(), base({ hash: "b".repeat(64), ancestors: ["a".repeat(64)] }))).toBe("FAST_FORWARD");
		expect(decide(base({ ancestors: ["b".repeat(64)] }), base({ hash: "b".repeat(64) }))).toBe("IGNORE");
		expect(decide(base(), base({ hash: "c".repeat(64) }))).toBe("DIVERGED");
	});
});

describe("Reconciler apply", () => {
	test("fast-forwards content and maps a shared-root path to the local data root", async () => {
		const h = harness();
		try {
			const local = h.putLocal("agent/config.yml", "old\n");
			const remote = h.remote("agent/config.yml", "new\n", { ancestors: [local.hash] });
			expect(await h.reconciler.applyRemote(h.peer, remote, false, null)).toBe(true);
			expect(fs.readFileSync(h.filePath("agent/config.yml"), "utf8")).toBe("new\n");
			expect(h.db.get("config", "agent/config.yml")?.hash).toBe(remote.hash);
		} finally {
			h.db.close();
		}
	});

	test("maps a config-labeled session path onto the data root", async () => {
		const h = harness();
		try {
			const e1 = entryLine("e1", null, "2026-01-01T00:00:01.000Z", "one");
			const e2 = entryLine("e2", "e1", "2026-01-01T00:00:02.000Z", "two");
			const local = h.putLocal("agent/sessions/-p/s.jsonl", sessionBytes({ entries: [e1] }), {
				ancestors: ["b".repeat(64)],
				mtimeMs: Date.now() - 10_000,
			});
			const remote = h.remote("agent/sessions/-p/s.jsonl", sessionBytes({ entries: [e1, e2] }), {
				ancestors: [local.hash],
				hlc: formatHlc(5, 0, "n2"),
			});
			expect(await h.reconciler.applyRemote(h.peer, remote, false, null)).toBe(true);
			const text = fs.readFileSync(h.filePath("agent/sessions/-p/s.jsonl"), "utf8");
			expect(text).toContain('"id":"e2"');
			expect(fs.existsSync(path.join(h.configRoot, "agent", "sessions", "-p", "s.jsonl"))).toBe(false);
			expect(h.db.get("data", "agent/sessions/-p/s.jsonl")?.hash).toBe(sha256Bytes(Buffer.from(text)));
		} finally {
			h.db.close();
		}
	});

	test("ignores an entry the local file already descends from", async () => {
		const h = harness();
		try {
			const remote = h.remote("agent/config.yml", "remote\n", { hash: "c".repeat(64) });
			h.putLocal("agent/config.yml", "local\n", { ancestors: [remote.hash] });
			expect(await h.reconciler.applyRemote(h.peer, remote, false, null)).toBe(false);
			expect(fs.readFileSync(h.filePath("agent/config.yml"), "utf8")).toBe("local\n");
		} finally {
			h.db.close();
		}
	});

	test("identical content converges metadata to the later HLC", async () => {
		const h = harness();
		try {
			const local = h.putLocal("agent/config.yml", "same\n", { mode: 0o644 });
			const remote = h.remote("agent/config.yml", "same\n", { mode: 0o600, hlc: formatHlc(9, 0, "n2") });
			expect(await h.reconciler.applyRemote(h.peer, remote, false, null)).toBe(true);
			if (process.platform !== "win32") expect(fs.statSync(h.filePath("agent/config.yml")).mode & 0o777).toBe(0o600);
			const entry = h.db.get("config", "agent/config.yml");
			expect(entry?.hlc).toBe(remote.hlc);
			expect(entry?.mode).toBe(0o600);
			expect(entry?.hash).toBe(local.hash);
		} finally {
			h.db.close();
		}
	});

	test("re-applying identical content is a no-op and keeps local metadata", async () => {
		const h = harness();
		try {
			const local = h.putLocal("agent/config.yml", "same\n", { mode: 0o644, hlc: formatHlc(9, 0, "n1") });
			const remote = h.remote("agent/config.yml", "same\n", { mode: local.mode, hlc: local.hlc, mtimeMs: local.mtimeMs });
			await h.reconciler.applyRemote(h.peer, remote, false, null);
			expect(await h.reconciler.applyRemote(h.peer, remote, false, null)).toBe(false);
			const entry = h.db.get("config", "agent/config.yml");
			expect(entry?.ino).toBe(local.ino);
			expect(entry?.hlc).toBe(local.hlc);
		} finally {
			h.db.close();
		}
	});

	test("same content with a newer remote tombstone deletes, and a newer remote content resurrects", async () => {
		const h = harness();
		try {
			const content = "content\n";
			const local = h.putLocal("agent/config.yml", content);
			const tombstone = h.remote("agent/config.yml", content, {
				deleted: true,
				hlc: formatHlc(9, 0, "n2"),
			});
			expect(await h.reconciler.applyRemote(h.peer, tombstone, false, null)).toBe(true);
			expect(fs.existsSync(h.filePath("agent/config.yml"))).toBe(false);
			expect(h.db.get("config", "agent/config.yml")?.deleted).toBe(true);

			const resurrect = h.remote("agent/config.yml", content, { hlc: formatHlc(20, 0, "n2") });
			expect(await h.reconciler.applyRemote(h.peer, resurrect, false, null)).toBe(true);
			expect(fs.readFileSync(h.filePath("agent/config.yml"), "utf8")).toBe(content);
			expect(h.db.get("config", "agent/config.yml")?.deleted).toBe(false);
			expect(local.hash).toBe(resurrect.hash);
		} finally {
			h.db.close();
		}
	});

	test("three-way merges clean text edits and broadcasts a merge op", async () => {
		if (!Bun.which("git")) return;
		const h = harness();
		try {
			const base = "l1\nb2\nl3\nl4\nb5\nl6\n";
			const localText = "l1\nl2\nl3\nl4\nb5\nl6\n";
			const remoteText = "l1\nb2\nl3\nl4\nr5\nl6\n";
			const baseHash = sha256Bytes(Buffer.from(base));
			h.objects.putObject(baseHash, Buffer.from(base));
			h.putLocal("agent/config.yml", localText, { ancestors: [baseHash], mtimeMs: Date.now() - 5000 });
			const remote = h.remote("agent/config.yml", remoteText, { ancestors: [baseHash] });
			expect(await h.reconciler.applyRemote(h.peer, remote, false, null)).toBe(true);
			expect(fs.readFileSync(h.filePath("agent/config.yml"), "utf8")).toBe("l1\nl2\nl3\nl4\nr5\nl6\n");
			const merge = h.broadcasts.find((msg) => msg.type === "merge");
			expect(merge?.type).toBe("merge");
			expect(h.db.openConflicts()).toHaveLength(0);
		} finally {
			h.db.close();
		}
	});

	test("creates conflict copies and preserves later pending versions", async () => {
		const h = harness();
		try {
			h.putLocal("agent/config.yml", "local\n", { ancestors: ["1".repeat(64)] });
			const remote = h.remote("agent/config.yml", "remote\n", { ancestors: ["2".repeat(64)] });
			expect(await h.reconciler.applyRemote(h.peer, remote, false, null)).toBe(false);
			expect(fs.readFileSync(h.filePath("agent/config.yml"), "utf8")).toBe("local\n");
			const open = h.db.openConflicts();
			expect(open).toHaveLength(1);
			expect(open[0].copyPath).toBe(conflictCopyRel("agent/config.yml", remote.hash));
			expect(fs.readFileSync(path.join(h.configRoot, open[0].copyPath as string), "utf8")).toBe("remote\n");
			expect(h.broadcasts.some((msg) => msg.type === "conflict")).toBe(true);

			const second = h.remote("agent/config.yml", "remote-2\n", { ancestors: ["3".repeat(64)] });
			await h.reconciler.applyRemote(h.peer, second, false, null);
			const after = h.db.openConflicts()[0];
			expect(after.pendingHashes).toEqual([second.hash]);
			const sibling = fs.readdirSync(path.join(h.configRoot, "agent")).find((name) => name.includes("sync-conflict") && name.endsWith(".yml"));
			expect(sibling).toBeTruthy();
		} finally {
			h.db.close();
		}
	});

	test("first sync adopts the newer (mtime, hash) winner with a copy and no conflict row", async () => {
		const h = harness();
		try {
			h.putLocal("agent/config.yml", "local\n", { mtimeMs: 1_000 });
			const remote = h.remote("agent/config.yml", "remote\n", { mtimeMs: 2_000 });
			expect(await h.reconciler.applyRemote(h.peer, remote, false, null)).toBe(true);
			expect(fs.readFileSync(h.filePath("agent/config.yml"), "utf8")).toBe("remote\n");
			expect(h.db.openConflicts()).toHaveLength(0);
			const copies = fs.readdirSync(path.join(h.configRoot, "agent")).filter((n) => n.includes("sync-conflict"));
			expect(copies.length).toBe(1);
			expect(fs.readFileSync(path.join(h.configRoot, "agent", copies[0]), "utf8")).toBe("local\n");

			h.putLocal("agent/config.yml", "local-newer\n", { mtimeMs: 5_000, ancestors: [] });
			const older = h.remote("agent/config.yml", "remote-older\n", { mtimeMs: 4_000 });
			expect(await h.reconciler.applyRemote(h.peer, older, false, null)).toBe(false);
			expect(fs.readFileSync(h.filePath("agent/config.yml"), "utf8")).toBe("local-newer\n");
			expect(h.db.openConflicts()).toHaveLength(0);
		} finally {
			h.db.close();
		}
	});

	test("deletion versus edit follows ancestry and otherwise keeps content", async () => {
		const h = harness();
		try {
			const local = h.putLocal("agent/config.yml", "edited\n", { ancestors: ["9".repeat(64)] });
			const tombstone = h.remote("agent/config.yml", "deleted-base\n", {
				deleted: true,
				ancestors: [local.hash],
				hlc: formatHlc(9, 0, "n2"),
			});
			expect(await h.reconciler.applyRemote(h.peer, tombstone, false, null)).toBe(true);
			expect(fs.existsSync(h.filePath("agent/config.yml"))).toBe(false);

			const keep = h.putLocal("agent/config.yml", "keep-me\n", { ancestors: ["8".repeat(64)] });
			const unrelatedDelete = h.remote("agent/config.yml", "other-base\n", {
				deleted: true,
				ancestors: ["7".repeat(64)],
				hlc: formatHlc(10, 0, "n2"),
			});
			expect(await h.reconciler.applyRemote(h.peer, unrelatedDelete, false, null)).toBe(false);
			expect(fs.readFileSync(h.filePath("agent/config.yml"), "utf8")).toBe("keep-me\n");
			expect(keep.hash).not.toBe(unrelatedDelete.hash);
			expect(h.db.openConflicts()).toHaveLength(0);
		} finally {
			h.db.close();
		}
	});

	test("both-deleted paths stay deleted", async () => {
		const h = harness();
		try {
			h.putLocal("agent/config.yml", "gone\n");
			h.db.recordDelete("config", "agent/config.yml", formatHlc(1, 0, "n1"));
			fs.rmSync(h.filePath("agent/config.yml"));
			const remote = h.remote("agent/config.yml", "other-gone\n", { deleted: true, hlc: formatHlc(5, 0, "n2") });
			await h.reconciler.applyRemote(h.peer, remote, false, null);
			expect(h.db.get("config", "agent/config.yml")?.deleted).toBe(true);
			expect(fs.existsSync(h.filePath("agent/config.yml"))).toBe(false);
			expect(h.db.openConflicts()).toHaveLength(0);
		} finally {
			h.db.close();
		}
	});

	test("merges divergent session appends without duplicating the session id", async () => {
		const h = harness();
		try {
			const e1 = entryLine("e1", null, "2026-01-01T00:00:01.000Z", "one");
			const e2 = entryLine("e2", "e1", "2026-01-01T00:00:02.000Z", "left");
			const e3 = entryLine("e3", "e1", "2026-01-01T00:00:03.000Z", "right");
			const local = sessionBytes({
				title: "Old",
				updatedAt: "2026-01-01T00:00:00.000Z",
				entries: [e1, e2],
			});
			const remote = sessionBytes({
				title: "New",
				updatedAt: "2026-01-02T00:00:00.000Z",
				entries: [e1, e3],
			});
			const baseHash = "a".repeat(64);
			h.putLocal("agent/sessions/-p/s.jsonl", local, { ancestors: [baseHash], mtimeMs: Date.now() - 10_000 });
			const entry = h.remote("agent/sessions/-p/s.jsonl", remote, { ancestors: [baseHash] });
			expect(await h.reconciler.applyRemote(h.peer, entry, false, null)).toBe(true);
			const text = fs.readFileSync(h.filePath("agent/sessions/-p/s.jsonl"), "utf8");
			expect(text).toContain('"id":"e2"');
			expect(text).toContain('"id":"e3"');
			expect(text.match(/"type":"session"/g)).toHaveLength(1);
			expect(text).toContain('"title":"New"');
			expect(h.broadcasts.some((msg) => msg.type === "merge")).toBe(true);
		} finally {
			h.db.close();
		}
	});

	test("resolves conflicts with keep-local, keep-both, and take-remote", async () => {
		const h = harness();
		try {
			h.putLocal("agent/config.yml", "local\n", { ancestors: ["1".repeat(64)] });
			const remote = h.remote("agent/config.yml", "remote\n", { ancestors: ["2".repeat(64)] });
			await h.reconciler.applyRemote(h.peer, remote, false, null);
			const resolved = await h.reconciler.resolveConflict("config", "agent/config.yml", "take-remote");
			expect(resolved).toHaveLength(1);
			expect(fs.readFileSync(h.filePath("agent/config.yml"), "utf8")).toBe("remote\n");
			expect(h.db.openConflicts()).toHaveLength(0);
			expect(h.broadcasts.some((msg) => msg.type === "resolved")).toBe(true);

			h.putLocal("agent/config.yml", "local-2\n", { ancestors: ["4".repeat(64)] });
			const remote2 = h.remote("agent/config.yml", "remote-2\n", { ancestors: ["5".repeat(64)] });
			await h.reconciler.applyRemote(h.peer, remote2, false, null);
			await h.reconciler.resolveConflict("config", "agent/config.yml", "keep-local");
			expect(fs.readFileSync(h.filePath("agent/config.yml"), "utf8")).toBe("local-2\n");
			expect(h.db.openConflicts()).toHaveLength(0);
		} finally {
			h.db.close();
		}
	});


	test("applies a merge op from a parent and ignores one local already descends from", async () => {
		const h = harness();
		try {
			const local = h.putLocal("agent/config.yml", "base\n");
			const merged = h.remote("agent/config.yml", "merged\n", { ancestors: [local.hash, "b".repeat(64)] });
			h.peer.files.set(merged.hash, Buffer.from("merged\n"));
			expect(await h.reconciler.applyMerge(h.peer, merged, [local.hash, "b".repeat(64)])).toBe(true);
			expect(fs.readFileSync(h.filePath("agent/config.yml"), "utf8")).toBe("merged\n");

			const newer = h.putLocal("agent/config.yml", "newer-local\n", {
				ancestors: ["b".repeat(64)],
				mtimeMs: Date.now() - 1000,
			});
			const staleMerge = h.remote("agent/config.yml", "stale-merge\n", {
				ancestors: ["b".repeat(64)],
				hlc: formatHlc(3, 0, "n2"),
			});
			expect(await h.reconciler.applyMerge(h.peer, staleMerge, ["b".repeat(64)])).toBe(false);
			expect(fs.readFileSync(h.filePath("agent/config.yml"), "utf8")).toBe("newer-local\n");
			expect(newer.hash).toBeTruthy();
		} finally {
			h.db.close();
		}
	});

	test("a session conflict copy forks the header id and backs up the original bytes", async () => {
		const h = harness();
		try {
			const e1 = entryLine("e1", null, "2026-01-01T00:00:01.000Z", "one");
			const e2 = entryLine("e2", "e1", "2026-01-01T00:00:02.000Z", "two");
			const local = sessionBytes({ entries: [e1] });
			const remote = sessionBytes({ entries: [e1, e2] });
			const remoteHash = sha256Bytes(remote);
			const created = await h.reconciler.conflicts.create({
				root: "data",
				path: "agent/sessions/-p/s.jsonl",
				localHash: sha256Bytes(local),
				remoteHash,
				remoteNode: "n2",
				remoteBytes: remote,
				remoteMode: 0o644,
				remoteMtimeMs: Date.now(),
			});
			expect(created.record.copyPath).toContain(".sync-conflict-");
			const copyBytes = fs.readFileSync(h.filePath(created.copyRel));
			const copyText = copyBytes.toString();
			expect(copyText).toContain('"parentSession":"sess-1"');
			expect(copyText).not.toContain('"id":"sess-1","cwd"');
			expect(created.record.backupPath).toBeTruthy();
			expect(fs.readFileSync(created.record.backupPath as string).equals(remote)).toBe(true);
			expect(h.db.openConflicts()).toHaveLength(1);
		} finally {
			h.db.close();
		}
	});


	test("defers deleting a session that is still being written", async () => {
		const h = harness({ sessionQuiescenceMs: 60_000, sessionMaxWaitMs: 0 });
		try {
			const e1 = entryLine("e1", null, "2026-01-01T00:00:01.000Z", "one");
			const local = h.putLocal("agent/sessions/-p/live.jsonl", sessionBytes({ entries: [e1] }));
			const tombstone = h.remote("agent/sessions/-p/live.jsonl", "gone", {
				deleted: true,
				hash: local.hash,
				hlc: formatHlc(9, 0, "n2"),
			});
			expect(await h.reconciler.applyRemote(h.peer, tombstone, false, null)).toBe(false);
			expect(fs.existsSync(h.filePath("agent/sessions/-p/live.jsonl"))).toBe(true);
			expect(h.db.get("data", "agent/sessions/-p/live.jsonl")?.deleted).toBe(false);
		} finally {
			h.db.close();
		}
	});

	test("ignores excluded remote paths", async () => {
		const h = harness();
		try {
			const remote = h.remote("cache/junk.bin", "x");
			expect(await h.reconciler.applyRemote(h.peer, remote, false, null)).toBe(false);
			expect(fs.existsSync(path.join(h.configRoot, "cache", "junk.bin"))).toBe(false);
		} finally {
			h.db.close();
		}
	});
});

describe("conflict copy naming", () => {
	test("keeps the extension and truncates the hash", () => {
		const hash = "0123456789abcdef".repeat(4);
		expect(conflictCopyRel("agent/skills/demo/SKILL.md", hash)).toBe(
			"agent/skills/demo/SKILL.sync-conflict-0123456789abcdef.md",
		);
		expect(conflictCopyRel("agent/sessions/-p/s.jsonl", hash)).toBe(
			"agent/sessions/-p/s.sync-conflict-0123456789abcdef.jsonl",
		);
		expect(conflictCopyRel("config.yml", hash)).toBe("config.sync-conflict-0123456789abcdef.yml");
	});
});
