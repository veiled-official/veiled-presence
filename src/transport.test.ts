import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
	decodeIpcFrames,
	encodeIpcFrame,
	PROTOCOL_VERSION,
	sanitizeCodingActivity,
	VeiledPresenceClient,
	type IpcFrame,
} from './transport';

function tempIpcPath(label: string): string {
	const id = `${label}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
	if (process.platform === 'win32') return `\\\\.\\pipe\\veiled-test-${id}`;
	return path.join(os.tmpdir(), `veiled-test-${id}.sock`);
}

describe('sanitizeCodingActivity', () => {
	it('truncates long strings, strips control chars, and rejects unsafe repository URLs', () => {
		const cleaned = sanitizeCodingActivity({
			type: 'CODING',
			app: '  Visual Studio Code\u0000  ',
			language: 'TS',
			details: 'a'.repeat(100),
			state: '\u200B\u200BWorkspace: Veil',
			largeImageKey: 'TypeScript!',
			smallImageKey: 'vscode',
			startedAt: 1_700_000_000_000.9,
			repositoryUrl: 'https://user:pass@github.com/veiled-official/veiled-presence',
		});

		assert.equal(cleaned.app, 'Visual Studio Code');
		assert.equal(cleaned.language, 'ts');
		assert.equal(cleaned.details?.length, 64);
		assert.equal(cleaned.state, 'Workspace: Veil');
		assert.equal(cleaned.largeImageKey, undefined);
		assert.equal(cleaned.smallImageKey, 'vscode');
		assert.equal(cleaned.startedAt, 1_700_000_000_001);
		assert.equal(cleaned.repositoryUrl, undefined);

		const withHttps = sanitizeCodingActivity({
			type: 'CODING',
			app: 'Cursor',
			language: 'rust',
			repositoryUrl: 'https://github.com/veiled-official/veiled-presence',
		});
		assert.equal(withHttps.repositoryUrl, 'https://github.com/veiled-official/veiled-presence');
	});
});

describe('IPC framing', () => {
	it('round-trips multiple frames across split chunks', () => {
		const f1: IpcFrame = { op: 'HELLO', version: PROTOCOL_VERSION, pid: 123 };
		const f2: IpcFrame = { op: 'PING', version: PROTOCOL_VERSION };
		const combined = Buffer.concat([encodeIpcFrame(f1), encodeIpcFrame(f2)]);

		const firstHalf = combined.subarray(0, 10);
		const secondHalf = combined.subarray(10);

		const step1 = decodeIpcFrames(firstHalf);
		assert.equal(step1.frames.length, 0);

		const step2 = decodeIpcFrames(Buffer.concat([step1.remainder, secondHalf]));
		assert.equal(step2.frames.length, 2);
		assert.equal(step2.frames[0]?.op, 'HELLO');
		assert.equal(step2.frames[1]?.op, 'PING');
		assert.equal(step2.remainder.length, 0);
	});
});

describe('VeiledPresenceClient', () => {
	it('connects over Desktop IPC, sends deduplicated SET_ACTIVITY, and clears on destroy', async () => {
		const ipcPath = tempIpcPath('ipc');
		const received: IpcFrame[] = [];

		const server = net.createServer((socket) => {
			let buf: Buffer = Buffer.alloc(0);
			socket.on('data', (chunk) => {
				buf = Buffer.concat([buf, chunk]);
				const { frames, remainder } = decodeIpcFrames(buf);
				buf = remainder;
				for (const frame of frames) {
					received.push(frame);
					if (frame.op === 'HELLO') {
						socket.write(encodeIpcFrame({ op: 'READY', version: PROTOCOL_VERSION }));
					}
				}
			});
		});

		await new Promise<void>((resolve) => server.listen(ipcPath, resolve));

		const client = new VeiledPresenceClient({
			mode: 'auto',
			ipcPathOverride: ipcPath,
		});

		try {
			const kind = await client.connect();
			assert.equal(kind, 'ipc');
			assert.equal(client.transport, 'ipc');

			const payload = {
				type: 'CODING' as const,
				app: 'Visual Studio Code',
				language: 'ts',
				details: 'Editing transport.ts',
				state: 'Workspace: veiled-presence',
			};
			await client.setActivity(payload);
			// Identical update should be deduplicated
			await client.setActivity(payload);
			await new Promise((r) => setTimeout(r, 80));

			await client.destroy();
			await new Promise((r) => setTimeout(r, 80));

			const ops = received.map((f) => f.op);
			assert.deepEqual(ops, ['HELLO', 'SET_ACTIVITY', 'CLEAR_ACTIVITY']);
			assert.equal(received[1]?.payload?.details, 'Editing transport.ts');
		} finally {
			server.close();
		}
	});

	it('falls back to scoped Activity Token HTTP API when Desktop IPC is unavailable and handles 401', async () => {
		const requests: { method: string; url: string; auth?: string | undefined; body?: string | undefined }[] = [];
		let forceUnauthorized = false;

		const server = http.createServer((req, res) => {
			let body = '';
			req.on('data', (c) => {
				body += String(c);
			});
			req.on('end', () => {
				requests.push({
					method: req.method ?? '',
					url: req.url ?? '',
					auth: req.headers.authorization,
					body: body || undefined,
				});
				res.statusCode = forceUnauthorized ? 401 : 200;
				res.end(JSON.stringify({ ok: !forceUnauthorized }));
			});
		});

		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		const address = server.address() as net.AddressInfo;

		const client = new VeiledPresenceClient({
			mode: 'auto',
			ipcPathOverride: tempIpcPath('missing'),
			ipcConnectTimeoutMs: 250,
			apiBaseUrl: `http://127.0.0.1:${address.port}`,
			minHttpIntervalMs: 10,
			getToken: async () => 'vp_test_token_123',
		});

		let unauthorizedCount = 0;
		client.on('unauthorized', () => {
			unauthorizedCount += 1;
		});

		try {
			const kind = await client.connect();
			assert.equal(kind, 'http');

			await client.setActivity({
				type: 'CODING',
				app: 'Cursor',
				language: 'rust',
				details: 'Editing main.rs',
			});
			assert.equal(requests.length, 1);
			assert.equal(requests[0]?.method, 'POST');
			assert.equal(requests[0]?.url, '/api/v1/presence/coding');
			assert.equal(requests[0]?.auth, 'Bearer vp_test_token_123');

			await client.clearActivity();
			assert.equal(requests.length, 2);
			assert.equal(requests[1]?.method, 'DELETE');

			forceUnauthorized = true;
			await new Promise((r) => setTimeout(r, 20));
			await client.setActivity({
				type: 'CODING',
				app: 'Cursor',
				language: 'ts',
				details: 'Editing index.ts',
			});
			assert.equal(unauthorizedCount, 1);
			assert.equal(client.connected, false);
		} finally {
			await client.destroy();
			server.close();
		}
	});
});
