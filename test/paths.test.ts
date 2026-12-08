import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	canonicalRoot,
	controlSocketPath,
	type Layout,
	resolveInside,
	resolveLayout,
	roleForPath,
	rootDir,
	safeRelPath,
} from "../src/shared/paths";

function tmp(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "omp-sync-paths-"));
}

describe("resolveLayout", () => {
	test("PI_CONFIG_DIR overrides config root and state dir is created 0700", () => {
		const home = tmp();
		const cfg = path.join(home, "custom-config");
		const layout = resolveLayout({ PI_CONFIG_DIR: cfg }, home);
		expect(layout.configRoot).toBe(cfg);
		expect(layout.dataRoot).toBe(cfg);
		expect(layout.stateDir).toBe(path.join(cfg, "sync"));
		expect(fs.statSync(layout.stateDir).isDirectory()).toBe(true);
		if (process.platform !== "win32") expect(fs.statSync(layout.stateDir).mode & 0o777).toBe(0o700);
	});

	test("detects an existing XDG data root", () => {
		const home = tmp();
		const xdg = path.join(home, "xdg");
		const ompData = path.join(xdg, "omp");
		fs.mkdirSync(ompData, { recursive: true });
		const layout = resolveLayout({ XDG_DATA_HOME: xdg }, home);
		expect(layout.dataRoot).toBe(ompData);
		expect(layout.roots.map((r) => r.id)).toEqual(["config", "data"]);
		expect(rootDir(layout.roots, "data")).toBe(ompData);
	});

	test("relative PI_CONFIG_DIR resolves against cwd", () => {
		const home = tmp();
		const previous = process.cwd();
		process.chdir(home);
		try {
			const layout = resolveLayout({ PI_CONFIG_DIR: "rel-config" }, home);
			expect(layout.configRoot).toBe(path.join(home, "rel-config"));
		} finally {
			process.chdir(previous);
		}
	});

	test("PI_CODING_AGENT_DIR outside both roots adds an agent root", () => {
		const home = tmp();
		const elsewhere = path.join(home, "other-agent");
		fs.mkdirSync(elsewhere);
		const layout = resolveLayout({ PI_CODING_AGENT_DIR: elsewhere }, home);
		expect(layout.roots.find((r) => r.id === "agent")?.dir).toBe(elsewhere);

		const inside = path.join(home, ".omp", "agent");
		const layout2 = resolveLayout({ PI_CODING_AGENT_DIR: inside }, home);
		expect(layout2.roots.some((r) => r.id === "agent")).toBe(false);
	});
});

describe("safeRelPath", () => {
	test("accepts normal POSIX relative paths", () => {
		expect(safeRelPath("a/b.txt")).toBe("a/b.txt");
		expect(safeRelPath("SKILL.md")).toBe("SKILL.md");
		expect(safeRelPath("profiles/x/agent/config.yml")).toBe("profiles/x/agent/config.yml");
	});

	test("rejects escapes and Windows forms", () => {
		for (const bad of ["", "/abs", "..", "a/../b", "a\\b", "C:/x", "\\\\server\\share", "a\0b", "a//b", "./a", "a/"]) {
			expect(safeRelPath(bad)).toBeNull();
		}
	});
});

describe("resolveInside", () => {
	test("resolves a normal path inside the root", () => {
		const root = tmp();
		const out = resolveInside(root, "a/b.txt");
		expect(out).toBe(path.join(root, "a", "b.txt"));
	});

	test("rejects traversal outside the root", () => {
		const root = tmp();
		expect(resolveInside(root, "../outside")).toBeNull();
		expect(resolveInside(root, "/etc/passwd")).toBeNull();
	});

	test("rejects a symlinked parent that escapes the root", () => {
		const root = tmp();
		const outside = tmp();
		fs.symlinkSync(outside, path.join(root, "link"));
		expect(resolveInside(root, "link/secret.txt")).toBeNull();
	});

	test("returns null for a missing root", () => {
		expect(resolveInside(path.join(tmp(), "nope"), "a.txt")).toBeNull();
	});
});

describe("roleForPath / canonicalRoot", () => {
	test("classifies machine-local state as data", () => {
		expect(roleForPath("agent/sessions/x/y.jsonl")).toBe("data");
		expect(roleForPath("agent/history.db")).toBe("data");
		expect(roleForPath("agent/history.db-wal")).toBe("data");
		expect(roleForPath("agent/blobs/abc")).toBe("data");
		expect(roleForPath("plugins/omp-plugins.lock.json")).toBe("data");
		expect(roleForPath("marketplaces.json")).toBe("data");
		expect(roleForPath("profiles/p1/agent/sessions/s.jsonl")).toBe("data");
		expect(roleForPath("agent/config.yml")).toBe("config");
		expect(roleForPath("agent/skills/a/SKILL.md")).toBe("config");
	});

	test("shared directory collapses labels by role", () => {
		const dir = tmp();
		const roots = [
			{ id: "config" as const, dir },
			{ id: "data" as const, dir },
		];
		expect(canonicalRoot(roots, "config", "agent/sessions/s.jsonl")).toBe("data");
		expect(canonicalRoot(roots, "data", "agent/config.yml")).toBe("config");
		expect(canonicalRoot(roots, "data", "agent/sessions/s.jsonl")).toBe("data");
	});

	test("distinct roots route by role and existence", () => {
		const config = tmp();
		const data = tmp();
		const roots = [
			{ id: "config" as const, dir: config },
			{ id: "data" as const, dir: data },
		];
		expect(canonicalRoot(roots, "config", "agent/sessions/s.jsonl")).toBe("data");
		expect(canonicalRoot(roots, "config", "agent/config.yml")).toBe("config");
		expect(canonicalRoot(roots, "data", "agent/config.yml")).toBe("config");
	});

	test("missing roots yield null", () => {
		const base = tmp();
		const roots = [
			{ id: "config" as const, dir: path.join(base, "gone-config") },
			{ id: "data" as const, dir: path.join(base, "gone-data") },
		];
		expect(canonicalRoot(roots, "config", "agent/config.yml")).toBeNull();
	});

	test("an absent data root falls back to the existing role root", () => {
		const base = tmp();
		const config = tmp();
		const roots = [
			{ id: "config" as const, dir: config },
			{ id: "data" as const, dir: path.join(base, "gone-data") },
		];
		expect(canonicalRoot(roots, "data", "agent/config.yml")).toBe("config");
	});
});

describe("controlSocketPath", () => {
	test("uses state dir for short paths", () => {
		const layout: Layout = resolveLayout({ PI_CONFIG_DIR: "/tmp/o" }, "/tmp");
		expect(controlSocketPath(layout.stateDir, layout.configRoot)).toBe(path.join(layout.stateDir, "daemon.sock"));
	});

	test("falls back to a hashed tmp socket for long paths", () => {
		const long = `/tmp/${"x".repeat(120)}`;
		const p = controlSocketPath(long, long);
		expect(p.startsWith(os.tmpdir())).toBe(true);
		expect(path.basename(p)).toMatch(/^omp-sync-[0-9a-f]{16}\.sock$/);
		expect(Buffer.byteLength(p)).toBeLessThan(120);
	});
});
