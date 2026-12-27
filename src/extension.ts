import throttle from 'lodash-es/throttle';
import type { ExtensionContext, StatusBarItem } from 'vscode';
import { commands, StatusBarAlignment, window, workspace, debug } from 'vscode';
import { activity } from './activity';
import { CONFIG_KEYS, SECRET_TOKEN_KEY } from './constants';
import { log, LogLevel } from './logger';
import { VeiledPresenceClient, type ActiveTransportKind, type VeiledCodingActivity } from './transport';
import { getConfig, getGit } from './util';

const statusBarIcon: StatusBarItem = window.createStatusBarItem(StatusBarAlignment.Left);
statusBarIcon.text = '$(pulse) Connecting to Veiled...';

let client: VeiledPresenceClient | null = null;
let extensionContext: ExtensionContext | null = null;
let state: VeiledCodingActivity | undefined;
let idle: NodeJS.Timeout | undefined;
let listeners: { dispose(): unknown }[] = [];

export function cleanUp() {
	for (const listener of listeners) listener.dispose();
	listeners = [];
}

async function sendActivity() {
	if (!client?.connected) return;
	state = await activity(state);
	await client.setActivity(state);
}

async function connectClient() {
	const config = getConfig();
	log(LogLevel.Info, `Creating VeiledPresenceClient (mode=${config[CONFIG_KEYS.Transport]})`);

	if (client) {
		await client.destroy();
		client = null;
	}

	const nextClient = new VeiledPresenceClient({
		mode: config[CONFIG_KEYS.Transport],
		apiBaseUrl: config[CONFIG_KEYS.ApiBaseUrl],
		getToken: async () => extensionContext?.secrets.get(SECRET_TOKEN_KEY),
		onLog: (level, message) => {
			const mapped =
				level === 'error'
					? LogLevel.Error
					: level === 'warn'
						? LogLevel.Warn
						: level === 'debug'
							? LogLevel.Debug
							: LogLevel.Info;
			log(mapped, message);
		},
	});
	client = nextClient;

	nextClient.on('ready', (transport: ActiveTransportKind) => {
		log(LogLevel.Info, `Connected to Veiled via ${transport}`);
		cleanUp();

		statusBarIcon.text = transport === 'ipc' ? '$(globe) Veiled: Desktop' : '$(cloud) Veiled: Web';
		statusBarIcon.tooltip =
			transport === 'ipc'
				? 'Veiled Presence connected via Veiled Desktop IPC (click to disconnect)'
				: 'Veiled Presence connected via scoped Activity Token (click to disconnect)';
		statusBarIcon.command = 'veiled.disconnect';

		void sendActivity();
		const onChangeActiveTextEditor = window.onDidChangeActiveTextEditor(() => {
			void sendActivity();
		});
		const onChangeTextDocument = workspace.onDidChangeTextDocument(
			throttle(() => {
				void sendActivity();
			}, 2_000),
		);
		const onStartDebugSession = debug.onDidStartDebugSession(() => {
			void sendActivity();
		});
		const onTerminateDebugSession = debug.onDidTerminateDebugSession(() => {
			void sendActivity();
		});

		listeners.push(onChangeActiveTextEditor, onChangeTextDocument, onStartDebugSession, onTerminateDebugSession);
	});

	nextClient.on('disconnected', () => {
		cleanUp();
		statusBarIcon.text = '$(pulse) Reconnect to Veiled';
		statusBarIcon.tooltip = 'Veiled Desktop disconnected. Click to reconnect.';
		statusBarIcon.command = 'veiled.reconnect';
	});

	nextClient.on('unauthorized', () => {
		cleanUp();
		statusBarIcon.text = '$(key) Veiled: Invalid Token';
		statusBarIcon.tooltip = 'Your Veiled Activity Token was rejected. Click to update it.';
		statusBarIcon.command = 'veiled.setToken';
		if (!getConfig()[CONFIG_KEYS.SuppressNotifications]) {
			void window.showWarningMessage(
				'Veiled Presence: Your Activity Token was rejected or expired. Run "Veiled Presence: Set Activity Token" to update it.',
			);
		}
	});

	try {
		await nextClient.connect();
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		log(LogLevel.Error, `Could not connect Veiled Presence: ${message}`);
		cleanUp();
		await nextClient.destroy();
		if (client === nextClient) client = null;

		if (!getConfig()[CONFIG_KEYS.SuppressNotifications]) {
			void window.showWarningMessage(`Veiled Presence: ${message}`);
		}

		statusBarIcon.text = '$(pulse) Reconnect to Veiled';
		statusBarIcon.tooltip = `${message} Click to retry.`;
		statusBarIcon.command = 'veiled.reconnect';
	}
}

