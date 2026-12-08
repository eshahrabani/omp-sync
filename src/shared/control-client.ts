import { createHash } from "node:crypto";
import net from "node:net";
import type { RootId } from "./paths";
import { controlSocketPath } from "./paths";

export type ControlOp =
	| "status"
	| "sync_now"
	| "reload"
	| "pause"
	| "resume"
	| "stop"
	| "conflicts"
	| "resolve"
	| "add_peer"
	| "remove_peer"
	| "set_discover"
	| "join"
	| "pair"
	| "doctor";

export interface ControlRequest {
	id: string;
	op: ControlOp;
	root?: RootId;
	path?: string;
	resolution?: "keep-local" | "take-remote" | "keep-both";
	peer?: string;
	discover?: boolean;
	token?: string;
	port?: number;
}

export interface ControlResponse {
	id: string;
	ok: boolean;
	data?: unknown;
	error?: string;
}

/** Windows uses a named pipe; everywhere else the hashed Unix socket path. */
export function controlEndpoint(stateDir: string, configRoot: string): string {
	if (process.platform === "win32") {
		const digest = createHash("sha256").update(configRoot).digest("hex").slice(0, 16);
		return `\\\\.\\pipe\\omp-sync-${digest}`;
	}
	return controlSocketPath(stateDir, configRoot);
}

/** Newline-delimited JSON request/response over the control socket. */
export function requestControl(endpoint: string, request: ControlRequest, timeoutMs = 800): Promise<ControlResponse | null> {
	const { promise, resolve } = Promise.withResolvers<ControlResponse | null>();
	let settled = false;
	let buffer = "";
	const finish = (value: ControlResponse | null) => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		socket.destroy();
		resolve(value);
	};
	const socket = net.connect({ path: endpoint });
	const timer = setTimeout(() => finish(null), timeoutMs);
	timer.unref?.();
	socket.on("connect", () => {
		try {
			socket.write(`${JSON.stringify(request)}\n`);
		} catch {
			finish(null);
		}
	});
	socket.on("data", (chunk) => {
		buffer += chunk.toString("utf8");
		const newline = buffer.indexOf("\n");
		if (newline < 0) return;
		try {
			finish(JSON.parse(buffer.slice(0, newline)) as ControlResponse);
		} catch {
			finish(null);
		}
	});
	socket.on("error", () => finish(null));
	socket.on("close", () => finish(null));
	return promise;
}
