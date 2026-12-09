import { lookup } from "node:dns/promises";
import type { SyncConfig } from "../shared/config";
import { normalizeIp, Tailscale } from "./tailscale";
import { isFileEntry, PROTOCOL_VERSION, parseServerMessage, type ClientMessage, type FileEntry, type RootId, type ServerMessage } from "../shared/protocol";
import type { StateDb } from "./index";
import type { SyncLogger } from "./scanner";
import type { ServerConnection, SyncServer } from "./server";

interface WsClient {
	readyState: number;
	send(data: string): void;
	close(code?: number, reason?: string): void;
	onopen: (() => void) | null;
	onmessage: ((event: { data: unknown }) => void) | null;
	onclose: (() => void) | null;
	onerror: ((event: unknown) => void) | null;
}

declare const WebSocket: {
	new (url: string, options?: { headers?: Record<string, string> }): WsClient;
};

export interface PeerInfo {
	nodeId: string;
	name: string;
	address: string;
	connected: boolean;
	lastSeen: number;
	lastError: string | null;
	direction: "in" | "out" | null;
}

interface OutboundState {
	ws: WsClient | null;
	connecting: boolean;
	timer: NodeJS.Timeout | null;
	backoffMs: number;
	/** A hello/hello_ack exchange has completed at least once for this address. */
	ready: boolean;
}

export interface PeerManagerOptions {
	server: SyncServer;
	config: SyncConfig;
	db: StateDb;
	nodeId: string;
	nodeName: string;
	version: string;
	token: string | null;
	tailscale?: Tailscale;
	log?: SyncLogger;
	onMessage?: (peer: Peer, msg: ClientMessage) => void | Promise<void>;
	onReady?: (peer: Peer) => void | Promise<void>;
	onDisconnect?: (peer: Peer) => void;
	roots?: RootId[];
	discoverIntervalMs?: number;
	heartbeatIntervalMs?: number;
}

export function splitHostPort(value: string, defaultPort: number): { host: string; port: number } | null {
	let host = value.trim();
	let port = defaultPort;
	if (host === "") return null;
	if (host.startsWith("[")) {
		const end = host.indexOf("]");
		if (end < 0) return null;
		const rest = host.slice(end + 1);
		host = host.slice(1, end);
		if (rest.startsWith(":")) port = Number(rest.slice(1));
	} else if ((host.match(/:/g) ?? []).length === 1) {
		const [h, p] = host.split(":");
		host = h;
		port = Number(p);
	}
	if (port === 0) port = defaultPort;
	if (!Number.isInteger(port) || port < 1 || port > 65535 || host === "") return null;
	return { host, port };
}

/** Match an ignore entry against an address, host, or machine name. */
export function isIgnoredPeer(ignore: string[] | undefined, address: string, name?: string): boolean {
	if (!ignore || ignore.length === 0) return false;
	const parsed = splitHostPort(address, 1);
	const host = parsed?.host ?? address;
	const candidates = new Set([address.toLowerCase(), host.toLowerCase(), normalizeIp(host).toLowerCase()]);
	if (name) {
		const machine = name.toLowerCase();
		candidates.add(machine);
		candidates.add(machine.split(".")[0]);
	}
	for (const raw of ignore) {
		const entry = raw.trim().toLowerCase();
		if (entry === "") continue;
		if (candidates.has(entry)) return true;
		const parsedEntry = splitHostPort(entry, 1);
		if (parsedEntry && candidates.has(normalizeIp(parsedEntry.host).toLowerCase())) return true;
		if (candidates.has(entry.split(".")[0])) return true;
	}
	return false;
}

function formatAddress(host: string, port: number): string {
	return host.includes(":") && !host.startsWith("[") ? `[${host}]:${port}` : `${host}:${port}`;
}

export class Peer {
	readonly nodeId: string;
	name: string;
	address: string;
	roots: RootId[];
	direction: "in" | "out";
	lastSeen: number;
	lastError: string | null = null;
	readonly ws: WsClient | null;
	readonly inbound: ServerConnection | null;
	private readonly manager: PeerManager;

