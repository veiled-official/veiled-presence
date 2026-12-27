import { EventEmitter } from 'node:events';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export const PROTOCOL_VERSION = 1 as const;
export const MAX_TEXT_LENGTH = 64;
export const IPC_SLOTS = 4;
export const DEFAULT_API_BASE_URL = 'https://api.veiled.lol';

export type TransportMode = 'auto' | 'ipc' | 'http';
export type ActiveTransportKind = 'ipc' | 'http';

export interface VeiledCodingActivity {
	type: 'CODING';
	app: string;
	language: string;
	details?: string | undefined;
	state?: string | undefined;
	largeImageKey?: string | undefined;
	largeImageText?: string | undefined;
	smallImageKey?: string | undefined;
	smallImageText?: string | undefined;
	startedAt?: number | undefined;
	repositoryUrl?: string | undefined;
}

export interface IpcFrame {
	op: 'HELLO' | 'READY' | 'SET_ACTIVITY' | 'CLEAR_ACTIVITY' | 'PING' | 'PONG' | 'ERROR';
	version: number;
	pid?: number | undefined;
	client?: string | undefined;
	payload?: VeiledCodingActivity | null | undefined;
	error?: string | undefined;
}

export interface VeiledPresenceClientOptions {
	mode: TransportMode;
	apiBaseUrl?: string | undefined;
	getToken?: (() => Promise<string | undefined>) | undefined;
	ipcPathOverride?: string | undefined;
	minHttpIntervalMs?: number | undefined;
	ipcConnectTimeoutMs?: number | undefined;
	fetchImpl?: typeof fetch | undefined;
	onLog?: ((level: 'debug' | 'info' | 'warn' | 'error', message: string) => void) | undefined;
}

function cleanText(value: unknown): string | undefined {
	if (typeof value !== 'string') return undefined;
	// Strip control characters and zero-width padding before bounding length
	const stripped = value.replace(/[\u0000-\u001F\u007F\u200B]/gu, '').trim();
	if (!stripped) return undefined;
	return stripped.slice(0, MAX_TEXT_LENGTH);
}

function cleanIconKey(value: unknown): string | undefined {
	if (typeof value !== 'string') return undefined;
	const trimmed = value.trim().toLowerCase();
	return /^[a-z0-9_-]{1,48}$/u.test(trimmed) ? trimmed : undefined;
}

function cleanHttpsUrl(value: unknown): string | undefined {
	if (typeof value !== 'string') return undefined;
	try {
		const url = new URL(value.trim());
		if (url.protocol !== 'https:') return undefined;
		if (url.username || url.password) return undefined;
		return url.toString().slice(0, 256);
	} catch {
		return undefined;
	}
}

export function sanitizeCodingActivity(input: VeiledCodingActivity): VeiledCodingActivity {
	const app = cleanText(input.app) ?? 'Visual Studio Code';
	const language = cleanIconKey(input.language) ?? 'text';
	const details = cleanText(input.details);
	const state = cleanText(input.state);
	const largeImageKey = cleanIconKey(input.largeImageKey);
	const largeImageText = cleanText(input.largeImageText);
	const smallImageKey = cleanIconKey(input.smallImageKey);
	const smallImageText = cleanText(input.smallImageText);
	const startedAt =
		typeof input.startedAt === 'number' && Number.isFinite(input.startedAt) && input.startedAt > 0
			? Math.round(input.startedAt)
			: undefined;
	const repositoryUrl = cleanHttpsUrl(input.repositoryUrl);

	return {
		type: 'CODING',
		app,
		language,
		...(details ? { details } : {}),
		...(state ? { state } : {}),
		...(largeImageKey ? { largeImageKey } : {}),
		...(largeImageText ? { largeImageText } : {}),
		...(smallImageKey ? { smallImageKey } : {}),
		...(smallImageText ? { smallImageText } : {}),
		...(startedAt ? { startedAt } : {}),
		...(repositoryUrl ? { repositoryUrl } : {}),
	};
}

export function getDesktopIpcPath(slot: number): string {
	if (process.platform === 'win32') {
		return `\\\\.\\pipe\\veiled-ipc-${slot}`;
	}

	const dir = process.env.XDG_RUNTIME_DIR || process.env.TMPDIR || os.tmpdir() || '/tmp';
	return path.join(dir, `veiled-ipc-${slot}`);
}

export function encodeIpcFrame(frame: IpcFrame): Buffer {
	const body = Buffer.from(JSON.stringify(frame), 'utf8');
	const header = Buffer.allocUnsafe(4);
	header.writeUInt32LE(body.length, 0);
	return Buffer.concat([header, body]);
}

export function decodeIpcFrames(buffer: Buffer): { frames: IpcFrame[]; remainder: Buffer } {
	const frames: IpcFrame[] = [];
	let offset = 0;

	while (offset + 4 <= buffer.length) {
		const length = buffer.readUInt32LE(offset);
		if (length > 65_536) {
			throw new Error(`IPC frame exceeds maximum size (${length} bytes)`);
		}

		if (offset + 4 + length > buffer.length) break;
		const json = buffer.subarray(offset + 4, offset + 4 + length).toString('utf8');
		frames.push(JSON.parse(json) as IpcFrame);
		offset += 4 + length;
	}

	return { frames, remainder: buffer.subarray(offset) };
}

