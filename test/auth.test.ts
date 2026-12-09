import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultConfig, type SyncConfig } from "../src/shared/config";
import { type Layout } from "../src/shared/paths";
import { StateDb } from "../src/daemon/index";
import { ObjectStore } from "../src/daemon/objects";
import { SyncServer } from "../src/daemon/server";
import { parseStatus, Tailscale } from "../src/daemon/tailscale";
import { isIgnoredPeer } from "../src/daemon/peers";
import { sha256Bytes } from "../src/daemon/hash";

interface Harness {
	root: string;
	layout: Layout;
	db: StateDb;
	objects: ObjectStore;
	server: SyncServer;
	base: string;
	token: string;
}

async function harness(
	opts: {
		auth?: SyncConfig["auth"];
		token?: string;
		tailscaleCommand?: string;
		bind?: string;
		onClose?: (conn: { nodeId: string | null }) => void;
	} = {},
): Promise<Harness> {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-sync-server-"));
	const stateDir = path.join(root, "sync");
	const layout: Layout = {
		home: root,
		configRoot: root,
		dataRoot: root,
		stateDir,
		roots: [
			{ id: "config", dir: root },
			{ id: "data", dir: root },
		],
	};
	const token = opts.token ?? "test-token-0123456789";
	const config: SyncConfig = {
		...defaultConfig(),
		port: 0,
		bind: opts.bind ?? "loopback",
		auth: opts.auth ?? "token",
		allowLoopback: false,
	};
	const db = new StateDb(path.join(stateDir, "state.db"), { nodeId: "n1" });
	const objects = new ObjectStore(stateDir, db);
	const tailscale = new Tailscale({ command: opts.tailscaleCommand ?? path.join(root, "no-such-tailscale") });
	const server = new SyncServer({
		layout,
		config,
		db,
		nodeId: "n1",
		nodeName: "test-node",
		token,
		version: "0.1.0",
		tailscale,
		objects,
		onClose: opts.onClose,
	});
	const address = await server.start();
	return { root, layout, db, objects, server, base: `http://127.0.0.1:${address.port}`, token };
}

async function cleanup(h: Harness): Promise<void> {
	h.server.stop();
	h.db.close();
}