export async function activate(context: ExtensionContext) {
	extensionContext = context;
	log(LogLevel.Info, 'Veiled Presence activated');

	const config = getConfig();
	let isWorkspaceExcluded = false;
	for (const pattern of config[CONFIG_KEYS.WorkspaceExcludePatterns]) {
		try {
			const regex = new RegExp(pattern);
			const folders = workspace.workspaceFolders;
			if (!folders) break;
			if (folders.some((folder) => regex.test(folder.uri.fsPath))) {
				isWorkspaceExcluded = true;
				break;
			}
		} catch (error) {
			log(LogLevel.Warn, `Ignoring invalid workspaceExcludePatterns regex "${pattern}": ${String(error)}`);
		}
	}

	const enable = async (update = true) => {
		if (update) {
			try {
				await getConfig().update('enabled', true);
			} catch {}
		}

		cleanUp();
		statusBarIcon.text = '$(pulse) Connecting to Veiled...';
		statusBarIcon.show();
		await connectClient();
	};

	const disable = async (update = true) => {
		if (update) {
			try {
				await getConfig().update('enabled', false);
			} catch {}
		}

		cleanUp();
		if (client) {
			await client.destroy();
			client = null;
		}
		state = undefined;
		statusBarIcon.hide();
	};

	const enabler = commands.registerCommand('veiled.enable', async () => {
		await disable(false);
		await enable(true);
		await window.showInformationMessage('Enabled Veiled Presence for this workspace.');
	});

	const disabler = commands.registerCommand('veiled.disable', async () => {
		await disable(true);
		await window.showInformationMessage('Disabled Veiled Presence for this workspace.');
	});

	const reconnecter = commands.registerCommand('veiled.reconnect', async () => {
		await disable(false);
		await enable(false);
	});

	const disconnect = commands.registerCommand('veiled.disconnect', async () => {
		await disable(false);
		statusBarIcon.text = '$(pulse) Reconnect to Veiled';
		statusBarIcon.command = 'veiled.reconnect';
		statusBarIcon.show();
	});

	const setToken = commands.registerCommand('veiled.setToken', async () => {
		const token = await window.showInputBox({
			prompt: 'Paste your scoped Veiled Activity Token (stored securely in VS Code SecretStorage)',
			password: true,
			ignoreFocusOut: true,
			placeHolder: 'vp_...',
		});
		if (!token?.trim()) return;
		await context.secrets.store(SECRET_TOKEN_KEY, token.trim());
		await window.showInformationMessage('Saved Veiled Activity Token. Reconnecting…');
		await disable(false);
		await enable(false);
	});

	const clearToken = commands.registerCommand('veiled.clearToken', async () => {
		await context.secrets.delete(SECRET_TOKEN_KEY);
		await window.showInformationMessage('Cleared Veiled Activity Token.');
		if (client?.transport === 'http') {
			await disable(false);
			statusBarIcon.text = '$(pulse) Reconnect to Veiled';
			statusBarIcon.command = 'veiled.reconnect';
			statusBarIcon.show();
		}
	});

	const configWatcher = workspace.onDidChangeConfiguration((event) => {
		if (!event.affectsConfiguration('veiled')) return;
		if (event.affectsConfiguration('veiled.transport') || event.affectsConfiguration('veiled.apiBaseUrl')) {
			if (getConfig()[CONFIG_KEYS.Enabled]) {
				void disable(false).then(() => enable(false));
			}
			return;
		}
		void sendActivity();
	});

	const windowWatcher = window.onDidChangeWindowState(async (windowState) => {
		const idleTimeout = getConfig()[CONFIG_KEYS.IdleTimeout];
		if (idleTimeout !== 0) {
			if (windowState.focused) {
				if (idle) {
					clearTimeout(idle);
					idle = undefined;
				}
				await sendActivity();
			} else {
				idle = setTimeout(async () => {
					state = undefined;
					await client?.clearActivity();
				}, idleTimeout * 1_000);
			}
		}
	});

	context.subscriptions.push(
		statusBarIcon,
		enabler,
		disabler,
		reconnecter,
		disconnect,
		setToken,
		clearToken,
		configWatcher,
		windowWatcher,
	);

	if (!isWorkspaceExcluded && config[CONFIG_KEYS.Enabled]) {
		statusBarIcon.show();
		await connectClient();
	}

	await getGit();
}

export async function deactivate() {
	cleanUp();
	if (idle) {
		clearTimeout(idle);
		idle = undefined;
	}
	if (client) {
		await client.destroy();
		client = null;
	}
}