export class VeiledPresenceClient extends EventEmitter {
	private readonly options: VeiledPresenceClientOptions;
	private socket: net.Socket | null = null;
	private activeTransport: ActiveTransportKind | null = null;
	private rxBuffer: Buffer = Buffer.alloc(0);
	private lastSerialized: string | null = null;
	private lastHttpSentAt = 0;
	private pendingHttpTimer: NodeJS.Timeout | undefined;
	private pendingActivity: VeiledCodingActivity | null = null;
	private destroyed = false;

	public constructor(options: VeiledPresenceClientOptions) {
		super();
		this.options = options;
	}

	public get transport(): ActiveTransportKind | null {
		return this.activeTransport;
	}

	public get connected(): boolean {
		return this.activeTransport !== null && !this.destroyed;
	}

	private log(level: 'debug' | 'info' | 'warn' | 'error', message: string) {
		this.options.onLog?.(level, message);
	}

	public async connect(): Promise<ActiveTransportKind> {
		this.destroyed = false;
		const mode = this.options.mode;

		if (mode === 'auto' || mode === 'ipc') {
			const ipcOk = await this.tryConnectDesktopIpc();
			if (ipcOk) {
				this.activeTransport = 'ipc';
				this.emit('ready', 'ipc' as ActiveTransportKind);
				return 'ipc';
			}

			if (mode === 'ipc') {
				throw new Error('Veiled Desktop IPC not detected');
			}
		}

		if (mode === 'auto' || mode === 'http') {
			const token = (await this.options.getToken?.())?.trim();
			if (!token) {
				throw new Error(
					mode === 'http'
						? 'No Veiled Activity Token configured. Run "Veiled Presence: Set Activity Token".'
						: 'Veiled Desktop not detected and no Activity Token configured.',
				);
			}

			this.activeTransport = 'http';
			this.log('info', 'Connected via Veiled scoped Activity Token HTTP fallback');
			this.emit('ready', 'http' as ActiveTransportKind);
			return 'http';
		}

		throw new Error('No Veiled Presence transport available');
	}

	private async tryConnectDesktopIpc(): Promise<boolean> {
		const paths = this.options.ipcPathOverride
			? [this.options.ipcPathOverride]
			: Array.from({ length: IPC_SLOTS }, (_, slot) => getDesktopIpcPath(slot));

		for (const socketPath of paths) {
			const connected = await this.tryConnectIpcPath(socketPath);
			if (connected) {
				this.log('info', `Connected to Veiled Desktop IPC at ${socketPath}`);
				return true;
			}
		}

		return false;
	}

	private async tryConnectIpcPath(socketPath: string): Promise<boolean> {
		const timeoutMs = this.options.ipcConnectTimeoutMs ?? 2_000;

		return new Promise<boolean>((resolve) => {
			let settled = false;
			const socket = net.createConnection({ path: socketPath });
			const timer = setTimeout(() => {
				if (!settled) {
					settled = true;
					socket.destroy();
					resolve(false);
				}
			}, timeoutMs);

			let handshakeBuffer: Buffer = Buffer.alloc(0);

			const cleanupPending = () => {
				clearTimeout(timer);
				socket.removeAllListeners();
			};

			socket.once('connect', () => {
				socket.write(
					encodeIpcFrame({
						op: 'HELLO',
						version: PROTOCOL_VERSION,
						pid: process.pid,
						client: 'veiled-presence-vscode',
					}),
				);
			});

			socket.on('data', (chunk: Buffer) => {
				if (settled) {
					this.handleSocketData(chunk);
					return;
				}

				handshakeBuffer = Buffer.concat([handshakeBuffer, chunk]);
				try {
					const { frames, remainder } = decodeIpcFrames(handshakeBuffer);
					handshakeBuffer = remainder;
					for (const frame of frames) {
						if (frame.op === 'READY') {
							settled = true;
							clearTimeout(timer);
							this.socket = socket;
							this.rxBuffer = handshakeBuffer;
							this.attachSocketListeners(socket);
							resolve(true);
							return;
						}
					}
				} catch {
					settled = true;
					cleanupPending();
					socket.destroy();
					resolve(false);
				}
			});

			socket.once('error', () => {
				if (!settled) {
					settled = true;
					cleanupPending();
					socket.destroy();
					resolve(false);
				}
			});

			socket.once('close', () => {
				if (!settled) {
					settled = true;
					cleanupPending();
					resolve(false);
				}
			});
		});
	}