function fakeTailscale(dir: string, script: string): string {
	const file = path.join(dir, "tailscale");
	fs.writeFileSync(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
	return file;
}

const SAME_USER_STATUS = JSON.stringify({
	Self: { UserID: 42, HostName: "self", TailscaleIPs: ["100.64.0.1"] },
	Peer: {
		p1: { HostName: "peer-one", Online: true, TailscaleIPs: ["100.64.0.2"], UserID: 42 },
		p2: { HostName: "peer-two", Online: false, TailscaleIPs: ["100.64.0.3"], UserID: 42 },
		p3: { HostName: "stranger", Online: true, TailscaleIPs: ["100.64.0.4"], UserID: 99 },
	},
});

describe("HTTP server auth", () => {
	test("requires the token in token mode", async () => {
		const h = await harness();
		try {
			expect((await fetch(`${h.base}/health`)).status).toBe(401);
			expect((await fetch(`${h.base}/health?token=wrong`)).status).toBe(401);
			const ok = await fetch(`${h.base}/health`, { headers: { authorization: `Bearer ${h.token}` } });
			expect(ok.status).toBe(200);
			expect(((await ok.json()) as { ok: boolean; nodeId: string }).nodeId).toBe("n1");
			expect((await fetch(`${h.base}/health?token=${h.token}`)).status).toBe(200);
		} finally {
			await cleanup(h);
		}
	});

	test("auto mode falls back to the token when tailscale is unavailable", async () => {
		const h = await harness({ auth: "auto" });
		try {
			expect((await fetch(`${h.base}/health?token=${h.token}`)).status).toBe(200);
			expect((await fetch(`${h.base}/health?token=nope`)).status).toBe(401);
			expect((await fetch(`${h.base}/health`)).status).toBe(401);
		} finally {
			await cleanup(h);
		}
	});

	test("tailscale mode denies when tailscale is unavailable", async () => {
		const h = await harness({ auth: "tailscale" });
		try {
			expect((await fetch(`${h.base}/health?token=${h.token}`)).status).toBe(401);
		} finally {
			await cleanup(h);
		}
	});

	test("tailscale mode admits the same tailnet user", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-sync-ts-"));
		const command = fakeTailscale(
			dir,
			`if [ "$1" = "status" ]; then cat <<'JSON'
${SAME_USER_STATUS}
JSON
elif [ "$1" = "whois" ]; then
  echo '{"UserProfile":{"ID":42},"Node":{"User":42}}'
fi`,
		);
		const h = await harness({ auth: "tailscale", tailscaleCommand: command });
		try {
			expect((await fetch(`${h.base}/health`)).status).toBe(200);
		} finally {
			await cleanup(h);
		}
	});


	test("tailscale mode rejects a different tailnet user over HTTP", async () => {
		if (process.platform === "win32") return;
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-sync-ts3-"));
		const command = fakeTailscale(
			dir,
			`if [ "$1" = "status" ]; then cat <<'JSON'
${SAME_USER_STATUS}
JSON
elif [ "$1" = "whois" ]; then
  case "$3" in
    127.0.0.1) echo '{"UserProfile":{"ID":42},"Node":{"User":42}}' ;;
    *) echo '{"UserProfile":{"ID":99},"Node":{"User":99}}' ;;
  esac
fi`,
		);
		const h = await harness({ auth: "tailscale", tailscaleCommand: command, bind: "all" });
		try {
			const port = h.server.address?.port as number;
			expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200);
			expect(await h.server.isAuthorized("100.64.0.4", null)).toBe(false);
		} finally {
			await cleanup(h);
		}
	});

	test("auto mode accepts the token when whois reports another user", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-sync-ts4-"));
		const command = fakeTailscale(
			dir,
			`if [ "$1" = "status" ]; then cat <<'JSON'
${SAME_USER_STATUS}
JSON
elif [ "$1" = "whois" ]; then
  echo '{"UserProfile":{"ID":99},"Node":{"User":99}}'
fi`,
		);
		const h = await harness({ auth: "auto", tailscaleCommand: command });
		try {
			expect((await fetch(`${h.base}/health?token=${h.token}`)).status).toBe(200);
			expect((await fetch(`${h.base}/health`)).status).toBe(401);
		} finally {
			await cleanup(h);
		}
	});

	test("allowLoopback bypasses auth only when enabled", async () => {
		const h = await harness({ auth: "tailscale" });
		try {
			expect((await fetch(`${h.base}/health`)).status).toBe(401);
		} finally {
			await cleanup(h);
		}
		const h2 = await harness({ auth: "tailscale" });
		try {
			h2.server.stop();
			const config = { ...defaultConfig(), port: 0, bind: "loopback", auth: "tailscale" as const, allowLoopback: true };
			const server = new SyncServer({
				layout: h2.layout,
				config,
				db: h2.db,
				nodeId: "n1",
				nodeName: "test-node",
				token: h2.token,
				version: "0.1.0",
				tailscale: new Tailscale({ command: path.join(h2.root, "nope") }),
			});
			const address = await server.start();
			const response = await fetch(`http://127.0.0.1:${address.port}/health`);
			expect(response.status).toBe(200);
			server.stop();
		} finally {
			h2.db.close();
		}
	});
});

