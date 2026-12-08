import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sha256Bytes } from "../src/daemon/hash";
import {
	forkSessionBytes,
	isSessionFile,
	mergeSessions,
	parseSession,
	tryAppendSession,
} from "../src/daemon/session-merge";

function tmp(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "omp-sync-session-"));
}

export function titleSlot(title: string, updatedAt: string): Buffer {
	const base = JSON.stringify({ type: "title", v: 1, title, source: "auto", updatedAt, pad: "" });
	const pad = 256 - 1 - base.length;
	if (pad < 0) throw new Error("title too long for fixture");
	const line = JSON.stringify({ type: "title", v: 1, title, source: "auto", updatedAt, pad: " ".repeat(pad) });
	if (line.length !== 255) throw new Error("slot fixture is not 255 bytes");
	return Buffer.from(`${line}\n`);
}

function line(id: string, parentId: string | null, timestamp: string, text: string): string {
	return JSON.stringify({ id, parentId, timestamp, type: "message", text });
}

function sessionBytes(opts: {
	id?: string;
	title?: string;
	updatedAt?: string;
	entries: string[];
	slot?: boolean;
	cwd?: string;
}): Buffer {
	const header = JSON.stringify({ type: "session", version: 3, id: opts.id ?? "sess-1", cwd: opts.cwd ?? "/work" });
	const parts: Buffer[] = [];
	if (opts.slot !== false) parts.push(titleSlot(opts.title ?? "Title", opts.updatedAt ?? "2026-01-01T00:00:00.000Z"));
	parts.push(Buffer.from(`${header}\n`));
	for (const entry of opts.entries) parts.push(Buffer.from(`${entry}\n`));
	return Buffer.concat(parts);
}

describe("session parsing", () => {
	test("recognizes a slotted session and a legacy header-at-zero file", () => {
		const slotted = sessionBytes({ entries: [line("e1", null, "2026-01-01T00:00:01.000Z", "hi")] });
		expect(isSessionFile(slotted.subarray(0, 64), slotted.subarray(64, 512))).toBe(true);
		const legacy = sessionBytes({ slot: false, entries: [line("e1", null, "2026-01-01T00:00:01.000Z", "hi")] });
		expect(isSessionFile(legacy.subarray(0, 64), legacy.subarray(64, 512))).toBe(true);
		expect(parseSession(legacy)?.slot).toBeNull();
		expect(parseSession(slotted)?.headerId).toBe("sess-1");
	});

	test("rejects non-session JSON and malformed entry lines", () => {
		expect(isSessionFile(Buffer.from('{"type":"title"}\n'), Buffer.from(""))).toBe(false);
		const broken = Buffer.concat([
			titleSlot("T", "2026-01-01T00:00:00.000Z"),
			Buffer.from('{"type":"session","version":3,"id":"s"}\n'),
			Buffer.from("{not json}\n"),
		]);
		expect(parseSession(broken)).toBeNull();
	});
});

describe("mergeSessions", () => {
	test("union-merge of a same-id append is order independent", async () => {
		const e1 = line("e1", null, "2026-01-01T00:00:01.000Z", "one");
		const e2 = line("e2", "e1", "2026-01-01T00:00:02.000Z", "two");
		const e3 = line("e3", "e2", "2026-01-01T00:00:03.000Z", "three");
		const local = sessionBytes({ entries: [e1, e2] });
		const remote = sessionBytes({ entries: [e1, e2, e3], title: "Remote title", updatedAt: "2026-01-02T00:00:00.000Z" });
		const merged = await mergeSessions(local, remote);
		expect(merged.ok).toBe(true);
		if (!merged.ok) return;
		expect(merged.bytes.toString()).toContain('"id":"e3"');
		expect(merged.titleSource).toBe("remote");
		const swapped = await mergeSessions(remote, local);
		expect(swapped.ok).toBe(true);
		if (!swapped.ok) return;
		expect(swapped.bytes.equals(merged.bytes)).toBe(true);
	});

	test("concurrent disjoint appends union by timestamp", async () => {
		const e1 = line("e1", null, "2026-01-01T00:00:01.000Z", "one");
		const e2 = line("e2", "e1", "2026-01-01T00:00:02.000Z", "left");
		const e3 = line("e3", "e1", "2026-01-01T00:00:03.000Z", "right");
		const local = sessionBytes({ entries: [e1, e2] });
		const remote = sessionBytes({ entries: [e1, e3] });
		const merged = await mergeSessions(local, remote);
		expect(merged.ok).toBe(true);
		if (!merged.ok) return;
		const ids = (parseSession(merged.bytes)?.entries ?? []).map((e) => e.id);
		expect(ids).toEqual(["e1", "e2", "e3"]);
		const swapped = await mergeSessions(remote, local);
		if (!swapped.ok) throw new Error("swap failed");
		expect(swapped.bytes.equals(merged.bytes)).toBe(true);
	});

	test("same entry id with different content keeps the later timestamp", async () => {
		const older = line("e2", "e1", "2026-01-01T00:00:02.000Z", "old");
		const newer = line("e2", "e1", "2026-01-01T00:00:09.000Z", "new");
		const e1 = line("e1", null, "2026-01-01T00:00:01.000Z", "one");
		const local = sessionBytes({ entries: [e1, older] });
		const remote = sessionBytes({ entries: [e1, newer] });
		const merged = await mergeSessions(local, remote);
		if (!merged.ok) throw new Error("merge failed");
		const entries = parseSession(merged.bytes)?.entries ?? [];
		expect(entries.find((e) => e.id === "e2")?.raw).toBe(newer);
		expect(merged.warnings.length).toBe(1);
		const swapped = await mergeSessions(remote, local);
		if (!swapped.ok) throw new Error("swap failed");
		expect(swapped.bytes.equals(merged.bytes)).toBe(true);
	});

	test("title winner uses updatedAt and raw tie-break", async () => {
		const e1 = line("e1", null, "2026-01-01T00:00:01.000Z", "one");
		const local = sessionBytes({ title: "A", updatedAt: "2026-01-02T00:00:00.000Z", entries: [e1] });
		const remote = sessionBytes({ title: "B", updatedAt: "2026-01-03T00:00:00.000Z", entries: [e1] });
		const merged = await mergeSessions(local, remote);
		if (!merged.ok) throw new Error("merge failed");
		expect(merged.bytes.subarray(0, 256).equals(titleSlot("B", "2026-01-03T00:00:00.000Z"))).toBe(true);
	});

	test("rejects different session ids and malformed inputs", async () => {
		const e1 = line("e1", null, "2026-01-01T00:00:01.000Z", "one");
		const a = sessionBytes({ id: "sess-a", entries: [e1] });
		const b = sessionBytes({ id: "sess-b", entries: [e1] });
		expect((await mergeSessions(a, b)).ok).toBe(false);
		expect((await mergeSessions(a, Buffer.from("nope"))).ok).toBe(false);
	});

	test("a legacy file without a slot is not rewritten into a slotted format", async () => {
		const e1 = line("e1", null, "2026-01-01T00:00:01.000Z", "one");
		const e2 = line("e2", "e1", "2026-01-01T00:00:02.000Z", "two");
		const merged = await mergeSessions(
			sessionBytes({ slot: false, entries: [e1] }),
			sessionBytes({ slot: false, entries: [e1, e2] }),
		);
		if (!merged.ok) throw new Error("merge failed");
		expect(merged.bytes.subarray(0, 1).toString()).toBe("{");
		expect((parseSession(merged.bytes)?.entries ?? []).map((e) => e.id)).toEqual(["e1", "e2"]);
	});
});

