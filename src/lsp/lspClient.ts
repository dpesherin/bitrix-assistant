import * as vscode from 'vscode';
import {
	CloseAction,
	ErrorAction,
	ErrorHandler,
	LanguageClient,
	LanguageClientOptions,
	ServerOptions,
	State,
	TransportKind,
} from 'vscode-languageclient/node';
import { log, errorMessage } from '../log';
import { BitrixIndexer, resolveLayout } from '../indexer/indexer';
import { readSettings } from '../settings';
import { normalizeShowReferencesLenses } from './codeLensCommands';
import type { ProjectPhpStore } from '../php/projectPhp';
import type { DiagnosticsScope } from './diagnosticsScope';
import { resolveLspLaunches } from './platform';

/**
 * Канал LSP с фильтром ожидаемого шума: LanguageClient всегда пишет
 * `[Error] Server process exited with code 0.` при штатном перезапуске.
 */
const EXPECTED_EXIT = /^\[Error\s+-[^\]]*\]\s+Server process exited with code 0\.$/;

/**
 * `Pending response rejected since connection got disposed` — штатный текст
 * vscode-jsonrpc, когда LSP остановился или перезапустился во время запроса.
 * Пользователю его показывать нельзя: это не ошибка его действий.
 */
function isConnectionDisposed(error: unknown): boolean {
	const text = errorMessage(error).toLowerCase();
	return text.includes('connection got disposed') || text.includes('connection was disposed');
}

function quietOutput(inner: vscode.OutputChannel): vscode.OutputChannel {
	const keep = (value: string): boolean => !EXPECTED_EXIT.test(value.trim());
	return new Proxy(inner, {
		get(target, property) {
			if (property === 'append') {
				return (value: string): void => {
					if (keep(value)) {
						target.append(value);
					}
				};
			}
			if (property === 'appendLine') {
				return (value: string): void => {
					if (keep(value)) {
						target.appendLine(value);
					}
				};
			}
			const value = Reflect.get(target, property, target) as unknown;
			return typeof value === 'function' ? value.bind(target) : value;
		},
	}) as vscode.OutputChannel;
}

/** Сколько пройдено в проходе проверки проекта. */
export interface DiagnoseProgress {
	/** Позиций списка файлов пройдено. */
	cursor: number;
	/** Всего позиций в проходе. */
	total: number;
	/** Файлов, для которых уже опубликована диагностика. */
	files: number;
	/** Найдено проблем. */
	diagnostics: number;
}

export interface DiagnoseResult {
	files: number;
	diagnostics: number;
	truncated: boolean;
	/** Проход остановил пользователь (диагностика уже проверенных файлов осталась). */
	cancelled?: boolean;
}

export interface DiagnoseOptions {
	onProgress?: (progress: DiagnoseProgress) => void;
	token?: vscode.CancellationToken;
}

/** Ответ сервера на одну порцию прохода проверки. */
interface DiagnoseChunk extends DiagnoseResult {
	/** Идентификатор прохода: клиент возвращает его в следующем запросе. */
	scanId: string;
	cursor: number;
	total: number;
	done: boolean;
}

/**
 * Клиент LSP-сервера на PHP. Сервер выбирается по платформе и запускается
 * как дочерний процесс (stdio), база индекса передаётся через окружение.
 */
