import * as fs from 'node:fs';
import * as path from 'node:path';

import { BUNDLED_PHP_VERSION, expandConfigPath } from '../php/interpreter';

export type PlatformKey = 'win32-x64' | 'darwin-x64' | 'darwin-arm64' | 'linux-x64' | 'linux-arm64';

export interface LspLaunch {
	command: string;
	args: string[];
	source: 'setting' | 'static' | 'system';
	/** Сообщение пользователю, если используется нештатный вариант. */
	warning?: string;
}

export function platformKey(
	platform: NodeJS.Platform = process.platform,
	arch: string = process.arch,
): PlatformKey | undefined {
	if (platform === 'win32' && arch === 'x64') {
		return 'win32-x64';
	}
	if (platform === 'darwin' && (arch === 'x64' || arch === 'arm64')) {
		return `darwin-${arch}`;
	}
	if (platform === 'linux' && (arch === 'x64' || arch === 'arm64')) {
		return `linux-${arch}`;
	}
	return undefined;
}

/** Имя статического бинарника в `server/bin/`. */
export function staticBinaryName(key: PlatformKey): string {
	return key.startsWith('win32') ? `php-${key}.exe` : `php-${key}`;
}

export interface LaunchOptions {
	extensionPath: string;
	/** `bitrix.lsp.phpBinary` из настроек. */
	configuredBinary?: string;
	/** `bitrix.php.paths` — путь к PHP нужной версии, указанный пользователем. */
	phpPaths?: Record<string, string>;
	platform?: NodeJS.Platform;
	arch?: string;
	exists?: (p: string) => boolean;
}

/**
 * Ключ `-n`: встроенный бинарник не читает php.ini.
 *
 * Свои модули у static-сборки вкомпилированы, а чужой php.ini (Laragon,
 * OpenServer, `PHPRC`) тянет `extension=`-DLL от другой сборки PHP: в лучшем
 * случае это предупреждения «Module "mbstring" is already loaded», в худшем —
 * падение процесса на старте (Windows, код 0xC0000005).
 */
const NO_INI = '-n';

/**
 * Выбор PHP-рантайма для LSP:
 * 1) явный путь `bitrix.lsp.phpBinary` (для отладки с системным PHP);
 * 2) встроенный static-php-cli бинарник под платформу (PHP 8.4);
 * 3) путь из `bitrix.php.paths` для встроенной версии;
 * 4) `php` из PATH как аварийный вариант.
 *
 * Скрипт — phar из `server/bin/bitrix-lsp.phar`, иначе исходники `server/src/main.php`.
 * Варианты возвращаются по порядку: если первый не стартует, клиент пробует
 * следующий — так падение встроенного бинарника не оставляет без LSP вовсе.
 */
export function resolveLspLaunches(options: LaunchOptions): LspLaunch[] {
	const exists = options.exists ?? ((p: string) => fs.existsSync(p));
	const serverDir = path.join(options.extensionPath, 'server');
	const phar = path.join(serverDir, 'bin', 'bitrix-lsp.phar');
	const entry = exists(phar) ? phar : path.join(serverDir, 'src', 'main.php');

	const launches: LspLaunch[] = [];
	if (options.configuredBinary) {
		launches.push({ command: options.configuredBinary, args: [entry], source: 'setting' });
	}
	const key = platformKey(options.platform, options.arch);
	if (key) {
		const binary = path.join(serverDir, 'bin', staticBinaryName(key));
		if (exists(binary)) {
			launches.push({ command: binary, args: [NO_INI, entry], source: 'static' });
		}
	}
	const configured = expandConfigPath(options.phpPaths?.[BUNDLED_PHP_VERSION] ?? '');
	if (configured !== '' && exists(configured)) {
		launches.push({ command: configured, args: [entry], source: 'setting' });
	}
	launches.push({
		command: 'php',
		args: [entry],
		source: 'system',
		warning:
			'Встроенный PHP-бинарник не найден (server/bin/php-<platform>-<arch>), используется php из PATH. ' +
			'Укажите путь в bitrix.php.paths или соберите бинарники: npm run build:php.',
	});
	return launches;
}

/** Первый (основной) вариант запуска LSP. */
export function resolveLspLaunch(options: LaunchOptions): LspLaunch {
	return resolveLspLaunches(options)[0];
}
