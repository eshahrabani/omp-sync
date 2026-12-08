import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { RootId } from "../shared/paths";

export interface PeerStatus {
	nodeId: string;
	name: string;
	address: string;
	connected: boolean;
	lastSeen: number;
	lastSyncAt: number;
	lastError: string | null;
}

export interface HistoryStatus {
	key: string;
	digest: string;
	rows: number;
}

export interface DaemonStatus {
	version: string;
	protocol: 1;
	daemonVersion: string;
	nodeId: string;
	nodeName: string;
	pid: number;
	startedAt: number;
	updatedAt: number;
	paused: boolean;
	roots: { id: RootId; dir: string }[];
	auth: string;
	bind: string;
	peers: PeerStatus[];
	sync: { files: number; bytes: number; pending: number; applied: number; conflicts: number };
	history: HistoryStatus[];
	lastError: string | null;
}

export function statusPath(stateDir: string): string {
	return path.join(stateDir, "status.json");
}

export function writeStatus(stateDir: string, status: DaemonStatus): void {
	const file = statusPath(stateDir);
	const temp = `${file}.omp-sync-tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
	try {
		fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
		const fd = fs.openSync(temp, "wx", 0o600);
		try {
			fs.writeFileSync(fd, `${JSON.stringify(status, null, 2)}\n`);
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		fs.renameSync(temp, file);
	} catch {
		try {
			fs.rmSync(temp, { force: true });
		} catch {
			// best effort
		}
	}
}

export function readStatus(stateDir: string): DaemonStatus | null {
	try {
		const parsed = JSON.parse(fs.readFileSync(statusPath(stateDir), "utf8")) as Partial<DaemonStatus>;
		if (typeof parsed.pid !== "number" || typeof parsed.nodeId !== "string") return null;
		return parsed as DaemonStatus;
	} catch {
		return null;
	}
}

export function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}