	constructor(
		manager: PeerManager,
		opts: {
			nodeId: string;
			name: string;
			address: string;
			roots?: RootId[];
			direction: "in" | "out";
			ws: WsClient | null;
			inbound: ServerConnection | null;
		},
	) {
		this.manager = manager;
		this.nodeId = opts.nodeId;
		this.name = opts.name;
		this.address = opts.address;
		this.roots = opts.roots ?? [];
		this.direction = opts.direction;
		this.ws = opts.ws;
		this.inbound = opts.inbound;
		this.lastSeen = Date.now();
	}

	get connected(): boolean {
		if (this.inbound) return true;
		return this.ws !== null && this.ws.readyState === 1;
	}

	send(msg: ServerMessage): void {
		if (this.ws && this.ws.readyState === 1) {
			try {
				this.ws.send(JSON.stringify(msg));
				return;
			} catch {
				// fall through to inbound
			}
		}
		this.inbound?.send(msg);
	}

	touch(): void {
		this.lastSeen = Date.now();
	}

	fetchManifest(root: RootId, after: string | null): Promise<{ entries: FileEntry[]; next: string | null } | null> {
		return this.manager.fetchManifest(this, root, after);
	}

	fetchFile(entry: FileEntry): Promise<Buffer | null> {
		return this.manager.fetchFile(this, entry);
	}

	fetchSuffix(entry: FileEntry, from: number, to: number): Promise<Buffer | null> {
		return this.manager.fetchSuffix(this, entry, from, to);
	}

	fetchObject(hash: string): Promise<Buffer | null> {
		return this.manager.fetchObject(this, hash);
	}

	fetchHistoryKeys(): Promise<{ key: string; digest: string }[] | null> {
		return this.manager.fetchHistoryKeys(this);
	}

	fetchHistoryExport(key: string): Promise<Uint8Array | null> {
		return this.manager.fetchHistoryExport(this, key);
	}
}

export class PeerManager {
	private readonly opts: PeerManagerOptions;
	private readonly log: SyncLogger;
	private readonly db: StateDb;
	private readonly tailscale: Tailscale;
	private readonly peersByNode = new Map<string, Peer>();
	private readonly outbound = new Map<string, OutboundState>();
	private readonly addressByNode = new Map<string, string>();
	private readonly knownAddresses = new Set<string>();
	private discoveryTimer: NodeJS.Timeout | null = null;
	private heartbeatTimer: NodeJS.Timeout | null = null;
	private running = false;

	constructor(opts: PeerManagerOptions) {
		this.opts = opts;
		this.log = opts.log ?? (() => {});
		this.db = opts.db;
		this.tailscale = opts.tailscale ?? new Tailscale({ log: (event, fields) => this.log("debug", event, fields) });
	}

	async start(): Promise<void> {
		if (this.running) return;
		this.running = true;
		for (const spec of this.opts.config.peers) void this.connectSpec(spec);
		if (this.opts.config.discover) void this.discoveryPass();
		this.discoveryTimer = setInterval(() => {
			if (this.opts.config.discover) void this.discoveryPass();
		}, this.opts.discoverIntervalMs ?? 60_000);
		this.discoveryTimer.unref?.();
		this.heartbeatTimer = setInterval(() => this.heartbeat(), this.opts.heartbeatIntervalMs ?? 20_000);
		this.heartbeatTimer.unref?.();
	}

	stop(): void {
		this.running = false;
		clearInterval(this.discoveryTimer);
		clearInterval(this.heartbeatTimer);
		this.discoveryTimer = null;
		this.heartbeatTimer = null;
		for (const state of this.outbound.values()) {
			clearTimeout(state.timer);
			state.timer = null;
			try {
				state.ws?.close(1001, "stopping");
			} catch {
				// already closed
			}
			state.ws = null;
		}
		this.outbound.clear();
		this.peersByNode.clear();
	}

	peers(): PeerInfo[] {
		return [...this.peersByNode.values()]
			.map((peer) => ({
				nodeId: peer.nodeId,
				name: peer.name,
				address: peer.address,
				connected: peer.connected,
				lastSeen: peer.lastSeen,
				lastError: peer.lastError,
				direction: peer.direction,
			}))
			.sort((a, b) => a.nodeId.localeCompare(b.nodeId));
	}

