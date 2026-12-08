import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HashCache, sha256File } from "../src/daemon/hash";

function tmp(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "omp-sync-hash-"));
}

function bump(p: string, secondsAhead: number): void {
	const t = new Date(Date.now() + secondsAhead * 1000);
	fs.utimesSync(p, t, t);
}

describe("sha256File", () => {
	test("hashes empty and non-empty files", async () => {
		const dir = tmp();
		const empty = path.join(dir, "empty");
		fs.writeFileSync(empty, "");
		expect(await sha256File(empty)).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
		const file = path.join(dir, "f");
		fs.writeFileSync(file, "hello");
		expect(await sha256File(file)).toBe("2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824");
	});
});

describe("HashCache append path", () => {
	test("resumes a JSONL hash when bytes are appended", async () => {
		const dir = tmp();
		const file = path.join(dir, "session.jsonl");
		fs.writeFileSync(file, '{"id":1}\n');
		bump(file, -10);
		const cache = new HashCache();
		const first = await cache.hashFile(file);
		expect(first.appendOnly).toBe(false);
		fs.appendFileSync(file, '{"id":2}\n');
		bump(file, 10);
		const second = await cache.hashFile(file);
		expect(second.appendOnly).toBe(true);
		expect(second.baseSize).toBe(first.size);
		expect(second.hash).toBe(await sha256File(file));
		expect(second.size).toBe(first.size + 9);
	});

	test("falls back to a full hash when the head changes", async () => {
		const dir = tmp();
		const file = path.join(dir, "session.jsonl");
		fs.writeFileSync(file, '{"title":"a"}\n');
		bump(file, -10);
		const cache = new HashCache();
		const first = await cache.hashFile(file);
		fs.writeFileSync(file, '{"title":"b"}\n{"x":1}\n');
		bump(file, 10);
		const second = await cache.hashFile(file);
		expect(second.appendOnly).toBe(false);
		expect(second.hash).toBe(await sha256File(file));
		expect(second.size).toBeGreaterThan(first.size);
	});

	test("falls back to a full hash when the tail changes", async () => {
		const dir = tmp();
		const file = path.join(dir, "session.jsonl");
		fs.writeFileSync(file, '{"id":1}\n{"id":2}\n');
		bump(file, -10);
		const cache = new HashCache();
		await cache.hashFile(file);
		const text = fs.readFileSync(file, "utf8").split("\n");
		text[1] = '{"id":9}';
		fs.writeFileSync(file, `${text.join("\n")}{"id":3}\n`);
		bump(file, 10);
		const second = await cache.hashFile(file);
		expect(second.appendOnly).toBe(false);
		expect(second.hash).toBe(await sha256File(file));
	});

	test("falls back to a full hash when the inode changes", async () => {
		const dir = tmp();
		const file = path.join(dir, "session.jsonl");
		fs.writeFileSync(file, '{"id":1}\n');
		bump(file, -10);
		const cache = new HashCache();
		await cache.hashFile(file);
		const replacement = path.join(dir, "replacement.tmp");
		fs.writeFileSync(replacement, '{"id":1}\n{"id":2}\n');
		fs.renameSync(replacement, file);
		bump(file, 10);
		const second = await cache.hashFile(file);
		expect(second.appendOnly).toBe(false);
		expect(second.hash).toBe(await sha256File(file));
	});

	test("non-JSONL appends always take the full path", async () => {
		const dir = tmp();
		const file = path.join(dir, "config.yml");
		fs.writeFileSync(file, "a: 1\n");
		bump(file, -10);
		const cache = new HashCache();
		await cache.hashFile(file);
		fs.appendFileSync(file, "b: 2\n");
		bump(file, 10);
		const second = await cache.hashFile(file);
		expect(second.appendOnly).toBe(false);
	});

	test("cached stat hit avoids a re-read", async () => {
		const dir = tmp();
		const file = path.join(dir, "x.bin");
		fs.writeFileSync(file, "payload");
		const cache = new HashCache();
		const first = await cache.hashFile(file);
		const second = await cache.hashFile(file);
		expect(second.hash).toBe(first.hash);
		expect(second.appendOnly).toBe(false);
	});
});
