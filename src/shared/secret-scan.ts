import fs from "node:fs";
import path from "node:path";
import type { RootSpec } from "./paths";

/**
 * Find synced text files that literally contain apiKey/authorization/token
 * fields. Bounded (depth 3, 256 KiB per file) because this only backs /sync
 * doctor warnings, never the sync engine.
 */
export function scanForSecretFields(roots: RootSpec[], exclude: (rel: string) => boolean): string[] {
	const found: string[] = [];
	const secretish = /"(?:apiKey|api_key|authorization|token)"\s*:/i;
	const walk = (dir: string, rel: string, depth: number): void => {
		if (depth > 3 || found.length >= 10) return;
		let entries: fs.Dirent[] = [];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
			if (exclude(entry.isDirectory() ? `${childRel}/` : childRel)) continue;
			const abs = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(abs, childRel, depth + 1);
				continue;
			}
			if (!entry.isFile()) continue;
			try {
				const stat = fs.statSync(abs);
				if (stat.size > 256 * 1024) continue;
				if (secretish.test(fs.readFileSync(abs, "utf8"))) found.push(childRel);
			} catch {
				// unreadable files are not a doctor failure
			}
			if (found.length >= 10) return;
		}
	};
	for (const root of roots) walk(root.dir, "", 0);
	return found;
}