	private peerByConnection(conn: ServerConnection): Peer | null {
		for (const peer of this.peersByNode.values()) if (peer.inbound === conn) return peer;
		return null;
	}

	onInboundHello(conn: ServerConnection): void {
		const nodeId = conn.nodeId;
		if (!nodeId) return;
		if (isIgnoredPeer(this.opts.config.ignorePeers ?? [], conn.remoteAddress, conn.nodeName ?? undefined)) {
			this.log("info", "peer_ignored", { nodeId, name: conn.nodeName, address: conn.remoteAddress });
			conn.close(4007, "ignored");
			return;
		}
		const knownAddress =
			this.addressByNode.get(nodeId) ??
			formatAddress(conn.remoteAddress, conn.port ?? (this.opts.config.port !== 0 ? this.opts.config.port : 38471));
		const existing = this.peersByNode.get(nodeId);
		if (existing) {
			// Deterministic winner: the connection initiated by the smaller node id.
			if (existing.direction === "out") {
				if (this.opts.nodeId < nodeId) {
					conn.close(4003, "duplicate connection");
					return;
				}
				try {
					existing.ws?.close(4003, "duplicate connection");
				} catch {
					// already closed
				}
			} else {
				existing.inbound?.close(4003, "duplicate connection");
			}
			this.peersByNode.delete(nodeId);
		}
		const peer = new Peer(this, {
			nodeId,
			name: conn.nodeName ?? nodeId,
			address: knownAddress,
			roots: conn.roots,
			direction: "in",
			ws: null,
			inbound: conn,
		});
		this.peersByNode.set(nodeId, peer);
		this.addressByNode.set(nodeId, knownAddress);
		this.db.upsertPeer({ nodeId, name: peer.name, address: peer.address, lastSeen: peer.lastSeen, lastError: null });
		this.log("info", "peer_connected", { nodeId, direction: "in", address: knownAddress });
		void this.opts.onReady?.(peer);
	}

	onInboundMessage(conn: ServerConnection, msg: ClientMessage): void {
		const peer = this.peerByConnection(conn);
		if (!peer) return;
		peer.touch();
		if (msg.type === "ping") {
			peer.send({ type: "pong" });
			return;
		}
		if (msg.type === "pong") return;
		void this.opts.onMessage?.(peer, msg);
	}

	onInboundClose(conn: ServerConnection): void {
		const peer = this.peerByConnection(conn);
		if (!peer) return;
		this.peersByNode.delete(peer.nodeId);
		this.log("info", "peer_disconnected", { nodeId: peer.nodeId, direction: "in" });
		this.opts.onDisconnect?.(peer);
	}

	private async discoveryPass(): Promise<void> {
		const addresses = new Set<string>();
		const ignore = this.opts.config.ignorePeers ?? [];
		for (const entry of await this.tailscale.discoverPeerEntries(this.opts.config.port, true)) {
			if (isIgnoredPeer(ignore, entry.address, entry.hostname)) continue;
			addresses.add(entry.address);
		}
		for (const spec of this.opts.config.peers) {
			if (isIgnoredPeer(ignore, spec)) continue;
			const resolved = await this.resolveSpec(spec);
			if (resolved && !isIgnoredPeer(ignore, resolved)) addresses.add(resolved);
		}
		for (const address of addresses) {
			this.knownAddresses.add(address);
			this.connectAddress(address);
		}
	}

	private async resolveSpec(spec: string): Promise<string | null> {
		const parsed = splitHostPort(spec, this.opts.config.port);
		if (!parsed) return null;
		const host = normalizeIp(parsed.host);
		if (/^(\d+\.\d+\.\d+\.\d+|::1)$/.test(host)) return formatAddress(host, parsed.port);
		const viaTailscale = await this.tailscale.findIp(host);
		if (viaTailscale) return formatAddress(viaTailscale, parsed.port);
		try {
			const result = await lookup(host, { family: 4 });
			if (result.address) return formatAddress(result.address, parsed.port);
		} catch {
			// Unresolvable right now; discovery retries.
		}
		return null;
	}

