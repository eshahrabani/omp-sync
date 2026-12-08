const SECRET_PATTERNS = [
	"**/agent/secrets.yml",
	"**/agent/secret-placeholder.key",
	"**/agent/.env*",
	"**/.env",
	"**/.env.*",
];

export const DEFAULT_EXCLUDES: string[] = [
	"sync/**",
	"install-id",
	"cache/**",
	"debug/**",
	"logs/**",
	"natives/**",
	"puppeteer/**",
	"run/**",
	"ssh-control/**",
	"update/**",
	"reports/**",
	"**/agent/cache/**",
	"**/agent/predict/**",
	"**/agent/terminal-sessions/**",
	"plugins/cache/**",
	"**/*.db",
	"**/*.db-*",
	"**/*.sqlite",
	"**/*.sqlite-*",
	"**/node_modules/**",
	"**/.git/**",
	"**/*.lock",
	"**/.*.lock",
	"**/*.lock.os",
	"**/*.tmp",
	"**/*.swp",
	"**/*.swo",
	"**/.DS_Store",
	"**/Thumbs.db",
	"**/agent/secrets.yml",
	"**/agent/secret-placeholder.key",
	"**/auth-broker.token",
	"**/auth-gateway.token",
	...SECRET_PATTERNS,
];

function globToRegExp(pattern: string): RegExp {
	let p = pattern;
	if (!p.includes("/")) p = `**/${p}`;
	let out = "^";
	for (let i = 0; i < p.length; i++) {
		const ch = p[i];
		if (ch === "*") {
			if (p[i + 1] === "*") {
				if (p[i + 2] === "/") {
					out += "(?:[^/]+/)*";
					i += 2;
				} else {
					out += ".*";
					i += 1;
				}
			} else {
				out += "[^/]*";
				i += 1;
			}
		} else if (ch === "?") {
			out += "[^/]";
		} else if ("\\^$+{}()|[].".includes(ch)) {
			out += `\\${ch}`;
		} else {
			out += ch;
		}
	}
	out += "$";
	return new RegExp(out);
}

/**
 * Build a matcher over POSIX relative paths. A pattern with no slash matches at
 * any depth. Directories can be tested by appending a trailing slash.
 */
export function createExcludeMatcher(extra: string[], includeSecrets: boolean): (relPosixPath: string) => boolean {
	const patterns = [...DEFAULT_EXCLUDES.filter((p) => !includeSecrets || !SECRET_PATTERNS.includes(p)), ...extra];
	const regs: RegExp[] = [];
	for (const raw of patterns) {
		if (typeof raw !== "string" || raw.trim() === "") continue;
		const pattern = raw.trim().replace(/^\.\//, "");
		try {
			regs.push(globToRegExp(pattern));
		} catch {
			// A malformed extra pattern must never crash the daemon.
		}
	}
	return (rel: string): boolean => {
		const p = rel.replace(/\\/g, "/").replace(/^\/+/, "");
		return regs.some((r) => r.test(p));
	};
}