describe("HTTP endpoints", () => {
	test("rejects traversal, absolute, drive, and NUL paths with 400", async () => {
		const h = await harness();
		try {
			const header = { authorization: `Bearer ${h.token}` };
			for (const bad of ["..%2Foutside", "%2Fetc%2Fpasswd", "C%3A%2Fx", "a%00b", "..%5Cwin"]) {
				const response = await fetch(`${h.base}/file?root=config&path=${bad}&hash=${"a".repeat(64)}`, { headers: header });
				expect(response.status).toBe(400);
			}
			expect((await fetch(`${h.base}/manifest?root=config&after=${"..%2Fx"}`, { headers: header })).status).toBe(400);
			expect((await fetch(`${h.base}/manifest?root=nope`, { headers: header })).status).toBe(400);
		} finally {
			await cleanup(h);
		}
	});

	test("serves paginated manifests", async () => {
		const h = await harness();
		const header = { authorization: `Bearer ${h.token}` };
		try {
			for (let i = 0; i < 1001; i++) {
				h.db.recordLocal({
					root: "config",
					path: `f/${String(i).padStart(4, "0")}`,
					hash: i.toString(16).padStart(64, "0"),
					size: 1,
					mtimeMs: 1,
					ino: "1",
					mode: 0o644,
					ancestors: [],
					hlc: "00000000000001-0000-n1",
				});
			}
			const first = (await (await fetch(`${h.base}/manifest?root=config`, { headers: header })).json()) as {
				entries: { path: string }[];
				next: string | null;
			};
			expect(first.entries).toHaveLength(1000);
			expect(first.next).toBe("f/0999");
			const second = (await (
				await fetch(`${h.base}/manifest?root=config&after=${encodeURIComponent(first.next as string)}`, { headers: header })
			).json()) as { entries: { path: string }[]; next: string | null };
			expect(second.entries.map((e) => e.path)).toEqual(["f/1000"]);
			expect(second.next).toBeNull();
		} finally {
			await cleanup(h);
		}
	});

	test("serves full files and append suffixes, rejecting stale hashes", async () => {
		const h = await harness();
		const header = { authorization: `Bearer ${h.token}` };
		try {
			const content = Buffer.from("hello world\n");
			const abs = path.join(h.root, "agent", "config.yml");
			fs.mkdirSync(path.dirname(abs), { recursive: true });
			fs.writeFileSync(abs, content);
			const hash = sha256Bytes(content);
			h.db.recordLocal({
				root: "config",
				path: "agent/config.yml",
				hash,
				size: content.length,
				mtimeMs: 1,
				ino: String(fs.statSync(abs).ino),
				mode: 0o644,
				ancestors: [],
				hlc: "00000000000001-0000-n1",
			});
			const full = await fetch(`${h.base}/file?root=config&path=agent%2Fconfig.yml&hash=${hash}`, { headers: header });
			expect(full.status).toBe(200);
			expect(await full.text()).toBe("hello world\n");
			expect(full.headers.get("x-omp-sync-hash")).toBe(hash);

			const stale = await fetch(`${h.base}/file?root=config&path=agent%2Fconfig.yml&hash=${"b".repeat(64)}`, { headers: header });
			expect(stale.status).toBe(409);

			const suffix = await fetch(
				`${h.base}/file?root=config&path=agent%2Fconfig.yml&baseHash=${hash}&from=6&to=11`,
				{ headers: header },
			);
			expect(suffix.status).toBe(200);
			expect(await suffix.text()).toBe("world");

			const badRange = await fetch(
				`${h.base}/file?root=config&path=agent%2Fconfig.yml&baseHash=${hash}&from=5&to=4`,
				{ headers: header },
			);
			expect(badRange.status).toBe(400);
		} finally {
			await cleanup(h);
		}
	});

	test("serves objects and history callbacks", async () => {
		const h = await harness();
		const header = { authorization: `Bearer ${h.token}` };
		try {
			const bytes = Buffer.from("object body");
			const hash = sha256Bytes(bytes);
			h.objects.putObject(hash, bytes);
			expect(await (await fetch(`${h.base}/object?hash=${hash}`, { headers: header })).text()).toBe("object body");
			expect((await fetch(`${h.base}/object?hash=${"a".repeat(64)}`, { headers: header })).status).toBe(404);
			expect((await fetch(`${h.base}/history/keys`, { headers: header })).status).toBe(503);
		} finally {
			await cleanup(h);
		}
	});
});

describe("WebSocket handshake", () => {
	test("requires a valid hello and replies with hello_ack", async () => {
		const closed = Promise.withResolvers<void>();
		const h = await harness({ onClose: () => closed.resolve() });
		try {
			const url = `ws://127.0.0.1:${h.server.address?.port}/events?token=${h.token}`;
			const ack = await new Promise<{ type: string; nodeId: string; port?: number }>((resolve, reject) => {
				const ws = new WebSocket(url);
				ws.onopen = () => {
					ws.send(JSON.stringify({ type: "hello", protocol: 1, nodeId: "peer", nodeName: "p", roots: ["config"], version: "0.1.0" }));
				};
				ws.onmessage = (event) => {
					resolve(JSON.parse(String(event.data)) as { type: string; nodeId: string; port?: number });
					ws.close();
				};
				ws.onerror = () => reject(new Error("ws error"));
			});
			expect(ack.type).toBe("hello_ack");
			expect(ack.nodeId).toBe("n1");
			expect(ack.port).toBe(h.server.address?.port);
			await closed.promise;
			expect(h.server.listConnections().length).toBe(0);
		} finally {
			await cleanup(h);
		}
	});

	test("closes a connection with a bad hello", async () => {
		const h = await harness();
		try {
			const url = `ws://127.0.0.1:${h.server.address?.port}/events?token=${h.token}`;
			const closed = await new Promise<number>((resolve, reject) => {
				const ws = new WebSocket(url);
				ws.onopen = () => {
					ws.send(JSON.stringify({ type: "hello", protocol: 2, nodeId: "peer", nodeName: "p", roots: ["config"], version: "0.1.0" }));
				};
				ws.onclose = (event) => resolve(event.code);
				ws.onerror = () => reject(new Error("ws error"));
			});
			expect(closed).toBe(4002);
		} finally {
			await cleanup(h);
		}
	});
});