export class BitrixLanguageClient implements vscode.Disposable {
	private client?: LanguageClient;
	private output?: vscode.OutputChannel;
	private disposed = false;
	private restartTimer?: NodeJS.Timeout;
	private restartAttempts = 0;
	private stopping = false;
	private siteRoot?: string;
	private scopeTimer?: NodeJS.Timeout;
	/** Очередь жизненного цикла: start/stop/restart не выполняются параллельно. */
	private lifecycle: Promise<void> = Promise.resolve();

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly indexer: BitrixIndexer,
		private readonly projects: ProjectPhpStore,
	) {}

	get isRunning(): boolean {
		return Boolean(this.client);
	}

	async start(): Promise<void> {
		return this.enqueueLifecycle(() => this.doStart());
	}

	private enqueueLifecycle(task: () => Promise<void>): Promise<void> {
		const next = this.lifecycle.then(task, task);
		this.lifecycle = next.catch(() => undefined);
		return next;
	}

	private async doStart(): Promise<void> {
		if (this.restartTimer) {
			clearTimeout(this.restartTimer);
			this.restartTimer = undefined;
		}
		this.stopping = false;
		if (this.client) {
			return;
		}
		const layout = resolveLayout();
		if (!layout) {
			log().info('LSP не запущен: каталог bitrix не найден в workspace');
			return;
		}
		// Версия PHP и пути берутся из состояния проекта (workspaceState),
		// настройки — только fallback.
		const scope = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(layout.siteRoot))?.uri;
		const settings = readSettings(scope);
		const phpVersion = this.projects.version(scope);
		const phpPaths = this.projects.paths(scope);
		if (!settings.lspEnabled) {
			log().info('LSP выключен настройкой bitrix.lsp.enabled');
			return;
		}
		this.siteRoot = layout.siteRoot;
		if (!this.output) {
			this.output = vscode.window.createOutputChannel('Bitrix LSP');
		}
		// Варианты по порядку: если встроенный бинарник падает на старте (на
		// Windows — access violation от чужого php.ini), пробуем следующий, а не
		// остаёмся без подсказок до перезагрузки окна.
		const launches = resolveLspLaunches({
			extensionPath: this.context.extensionPath,
			configuredBinary: settings.lspPhpBinary || undefined,
			phpPaths,
		});
		const env = {
			...process.env,
			BITRIX_DB: this.indexer.dbFile,
			BITRIX_ROOT: layout.siteRoot,
			BITRIX_BITRIX_PATH: layout.bitrixDir,
			BITRIX_JS_LIB_CHECK: settings.jsLibraryCheck ? '1' : '0',
			BITRIX_PHP_SEMANTIC: settings.phpSemantic ? '1' : '0',
			BITRIX_PHP_VERSION: phpVersion,
			BITRIX_LSP_LOG: '1',
		};
		// Автоперезапуск LanguageClient отключён: единственный supervisor — этот класс.
		// Иначе встроенный restart и наш scheduleRestart стартуют два сервера сразу.
		const errorHandler: ErrorHandler = {
			error: () => ({ action: ErrorAction.Shutdown, handled: true }),
			closed: () => ({ action: CloseAction.DoNotRestart, handled: true }),
		};
		const clientOptions: LanguageClientOptions = {
			// VS Code может запросить подсказки на trigger-символе раньше, чем
			// отправит textDocument/didChange: сервер тогда видит старый текст
			// (`$a = s` вместо `$a = str_`) и отдаёт чужие элементы. Небольшая
			// задержка гарантирует, что изменение уже ушло в LSP.
			middleware: {
				provideCompletionItem: async (document, position, context, token, next) => {
					await new Promise((resolve) => setTimeout(resolve, 25));
					return next(document, position, context, token);
				},
				// Аргументы CodeLens приходят из JSON: без преобразования в типы
				// VS Code `editor.action.showReferences` падает на проверке аргументов.
				provideCodeLenses: async (document, token, next) => {
					const lenses = await next(document, token);
					return Array.isArray(lenses) ? normalizeShowReferencesLenses(lenses) : lenses;
				},
			},
			documentSelector: [
				{ scheme: 'file', language: 'php' },
				{ scheme: 'untitled', language: 'php' },
				{ scheme: 'file', language: 'javascript' },
				{ scheme: 'untitled', language: 'javascript' },
				{ scheme: 'file', language: 'javascriptreact' },
				{ scheme: 'untitled', language: 'javascriptreact' },
			],
			synchronize: { configurationSection: 'bitrix' },
			errorHandler,
			initializationOptions: {
				bitrixRoot: layout.siteRoot,
				bitrixPath: layout.bitrixDir,
				dbPath: this.indexer.dbFile,
				jsLibraryCheck: settings.jsLibraryCheck,
				phpSemantic: settings.phpSemantic,
				phpVersion,
			},
			outputChannel: quietOutput(this.output),
			// Hover-разметка приходит от нашего же LSP; разрешаем HTML только
			// для цветных <span style="color:#..."> и включаем trusted-режим.
			markdown: { isTrusted: true, supportHtml: true },
		};
		for (const launch of launches) {
			// Предупреждение варианта — только когда до него действительно дошло:
			// иначе про «php из PATH» писали бы и при работающем встроенном.
			if (launch.warning) {
				log().warn(launch.warning);
			}
			log().info(`LSP: ${launch.command} ${launch.args.join(' ')} (${launch.source})`);
			const serverOptions: ServerOptions = {
				command: launch.command,
				args: launch.args,
				transport: TransportKind.stdio,
				options: { cwd: layout.siteRoot, env },
			};
			const client = new LanguageClient('bitrixLsp', 'Bitrix LSP', serverOptions, clientOptions);
			try {
				await client.start();
				this.client = client;
				this.restartAttempts = 0;
				client.onDidChangeState((event) => {
					if (event.newState === State.Stopped && this.client === client) {
						this.client = undefined;
						this.scheduleRestart('процесс LSP остановился');
					}
				});
				log().info('LSP-сервер запущен');
				return;
			} catch (err) {
				log().warn(
					`LSP не запустился (${launch.source}: ${launch.command}): ${errorMessage(err)}`,
				);
				await client.stop().catch(() => undefined);
			}
		}
		this.scheduleRestart('ошибка запуска LSP');
	}

	/** Попросить сервер перевалидировать открытые документы (после обновления индекса). */
	/**
	 * Диагностика по всему проекту: сервер обходит файлы выбранного режима
	 * и публикует результаты, поэтому они появляются в Problems.
	 *
	 * `index` — файлы из индекса (лимит), `local` — PHP и JS-файлы папки
	 * `local` на диске, включая не проиндексированные. `localFolders` сужает
	 * проверку папками первого уровня внутри `local`; пустой список — весь local.
	 *
	 * Проход идёт порциями: сервер считает ~60 мс и отвечает, поэтому подсказки
	 * и hover ждут одну порцию, а не всю проверку. `onProgress` сообщает, сколько
	 * пройдено, `token` останавливает проход (уже опубликованная диагностика
	 * остаётся в Problems).
	 *
	 * LSP может перезапуститься в это время (смена версии PHP, правка настроек):
	 * тогда проход повторяется один раз на новом соединении.
	 */
	async diagnoseAll(
		limit: number,
		scope: DiagnosticsScope = 'index',
		localFolders: readonly string[] = [],
		options: DiagnoseOptions = {},
	): Promise<DiagnoseResult> {
		for (let attempt = 0; ; attempt++) {
			try {
				return await this.scanInSlices(limit, scope, localFolders, options);
			} catch (err) {
				if (!isConnectionDisposed(err)) {
					throw err;
				}
				if (attempt > 0) {
					throw new Error('LSP-сервер перезапустился во время проверки — повторите команду.');
				}
				log().info('Проверка проекта: LSP перезапустился, повторяем запрос');
			}
		}
	}

	/** Порции одного прохода проверки проекта. */
	private async scanInSlices(
		limit: number,
		scope: DiagnosticsScope,
		localFolders: readonly string[],
		options: DiagnoseOptions,
	): Promise<DiagnoseResult> {
		let scanId = '';
		let last: DiagnoseChunk | undefined;
		for (;;) {
			if (options.token?.isCancellationRequested) {
				this.cancelScan(scanId);
				const partial = last ?? { files: 0, diagnostics: 0, truncated: false };
				return {
					files: partial.files,
					diagnostics: partial.diagnostics,
					truncated: partial.truncated,
					cancelled: true,
				};
			}
			const client = await this.runningClient();
			const chunk = await client.sendRequest<DiagnoseChunk>('workspace/diagnoseAll', {
				limit,
				scope,
				localFolders: [...localFolders],
				scanId,
			});
			scanId = chunk.scanId;
			last = chunk;
			options.onProgress?.({
				cursor: chunk.cursor,
				total: chunk.total,
				files: chunk.files,
				diagnostics: chunk.diagnostics,
			});
			// `done !== false`: сервер, который ещё не умеет порции, отвечает за
			// весь проход сразу и поля `done` не присылает — повторять запрос
			// нельзя, иначе проверка пойдёт по кругу.
			if (chunk.done !== false) {
				return {
					files: chunk.files,
					diagnostics: chunk.diagnostics,
					truncated: chunk.truncated,
				};
			}
		}
	}

	/** Остановить проход: сервер забудет список файлов, порций больше не будет. */
	private cancelScan(scanId: string): void {
		const client = this.client;
		if (!client || client.state !== State.Running || scanId === '') {
			return;
		}
		void client
			.sendNotification('workspace/cancelDiagnoseAll', {})
			.catch((err) => log().debug(`cancelDiagnoseAll: ${errorMessage(err)}`));
	}

	/** Клиент в состоянии Running: команда может прийти в момент запуска LSP. */
	private async runningClient(): Promise<LanguageClient> {
		// Ждём до 10 секунд: проверку запускают и сразу после старта окна.
		for (let attempt = 0; attempt < 20; attempt++) {
			const client = this.client;
			if (client && client.state === State.Running) {
				return client;
			}
			await new Promise((resolve) => setTimeout(resolve, 500));
		}
		throw new Error('LSP-сервер не запущен');
	}

	refreshDiagnostics(): void {
		const client = this.client;
		if (!client || client.state !== State.Running) {
			return;
		}
		void client
			.sendNotification('workspace/didChangeConfiguration', { settings: {} })
			.catch((err) => log().debug(`refreshDiagnostics: ${errorMessage(err)}`));
	}

	stop(): Promise<void> {
		return this.enqueueLifecycle(() => this.doStop());
	}

	private async doStop(): Promise<void> {
		this.stopping = true;
		if (this.restartTimer) {
			clearTimeout(this.restartTimer);
			this.restartTimer = undefined;
		}
		const client = this.client;
		this.client = undefined;
		if (!client) {
			return;
		}
		// Сервер уже мог завершиться сам: stop() в этом состоянии пишет в мёртвый
		// поток и даёт «Stopping server failed». Достаточно освободить клиент.
		if (client.state === State.Stopped) {
			client.dispose();
			return;
		}
		await client.stop().catch((err) => log().warn(`LSP stop: ${errorMessage(err)}`));
	}

	async restart(): Promise<void> {
		return this.enqueueLifecycle(async () => {
			await this.doStop();
			await this.doStart();
		});
	}

	/** Мульти-рут: при смене активной папки перезапускает сервер с её корнем и базой. */
	syncScope(): void {
		if (this.disposed) {
			return;
		}
		if (this.scopeTimer) {
			clearTimeout(this.scopeTimer);
		}
		this.scopeTimer = setTimeout(() => {
			this.scopeTimer = undefined;
			const next = resolveLayout()?.siteRoot;
			if (next === this.siteRoot) {
				return;
			}
			this.siteRoot = next;
			if (!next) {
				log().info('LSP: в активной папке нет bitrix — сервер остановлен');
				void this.stop();
				return;
			}
			log().info(`LSP: активная папка изменилась (${next}) — перезапуск`);
			void this.restart().catch((err) => log().warn(`LSP scope restart: ${errorMessage(err)}`));
		}, 300);
	}

	private scheduleRestart(reason: string): void {
		if (this.disposed || this.stopping || this.restartTimer || !readSettings().lspEnabled) {
			return;
		}
		this.restartAttempts++;
		const delay = Math.min(30_000, 1000 * 2 ** Math.min(5, this.restartAttempts - 1));
		log().warn(`${reason}; перезапуск LSP через ${delay} мс (попытка ${this.restartAttempts})`);
		this.restartTimer = setTimeout(() => {
			this.restartTimer = undefined;
			void this.start().catch((err) => log().warn(`LSP restart: ${errorMessage(err)}`));
		}, delay);
	}

	dispose(): void {
		if (this.scopeTimer) {
			clearTimeout(this.scopeTimer);
			this.scopeTimer = undefined;
		}
		if (this.restartTimer) {
			clearTimeout(this.restartTimer);
			this.restartTimer = undefined;
		}
		if (this.disposed) {
			return;
		}
		this.disposed = true;
		void this.stop();
		this.output?.dispose();
	}
}
