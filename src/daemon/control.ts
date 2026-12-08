import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
	controlEndpoint,
	type ControlRequest,
	type ControlResponse,
	requestControl,
} from "../shared/control-client";
import { isPidAlive, readStatus } from "./status";

export type ControlHandler = (request: ControlRequest) => Promise<{ ok: boolean; data?: unknown; error?: string }>;

export interface ControlServer {
	endpoint: string;
	status: "started" | "existing";
	stop(): void;
}

function listenOnce(endpoint: string, handler: ControlHandler): Promise<net.Server> {
	const { promise, resolve, reject } = Promise.withResolvers<net.Server>();
	const server = net.createServer((socket) => {
		let buffer = "";
		let closed = false;
		const respond = (response: ControlResponse) => {
			if (closed) return;
			try {
				socket.write(`${JSON.stringify(response)}\n`);
			} catch {
				// Client hung up.
			}
		};
		socket.on("data", (chunk) => {
			buffer += chunk.toString("utf8");
			if (buffer.length > 1024 * 1024) {
				socket.destroy();
				return;
			}
			let newline = buffer.indexOf("\n");
			while (newline >= 0) {
				const line = buffer.slice(0, newline).trim();
				buffer = buffer.slice(newline + 1);
				if (line !== "") void dispatch(line, handler, respond);
				newline = buffer.indexOf("\n");
			}
		});
		socket.on("error", () => {
			closed = true;
		});
		socket.on("close", () => {
			closed = true;
		});
	});
	server.once("error", (err) => reject(err));
	server.listen(endpoint, () => {
		server.off("error", reject);
		resolve(server);
	});
	return promise;
}

async function dispatch(line: string, handler: ControlHandler, respond: (response: ControlResponse) => void): Promise<void> {
	let request: ControlRequest;
	try {
		request = JSON.parse(line) as ControlRequest;
	} catch {
		respond({ id: "", ok: false, error: "invalid json" });
		return;
	}
	if (typeof request.id !== "string" || typeof request.op !== "string") {
		respond({ id: "", ok: false, error: "invalid request" });
		return;
	}
	try {
		const result = await handler(request);
		respond({ id: request.id, ok: result.ok, data: result.data, error: result.error });
	} catch (err) {
		respond({ id: request.id, ok: false, error: err instanceof Error ? err.message : String(err) });
	}
}

/** Bind the singleton control socket. Reuses a healthy existing daemon. */
export async function startControlServer(opts: {
	stateDir: string;
	configRoot: string;
	handler: ControlHandler;
}): Promise<ControlServer> {
	const endpoint = controlEndpoint(opts.stateDir, opts.configRoot);
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			const server = await listenOnce(endpoint, opts.handler);
			if (process.platform !== "win32") {
				try {
					fs.chmodSync(endpoint, 0o600);
				} catch {
					// Permissions are best effort; socket ownership still gates it.
				}
			}
			return {
				endpoint,
				status: "started",
				stop: () => {
					try {
						server.close();
					} catch {
						// already closed
					}
					if (process.platform !== "win32") {
						try {
							if (fs.existsSync(endpoint)) fs.unlinkSync(endpoint);
						} catch {
							// best effort
						}
					}
				},
			};
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE") throw err;
			const probe = await requestControl(endpoint, { id: "probe", op: "status" }, 400);
			if (probe) return { endpoint, status: "existing", stop: () => {} };
			const status = readStatus(opts.stateDir);
			if (status && status.pid !== process.pid && isPidAlive(status.pid)) {
				return { endpoint, status: "existing", stop: () => {} };
			}
			if (process.platform === "win32") throw err;
			try {
				fs.unlinkSync(endpoint);
			} catch {
				// Another starter won the race; the retry below reports it.
			}
		}
	}
	throw new Error(`control socket unavailable: ${path.relative(os.homedir(), endpoint)}`);
}

export { controlEndpoint, requestControl };
export type { ControlOp, ControlRequest, ControlResponse } from "../shared/control-client";