describe("ignored peers", () => {
	test("matches hostnames, addresses, IPs, and first labels", () => {
		expect(isIgnoredPeer(["peer-one"], "100.64.0.2:38471", "peer-one")).toBe(true);
		expect(isIgnoredPeer(["100.64.0.2"], "100.64.0.2:38471", "peer-one")).toBe(true);
		expect(isIgnoredPeer(["100.64.0.2:38471"], "100.64.0.2:38471", "peer-one")).toBe(true);
		expect(isIgnoredPeer(["peer-one.example.ts.net"], "100.64.0.2:38471", "peer-one")).toBe(true);
		expect(isIgnoredPeer(["other"], "100.64.0.2:38471", "peer-one")).toBe(false);
		expect(isIgnoredPeer([], "100.64.0.2:38471", "peer-one")).toBe(false);
	});
});

describe("tailscale parsing", () => {
	test("parses status and discovers same-user peers", async () => {
		const parsed = parseStatus(JSON.parse(SAME_USER_STATUS));
		expect(parsed?.self.userId).toBe("42");
		expect(parsed?.peers).toHaveLength(3);
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-sync-ts2-"));
		const command = fakeTailscale(
			dir,
			`if [ "$1" = "status" ]; then cat <<'JSON'
${SAME_USER_STATUS}
JSON
elif [ "$1" = "whois" ]; then
  case "$3" in
    100.64.0.1|127.0.0.1) echo '{"UserProfile":{"ID":42},"Node":{"User":42}}' ;;
    *) echo '{"UserProfile":{"ID":99},"Node":{"User":99}}' ;;
  esac
fi`,
		);
		const tailscale = new Tailscale({ command });
		expect(await tailscale.discoverPeers(38471)).toEqual(["100.64.0.2:38471"]);
		expect(await tailscale.findIp("peer-one")).toBe("100.64.0.2");
		expect(await tailscale.findIp("peer-two.example.ts.net")).toBe("100.64.0.3");
		expect(await tailscale.findIp("unknown")).toBeNull();
		expect(await tailscale.isSameTailnetUser("127.0.0.1")).toBe(true);
		expect(await tailscale.isSameTailnetUser("100.64.0.4")).toBe(false);
	});

	test("resolves readable names from Tailscale DNS identity", async () => {
		const status = JSON.stringify({
			Self: { UserID: 42, HostName: "desktop", DNSName: "desktop.tail.ts.net.", TailscaleIPs: ["100.64.0.1"] },
			Peer: {
				p1: {
					HostName: "Elan-Server",
					DNSName: "elan-server.tail.ts.net.",
					Online: true,
					TailscaleIPs: ["100.64.0.7"],
					UserID: 42,
				},
			},
		});
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-sync-ts3-"));
		const command = fakeTailscale(dir, `if [ "$1" = "status" ]; then cat <<'JSON'
${status}
JSON
fi`);
		const tailscale = new Tailscale({ command });
		const parsed = parseStatus(JSON.parse(status));
		expect(parsed?.peers[0]).toMatchObject({ hostname: "Elan-Server", name: "elan-server", dnsName: "elan-server.tail.ts.net" });
		expect(await tailscale.identityForIp("100.64.0.7")).toEqual({ name: "elan-server", displayName: "Elan-Server" });
		expect(await tailscale.identityForHost("Elan-Server")).toEqual({ name: "elan-server", displayName: "Elan-Server" });
		expect(await tailscale.identityForHost("elan-server.tail.ts.net")).toEqual({ name: "elan-server", displayName: "Elan-Server" });
		expect(await tailscale.findIp("elan-server")).toBe("100.64.0.7");
		expect(await tailscale.discoverPeerEntries(38471)).toEqual([
			{ hostname: "Elan-Server", name: "elan-server", address: "100.64.0.7:38471", ip: "100.64.0.7" },
		]);
	});

	test("returns null when tailscale is missing", async () => {
		const tailscale = new Tailscale({ command: "/nonexistent/tailscale" });
		expect(await tailscale.status()).toBeNull();
		expect(await tailscale.isSameTailnetUser("127.0.0.1")).toBeNull();
		expect(await tailscale.discoverPeers(1)).toEqual([]);
	});
});
