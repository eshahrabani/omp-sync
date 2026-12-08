import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { sha256File } from "./hash";

export const TITLE_SLOT_BYTES = 256;
const TITLE_PREFIX = '{"type":"title"';
const LOCK_SUFFIX = ".lock.os";

interface ParsedEntry {
	id: string;
	parentId: string | null;
	timestamp: string;
	raw: string;
}

interface ParsedTitle {
	updatedAt: string;
	raw: string;
}

export interface ParsedSession {
	slot: Buffer | null;
	title: ParsedTitle | null;
	headerRaw: string;
	headerId: string;
	entries: ParsedEntry[];
}

function parseTitleSlot(bytes: Buffer): { slot: Buffer; title: ParsedTitle } | null {
	if (bytes.length < TITLE_SLOT_BYTES) return null;
	const slot = bytes.subarray(0, TITLE_SLOT_BYTES);
	if (slot[slot.length - 1] !== 0x0a) return null;
	const text = slot.toString("utf8").trim();
	if (!text.startsWith(TITLE_PREFIX)) return null;
	try {
		const parsed = JSON.parse(text) as Record<string, unknown>;
		if (parsed.type !== "title") return null;
		return { slot: Buffer.from(slot), title: { updatedAt: String(parsed.updatedAt ?? ""), raw: text } };
	} catch {
		return null;
	}
}

function timestampKey(value: unknown): string {
	if (typeof value === "number" && Number.isFinite(value)) return String(value).padStart(20, "0");
	if (typeof value === "string") return value;
	return "";
}

/**
 * Parse an omp session: optional 256-byte title slot, header line, entry lines.
 * Returns null when the header is missing or malformed.
 */
export function parseSession(bytes: Buffer): ParsedSession | null {
	const title = parseTitleSlot(bytes);
	const offset = title ? TITLE_SLOT_BYTES : 0;
	const text = bytes.subarray(offset).toString("utf8");
	const lines = text.split("\n");
	let headerIndex = 0;
	while (headerIndex < lines.length && lines[headerIndex].trim() === "") headerIndex++;
	const headerRaw = lines[headerIndex] ?? "";
	let header: Record<string, unknown>;
	try {
		header = JSON.parse(headerRaw) as Record<string, unknown>;
	} catch {
		return null;
	}
	if (header.type !== "session" || typeof header.id !== "string" || header.id === "") return null;
	const entries: ParsedEntry[] = [];
	for (let i = headerIndex + 1; i < lines.length; i++) {
		const raw = lines[i];
		if (raw.trim() === "") continue;
		let parsed: Record<string, unknown>;
		try {
			parsed = JSON.parse(raw) as Record<string, unknown>;
		} catch {
			return null;
		}
		if (typeof parsed.id !== "string") return null;
		entries.push({
			id: parsed.id,
			parentId: typeof parsed.parentId === "string" ? parsed.parentId : null,
			timestamp: timestampKey(parsed.timestamp),
			raw,
		});
	}
	return { slot: title?.slot ?? null, title: title?.title ?? null, headerRaw, headerId: header.id, entries };
}

export function isSessionFile(head: Buffer, bodySample: Buffer): boolean {
	const sample = Buffer.concat([head, bodySample]);
	const title = parseTitleSlot(sample);
	return parseHeaderAt(sample, title ? TITLE_SLOT_BYTES : 0) !== null;
}

function parseHeaderAt(bytes: Buffer, offset: number): Record<string, unknown> | null {
	const text = bytes.subarray(offset).toString("utf8");
	const firstLine = text.split("\n")[0] ?? "";
	try {
		const parsed = JSON.parse(firstLine) as Record<string, unknown>;
		if (parsed.type === "session" && typeof parsed.id === "string" && parsed.id !== "") return parsed;
	} catch {
		// Not a header.
	}
	return null;
}

export type SessionMergeResult =
	| { ok: true; bytes: Buffer; titleSource: "local" | "remote"; warnings: string[] }
	| { ok: false; reason: string };

function chooseEntry(existing: ParsedEntry, candidate: ParsedEntry, warnings: string[]): ParsedEntry {
	if (existing.raw === candidate.raw) return existing;
	const later =
		existing.timestamp === candidate.timestamp
			? existing.raw < candidate.raw
				? existing
				: candidate
			: existing.timestamp > candidate.timestamp
				? existing
				: candidate;
	warnings.push(`duplicate entry ${existing.id} resolved to timestamp/raw winner`);
	return later;
}

/**
 * Union-merge two versions of the same session. Output is byte-identical when
 * the local and remote arguments are swapped.
 */
