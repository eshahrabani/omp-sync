import { createHash } from "node:crypto";

import { type RootId, safeRelPath } from "./paths";

export const PROTOCOL_VERSION = 1 as const;

export interface FileEntry {
	root: RootId;
	path: string;
	hash: string;
	size: number;
	mtimeMs: number;
	mode: number;
	deleted: boolean;
	ancestors: string[];
	hlc: string;
}

export type ClientMessage =
	| { type: "hello"; protocol: 1; nodeId: string; nodeName: string; roots: RootId[]; token?: string; version: string; port?: number }
	| { type: "manifest_digest"; roots: Record<string, string> }
	| { type: "change"; entry: FileEntry; appendOnly: boolean; baseSize: number | null }
	| { type: "merge"; entry: FileEntry; parents: string[] }
	| { type: "conflict"; root: RootId; path: string; hash: string; nodeId: string; hlc: string }
	| { type: "resolved"; root: RootId; path: string; hash: string; hlc: string }
	| { type: "history_changed"; key: string; digest: string }
	| { type: "ping" };

export type ServerMessage =
	| {
			type: "hello_ack";
			protocol: 1;
			nodeId: string;
			nodeName: string;
			roots: RootId[];
			version: string;
			digests: Record<string, string>;
			port?: number;
	  }
	| { type: "manifest_digest"; roots: Record<string, string> }
	| { type: "change"; entry: FileEntry; appendOnly: boolean; baseSize: number | null }
	| { type: "merge"; entry: FileEntry; parents: string[] }
	| { type: "conflict"; root: RootId; path: string; hash: string; nodeId: string; hlc: string }
	| { type: "resolved"; root: RootId; path: string; hash: string; hlc: string }
	| { type: "history_changed"; key: string; digest: string }
	| { type: "pong" };

const ROOT_IDS: Record<string, true> = { config: true, data: true, agent: true };

export function isRootId(value: unknown): value is RootId {
	return typeof value === "string" && ROOT_IDS[value] === true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((v) => typeof v === "string");
}

export function isFileEntry(value: unknown): value is FileEntry {
	if (!isRecord(value)) return false;
	if (!isRootId(value.root)) return false;
	if (safeRelPath(String(value.path)) === null) return false;
	if (typeof value.hash !== "string" || !/^[0-9a-f]{64}$/.test(value.hash)) return false;
	if (typeof value.size !== "number" || !Number.isInteger(value.size) || value.size < 0) return false;
	if (typeof value.mtimeMs !== "number" || !Number.isFinite(value.mtimeMs)) return false;
	if (typeof value.mode !== "number" || !Number.isInteger(value.mode)) return false;
	if (typeof value.deleted !== "boolean") return false;
	if (!isStringArray(value.ancestors)) return false;
	if (typeof value.hlc !== "string" || value.hlc === "") return false;
	return true;
}

function hasHello(msg: Record<string, unknown>, ack: boolean): boolean {
	return (
		msg.protocol === PROTOCOL_VERSION &&
		typeof msg.nodeId === "string" &&
		msg.nodeId !== "" &&
		typeof msg.nodeName === "string" &&
		isStringArray(msg.roots) &&
		msg.roots.every((r) => isRootId(r)) &&
		typeof msg.version === "string" &&
		(msg.port === undefined || (typeof msg.port === "number" && Number.isInteger(msg.port) && msg.port >= 1 && msg.port <= 65535)) &&
		(!ack || isRecord(msg.digests))
	);
}

export function parseClientMessage(raw: unknown): ClientMessage | null {
	if (!isRecord(raw) || typeof raw.type !== "string") return null;
	switch (raw.type) {
		case "hello":
			return hasHello(raw, false) && (raw.token === undefined || typeof raw.token === "string")
				? (raw as unknown as ClientMessage)
				: null;
		case "manifest_digest":
			return isRecord(raw.roots) && Object.values(raw.roots).every((v) => typeof v === "string")
				? (raw as unknown as ClientMessage)
				: null;
		case "change":
			return isFileEntry(raw.entry) &&
				typeof raw.appendOnly === "boolean" &&
				(raw.baseSize === null || (typeof raw.baseSize === "number" && raw.baseSize >= 0))
				? (raw as unknown as ClientMessage)
				: null;
		case "merge":
			return isFileEntry(raw.entry) && isStringArray(raw.parents) ? (raw as unknown as ClientMessage) : null;
		case "conflict":
			return isRootId(raw.root) &&
				typeof raw.path === "string" &&
				/^[0-9a-f]{64}$/.test(String(raw.hash)) &&
				typeof raw.nodeId === "string" &&
				typeof raw.hlc === "string"
				? (raw as unknown as ClientMessage)
				: null;
		case "resolved":
			return isRootId(raw.root) &&
				typeof raw.path === "string" &&
				/^[0-9a-f]{64}$/.test(String(raw.hash)) &&
				typeof raw.hlc === "string"
				? (raw as unknown as ClientMessage)
				: null;
		case "history_changed":
			return typeof raw.key === "string" && typeof raw.digest === "string" ? (raw as unknown as ClientMessage) : null;
		case "ping":
			return { type: "ping" };
		default:
			return null;
	}
}

export function parseServerMessage(raw: unknown): ServerMessage | null {
	if (!isRecord(raw) || typeof raw.type !== "string") return null;
	if (raw.type === "hello_ack") return hasHello(raw, true) ? (raw as unknown as ServerMessage) : null;
	if (raw.type === "pong") return { type: "pong" };
	return parseClientMessage(raw) as ServerMessage | null;
}

/**
 * Per-root manifest digest. Metadata participates (mode/HLC/ancestors) so a
 * mode-only or ancestor-only change triggers reconciliation; mtime does not.
 */
export function manifestDigest(entries: FileEntry[]): string {
	const lines = entries
		.map((e) =>
			[e.path, e.hash, e.deleted ? "1" : "0", String(e.mode), e.hlc, e.ancestors.join(",")].join("\0"),
		)
		.sort();
	return createHash("sha256").update(lines.join("\n")).digest("hex");
}