describe("tryAppendSession", () => {
	function base(): { file: string; bytes: Buffer; hash: string } {
		const dir = tmp();
		const file = path.join(dir, "s.jsonl");
		const bytes = Buffer.from(`${line("e1", null, "2026-01-01T00:00:01.000Z", "one")}\n`);
		fs.writeFileSync(file, bytes);
		const old = new Date(Date.now() - 5000);
		fs.utimesSync(file, old, old);
		return { file, bytes, hash: sha256Bytes(bytes) };
	}

	test("appends a matching suffix and updates the size", async () => {
		const { file, bytes, hash } = base();
		const suffix = Buffer.from(`${line("e2", "e1", "2026-01-01T00:00:02.000Z", "two")}\n`);
		const newBytes = Buffer.concat([bytes, suffix]);
		const ok = await tryAppendSession(file, hash, bytes.length, sha256Bytes(newBytes), newBytes.length, suffix);
		expect(ok).toBe(true);
		expect(fs.readFileSync(file).equals(newBytes)).toBe(true);
	});

	test("rolls back when the resulting hash differs", async () => {
		const { file, bytes, hash } = base();
		const suffix = Buffer.from("garbage\n");
		const ok = await tryAppendSession(file, hash, bytes.length, "f".repeat(64), bytes.length + suffix.length, suffix);
		expect(ok).toBe(false);
		expect(fs.readFileSync(file).equals(bytes)).toBe(true);
	});

	test("refuses a live session, a hash mismatch, or a lock file", async () => {
		const { file, bytes, hash } = base();
		fs.utimesSync(file, new Date(), new Date());
		expect(await tryAppendSession(file, hash, bytes.length, "f".repeat(64), bytes.length + 1, Buffer.from("x"))).toBe(false);
		const old = new Date(Date.now() - 5000);
		fs.utimesSync(file, old, old);
		expect(await tryAppendSession(file, "e".repeat(64), bytes.length, "f".repeat(64), bytes.length + 1, Buffer.from("x"))).toBe(false);
		fs.writeFileSync(`${file}.lock.os`, "pid");
		expect(await tryAppendSession(file, hash, bytes.length, "f".repeat(64), bytes.length + 1, Buffer.from("x"))).toBe(false);
	});
});

describe("forkSessionBytes", () => {
	test("rewrites the header id and records the parent session", () => {
		const original = sessionBytes({ id: "sess-original", entries: [line("e1", null, "2026-01-01T00:00:01.000Z", "one")] });
		const forked = forkSessionBytes(original, "11111111-1111-4111-8111-111111111111");
		expect(forked).not.toBeNull();
		const parsed = parseSession(forked as Buffer);
		expect(parsed?.headerId).toBe("11111111-1111-4111-8111-111111111111");
		const header = JSON.parse((forked as Buffer).subarray(256).toString().split("\n")[0]) as { parentSession?: string };
		expect(header.parentSession).toBe("sess-original");
		expect(parsed?.entries.map((e) => e.id)).toEqual(["e1"]);
		expect((forked as Buffer).subarray(0, 256).equals(original.subarray(0, 256))).toBe(true);
	});
});
