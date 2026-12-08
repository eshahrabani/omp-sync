import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { threeWayMerge } from "../src/daemon/text-merge";

const hasGit = Bun.which("git") !== null;

function stateDir(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "omp-sync-merge-state-"));
}

describe("threeWayMerge", () => {
	test("merges non-overlapping edits", async () => {
		if (!hasGit) return;
		const outcome = await threeWayMerge({
			local: Buffer.from("l1\nl2\nl3\nl4\nb5\nl6\n"),
			base: Buffer.from("l1\nb2\nl3\nl4\nb5\nl6\n"),
			remote: Buffer.from("l1\nb2\nl3\nl4\nr5\nl6\n"),
			rel: "config.yml",
			stateDir: stateDir(),
		});
		expect(outcome.ok).toBe(true);
		expect(outcome.merged?.toString()).toBe("l1\nl2\nl3\nl4\nr5\nl6\n");
	});

	test("reports a conflict and preserves the diagnostic output", async () => {
		if (!hasGit) return;
		const state = stateDir();
		const outcome = await threeWayMerge({
			local: Buffer.from("same\nlocal\n"),
			base: Buffer.from("same\nbase\n"),
			remote: Buffer.from("same\nremote\n"),
			rel: "config.yml",
			stateDir: state,
		});
		expect(outcome.ok).toBe(false);
		expect(outcome.reason).toBe("merge conflict");
		expect(outcome.conflictPath).toBeTruthy();
		expect(fs.existsSync(outcome.conflictPath as string)).toBe(true);
	});

	test("rejects a clean merge that is invalid JSON", async () => {
		if (!hasGit) return;
		const outcome = await threeWayMerge({
			local: Buffer.from('{"a":1}\nBROKEN\n'),
			base: Buffer.from('{"a":1}\n'),
			remote: Buffer.from('{"a":1}\n'),
			rel: "mcp.json",
			stateDir: stateDir(),
		});
		expect(outcome.ok).toBe(false);
		expect(outcome.reason).toContain("JSON");
	});

	test("handles a missing git binary as a conflict fallback", async () => {
		const originalPath = process.env.PATH;
		process.env.PATH = "/nonexistent";
		try {
			const outcome = await threeWayMerge({
				local: Buffer.from("a\n"),
				base: Buffer.from("b\n"),
				remote: Buffer.from("c\n"),
				rel: "x.txt",
			});
			expect(outcome.ok).toBe(false);
		} finally {
			process.env.PATH = originalPath;
		}
	});
});