	private attachSocketListeners(socket: net.Socket) {
		socket.removeAllListeners('error');
		socket.removeAllListeners('close');

		socket.on('error', (error) => {
			this.log('warn', `Desktop IPC socket error: ${error.message}`);
		});

		socket.on('close', () => {
			if (this.socket === socket) {
				this.socket = null;
				const wasConnected = this.activeTransport === 'ipc';
				if (wasConnected) {
					this.activeTransport = null;
					this.lastSerialized = null;
					if (!this.destroyed) {
						this.emit('disconnected', 'ipc');
					}
				}
			}
		});
	}

	private handleSocketData(chunk: Buffer) {
		this.rxBuffer = Buffer.concat([this.rxBuffer, chunk]);
		try {
			const { frames, remainder } = decodeIpcFrames(this.rxBuffer);
			this.rxBuffer = remainder;
			for (const frame of frames) {
				if (frame.op === 'PING' && this.socket && !this.socket.destroyed) {
					this.socket.write(encodeIpcFrame({ op: 'PONG', version: PROTOCOL_VERSION }));
				} else if (frame.op === 'ERROR' && frame.error) {
					this.log('warn', `Desktop IPC error: ${frame.error}`);
				}
			}
		} catch (error) {
			this.log('error', `Invalid IPC frame from Veiled Desktop: ${String(error)}`);
			this.socket?.destroy();
		}
	}

	public async setActivity(raw: VeiledCodingActivity): Promise<void> {
		if (!this.connected) return;
		const payload = sanitizeCodingActivity(raw);
		const serialized = JSON.stringify(payload);
		if (serialized === this.lastSerialized) return;

		if (this.activeTransport === 'ipc') {
			if (!this.socket || this.socket.destroyed) return;
			this.lastSerialized = serialized;
			this.socket.write(
				encodeIpcFrame({
					op: 'SET_ACTIVITY',
					version: PROTOCOL_VERSION,
					pid: process.pid,
					payload,
				}),
			);
			return;
		}

		if (this.activeTransport === 'http') {
			this.pendingActivity = payload;
			const minInterval = this.options.minHttpIntervalMs ?? 5_000;
			const elapsed = Date.now() - this.lastHttpSentAt;
			if (elapsed >= minInterval) {
				await this.flushHttpActivity();
			} else if (!this.pendingHttpTimer) {
				this.pendingHttpTimer = setTimeout(() => {
					this.pendingHttpTimer = undefined;
					void this.flushHttpActivity();
				}, minInterval - elapsed);
			}
		}
	}

	private async flushHttpActivity(): Promise<void> {
		const payload = this.pendingActivity;
		if (!payload || this.activeTransport !== 'http' || this.destroyed) return;
		this.pendingActivity = null;

		const token = (await this.options.getToken?.())?.trim();
		if (!token) return;

		const base = (this.options.apiBaseUrl || DEFAULT_API_BASE_URL).replace(/\/+$/u, '');
		const fetchFn = this.options.fetchImpl ?? fetch;
		this.lastHttpSentAt = Date.now();

		try {
			const res = await fetchFn(`${base}/api/v1/presence/coding`, {
				method: 'POST',
				headers: {
					authorization: `Bearer ${token}`,
					'content-type': 'application/json',
				},
				body: JSON.stringify({ activity: payload }),
			});
			if (res.status === 401 || res.status === 403) {
				this.activeTransport = null;
				this.lastSerialized = null;
				this.emit('unauthorized', res.status);
				return;
			}
			if (res.ok) {
				this.lastSerialized = JSON.stringify(payload);
			} else {
				this.log('warn', `HTTP presence update returned ${res.status}`);
			}
		} catch (error) {
			this.log('warn', `HTTP presence update failed: ${String(error)}`);
		}
	}

	public async clearActivity(): Promise<void> {
		if (this.pendingHttpTimer) {
			clearTimeout(this.pendingHttpTimer);
			this.pendingHttpTimer = undefined;
		}
		this.pendingActivity = null;
		this.lastSerialized = null;

		if (this.activeTransport === 'ipc' && this.socket && !this.socket.destroyed) {
			this.socket.write(
				encodeIpcFrame({
					op: 'CLEAR_ACTIVITY',
					version: PROTOCOL_VERSION,
					pid: process.pid,
				}),
			);
			return;
		}

		if (this.activeTransport === 'http') {
			const token = (await this.options.getToken?.())?.trim();
			if (!token) return;
			const base = (this.options.apiBaseUrl || DEFAULT_API_BASE_URL).replace(/\/+$/u, '');
			const fetchFn = this.options.fetchImpl ?? fetch;
			try {
				await fetchFn(`${base}/api/v1/presence/coding`, {
					method: 'DELETE',
					headers: { authorization: `Bearer ${token}` },
				});
			} catch (error) {
				this.log('debug', `HTTP clearActivity failed: ${String(error)}`);
			}
		}
	}

	public async destroy(): Promise<void> {
		this.destroyed = true;
		try {
			await this.clearActivity();
		} catch {}
		this.activeTransport = null;
		if (this.socket) {
			try {
				this.socket.end();
				this.socket.destroy();
			} catch {}
			this.socket = null;
		}
	}
}
