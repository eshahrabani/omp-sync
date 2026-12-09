import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	configPath,
	defaultConfig,
	ensureConfig,
	ensureNodeId,
	ensureToken,
	loadConfig,
	nodePath,
	normalizeConfig,
	readToken,
	saveConfig,
	tokenPath,
} from "../src/shared/config";

function tmp(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "omp-sync-config-"));
}

describe("config", () => {
	test("materializes defaults on first run with mode 0600", () => {
		const state = tmp();
		expect(fs.existsSync(configPath(state))).toBe(false);
		const config = ensureConfig(state);
		expect(config).toEqual(defaultConfig());
		expect(fs.existsSync(configPath(state))).toBe(true);
		if (process.platform !== "win32") expect(fs.statSync(configPath(state)).mode & 0o777).toBe(0o600);
	});

	test("reads persisted values and writes atomically", () => {
		const state = tmp();
		ensureConfig(state);
		const config = { ...defaultConfig(), port: 40000, peers: ["host:1"], auth: "token" as const };
		saveConfig(state, config);
		expect(ensureConfig(state)).toEqual(config);
		expect(fs.readdirSync(state).some((f) => f.includes(".omp-sync-tmp-"))).toBe(false);
	});

	test("invalid JSON keeps defaults and reports an error without overwriting", () => {
		const state = tmp();
		fs.mkdirSync(state, { recursive: true });
		fs.writeFileSync(configPath(state), "{ not json");
		const result = loadConfig(state);
		expect(result.error).toContain("config parse");
		expect(result.config).toEqual(defaultConfig());
		expect(fs.readFileSync(configPath(state), "utf8")).toBe("{ not json");
	});

	test("normalizes and clamps hostile values", () => {
		const config = normalizeConfig({
			port: 70000,
			discover: "yes",
			auth: "nope",
			maxAncestors: 100,
			debounceMs: -5,
			maxMergeBytes: 1,
			peers: [" a ", 5, ""],
			exclude: ["x", null],
			bind: "  0.0.0.0 ",
		});
		expect(config.port).toBe(65535);
		expect(config.discover).toBe(true);
		expect(config.auth).toBe("auto");
		expect(config.maxAncestors).toBe(32);
		expect(config.debounceMs).toBe(0);
		expect(config.maxMergeBytes).toBe(64 * 1024);
		expect(config.peers).toEqual(["a"]);
		expect(config.exclude).toEqual(["x"]);
		expect(config.bind).toBe("0.0.0.0");
		expect(normalizeConfig({ maxAncestors: 1 }).maxAncestors).toBe(4);
		expect(normalizeConfig({ ignorePeers: [" host ", 3, ""] }).ignorePeers).toEqual(["host"]);
		expect(normalizeConfig({ peerNames: { " a ": " Alice ", b: 3, "": "nobody" } }).peerNames).toEqual({ a: "Alice" });
		expect(normalizeConfig(null)).toEqual(defaultConfig());
	});
});

describe("token and node identity", () => {
	test("token is 32 random bytes base64url and stable", () => {
		const state = tmp();
		const token = ensureToken(state);
		expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(ensureToken(state)).toBe(token);
		expect(readToken(state)).toBe(token);
		if (process.platform !== "win32") expect(fs.statSync(tokenPath(state)).mode & 0o777).toBe(0o600);
	});

	test("node id is a uuid and stable", () => {
		const state = tmp();
		const id = ensureNodeId(state);
		expect(id?.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
		expect(ensureNodeId(state)?.id).toBe(id?.id);
		expect(JSON.parse(fs.readFileSync(nodePath(state), "utf8")).createdAt).toBe(id?.createdAt as string);
	});
});
