import { describe, expect, test } from "bun:test";
import {
	type FileEntry,
	manifestDigest,
	parseClientMessage,
	parseServerMessage,
	PROTOCOL_VERSION,
} from "../src/shared/protocol";

function entry(overrides: Partial<FileEntry> = {}): FileEntry {
	return {
		root: "config",
		path: "agent/config.yml",
		hash: "a".repeat(64),
		size: 10,
		mtimeMs: 1000,
		mode: 0o644,
		deleted: false,
		ancestors: [],
		hlc: "00000000000001-0000-n1",
		...overrides,
	};
}

describe("protocol messages", () => {
	test("round-trips a hello", () => {
		const hello = {
			type: "hello" as const,
			protocol: PROTOCOL_VERSION,
			nodeId: "n1",
			nodeName: "host",
			roots: ["config" as const, "data" as const],
			version: "0.1.0",
		};
		const parsed = parseClientMessage(JSON.parse(JSON.stringify(hello)));
		expect(parsed).toEqual(hello);
		const withPort = { ...hello, port: 38471 };
		expect(parseClientMessage(withPort)).toEqual(withPort);
	});

	test("rejects bad hellos", () => {
		const base = { type: "hello", protocol: 1, nodeId: "n1", nodeName: "h", roots: ["config"], version: "1" };
		expect(parseClientMessage({ ...base, protocol: 2 })).toBeNull();
		expect(parseClientMessage({ ...base, nodeId: "" })).toBeNull();
		expect(parseClientMessage({ ...base, roots: ["nope"] })).toBeNull();
		expect(parseClientMessage({ ...base, roots: "config" })).toBeNull();
		expect(parseClientMessage({ ...base, port: 0 })).toBeNull();
		expect(parseClientMessage({ ...base, port: 70000 })).toBeNull();
	});

	test("validates change entries", () => {
		const good = { type: "change", entry: entry(), appendOnly: false, baseSize: null };
		expect(parseClientMessage(good)).toEqual(good);
		for (const bad of [
			{ ...good, entry: entry({ hash: "xyz" }) },
			{ ...good, entry: entry({ path: "../escape" }) },
			{ ...good, entry: entry({ path: "/abs" }) },
			{ ...good, entry: entry({ path: "a\\b" }) },
			{ ...good, entry: entry({ root: "other" as never }) },
			{ ...good, entry: entry({ size: -1 }) },
			{ ...good, entry: entry({ ancestors: [1] as never }) },
			{ ...good, appendOnly: "yes" as never },
			{ ...good, baseSize: -1 },
		]) {
			expect(parseClientMessage(bad)).toBeNull();
		}
	});

	test("round-trips server hello_ack and rejects missing digests", () => {
		const ack = {
			type: "hello_ack" as const,
			protocol: PROTOCOL_VERSION,
			nodeId: "n2",
			nodeName: "peer",
			roots: ["config" as const],
			version: "0.1.0",
			digests: { config: "f".repeat(64) },
		};
		expect(parseServerMessage(ack)).toEqual(ack);
		expect(parseServerMessage({ ...ack, digests: undefined })).toBeNull();
		expect(parseServerMessage({ type: "pong" })).toEqual({ type: "pong" });
	});
});

describe("manifestDigest", () => {
	test("is order-independent and ignores mtime", () => {
		const a = entry({ path: "b" });
		const b = entry({ path: "a", hash: "b".repeat(64) });
		const first = manifestDigest([a, b]);
		expect(manifestDigest([b, a])).toBe(first);
		expect(manifestDigest([{ ...a, mtimeMs: 999999 }, b])).toBe(first);
	});

	test("changes with metadata, ancestors, or deletion state", () => {
		const base = entry();
		const digest = manifestDigest([base]);
		expect(manifestDigest([{ ...base, mode: 0o600 }])).not.toBe(digest);
		expect(manifestDigest([{ ...base, hlc: "00000000000002-0000-n2" }])).not.toBe(digest);
		expect(manifestDigest([{ ...base, ancestors: ["b".repeat(64)] }])).not.toBe(digest);
		expect(manifestDigest([{ ...base, deleted: true }])).not.toBe(digest);
	});
});