	/** True when a live inbound link from this address already serves the peer. */
	private hasInboundAddress(address: string): boolean {
		const host = splitHostPort(address, this.opts.config.port)?.host ?? address;
		for (const peer of this.peersByNode.values()) {
			if (!peer.connected || peer.direction !== "in") continue;
			const known = splitHostPort(peer.address, this.opts.config.port)?.host ?? peer.address;
			if (known === host) return true;
		}
		return false;
	}

	private async connectSpec(spec: string): Promise<void> {
		const ignore = this.opts.config.ignorePeers ?? [];
		if (isIgnoredPeer(ignore, spec)) return;
		const resolved = await this.resolveSpec(spec);
		if (!resolved) {
			this.log("warn", "peer_unresolved", { peer: spec });
			return;
		}
		if (isIgnoredPeer(ignore, resolved)) return;
		this.knownAddresses.add(resolved);
		this.connectAddress(resolved);
	}

	private connectAddress(address: string): void {
		if (!this.running) return;
		if (isIgnoredPeer(this.opts.config.ignorePeers ?? [], address)) return;
		if (this.hasInboundAddress(address)) return;
		let state = this.outbound.get(address);
		if (!state) {
			state = { ws: null, connecting: false, timer: null, backoffMs: 1000, ready: false };
			this.outbound.set(address, state);
		}
		if (state.ws || state.connecting || state.timer) return;
		state.connecting = true;
		const tokenQuery = this.opts.token ? `?token=${encodeURIComponent(this.opts.token)}` : "";
		const url = `ws://${address}/events${tokenQuery}`;
		let ws: WsClient;
		try {
			ws = new WebSocket(url);
		} catch (err) {
			state.connecting = false;
			this.log("warn", "peer_connect_failed", { address, error: String(err) });
			this.scheduleReconnect(address, state);
			return;
		}
		state.ws = ws;
		let helloAck = false;
		const helloTimer = setTimeout(() => {
			if (!helloAck) {
				try {
					ws.close(4001, "hello timeout");
				} catch {
					// already closed
				}
			}
		}, 5000);
		helloTimer.unref?.();
		ws.onopen = () => {
			ws.send(
				JSON.stringify({
					type: "hello",
					protocol: PROTOCOL_VERSION,
					nodeId: this.opts.nodeId,
					nodeName: this.opts.nodeName,
					roots: this.opts.roots ?? ["config", "data"],
					token: this.opts.token ?? undefined,
					version: this.opts.version,
					port: this.opts.server.address?.port,
				}),
			);
		};
		ws.onmessage = (event) => {
			let raw: unknown;
			try {
				raw = JSON.parse(String(event.data));
			} catch {
				return;
			}
			if (!helloAck) {
				const ack = parseServerMessage(raw);
				if (!ack || ack.type !== "hello_ack") {
					ws.close(4002, "expected hello_ack");
					return;
				}
				helloAck = true;
				clearTimeout(helloTimer);
				state.connecting = false;
				state.backoffMs = 1000;
				if (ack.version !== this.opts.version) {
					this.log("warn", "peer_version_mismatch", { version: ack.version, local: this.opts.version });
					ws.close(4006, "version mismatch");
					return;
				}
				this.acceptOutbound(ws, address, ack, state);
				return;
			}
			const msg = parseServerMessage(raw);
			if (!msg) return;
			const nodeId = this.nodeIdForWs(ws);
			const peer = nodeId ? this.peersByNode.get(nodeId) : undefined;
			if (!peer) return;
			peer.touch();
			if (msg.type === "ping") {
				peer.send({ type: "pong" });
				return;
			}
			if (msg.type === "pong") return;
			void this.opts.onMessage?.(peer, msg as ClientMessage);
		};
		ws.onerror = () => {
			// Probing a same-tailnet machine that does not run omp-sync is normal;
			// log one quiet line per backoff cycle and nothing once it reaches the cap.
			if (!state.ready && state.backoffMs > 1000) return;
			this.log(state.ready ? "warn" : "debug", "peer_ws_error", { address });
		};
		ws.onclose = () => {
			clearTimeout(helloTimer);
			state.connecting = false;
			state.ws = null;
			const nodeId = this.nodeIdForWs(ws);
			if (nodeId) {
				const peer = this.peersByNode.get(nodeId);
				if (peer?.ws === ws) {
					this.peersByNode.delete(nodeId);
					this.log("info", "peer_disconnected", { nodeId, direction: "out" });
					this.opts.onDisconnect?.(peer);
				}
			}
			this.scheduleReconnect(address, state);
		};
	}

