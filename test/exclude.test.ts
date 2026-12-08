import { describe, expect, test } from "bun:test";
import { createExcludeMatcher, DEFAULT_EXCLUDES } from "../src/shared/exclude";

const match = createExcludeMatcher([], false);
const withSecrets = createExcludeMatcher([], true);

describe("default excludes", () => {
	test("excludes credential and local state paths", () => {
		for (const rel of [
			"sync/config.json",
			"install-id",
			"agent/agent.db",
			"agent/agent.db-wal",
			"agent/history.db",
			"agent/models.db-shm",
			"agent/skill-descriptions.db",
			"agent/secrets.yml",
			"agent/secret-placeholder.key",
			"auth-broker.token",
			"auth-gateway.token",
			"run/token",
			"cache/x/y",
			"agent/cache/x",
			"agent/predict/x",
			"agent/terminal-sessions/x",
			"plugins/cache/x",
			"agent/skills/demo/node_modules/x/y.js",
			"agent/.env.local",
			".env",
			"agent/sessions/.git/config",
			"agent/config.yml.lock",
			"agent/config.yml.lock.os",
			"x.tmp",
			"x.swp",
			".DS_Store",
			"Thumbs.db",
			"logs/daemon.log",
			"reports/a.json",
		]) {
			expect(match(rel)).toBe(true);
		}
	});

	test("does not exclude ordinary user data", () => {
		for (const rel of [
			"agent/config.yml",
			"agent/mcp.json",
			"agent/skills/demo/SKILL.md",
			"agent/sessions/-proj/2026-01-01_x.jsonl",
			"agent/blobs/abc123",
			"plugins/omp-plugins.json",
			"profiles/work/agent/config.yml",
			"memories/notes.md",
		]) {
			expect(match(rel)).toBe(false);
		}
	});

	test("includeSecrets re-enables plaintext secret files only", () => {
		expect(match("agent/secrets.yml")).toBe(true);
		expect(withSecrets("agent/secrets.yml")).toBe(false);
		expect(withSecrets("agent/.env")).toBe(false);
		expect(withSecrets(".env.production")).toBe(false);
		expect(withSecrets("agent/secret-placeholder.key")).toBe(false);
		// Auth tokens and databases stay excluded in both modes.
		expect(withSecrets("auth-broker.token")).toBe(true);
		expect(withSecrets("auth-gateway.token")).toBe(true);
		expect(withSecrets("agent/agent.db")).toBe(true);
		expect(withSecrets("agent/history.db")).toBe(true);
	});

	test("patterns with no slash match at any depth", () => {
		expect(match("a/b/install-id")).toBe(true);
		expect(match("deep/nested/cache/x")).toBe(false);
		expect(match("deep/agent/cache/x")).toBe(true);
	});

	test("directory probes with trailing slash match", () => {
		expect(match("sync/")).toBe(true);
		expect(match("agent/cache/")).toBe(true);
		expect(match("agent/skills/")).toBe(false);
	});

	test("extra patterns are honored", () => {
		const m = createExcludeMatcher(["**/*.bak", "private/**"], false);
		expect(m("agent/config.yml.bak")).toBe(true);
		expect(m("private/notes.txt")).toBe(true);
		expect(m("agent/config.yml")).toBe(false);
	});

	test("default list includes every documented secret rule", () => {
		for (const p of [
			"**/agent/secrets.yml",
			"**/agent/secret-placeholder.key",
			"**/auth-broker.token",
			"**/auth-gateway.token",
			"**/agent/.env*",
			"**/.env",
			"**/.env.*",
		]) {
			expect(DEFAULT_EXCLUDES).toContain(p);
		}
	});
});
