import { createHash, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import type { SyncConfig } from "../shared/config";
import {
	isRootId,
	manifestDigest,
	parseClientMessage,
	PROTOCOL_VERSION,
	type ClientMessage,
	type FileEntry,
	type ServerMessage,
} from "../shared/protocol";
import { type Layout, type RootId, resolveInside, rootDir, safeRelPath } from "../shared/paths";
import type { FileRecord, StateDb } from "./index";
import type { ObjectStore } from "./objects";
import type { SyncLogger } from "./scanner";
import { isLoopbackIp, normalizeIp, Tailscale } from "./tailscale";

interface WsData {
	connId: number;
	remoteAddress: string;
}

interface WsLike {
	data: WsData;
	readyState: number;
	send(payload: string): void;
	close(code?: number, reason?: string): void;
}

interface BunServerLike {
	port: number;
	stop(force?: boolean): void;
	requestIP(req: Request): { address: string } | null;
	upgrade(req: Request, options: { data: WsData }): boolean;
}

interface BunServeConfigLike {
	hostname: string;
	port: number;
	fetch(req: Request, server: BunServerLike): Response | Promise<Response> | undefined;
	websocket: {
		open(ws: WsLike): void;
		message(ws: WsLike, message: string | Buffer): void;
		close(ws: WsLike, code: number, reason: string): void;
	};
}

declare const Bun: {
	serve(config: BunServeConfigLike): BunServerLike;
	file(filePath: string): Blob;
};

export interface ServerConnection {
	id: number;
	nodeId: string | null;
	nodeName: string | null;
	roots: RootId[];
	port: number | null;
	remoteAddress: string;
	send(msg: ServerMessage): void;
	close(code?: number, reason?: string): void;
}

interface ConnectionState {
	ws: WsLike;
	conn: ServerConnection;
	hello: boolean;
	helloTimeout: NodeJS.Timeout | null;
}

export interface ServerOptions {
	layout: Layout;
	config: SyncConfig;
	db: StateDb;
	nodeId: string;
	nodeName: string;
	token: string | null;
	version: string;
	tailscale?: Tailscale;
	objects?: ObjectStore;
	log?: SyncLogger;
	onMessage?: (conn: ServerConnection, msg: ClientMessage) => void;
	onHello?: (conn: ServerConnection) => void;
	onClose?: (conn: ServerConnection) => void;
	historyKeys?: () => Promise<{ key: string; digest: string }[]>;
	historyExport?: (key: string) => Promise<Uint8Array | null>;
}

function json(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function constantTimeEqual(a: string, b: string): boolean {
	const ha = createHash("sha256").update(a).digest();
	const hb = createHash("sha256").update(b).digest();
	return timingSafeEqual(ha, hb);
}

function entryOf(record: FileRecord): FileEntry {
	return {
		root: record.root,
		path: record.path,
		hash: record.hash,
		size: record.size,
		mtimeMs: record.mtimeMs,
		mode: record.mode,
		deleted: record.deleted,
		ancestors: record.ancestors,
		hlc: record.hlc,
	};
}

function presentedToken(req: Request, url: URL): string | null {
	const header = req.headers.get("authorization");
	if (header?.toLowerCase().startsWith("bearer ")) {
		const value = header.slice(7).trim();
		if (value !== "") return value;
	}
	const direct = req.headers.get("x-omp-sync-token");
	if (direct) return direct;
	return url.searchParams.get("token");
}

export class SyncServer {
	private readonly opts: ServerOptions;
	private readonly log: SyncLogger;
	private readonly tailscale: Tailscale;
	private bunServer: BunServerLike | null = null;
	private readonly states = new Map<number, ConnectionState>();
	private nextConnId = 1;
	private bound: { hostname: string; port: number } | null = null;

	constructor(opts: ServerOptions) {
		this.opts = opts;
		this.log = opts.log ?? (() => {});
		this.tailscale = opts.tailscale ?? new Tailscale({ log: (event, fields) => this.log("debug", event, fields) });
	}

	get address(): { hostname: string; port: number } | null {
		return this.bound;
	}

	listConnections(): ServerConnection[] {
		return [...this.states.values()].filter((s) => s.hello).map((s) => s.conn);
	}

	async start(): Promise<{ hostname: string; port: number }> {
		if (this.bunServer) return this.bound as { hostname: string; port: number };
		const hosts = await this.bindCandidates();
		let lastError: unknown = null;
		for (const hostname of hosts) {
			try {
				this.bunServer = Bun.serve({
					hostname,
					port: this.opts.config.port,
					fetch: (req, server) => this.handleFetch(req, server),
					websocket: {
						open: (ws) => this.handleOpen(ws),
						message: (ws, message) => this.handleMessage(ws, message),
						close: (ws) => this.handleClose(ws),
					},
				});
				this.bound = { hostname, port: this.bunServer.port };
				this.log("info", "server_listening", this.bound);
				return this.bound;
			} catch (err) {
				lastError = err;
				this.log("warn", "server_bind_failed", { hostname, error: String(err) });
			}
			if (this.opts.config.bind !== "auto") break;
		}
		throw lastError instanceof Error ? lastError : new Error(String(lastError ?? "no bind address"));
	}

	private async bindCandidates(): Promise<string[]> {
		const bind = this.opts.config.bind;
		if (bind === "loopback") return ["127.0.0.1"];
		if (bind === "all") return ["0.0.0.0"];
		if (bind === "auto") {
			const ip = (await this.tailscale.ips())[0];
			return ip ? [ip, "127.0.0.1"] : ["127.0.0.1"];
		}
		if (bind === "tailscale") {
			const ip = (await this.tailscale.ips())[0];
			if (!ip) throw new Error("tailscale bind requested but no Tailscale IPv4 address is available");
			return [ip];
		}
		return [bind];
	}

	stop(): void {
		for (const state of this.states.values()) {
			clearTimeout(state.helloTimeout);
			try {
				state.ws.close(1001, "server stopping");
			} catch {
				// already closed
			}
		}
		this.states.clear();
		const server = this.bunServer;
		this.bunServer = null;
		this.bound = null;
		try {
			server?.stop(true);
		} catch {
			// already stopped
		}
	}

	broadcast(msg: ServerMessage, except?: ServerConnection): void {
		for (const state of this.states.values()) {
			if (!state.hello) continue;
			if (except && state.conn.id === except.id) continue;
			state.conn.send(msg);
		}
	}

	private remoteIp(req: Request, server: BunServerLike): string {
		try {
			return normalizeIp(server.requestIP(req)?.address ?? "");
		} catch {
			return "";
		}
	}

	async isAuthorized(remoteIp: string, presented: string | null): Promise<boolean> {
		if (this.opts.config.allowLoopback && isLoopbackIp(remoteIp)) return true;
		const configured = this.opts.token;
		const tokenOk = Boolean(configured && presented && constantTimeEqual(presented, configured));
		if (this.opts.config.auth === "token") return tokenOk;
		const sameUser = await this.tailscale.isSameTailnetUser(remoteIp);
		if (sameUser === true) return true;
		if (this.opts.config.auth === "tailscale") return false;
		return tokenOk;
	}

	private async handleFetch(req: Request, server: BunServerLike): Promise<Response | undefined> {
		const url = new URL(req.url);
		const remoteIp = this.remoteIp(req, server);
		const authorized = await this.isAuthorized(remoteIp, presentedToken(req, url));
		if (!authorized) return json(401, { error: "unauthorized" });
		if (url.pathname === "/events") return this.upgrade(req, server, remoteIp);
		if (req.method !== "GET") return json(405, { error: "method not allowed" });
		switch (url.pathname) {
			case "/health":
				return json(200, { ok: true, protocol: PROTOCOL_VERSION, nodeId: this.opts.nodeId, version: this.opts.version });
			case "/manifest":
				return this.handleManifest(url);
			case "/file":
				return this.handleFile(url);
			case "/object":
				return this.handleObject(url);
			case "/history/keys":
				return this.handleHistoryKeys();
			case "/history/export":
				return this.handleHistoryExport(url);
			default:
				return json(404, { error: "not found" });
		}
	}

	private upgrade(req: Request, server: BunServerLike, remoteIp: string): Response | undefined {
		const data: WsData = { connId: this.nextConnId++, remoteAddress: remoteIp };
		if (server.upgrade(req, { data })) return undefined;
		return json(400, { error: "websocket upgrade failed" });
	}

	private handleOpen(ws: WsLike): void {
		const conn: ServerConnection = {
			id: ws.data.connId,
			nodeId: null,
			nodeName: null,
			roots: [],
			port: null,
			remoteAddress: ws.data.remoteAddress,
			send: (msg) => {
				try {
					if (ws.readyState === 1) ws.send(JSON.stringify(msg));
				} catch (err) {
					this.log("warn", "ws_send_failed", { error: String(err) });
				}
			},
			close: (code = 1000, reason = "") => {
				try {
					ws.close(code, reason);
				} catch {
					// already closed
				}
			},
		};
		const state: ConnectionState = { ws, conn, hello: false, helloTimeout: null };
		state.helloTimeout = setTimeout(() => {
			if (!state.hello) conn.close(4001, "hello timeout");
		}, 5000);
		state.helloTimeout.unref?.();
		this.states.set(conn.id, state);
	}

	private handleMessage(ws: WsLike, raw: string | Buffer): void {
		const state = this.states.get(ws.data.connId);
		if (!state) return;
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw.toString());
		} catch {
			return;
		}
		if (!state.hello) {
			const message = parsed as Record<string, unknown>;
			if (message?.type !== "hello" || !this.acceptHello(state, message)) {
				state.conn.close(4002, "bad hello");
				return;
			}
			return;
		}
		const message = parseClientMessage(parsed);
		if (!message) return;
		this.opts.onMessage?.(state.conn, message);
	}

	private acceptHello(state: ConnectionState, hello: Record<string, unknown>): boolean {
		if (
			hello.protocol !== PROTOCOL_VERSION ||
			typeof hello.nodeId !== "string" ||
			hello.nodeId === "" ||
			hello.nodeId === this.opts.nodeId ||
			typeof hello.nodeName !== "string" ||
			!Array.isArray(hello.roots) ||
			!hello.roots.every((r) => isRootId(r)) ||
			typeof hello.version !== "string" ||
			hello.version !== this.opts.version
		) {
			return false;
		}
		state.hello = true;
		clearTimeout(state.helloTimeout);
		state.helloTimeout = null;
		state.conn.nodeId = hello.nodeId;
		state.conn.nodeName = hello.nodeName;
		state.conn.roots = hello.roots as RootId[];
		state.conn.port = typeof hello.port === "number" ? hello.port : null;
		state.conn.send({
			type: "hello_ack",
			protocol: PROTOCOL_VERSION,
			nodeId: this.opts.nodeId,
			nodeName: this.opts.nodeName,
			roots: this.opts.layout.roots.map((r) => r.id),
			version: this.opts.version,
			digests: this.rootDigests(),
			port: this.bound?.port,
		});
		this.log("info", "peer_hello", { nodeId: hello.nodeId, name: hello.nodeName });
		this.opts.onHello?.(state.conn);
		return true;
	}

	private handleClose(ws: WsLike): void {
		const state = this.states.get(ws.data.connId);
		if (!state) return;
		clearTimeout(state.helloTimeout);
		this.states.delete(ws.data.connId);
		if (state.hello) this.opts.onClose?.(state.conn);
	}

	rootDigests(): Record<string, string> {
		const digests: Record<string, string> = {};
		for (const spec of this.opts.layout.roots) {
			digests[spec.id] = manifestDigest(this.opts.db.all(spec.id));
		}
		return digests;
	}

	private handleManifest(url: URL): Response {
		const root = url.searchParams.get("root");
		if (!isRootId(root)) return json(400, { error: "invalid root" });
		const afterRaw = url.searchParams.get("after") ?? "";
		let after: string | null = null;
		if (afterRaw !== "") {
			after = safeRelPath(afterRaw);
			if (!after) return json(400, { error: "invalid after" });
		}
		const entries = this.opts.db.listManifest(root, after, 1000).map(entryOf);
		const next = entries.length === 1000 ? entries[entries.length - 1].path : null;
		return json(200, { entries, next });
	}

	private handleFile(url: URL): Response {
		const root = url.searchParams.get("root");
		const relRaw = url.searchParams.get("path");
		if (!isRootId(root)) return json(400, { error: "invalid root" });
		if (!relRaw) return json(400, { error: "missing path" });
		const rel = safeRelPath(relRaw);
		if (!rel) return json(400, { error: "invalid path" });
		const record = this.opts.db.get(root, rel);
		if (!record || record.deleted) return json(404, { error: "not found" });
		const dir = rootDir(this.opts.layout.roots, root);
		if (!dir) return json(400, { error: "unknown root" });
		const target = resolveInside(dir, rel);
		if (!target) return json(400, { error: "invalid path" });
		let stat: fs.Stats;
		try {
			stat = fs.lstatSync(target);
		} catch {
			return json(404, { error: "file missing" });
		}
		if (!stat.isFile()) return json(400, { error: "not a regular file" });

		const hash = url.searchParams.get("hash");
		if (hash !== null) {
			if (!/^[0-9a-f]{64}$/.test(hash)) return json(400, { error: "invalid hash" });
			if (record.hash !== hash) return json(409, { error: "stale", hash: record.hash });
			return new Response(Bun.file(target), {
				headers: {
					"content-type": "application/octet-stream",
					"content-length": String(stat.size),
					"x-omp-sync-hash": record.hash,
					"x-omp-sync-size": String(stat.size),
				},
			});
		}

		const baseHash = url.searchParams.get("baseHash");
		if (baseHash !== null) {
			if (!/^[0-9a-f]{64}$/.test(baseHash)) return json(400, { error: "invalid baseHash" });
			const from = Number(url.searchParams.get("from"));
			const to = Number(url.searchParams.get("to"));
			if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || from > to || to > record.size) {
				return json(400, { error: "invalid range" });
			}
			if (record.hash !== baseHash) return json(409, { error: "stale", hash: record.hash });
			if (stat.size < to) return json(409, { error: "stale", size: stat.size });
			return new Response(Bun.file(target).slice(from, to), {
				headers: {
					"content-type": "application/octet-stream",
					"content-length": String(to - from),
					"x-omp-sync-hash": record.hash,
					"x-omp-sync-size": String(stat.size),
				},
			});
		}
		return json(400, { error: "missing hash" });
	}

	private handleObject(url: URL): Response {
		const hash = url.searchParams.get("hash");
		if (!hash || !/^[0-9a-f]{64}$/.test(hash)) return json(400, { error: "invalid hash" });
		const bytes = this.opts.objects?.getObject(hash);
		if (!bytes) return json(404, { error: "not found" });
		return new Response(bytes, { headers: { "content-type": "application/octet-stream", "content-length": String(bytes.byteLength) } });
	}

	private async handleHistoryKeys(): Promise<Response> {
		if (!this.opts.historyKeys) return json(503, { error: "history unavailable" });
		try {
			return json(200, await this.opts.historyKeys());
		} catch (err) {
			this.log("warn", "history_keys_failed", { error: String(err) });
			return json(500, { error: "history keys failed" });
		}
	}

	private async handleHistoryExport(url: URL): Promise<Response> {
		if (!this.opts.historyExport) return json(503, { error: "history unavailable" });
		const key = url.searchParams.get("key");
		if (!key) return json(400, { error: "missing key" });
		try {
			const bytes = await this.opts.historyExport(key);
			if (!bytes) return json(404, { error: "not found" });
			return new Response(bytes, {
				headers: { "content-type": "application/json", "content-length": String(bytes.byteLength) },
			});
		} catch (err) {
			this.log("warn", "history_export_failed", { key, error: String(err) });
			return json(500, { error: "history export failed" });
		}
	}
}