	private acceptOutbound(ws: WsClient, address: string, ack: { nodeId: string; nodeName: string; port?: number }, state: OutboundState): void {
		state.ready = true;
		if (ack.port !== undefined) {
			const host = splitHostPort(address, ack.port)?.host ?? address;
			address = formatAddress(host, ack.port);
		}
		if (ack.nodeId === this.opts.nodeId) {
			ws.close(4004, "self connection");
			return;
		}
		if (isIgnoredPeer(this.opts.config.ignorePeers ?? [], address, ack.nodeName)) {
			this.log("info", "peer_ignored", { nodeId: ack.nodeId, name: ack.nodeName, address });
			ws.close(4007, "ignored");
			return;
		}
		const existing = this.peersByNode.get(ack.nodeId);
		if (existing) {
			if (existing.direction === "in") {
				// Inbound wins only when the peer id is smaller than ours.
				if (this.opts.nodeId > ack.nodeId) {
					// The outbound attempt still taught us the peer's HTTP address.
					existing.address = address;
					this.addressByNode.set(ack.nodeId, address);
					this.db.upsertPeer({ nodeId: existing.nodeId, name: existing.name, address, lastSeen: existing.lastSeen, lastError: null });
					ws.close(4003, "duplicate connection");
					return;
				}
				existing.inbound?.close(4003, "duplicate connection");
			} else if (existing.ws !== ws) {
				try {
					existing.ws?.close(4003, "duplicate connection");
				} catch {
					// already closed
				}
			}
			this.peersByNode.delete(ack.nodeId);
		}
		const peer = new Peer(this, {
			nodeId: ack.nodeId,
			name: ack.nodeName,
			address,
			roots: ack.roots,
			direction: "out",
			ws,
			inbound: null,
		});
		this.peersByNode.set(ack.nodeId, peer);
		this.addressByNode.set(ack.nodeId, address);
		this.db.upsertPeer({ nodeId: peer.nodeId, name: peer.name, address, lastSeen: peer.lastSeen, lastError: null });
		this.log("info", "peer_connected", { nodeId: peer.nodeId, direction: "out", address });
		void this.opts.onReady?.(peer);
	}

	private nodeIdForWs(ws: WsClient): string | null {
		for (const peer of this.peersByNode.values()) if (peer.ws === ws) return peer.nodeId;
		return null;
	}

	private scheduleReconnect(address: string, state: OutboundState): void {
		if (!this.running) return;
		if (!this.knownAddresses.has(address)) return;
		if ([...this.peersByNode.values()].some((peer) => peer.direction === "in" && peer.address === address && peer.connected)) return;
		if (state.timer) return;
		const jitter = Math.floor(Math.random() * 250);
		state.timer = setTimeout(() => {
			state.timer = null;
			this.connectAddress(address);
		}, state.backoffMs + jitter);
		state.timer.unref?.();
		state.backoffMs = Math.min(60_000, state.backoffMs * 2);
	}

	private heartbeat(): void {
		const now = Date.now();
		for (const peer of [...this.peersByNode.values()]) {
			if (!peer.connected) continue;
			peer.send({ type: "ping" });
			if (now - peer.lastSeen > 45_000) {
				this.log("warn", "peer_timeout", { nodeId: peer.nodeId });
				peer.inbound?.close(4005, "timeout");
				try {
					peer.ws?.close(4005, "timeout");
				} catch {
					// already closed
				}
			}
		}
	}

	private httpHeaders(): Record<string, string> {
		return this.opts.token ? { authorization: `Bearer ${this.opts.token}` } : {};
	}

