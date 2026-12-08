import { execFile } from "node:child_process";

export interface TailscaleSelf {
	userId: string;
	hostname: string;
	ips: string[];
}

export interface TailscalePeerInfo {
	hostname: string;
	ips: string[];
	userId: string;
	online: boolean;
}

export interface TailscaleStatusInfo {
	self: TailscaleSelf;
	peers: TailscalePeerInfo[];
}

/** Normalize IPv4-mapped IPv6 and bracket forms to a bare address string. */
export function normalizeIp(ip: string): string {
	let value = ip.trim();
	if (value.startsWith("[") && value.includes("]")) value = value.slice(1, value.indexOf("]"));
	const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(value);
	if (mapped) return mapped[1];
	return value;
}

export function isLoopbackIp(ip: string): boolean {
	const value = normalizeIp(ip);
	return value === "127.0.0.1" || value === "::1" || value.startsWith("127.");
}

function runJson(command: string, args: string[], timeoutMs = 2000): Promise<unknown | null> {
	const { promise, resolve } = Promise.withResolvers<unknown | null>();
	execFile(command, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
		if (err || !stdout) {
			resolve(null);
			return;
		}
		try {
			resolve(JSON.parse(stdout) as unknown);
		} catch {
			resolve(null);
		}
	});
	return promise;
}

function record(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function firstString(...values: unknown[]): string | null {
	for (const value of values) {
		if (typeof value === "string" && value !== "") return value;
		if (typeof value === "number" && Number.isFinite(value)) return String(value);
	}
	return null;
}

function stringArray(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

export function parseStatus(json: unknown): TailscaleStatusInfo | null {
	const root = record(json);
	const selfRaw = record(root?.Self);
	if (!root || !selfRaw) return null;
	const userId = firstString(selfRaw.UserID);
	const hostname = firstString(selfRaw.HostName, selfRaw.DNSName) ?? "";
	const ips = stringArray(selfRaw.TailscaleIPs);
	if (!userId) return null;
	const peers: TailscalePeerInfo[] = [];
	const rawPeers = record(root.Peer);
	if (rawPeers) {
		for (const value of Object.values(rawPeers)) {
			const peer = record(value);
			if (!peer) continue;
			const peerUser = firstString(peer.UserID);
			if (!peerUser) continue;
			peers.push({
				hostname: firstString(peer.HostName, peer.DNSName) ?? "",
				ips: stringArray(peer.TailscaleIPs),
				userId: peerUser,
				online: peer.Online === true,
			});
		}
	}
	return { self: { userId, hostname, ips }, peers };
}

const CACHE_MS = 5 * 60 * 1000;

export class Tailscale {
	private readonly command: string;
	private statusCache: { at: number; value: TailscaleStatusInfo | null } | null = null;
	private readonly whoisCache = new Map<string, { at: number; value: boolean | null }>();
	private readonly log: (event: string, fields?: Record<string, unknown>) => void;

	constructor(opts: { command?: string; log?: (event: string, fields?: Record<string, unknown>) => void } = {}) {
		this.command = opts.command ?? "tailscale";
		this.log = opts.log ?? (() => {});
	}

	invalidate(): void {
		this.statusCache = null;
		this.whoisCache.clear();
	}

	async status(force = false): Promise<TailscaleStatusInfo | null> {
		const now = Date.now();
		if (!force && this.statusCache && now - this.statusCache.at < CACHE_MS) return this.statusCache.value;
		const raw = await runJson(this.command, ["status", "--json"]);
		const parsed = parseStatus(raw);
		if (!parsed) this.log("tailscale_status_unavailable", {});
		this.statusCache = { at: now, value: parsed };
		return parsed;
	}

	async self(): Promise<TailscaleSelf | null> {
		return (await this.status())?.self ?? null;
	}

	/** IPv4 addresses of this node, tailnet first. */
	async ips(): Promise<string[]> {
		const self = await this.self();
		return (self?.ips ?? []).map(normalizeIp).filter((ip) => /^\d+\.\d+\.\d+\.\d+$/.test(ip));
	}

	async isSameTailnetUser(ip: string): Promise<boolean | null> {
		const normalized = normalizeIp(ip);
		const cached = this.whoisCache.get(normalized);
		const now = Date.now();
		if (cached && now - cached.at < CACHE_MS) return cached.value;
		const self = await this.self();
		if (!self) return null;
		const raw = await runJson(this.command, ["whois", "--json", normalized]);
		const root = record(raw);
		if (!root) {
			this.whoisCache.set(normalized, { at: now, value: null });
			return null;
		}
		const profile = record(root.UserProfile);
		const node = record(root.Node);
		const userId = firstString(profile?.ID, node?.User);
		const value = userId !== null ? userId === self.userId : null;
		this.whoisCache.set(normalized, { at: now, value });
		return value;
	}

	/** Resolve a hostname (or IP) through the tailnet peer map. */
	async findIp(host: string): Promise<string | null> {
		const bare = normalizeIp(host).replace(/:\d+$/, "");
		if (/^\d+\.\d+\.\d+\.\d+$/.test(bare)) return bare;
		const status = await this.status();
		if (!status) return null;
		const wanted = bare.toLowerCase().replace(/\.$/, "");
		const firstLabel = wanted.split(".")[0];
		const candidates = [status.self, ...status.peers];
		for (const candidate of candidates) {
			const name = candidate.hostname.toLowerCase().replace(/\.$/, "");
			if (name !== wanted && name !== firstLabel && name.split(".")[0] !== firstLabel) continue;
			const ip = candidate.ips.map(normalizeIp).find((value) => /^\d+\.\d+\.\d+\.\d+$/.test(value));
			if (ip) return ip;
		}
		return null;
	}

	/** Online same-user peers with hostnames, excluding self. */
	async discoverPeerEntries(port: number, force = false): Promise<{ hostname: string; address: string; ip: string }[]> {
		const status = await this.status(force);
		if (!status) return [];
		const selfIps = new Set(status.self.ips.map(normalizeIp));
		const out: { hostname: string; address: string; ip: string }[] = [];
		const seen = new Set<string>();
		for (const peer of status.peers) {
			if (!peer.online || peer.userId !== status.self.userId) continue;
			for (const raw of peer.ips) {
				const ip = normalizeIp(raw);
				if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip) || selfIps.has(ip)) continue;
				const address = `${ip}:${port}`;
				if (seen.has(address)) continue;
				seen.add(address);
				out.push({ hostname: peer.hostname, address, ip });
			}
		}
		return out;
	}

	/** Online same-user peers, excluding self, addressed at the given port. */
	async discoverPeers(port: number): Promise<string[]> {
		return (await this.discoverPeerEntries(port)).map((entry) => entry.address);
	}
}
