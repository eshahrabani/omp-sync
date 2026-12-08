import fs from "node:fs";
import path from "node:path";
import type { LogLevel, SyncLogger } from "./scanner";

const MAX_BYTES = 10 * 1024 * 1024;
const MAX_FIELD = 2000;

function bound(value: unknown): unknown {
	if (typeof value === "string") return value.length > MAX_FIELD ? `${value.slice(0, MAX_FIELD)}…` : value;
	if (value instanceof Error) return bound(value.message);
	if (typeof value === "object" && value !== null) {
		try {
			const text = JSON.stringify(value);
			return text.length > MAX_FIELD ? `${text.slice(0, MAX_FIELD)}…` : value;
		} catch {
			return "[unserializable]";
		}
	}
	return value;
}

/** JSON-lines logger with size rotation; never logs file contents. */
export class DaemonLogger {
	private readonly dir: string;
	private readonly file: string;
	private readonly verbose: boolean;

	constructor(stateDir: string, verbose = false) {
		this.dir = path.join(stateDir, "logs");
		this.file = path.join(this.dir, "daemon.log");
		this.verbose = verbose;
		try {
			fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
		} catch {
			// Logging must never take the daemon down.
		}
	}

	log(level: LogLevel, event: string, fields?: Record<string, unknown>): void {
		const record: Record<string, unknown> = { ts: new Date().toISOString(), level, event };
		if (fields) {
			for (const [key, value] of Object.entries(fields)) {
				if (key === "token" || key === "authorization") continue;
				record[key] = bound(value);
			}
		}
		const line = `${JSON.stringify(record)}\n`;
		try {
			this.rotateIfNeeded();
			fs.appendFileSync(this.file, line, { mode: 0o600 });
		} catch {
			// A full disk must not crash synchronization.
		}
		if (this.verbose) {
			try {
				process.stderr.write(line);
			} catch {
				// stderr may be closed.
			}
		}
	}

	sink(): SyncLogger {
		return (level, event, fields) => this.log(level, event, fields);
	}

	private rotateIfNeeded(): void {
		let size = 0;
		try {
			size = fs.statSync(this.file).size;
		} catch {
			return;
		}
		if (size < MAX_BYTES) return;
		const one = `${this.file}.1`;
		const two = `${this.file}.2`;
		try {
			fs.rmSync(two, { force: true });
			fs.renameSync(one, two);
			fs.renameSync(this.file, one);
		} catch {
			// Rotation is best effort.
		}
	}

	tail(lines = 20): string[] {
		try {
			const content = fs.readFileSync(this.file, "utf8").trimEnd();
			if (content === "") return [];
			return content.split("\n").slice(-Math.max(1, lines));
		} catch {
			return [];
		}
	}
}

export function createLogger(stateDir: string, verbose = false): DaemonLogger {
	return new DaemonLogger(stateDir, verbose);
}