	private async httpGet(peer: Peer, pathAndQuery: string, timeoutMs = 10_000): Promise<Response | null> {
		try {
			return await fetch(`http://${peer.address}${pathAndQuery}`, {
				headers: this.httpHeaders(),
				signal: AbortSignal.timeout(timeoutMs),
			});
		} catch (err) {
			peer.lastError = String(err);
			this.db.upsertPeer({
				nodeId: peer.nodeId,
				name: peer.name,
				address: peer.address,
				lastSeen: peer.lastSeen,
				lastError: peer.lastError,
			});
			return null;
		}
	}

	private async responseBytes(peer: Peer, response: Response): Promise<Buffer | null> {
		try {
			return Buffer.from(await response.arrayBuffer());
		} catch (err) {
			peer.lastError = String(err);
			this.db.upsertPeer({ nodeId: peer.nodeId, name: peer.name, address: peer.address, lastSeen: peer.lastSeen, lastError: peer.lastError });
			return null;
		}
	}

	async fetchManifest(peer: Peer, root: RootId, after: string | null): Promise<{ entries: FileEntry[]; next: string | null } | null> {
		const query = `root=${encodeURIComponent(root)}${after ? `&after=${encodeURIComponent(after)}` : ""}`;
		const response = await this.httpGet(peer, `/manifest?${query}`);
		if (!response?.ok) return null;
		try {
			const body = (await response.json()) as { entries?: unknown; next?: unknown };
			if (!Array.isArray(body.entries) || !body.entries.every(isFileEntry)) return null;
			return { entries: body.entries as FileEntry[], next: typeof body.next === "string" ? body.next : null };
		} catch {
			return null;
		}
	}

	async fetchFile(peer: Peer, entry: FileEntry): Promise<Buffer | null> {
		const query = `root=${encodeURIComponent(entry.root)}&path=${encodeURIComponent(entry.path)}&hash=${entry.hash}`;
		const response = await this.httpGet(peer, `/file?${query}`, 60_000);
		if (!response?.ok) return null;
		return this.responseBytes(peer, response);
	}

	async fetchSuffix(peer: Peer, entry: FileEntry, from: number, to: number): Promise<Buffer | null> {
		const query = `root=${encodeURIComponent(entry.root)}&path=${encodeURIComponent(entry.path)}&baseHash=${entry.hash}&from=${from}&to=${to}`;
		const response = await this.httpGet(peer, `/file?${query}`, 60_000);
		if (!response?.ok) return null;
		return this.responseBytes(peer, response);
	}

	async fetchObject(peer: Peer, hash: string): Promise<Buffer | null> {
		const response = await this.httpGet(peer, `/object?hash=${hash}`, 60_000);
		if (!response?.ok) return null;
		return this.responseBytes(peer, response);
	}

	async fetchHistoryKeys(peer: Peer): Promise<{ key: string; digest: string }[] | null> {
		const response = await this.httpGet(peer, "/history/keys");
		if (!response?.ok) return null;
		try {
			const body = (await response.json()) as unknown;
			if (!Array.isArray(body)) return null;
			const keys: { key: string; digest: string }[] = [];
			for (const row of body) {
				if (typeof row === "object" && row !== null && "key" in row && "digest" in row) {
					const key = (row as { key: unknown }).key;
					const digest = (row as { digest: unknown }).digest;
					if (typeof key === "string" && typeof digest === "string") keys.push({ key, digest });
				}
			}
			return keys;
		} catch {
			return null;
		}
	}

	async fetchHistoryExport(peer: Peer, key: string): Promise<Uint8Array | null> {
		const response = await this.httpGet(peer, `/history/export?key=${encodeURIComponent(key)}`, 60_000);
		if (!response?.ok) return null;
		const bytes = await this.responseBytes(peer, response);
		return bytes ? new Uint8Array(bytes) : null;
	}

	peerForNode(nodeId: string): Peer | null {
		return this.peersByNode.get(nodeId) ?? null;
	}

	allPeers(): Peer[] {
		return [...this.peersByNode.values()];
	}

	/** Send to every connected peer, including outbound-initiated links. */
	broadcast(msg: ServerMessage): void {
		for (const peer of this.peersByNode.values()) {
			if (peer.connected) peer.send(msg);
		}
	}

	knownPeerAddresses(): string[] {
		return [...this.knownAddresses];
	}
}