export async function mergeSessions(localBytes: Buffer, remoteBytes: Buffer): Promise<SessionMergeResult> {
	const local = parseSession(localBytes);
	const remote = parseSession(remoteBytes);
	if (!local) return { ok: false, reason: "local session unparsable" };
	if (!remote) return { ok: false, reason: "remote session unparsable" };
	if (local.headerId !== remote.headerId) return { ok: false, reason: "session ids differ" };
	const warnings: string[] = [];

	let slot: Buffer | null = null;
	let titleSource: "local" | "remote" = "local";
	if (local.title && remote.title) {
		let localWins =
			local.title.updatedAt === remote.title.updatedAt
				? local.title.raw > remote.title.raw
				: local.title.updatedAt > remote.title.updatedAt;
		if (local.title.raw === remote.title.raw) localWins = true;
		slot = localWins ? local.slot : remote.slot;
		titleSource = localWins ? "local" : "remote";
	} else if (local.title) {
		slot = local.slot;
	} else if (remote.title) {
		slot = remote.slot;
		titleSource = "remote";
	}

	const headerRaw = local.headerRaw <= remote.headerRaw ? local.headerRaw : remote.headerRaw;

	const chosen = new Map<string, ParsedEntry>();
	const add = (entry: ParsedEntry) => {
		const existing = chosen.get(entry.id);
		chosen.set(entry.id, existing ? chooseEntry(existing, entry, warnings) : entry);
	};
	for (const entry of local.entries) add(entry);
	for (const entry of remote.entries) add(entry);

	const idsLocal = local.entries.map((e) => e.id);
	const idsRemote = remote.entries.map((e) => e.id);
	let prefixLen = 0;
	while (prefixLen < idsLocal.length && prefixLen < idsRemote.length && idsLocal[prefixLen] === idsRemote[prefixLen]) {
		prefixLen += 1;
	}
	const prefixIds = idsLocal.slice(0, prefixLen);
	const prefixSet = new Set(prefixIds);
	const remaining = [...chosen.values()]
		.filter((e) => !prefixSet.has(e.id))
		.sort((a, b) => (a.timestamp === b.timestamp ? a.id.localeCompare(b.id) : a.timestamp.localeCompare(b.timestamp)));

	const ordered: ParsedEntry[] = [];
	for (const id of prefixIds) {
		const entry = chosen.get(id);
		if (entry) ordered.push(entry);
	}
	ordered.push(...remaining);

	const parts: Buffer[] = [];
	if (slot) parts.push(slot);
	parts.push(Buffer.from(`${headerRaw}\n`));
	for (const entry of ordered) parts.push(Buffer.from(`${entry.raw}\n`));
	return { ok: true, bytes: Buffer.concat(parts), titleSource, warnings };
}

/**
 * Append a verified suffix to a quiescent session file. Returns false without
 * touching the file when preconditions fail or the resulting hash mismatches;
 * truncates back to the base size only when no other writer extended it.
 */
export async function tryAppendSession(
	localPath: string,
	baseHash: string,
	baseSize: number,
	newHash: string,
	newSize: number,
	suffix: Buffer,
): Promise<boolean> {
	if (newSize !== baseSize + suffix.length) return false;
	let stat: fs.Stats;
	try {
		stat = await fs.promises.lstat(localPath);
	} catch {
		return false;
	}
	if (!stat.isFile() || stat.size !== baseSize) return false;
	if (Date.now() - stat.mtimeMs < 1000) return false;
	if (fs.existsSync(`${localPath}${LOCK_SUFFIX}`)) return false;
	if ((await sha256File(localPath)) !== baseHash) return false;
	const handle = await fs.promises.open(localPath, "a");
	try {
		await handle.writeFile(suffix);
		await handle.sync();
	} finally {
		await handle.close();
	}
	if ((await sha256File(localPath)) === newHash) return true;
	const after = await fs.promises.lstat(localPath);
	if (after.size === newSize) {
		await fs.promises.truncate(localPath, baseSize);
	}
	return false;
}

/**
 * Fork a session: same title slot and body, fresh header id, parentSession set
 * to the original session id. Used for conflict copies so two files never carry
 * the same omp session id.
 */
export function forkSessionBytes(bytes: Buffer, newId = randomUUID()): Buffer | null {
	const parsed = parseSession(bytes);
	if (!parsed) return null;
	let header: Record<string, unknown>;
	try {
		header = JSON.parse(parsed.headerRaw) as Record<string, unknown>;
	} catch {
		return null;
	}
	const original = parsed.headerId;
	header.id = newId;
	header.parentSession = original;
	const offset = parsed.slot ? TITLE_SLOT_BYTES : 0;
	const rest = bytes.subarray(offset).toString("utf8");
	const headerEnd = rest.indexOf("\n");
	const body = headerEnd >= 0 ? rest.slice(headerEnd + 1) : "";
	return Buffer.concat([parsed.slot ?? Buffer.alloc(0), Buffer.from(`${JSON.stringify(header)}\n${body}`)]);
}
