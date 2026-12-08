#!/usr/bin/env node
/**
 * E2E-проверка LSP-сервера: поднимает PHP-процесс, шлёт JSON-RPC
 * (initialize → didOpen → completion/hover/definition/codeAction) и проверяет
 * ответы на реальной временной SQLite-базе.
 *
 * Запуск: npm run compile && node scripts/e2e-lsp.mjs
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const compiledDb = path.join(repoRoot, 'out/src/indexer/db.js');

let Database;
try {
	({ Database } = require(compiledDb));
} catch {
	console.error('Сначала соберите TS: npm run compile');
	process.exit(1);
}

const failures = [];
const check = (condition, message) => {
	if (condition) {
		console.log(`  ✓ ${message}`);
	} else {
		failures.push(message);
		console.log(`  ✗ ${message}`);
	}
};

const root = mkdtempSync(path.join(tmpdir(), 'bitrix-e2e-'));
const site = path.join(root, 'site');
const bitrix = path.join(site, 'bitrix');
mkdirSync(path.join(bitrix, 'js/main/popup'), { recursive: true });
writeFileSync(path.join(bitrix, 'js/main/popup/popup.js'), 'BX.Main.Popup = function() {};\n');
const moduleDir = path.join(site, 'local/js/app');
mkdirSync(moduleDir, { recursive: true });
writeFileSync(path.join(moduleDir, 'dep.js'), 'export class Helper {\n\trun() {}\n}\n');
writeFileSync(path.join(moduleDir, 'barrel.js'), "export { Helper as Reexported } from './dep.js';\n");
writeFileSync(
	path.join(site, 'tsconfig.json'),
	JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@app/*': ['local/js/app/*'] } } }, null, 2),
);
const typesDir = path.join(site, 'node_modules/@types/foo');
mkdirSync(typesDir, { recursive: true });
writeFileSync(path.join(typesDir, 'index.d.ts'), 'export declare class Foo {\n\tbar(): void;\n}\n');

const dbPath = path.join(root, 'bitrix-index.db');
const db = await Database.open(dbPath);
db.exec('BEGIN;');
db.run(
	'INSERT INTO js_extensions (name, vendor, path, config_path, js_files_json, rel_json, skip_core) VALUES (?,?,?,?,?,?,?)',
	'main.core',
	'main',
	path.join(bitrix, 'js/main/core'),
	path.join(bitrix, 'js/main/core/config.php'),
	JSON.stringify([path.join(bitrix, 'js/main/core/core.js')]),
	'[]',
	1,
);
db.run(
	'INSERT INTO js_extensions (name, vendor, path, config_path, js_files_json, rel_json, skip_core) VALUES (?,?,?,?,?,?,?)',
	'main.popup',
	'main',
	path.join(bitrix, 'js/main/popup'),
	path.join(bitrix, 'js/main/popup/config.php'),
	JSON.stringify([path.join(bitrix, 'js/main/popup/popup.js')]),
	JSON.stringify(['main.core']),
	0,
);
db.run(
	'INSERT INTO js_extensions (name, vendor, path, config_path, js_files_json, rel_json, skip_core) VALUES (?,?,?,?,?,?,?)',
	'vendor.example',
	'vendor',
	path.join(site, 'local/js/vendor/example'),
	path.join(bitrix, 'js/vendor/example/config.php'),
	JSON.stringify([path.join(site, 'local/js/vendor/example/script.js')]),
	JSON.stringify(['main.popup', 'ghost.lib']),
	0,
);
const insertGlobal = db.run.bind(db);
insertGlobal(
	'INSERT INTO js_globals (name, extension_name, type, source_file, line) VALUES (?,?,?,?,?)',
	'BX.Main',
	'main.core',
	'object',
	path.join(bitrix, 'js/main/core/core.js'),
	5,
);
insertGlobal(
	'INSERT INTO js_globals (name, extension_name, type, source_file, line) VALUES (?,?,?,?,?)',
	'BX.Main.Popup',
	'main.popup',
	'function',
	path.join(bitrix, 'js/main/popup/popup.js'),
	1,
);
insertGlobal(
	`INSERT INTO js_globals
		(name, extension_name, type, source_file, line, signature, return_type, params_json, doc)
	 VALUES (?,?,?,?,?,?,?,?,?)`,
	'BX.Demo.runAction',
	'demo',
	'method',
	path.join(site, 'local/js/demo/action.js'),
	3,
	'runAction(action: string, config: Object)',
	'Promise',
	JSON.stringify([
		{ name: 'action', type: 'string', optional: false },
		{ name: 'config', type: 'Object', optional: false },
		{ name: 'config.method', type: 'string', optional: true, defaultValue: 'POST' },
	]),
	'Запускает действие через ajax.',
);
const componentPath = path.join(site, 'local/components/vendor/comp');
mkdirSync(componentPath, { recursive: true });
writeFileSync(
	path.join(componentPath, 'class.php'),
	`<?php
class Comp extends CBitrixComponent
{
	/** @return array{DYNAMIC_KEY: string, ITEMS?: array} */
	public function getData(): array
	{
		return [];
	}

	private ?\\Demo\\Service $service;

	public function executeComponent()
	{
		$this->arResult['ITEMS'] = [];
		$this->arResult = ['TITLE' => ''];
		$this->arResult = $this->getData();
		$data = $this->getData();
		$this->arResult = $data;
		$this->arResult = $this->service->getData();
	}
}
`,
);
insertGlobal(
	'INSERT INTO components (name, namespace, module, path, parameters_file) VALUES (?,?,?,?,?)',
	'comp',
	'vendor',
	'local',
	componentPath,
	path.join(componentPath, '.parameters.php'),
);
const serviceFile = path.join(site, 'local/php_interface/service.php');
insertGlobal(
	'INSERT INTO classes (fqcn, name, namespace, kind, module, file, line) VALUES (?,?,?,?,?,?,?)',
	'Demo\\Service',
	'Service',
	'Demo',
	'class',
	'demo',
	serviceFile,
	1,
);
insertGlobal(
	'INSERT INTO methods (class_fqcn, name, signature, return_type, params_json, is_static, visibility, file, line, doc) VALUES (?,?,?,?,?,?,?,?,?,?)',
	'Demo\\Service',
	'getData',
	'getData(): array',
	'array',
	'[]',
	0,
	'public',
	serviceFile,
	2,
	'@return array{CHAIN_KEY: string}',
);
insertGlobal('INSERT INTO params (component, name, type, is_required) VALUES (?,?,?,?)', 'comp', 'DECLARED', 'STRING', 0);
// Класс-провайдер и сервис с нативной типизацией свойства: проверяем, что
// `$this->provider->` резолвится, даже если сам класс сервиса ещё не в индексе.
const parkxProviderFile = path.join(site, 'local/modules/master.parkx/lib/provider/parkxprovider.php');
insertGlobal(
	'INSERT INTO classes (fqcn, name, namespace, kind, module, file, line) VALUES (?,?,?,?,?,?,?)',
	'Master\\Parkx\\Provider\\ParkxProvider',
	'ParkxProvider',
	'Master\\Parkx\\Provider',
	'class',
	'master.parkx',
	parkxProviderFile,
	3,
);
insertGlobal(
	'INSERT INTO methods (class_fqcn, name, signature, return_type, params_json, is_static, visibility, file, line, doc) VALUES (?,?,?,?,?,?,?,?,?,?)',
	'Master\\Parkx\\Provider\\ParkxProvider',
	'getParkingInfo',
	'getParkingInfo(): array',
	'array',
	'[]',
	0,
	'public',
	parkxProviderFile,
	9,
	'Информация о парковке.',
);
insertGlobal(
	'INSERT INTO classes (fqcn, name, namespace, kind, module, file, line, deprecated) VALUES (?,?,?,?,?,?,?,?)',
	'Vendor\\Legacy\\Old',
	'Old',
	'Vendor\\Legacy',
	'class',
	'legacy',
	path.join(bitrix, 'modules/legacy/lib/old.php'),
	7,
	1,
);
insertGlobal('INSERT INTO deprecated (subject) VALUES (?)', 'Vendor\\Legacy\\Old');
const methodFilePath = path.join(site, 'local/php_interface/item_table.php');
insertGlobal(
	'INSERT INTO classes (fqcn, name, namespace, kind, module, file, line) VALUES (?,?,?,?,?,?,?)',
	'Vendor\\Demo\\ItemTable',
	'ItemTable',
	'Vendor\\Demo',
	'class',
	'demo',
	methodFilePath,
	4,
);
insertGlobal(
	'INSERT INTO methods (class_fqcn, name, signature, return_type, params_json, is_static, visibility, file, line, doc) VALUES (?,?,?,?,?,?,?,?,?,?)',
	'Vendor\\Demo\\ItemTable',
	'getMap',
	'getMap(): array',
	'array',
	'[]',
	0,
	'public',
	methodFilePath,
	7,
	'Возвращает карту полей таблицы.',
);
insertGlobal(
	'INSERT INTO classes (fqcn, name, namespace, kind, module, file, line) VALUES (?,?,?,?,?,?,?)',
	'Vendor\\Demo\\Item',
	'Item',
	'Vendor\\Demo',
	'class',
	'demo',
	methodFilePath,
	20,
);
insertGlobal(
	'INSERT INTO methods (class_fqcn, name, signature, return_type, params_json, is_static, visibility, file, line, doc) VALUES (?,?,?,?,?,?,?,?,?,?)',
	'Vendor\\Demo\\Item',
	'getData',
	'getData(): array',
	'array',
	'[]',
	0,
	'public',
	methodFilePath,
	22,
	'Данные записи.',
);
insertGlobal(
	'INSERT INTO methods (class_fqcn, name, signature, return_type, params_json, is_static, visibility, file, line, doc) VALUES (?,?,?,?,?,?,?,?,?,?)',
	'Vendor\\Demo\\ItemTable',
	'create',
	'create(): ?Item',
	'?Item',
	'[]',
	1,
	'public',
	methodFilePath,
	25,
	'Создаёт запись.',
);
insertGlobal(
	'INSERT INTO methods (class_fqcn, name, signature, return_type, params_json, is_static, visibility, file, line, doc) VALUES (?,?,?,?,?,?,?,?,?,?)',
	'Vendor\\Demo\\ItemTable',
	'find',
	'find(int $id, array $params = []): ?array',
	'?array',
	JSON.stringify([
		{ name: 'id', type: 'int', variadic: false, byRef: false },
		{ name: 'params', type: 'array', default: '[]', variadic: false, byRef: false },
	]),
	1,
	'public',
	methodFilePath,
	9,
	'Ищет запись по ID.',
);

const statusFile = path.join(site, 'local/php_interface/status.php');
insertGlobal(
	'INSERT INTO classes (fqcn, name, namespace, kind, module, file, line) VALUES (?,?,?,?,?,?,?)',
	'Vendor\\Demo\\Status',
	'Status',
	'Vendor\\Demo',
	'enum',
	'demo',
	statusFile,
	3,
);
insertGlobal(
	'INSERT INTO constants (class_fqcn, name, type, value, file, line) VALUES (?,?,?,?,?,?)',
	'Vendor\\Demo\\Status',
	'Active',
	'case',
	"'active'",
	statusFile,
	5,
);
insertGlobal(
	'INSERT INTO constants (class_fqcn, name, type, value, file, line) VALUES (?,?,?,?,?,?)',
	'Vendor\\Demo\\Status',
	'Blocked',
	'case',
	"'blocked'",
	statusFile,
	6,
);

const articlePath = path.join(site, 'local/php_interface/article.php');
insertGlobal(
	'INSERT INTO classes (fqcn, name, namespace, kind, module, file, line) VALUES (?,?,?,?,?,?,?)',
	'Vendor\\Demo\\MetaInterface',
	'MetaInterface',
	'Vendor\\Demo',
	'interface',
	'demo',
	path.join(site, 'local/php_interface/meta_interface.php'),
	3,
);
insertGlobal(
	'INSERT INTO methods (class_fqcn, name, signature, return_type, params_json, is_static, visibility, file, line, doc) VALUES (?,?,?,?,?,?,?,?,?,?)',
	'Vendor\\Demo\\MetaInterface',
	'describe',
	'describe(): string',
	'string',
	'[]',
	0,
	'public',
	path.join(site, 'local/php_interface/meta_interface.php'),
	5,
	'Описание.',
);
insertGlobal(
	'INSERT INTO constants (class_fqcn, name, type, value, doc, file, line) VALUES (?,?,?,?,?,?,?)',
	'Vendor\\Demo\\MetaInterface',
	'KIND',
	'string',
	"'article'",
	'Вид материала.',
	path.join(site, 'local/php_interface/meta_interface.php'),
	4,
);
insertGlobal(
	'INSERT INTO classes (fqcn, name, namespace, kind, module, file, line) VALUES (?,?,?,?,?,?,?)',
	'Vendor\\Demo\\HasMeta',
	'HasMeta',
	'Vendor\\Demo',
	'trait',
	'demo',
	path.join(site, 'local/php_interface/has_meta.php'),
	3,
);
insertGlobal(
	'INSERT INTO methods (class_fqcn, name, signature, return_type, params_json, is_static, visibility, file, line, doc) VALUES (?,?,?,?,?,?,?,?,?,?)',
	'Vendor\\Demo\\HasMeta',
	'meta',
	'meta(): array',
	'array',
	'[]',
	0,
	'public',
	path.join(site, 'local/php_interface/has_meta.php'),
	5,
	'Метаданные.',
);
insertGlobal(
	'INSERT INTO properties (class_fqcn, name, type, default_value, visibility, is_static, file, line, doc) VALUES (?,?,?,?,?,?,?,?,?)',
	'Vendor\\Demo\\HasMeta',
	'title',
	'string',
	"''",
	'public',
	0,
	path.join(site, 'local/php_interface/has_meta.php'),
	7,
	'Заголовок.',
);
insertGlobal(
	'INSERT INTO classes (fqcn, name, namespace, kind, module, file, line, implements, traits_json) VALUES (?,?,?,?,?,?,?,?,?)',
	'Vendor\\Demo\\Article',
	'Article',
	'Vendor\\Demo',
	'class',
	'demo',
	articlePath,
	3,
	JSON.stringify(['Vendor\\Demo\\MetaInterface']),
	JSON.stringify(['Vendor\\Demo\\HasMeta']),
);

insertGlobal(
	'INSERT INTO php_functions (name, namespace, fqcn, signature, return_type, params_json, doc, deprecated, file, line) VALUES (?,?,?,?,?,?,?,?,?,?)',
	'expect_worker',
	'',
	'expect_worker',
	'expect_worker(\\Vendor\\Demo\\ParentWorker $worker): void',
	'void',
	JSON.stringify([{ name: 'worker', type: '\\Vendor\\Demo\\ParentWorker', variadic: false, byRef: false }]),
	'Принимает рабочего (и его наследников).',
	0,
	path.join(site, 'local/php_interface/functions.php'),
	12,
);
const functionsPath = path.join(site, 'local/php_interface/functions.php');
insertGlobal(
	'INSERT INTO php_functions (name, namespace, fqcn, signature, return_type, params_json, doc, deprecated, file, line) VALUES (?,?,?,?,?,?,?,?,?,?)',
	'test_helper',
	'',
	'test_helper',
	'test_helper(string $value): string',
	'string',
	JSON.stringify([{ name: 'value', type: 'string', variadic: false, byRef: false }]),
	'Тестовая глобальная функция.',
	0,
	functionsPath,
	3,
);
insertGlobal(
	'INSERT INTO php_constants (name, value, doc, file, line) VALUES (?,?,?,?,?)',
	'TEST_FLAG',
	'true',
	'Тестовый флаг.',
	functionsPath,
	5,
);
const parentPath = path.join(site, 'local/php_interface/parent_worker.php');
insertGlobal(
	'INSERT INTO classes (fqcn, name, namespace, kind, module, file, line) VALUES (?,?,?,?,?,?,?)',
	'Vendor\\Demo\\ParentWorker',
	'ParentWorker',
	'Vendor\\Demo',
	'class',
	'demo',
	parentPath,
	3,
);
insertGlobal(
	'INSERT INTO methods (class_fqcn, name, signature, return_type, params_json, is_static, visibility, file, line, doc) VALUES (?,?,?,?,?,?,?,?,?,?)',
	'Vendor\\Demo\\ParentWorker',
	'work',
	'work(): void',
	'void',
	'[]',
	0,
	'public',
	parentPath,
	5,
	'Выполняет работу компонента.',
);
const childPath = path.join(site, 'local/php_interface/child_worker.php');
insertGlobal(
	'INSERT INTO classes (fqcn, name, namespace, kind, module, file, line, extends) VALUES (?,?,?,?,?,?,?,?)',
	'Vendor\\Demo\\ChildWorker',
	'ChildWorker',
	'Vendor\\Demo',
	'class',
	'demo',
	childPath,
	3,
	'ParentWorker',
);
insertGlobal(
	'INSERT INTO methods (class_fqcn, name, signature, return_type, params_json, is_static, visibility, file, line) VALUES (?,?,?,?,?,?,?,?,?)',
	'Vendor\\Demo\\ChildWorker',
	'work',
	'work(): void',
	'void',
	'[]',
	0,
	'public',
	childPath,
	5,
);

const classJs = path.join(site, 'local/js/app/class.js');
insertGlobal(
	`INSERT INTO js_globals
		(name, extension_name, type, source_file, line, signature, return_type, params_json, doc)
	 VALUES (?,?,?,?,?,?,?,?,?)`,
	'BX.Demo.create',
	null,
	'function',
	path.join(bitrix, 'js/main/core/core.js'),
	1,
	'create()',
	'Helper',
	'[]',
	null,
);
insertGlobal(
	'INSERT INTO js_types (name, keys_json, extends_json, source_file, line) VALUES (?,?,?,?,?)',
	'BaseOptions',
	JSON.stringify(['icon']),
	'[]',
	path.join(bitrix, 'js/main/core/core.js'),
	1,
);
insertGlobal(
	'INSERT INTO js_types (name, keys_json, extends_json, source_file, line) VALUES (?,?,?,?,?)',
	'ButtonOptions',
	JSON.stringify(['size', 'color']),
	JSON.stringify(['BaseOptions']),
	path.join(bitrix, 'js/main/core/core.js'),
	1,
);
insertGlobal(
	`INSERT INTO js_globals
		(name, extension_name, type, source_file, line, signature, return_type, params_json, doc)
	 VALUES (?,?,?,?,?,?,?,?,?)`,
	'BX.UI.Typed',
	null,
	'function',
	path.join(bitrix, 'js/main/core/core.js'),
	1,
	'Typed(options: ButtonOptions)',
	null,
	JSON.stringify([{ name: 'options', type: 'ButtonOptions', optional: false }]),
	null,
);
insertGlobal(
	`INSERT INTO js_globals
		(name, extension_name, type, source_file, line, signature, return_type, params_json, doc)
	 VALUES (?,?,?,?,?,?,?,?,?)`,
	'BX.UI.Button',
	null,
	'function',
	path.join(bitrix, 'js/main/core/core.js'),
	1,
	'Button(options?: object)',
	null,
	JSON.stringify([{ name: 'options', type: 'object', optional: true, keys: ['size', 'color', 'icon'] }]),
	null,
);
for (let i = 0; i < 150; i++) {
	insertGlobal(
		`INSERT INTO js_globals
			(name, extension_name, type, source_file, line, signature, return_type, params_json, doc)
		 VALUES (?,?,?,?,?,?,?,?,?)`,
		'BX.Fake' + String(i).padStart(3, '0'),
		null,
		'object',
		path.join(bitrix, 'js/main/core/core.js'),
		1,
		null,
		null,
		null,
		null,
	);
}
insertGlobal(
	`INSERT INTO js_globals
		(name, extension_name, type, source_file, line, signature, return_type, params_json, doc)
	 VALUES (?,?,?,?,?,?,?,?,?)`,
	'Helper',
	null,
	'class',
	path.join(moduleDir, 'dep.js'),
	1,
	null,
	null,
	null,
	null,
);
insertGlobal(
	`INSERT INTO js_globals
		(name, extension_name, type, source_file, line, signature, return_type, params_json, doc)
	 VALUES (?,?,?,?,?,?,?,?,?)`,
	'Helper.run',
	null,
	'method',
	path.join(moduleDir, 'dep.js'),
	2,
	'run()',
	'void',
	'[]',
	null,
);
insertGlobal(
	`INSERT INTO js_globals
		(name, extension_name, type, source_file, line, signature, return_type, params_json, doc)
	 VALUES (?,?,?,?,?,?,?,?,?)`,
	'Profile',
	null,
	'class',
	classJs,
	1,
	null,
	null,
	null,
	null,
);
insertGlobal(
	`INSERT INTO js_globals
		(name, extension_name, type, source_file, line, signature, return_type, params_json, doc)
	 VALUES (?,?,?,?,?,?,?,?,?)`,
	'Profile.execute',
	null,
	'method',
	classJs,
	3,
	'execute(name: string)',
	'Promise',
	JSON.stringify([{ name: 'name', type: 'string', optional: false }]),
	'Выполняет действие.',
);
const chainPath = path.join(site, 'local/php_interface/chain.php');
insertGlobal(
	'INSERT INTO classes (fqcn, name, namespace, kind, module, file, line) VALUES (?,?,?,?,?,?,?)',
	'Vendor\\Demo\\ChainContainer',
	'ChainContainer',
	'Vendor\\Demo',
	'class',
	'demo',
	chainPath,
	3,
);
insertGlobal(
	'INSERT INTO methods (class_fqcn, name, signature, return_type, params_json, is_static, visibility, file, line, doc) VALUES (?,?,?,?,?,?,?,?,?,?)',
	'Vendor\\Demo\\ChainContainer',
	'getInstance',
	'getInstance(): self',
	'self',
	'[]',
	1,
	'public',
	chainPath,
	5,
);
insertGlobal(
	'INSERT INTO methods (class_fqcn, name, signature, return_type, params_json, is_static, visibility, file, line, doc) VALUES (?,?,?,?,?,?,?,?,?,?)',
	'Vendor\\Demo\\ChainContainer',
	'getFactory',
	'getFactory(int $type): ChainFactory',
	'ChainFactory',
	JSON.stringify([{ name: 'type', type: 'int', variadic: false, byRef: false }]),
	0,
	'public',
	chainPath,
	9,
);
insertGlobal(
	'INSERT INTO classes (fqcn, name, namespace, kind, module, file, line) VALUES (?,?,?,?,?,?,?)',
	'Vendor\\Demo\\ChainFactory',
	'ChainFactory',
	'Vendor\\Demo',
	'class',
	'demo',
	chainPath,
	15,
);
insertGlobal(
	'INSERT INTO methods (class_fqcn, name, signature, return_type, params_json, is_static, visibility, file, line, doc) VALUES (?,?,?,?,?,?,?,?,?,?)',
	'Vendor\\Demo\\ChainFactory',
	'make',
	'make(): void',
	'void',
	'[]',
	0,
	'public',
	chainPath,
	17,
);

// Fluent-цепочка Bitrix ORM: `query()->setSelect()->where()->fetchAll()`.
// `setSelect()`/`where()` возвращают `$this` (where — через `@method` класса),
// поэтому подсказки должны идти дальше по цепочке, в том числе с переносом строк.
const ormTablePath = path.join(site, 'local/php_interface/orm_table.php');
const ormQueryPath = path.join(site, 'local/php_interface/orm_query.php');
mkdirSync(path.dirname(ormTablePath), { recursive: true });
writeFileSync(
	ormTablePath,
	['<?php', 'namespace Vendor\\Demo;', '', 'use Vendor\\Demo\\OrmQuery;', '', 'class OrmTable', '{', '    /** @return OrmQuery */', '    public static function query() {}', '}', ''].join('\n'),
);
writeFileSync(
	ormQueryPath,
	[
		'<?php',
		'namespace Vendor\\Demo;',
		'',
		'/** @method $this where(...$filter) */',
		'class OrmQuery',
		'{',
		'    /** @return $this */',
		'    public function setSelect(array $select) {}',
		'',
		'    /** @return array */',
		'    public function fetchAll() { return []; }',
		'}',
		'',
	].join('\n'),
);
insertGlobal(
	'INSERT INTO classes (fqcn, name, namespace, kind, module, file, line) VALUES (?,?,?,?,?,?,?)',
	'Vendor\\Demo\\OrmTable',
	'OrmTable',
	'Vendor\\Demo',
	'class',
	'demo',
	ormTablePath,
	6,
);
insertGlobal(
	'INSERT INTO classes (fqcn, name, namespace, kind, module, file, line) VALUES (?,?,?,?,?,?,?)',
	'Vendor\\Demo\\OrmQuery',
	'OrmQuery',
	'Vendor\\Demo',
	'class',
	'demo',
	ormQueryPath,
	5,
);
for (const [name, signature, returnType, isStatic, line] of [
	['query', 'query()', 'OrmQuery', 1, 9],
	['setSelect', 'setSelect(array $select)', '$this', 0, 8],
	['where', 'where(...$filter)', '$this', 0, 4],
	['fetchAll', 'fetchAll()', 'array', 0, 11],
]) {
	insertGlobal(
		'INSERT INTO methods (class_fqcn, name, signature, return_type, params_json, is_static, visibility, file, line, doc) VALUES (?,?,?,?,?,?,?,?,?,?)',
		name === 'query' ? 'Vendor\\Demo\\OrmTable' : 'Vendor\\Demo\\OrmQuery',
		name,
		signature,
		returnType,
		'[]',
		isStatic,
		'public',
		name === 'query' ? ormTablePath : ormQueryPath,
		line,
		null,
	);
}
// Наследник OrmQuery: `@return $this` у унаследованного метода должен сохранять
// дочерний тип (позднее статическое связывание), иначе следующее звено цепочки
// после `(new OrmChildQuery())->setSelect(...)` остаётся без подсказок.
const ormChildPath = path.join(site, 'local/php_interface/orm_child_query.php');
writeFileSync(
	ormChildPath,
	[
		'<?php',
		'namespace Vendor\\Demo;',
		'',
		'class OrmChildQuery extends OrmQuery',
		'{',
		'    /** @return $this */',
		'    public function onlyChild() {}',
		'}',
		'',
	].join('\n'),
);
insertGlobal(
	'INSERT INTO classes (fqcn, name, namespace, kind, module, file, line, extends, implements, traits_json) VALUES (?,?,?,?,?,?,?,?,?,?)',
	'Vendor\\Demo\\OrmChildQuery',
	'OrmChildQuery',
	'Vendor\\Demo',
	'class',
	'demo',
	ormChildPath,
	4,
	'Vendor\\Demo\\OrmQuery',
	JSON.stringify([]),
	JSON.stringify([]),
);
insertGlobal(
	'INSERT INTO methods (class_fqcn, name, signature, return_type, params_json, is_static, visibility, file, line, doc) VALUES (?,?,?,?,?,?,?,?,?,?)',
	'Vendor\\Demo\\OrmChildQuery',
	'onlyChild',
	'onlyChild()',
	'$this',
	'[]',
	0,
	'public',
	ormChildPath,
	7,
	null,
);
const ormUsagePath = path.join(site, 'local/php_interface/orm_usage.php');

const membersPath = path.join(site, 'local/php_interface/members.php');
insertGlobal(
	'INSERT INTO classes (fqcn, name, namespace, kind, module, file, line) VALUES (?,?,?,?,?,?,?)',
	'Vendor\\Demo\\HoverMembers',
	'HoverMembers',
	'Vendor\\Demo',
	'class',
	'demo',
	membersPath,
	3,
);
insertGlobal(
	'INSERT INTO constants (class_fqcn, name, type, value, doc, file, line) VALUES (?,?,?,?,?,?,?)',
	'Vendor\\Demo\\HoverMembers',
	'LIMIT',
	'int',
	'10',
	'Тестовая константа.',
	membersPath,
	5,
);
insertGlobal(
	'INSERT INTO properties (class_fqcn, name, type, visibility, is_static, default_value, doc, file, line) VALUES (?,?,?,?,?,?,?,?,?)',
	'Vendor\\Demo\\HoverMembers',
	'cache',
	'?string',
	'private',
	0,
	'null',
	'Тестовое свойство.',
	membersPath,
	6,
);
insertGlobal(
	'INSERT INTO php_functions (name, namespace, fqcn, signature, return_type, params_json, doc, deprecated, file, line) VALUES (?,?,?,?,?,?,?,?,?,?)',
	'run_limit',
	'',
	'run_limit',
	'run_limit(string $scope, int $id, callable $request): array',
	'array',
	JSON.stringify([
		{ name: 'scope', type: 'string', variadic: false, byRef: false },
		{ name: 'id', type: 'int', variadic: false, byRef: false },
		{ name: 'request', type: 'callable', variadic: false, byRef: false },
	]),
	'',
	0,
	path.join(site, 'local/php_interface/functions.php'),
	20,
);
// Регистр в имени метода и union-тип возврата: родитель и потомок.
const legacyCaseFile = path.join(site, 'bitrix/modules/main/classes/general/case_demo.php');
mkdirSync(path.dirname(legacyCaseFile), { recursive: true });
writeFileSync(legacyCaseFile, [
	'<?php',
	'class CaseDemo',
	'{',
	'    public function GetID()',
	'    {',
	'        return 1;',
	'    }',
	'}',
	'',
].join('\n'));
const unionBaseFile = path.join(site, 'bitrix/modules/main/lib/union_base.php');
const unionChildFile = path.join(site, 'bitrix/modules/main/lib/union_child.php');
const unionContextFile = path.join(site, 'bitrix/modules/main/lib/union_context.php');
mkdirSync(path.dirname(unionBaseFile), { recursive: true });
writeFileSync(unionBaseFile, ['<?php', 'namespace Vendor\\Union;', '', 'abstract class Base', '{', '}', ''].join('\n'));
writeFileSync(unionChildFile, ['<?php', 'namespace Vendor\\Union;', '', 'class Child extends Base', '{', '    public function onlyChild(): void', '    {', '    }', '}', ''].join('\n'));
writeFileSync(unionContextFile, [
	'<?php',
	'namespace Vendor\\Union;',
	'',
	'class Context',
	'{',
	'    /**',
	'     * @return Base | Child',
	'     */',
	'    public function getRequest()',
	'    {',
	'        return null;',
	'    }',
	'}',
	'',
].join('\n'));
insertGlobal(
	'INSERT INTO classes (fqcn, name, namespace, kind, module, file, line) VALUES (?,?,?,?,?,?,?)',
	'CaseDemo', 'CaseDemo', '', 'class', 'main', legacyCaseFile, 2,
);
insertGlobal(
	'INSERT INTO methods (class_fqcn, name, signature, return_type, params_json, is_static, visibility, file, line, doc) VALUES (?,?,?,?,?,?,?,?,?,?)',
	'CaseDemo', 'GetID', 'GetID()', '', '[]', 0, 'public', legacyCaseFile, 4, '',
);
insertGlobal(
	'INSERT INTO classes (fqcn, name, namespace, kind, module, file, line) VALUES (?,?,?,?,?,?,?)',
	'Vendor\\Union\\Base', 'Base', 'Vendor\\Union', 'class', 'main', unionBaseFile, 4,
);
insertGlobal(
	'INSERT INTO classes (fqcn, name, namespace, kind, module, file, line, extends) VALUES (?,?,?,?,?,?,?,?)',
	'Vendor\\Union\\Child', 'Child', 'Vendor\\Union', 'class', 'main', unionChildFile, 4, 'Vendor\\Union\\Base',
);
insertGlobal(
	'INSERT INTO methods (class_fqcn, name, signature, return_type, params_json, is_static, visibility, file, line, doc) VALUES (?,?,?,?,?,?,?,?,?,?)',
	'Vendor\\Union\\Child', 'onlyChild', 'onlyChild(): void', 'void', '[]', 0, 'public', unionChildFile, 6, '',
);
insertGlobal(
	'INSERT INTO classes (fqcn, name, namespace, kind, module, file, line) VALUES (?,?,?,?,?,?,?)',
	'Vendor\\Union\\Context', 'Context', 'Vendor\\Union', 'class', 'main', unionContextFile, 4,
);
insertGlobal(
	'INSERT INTO methods (class_fqcn, name, signature, return_type, params_json, is_static, visibility, file, line, doc) VALUES (?,?,?,?,?,?,?,?,?,?)',
	'Vendor\\Union\\Context', 'getRequest', 'getRequest()', 'Base | Child', '[]', 0, 'public', unionContextFile, 9,
	"/**\n * @return Base | Child\n */",
);
// ORM-алиасы: `@return QueryResult` в файле с `use Result as QueryResult`.
const ormResultFile = path.join(site, 'bitrix/modules/main/lib/orm/query/result.php');
mkdirSync(path.dirname(ormResultFile), { recursive: true });
writeFileSync(ormResultFile, ['<?php', 'namespace Bitrix\\Main\\ORM\\Query;', '', 'class Result', '{', '    public function fetch(): array|false', '    {', '        return false;', '    }', '}', ''].join('\n'));
const ormLdapFile = path.join(site, 'bitrix/modules/ldap/lib/QueryResult.php');
mkdirSync(path.dirname(ormLdapFile), { recursive: true });
writeFileSync(ormLdapFile, ['<?php', 'namespace Bitrix\\Ldap;', '', 'final class QueryResult', '{', '    public function count(): int', '    {', '        return 0;', '    }', '}', ''].join('\n'));
const ormDataManagerFile = path.join(site, 'bitrix/modules/main/lib/orm/data/datamanager.php');
mkdirSync(path.dirname(ormDataManagerFile), { recursive: true });
writeFileSync(ormDataManagerFile, [
	'<?php',
	'namespace Bitrix\\Main\\ORM\\Data;',
	'',
	'use Bitrix\\Main\\ORM\\Query\\Result as QueryResult;',
	'',
	'abstract class DataManager',
	'{',
	'    /** @return QueryResult */',
	'    public static function getList(array $parameters = [])',
	'    {',
	'        return new \\Bitrix\\Main\\ORM\\Query\\Result();',
	'    }',
	'}',
	'',
].join('\n'));
const ormTableFile = path.join(site, 'local/modules/demo/lib/orm_table.php');
mkdirSync(path.dirname(ormTableFile), { recursive: true });
writeFileSync(ormTableFile, ['<?php', 'namespace Vendor\\Demo\\Orm;', '', 'class OrmTable extends \\Bitrix\\Main\\ORM\\Data\\DataManager', '{', '}', ''].join('\n'));
insertGlobal(
	'INSERT INTO classes (fqcn, name, namespace, kind, module, file, line) VALUES (?,?,?,?,?,?,?)',
	'Bitrix\\Main\\ORM\\Query\\Result', 'Result', 'Bitrix\\Main\\ORM\\Query', 'class', 'main', ormResultFile, 5,
);
insertGlobal(
	'INSERT INTO methods (class_fqcn, name, signature, return_type, params_json, is_static, visibility, file, line, doc) VALUES (?,?,?,?,?,?,?,?,?,?)',
	'Bitrix\\Main\\ORM\\Query\\Result', 'fetch', 'fetch(): array|false', 'array|false', '[]', 0, 'public', ormResultFile, 7, '',
);
insertGlobal(
	'INSERT INTO classes (fqcn, name, namespace, kind, module, file, line) VALUES (?,?,?,?,?,?,?)',
	'Bitrix\\Ldap\\QueryResult', 'QueryResult', 'Bitrix\\Ldap', 'class', 'ldap', ormLdapFile, 5,
);
insertGlobal(
	'INSERT INTO methods (class_fqcn, name, signature, return_type, params_json, is_static, visibility, file, line, doc) VALUES (?,?,?,?,?,?,?,?,?,?)',
	'Bitrix\\Ldap\\QueryResult', 'count', 'count(): int', 'int', '[]', 0, 'public', ormLdapFile, 7, '',
);
insertGlobal(
	'INSERT INTO classes (fqcn, name, namespace, kind, module, file, line) VALUES (?,?,?,?,?,?,?)',
	'Bitrix\\Main\\ORM\\Data\\DataManager', 'DataManager', 'Bitrix\\Main\\ORM\\Data', 'class', 'main', ormDataManagerFile, 7,
);
insertGlobal(
	'INSERT INTO methods (class_fqcn, name, signature, return_type, params_json, is_static, visibility, file, line, doc) VALUES (?,?,?,?,?,?,?,?,?,?)',
	'Bitrix\\Main\\ORM\\Data\\DataManager', 'getList', 'getList(array $parameters = [])', 'QueryResult',
	JSON.stringify([{ name: 'parameters', type: 'array', default: '[]', variadic: false, byRef: false }]),
	1, 'public', ormDataManagerFile, 14, "/**\n * @return QueryResult\n */",
);
insertGlobal(
	'INSERT INTO classes (fqcn, name, namespace, kind, module, file, line, extends) VALUES (?,?,?,?,?,?,?,?)',
	'Vendor\\Demo\\Orm\\OrmTable', 'OrmTable', 'Vendor\\Demo\\Orm', 'class', 'demo', ormTableFile, 5,
	'Bitrix\\Main\\ORM\\Data\\DataManager',
);

// Псевдокласс-алиас ядра: отдельного объявления нет, есть только
// registerClassAliases в compatibility.php. Индексатор пишет строку classes
// с extends на актуальный класс — иначе наследники ORM не находят getList.
const compatibilityFile = path.join(bitrix, 'modules/main/include/compatibility.php');
mkdirSync(path.dirname(compatibilityFile), { recursive: true });
writeFileSync(
	compatibilityFile,
	"<?php\nLoader::registerClassAliases([\n\t'Bitrix\\\\Main\\\\Entity\\\\DataManager' => 'Bitrix\\\\Main\\\\ORM\\\\Data\\\\DataManager',\n]);\n",
);
const aliasTableFile = path.join(site, 'local/modules/demo/lib/alias_table.php');
writeFileSync(aliasTableFile, ['<?php', 'namespace Vendor\\Demo\\Orm;', '', 'class AliasTable extends \\Bitrix\\Main\\Entity\\DataManager', '{', '}', ''].join('\n'));
insertGlobal(
	'INSERT INTO classes (fqcn, name, namespace, kind, module, file, line, extends) VALUES (?,?,?,?,?,?,?,?)',
	'Bitrix\\Main\\Entity\\DataManager', 'DataManager', 'Bitrix\\Main\\Entity', 'class', 'main', compatibilityFile, 0,
	'Bitrix\\Main\\ORM\\Data\\DataManager',
);
insertGlobal(
	'INSERT INTO classes (fqcn, name, namespace, kind, module, file, line, extends) VALUES (?,?,?,?,?,?,?,?)',
	'Vendor\\Demo\\Orm\\AliasTable', 'AliasTable', 'Vendor\\Demo\\Orm', 'class', 'demo', aliasTableFile, 5,
	'Bitrix\\Main\\Entity\\DataManager',
);

// Трейт с @return static: метод объявлен в трейте, а вызывается у класса.
const factoryTraitFile = path.join(site, 'local/modules/demo/lib/traits_factory.php');
writeFileSync(
	factoryTraitFile,
	['<?php', 'namespace Vendor\\Traits;', '', 'trait Factory', '{', '    /** @return static */', '    public static function create()', '    {', '        return new static();', '    }', '}', ''].join('\n'),
);
const factoryServiceFile = path.join(site, 'local/modules/demo/lib/service.php');
writeFileSync(
	factoryServiceFile,
	['<?php', 'namespace Vendor;', '', 'use Vendor\\Traits\\Factory;', '', 'class Service', '{', '    use Factory;', '', '    public function run(): void', '    {', '    }', '}', ''].join('\n'),
);
insertGlobal(
	'INSERT INTO classes (fqcn, name, namespace, kind, module, file, line, traits_json) VALUES (?,?,?,?,?,?,?,?)',
	'Vendor\\Traits\\Factory', 'Factory', 'Vendor\\Traits', 'trait', 'demo', factoryTraitFile, 5, '[]',
);
insertGlobal(
	'INSERT INTO methods (class_fqcn, name, signature, return_type, params_json, is_static, visibility, file, line, doc) VALUES (?,?,?,?,?,?,?,?,?,?)',
	'Vendor\\Traits\\Factory', 'create', 'create()', 'static', '[]', 1, 'public', factoryTraitFile, 8, '/** @return static */',
);
insertGlobal(
	'INSERT INTO classes (fqcn, name, namespace, kind, module, file, line, traits_json) VALUES (?,?,?,?,?,?,?,?)',
	'Vendor\\Service', 'Service', 'Vendor', 'class', 'demo', factoryServiceFile, 5, JSON.stringify(['Vendor\\Traits\\Factory']),
);
insertGlobal(
	'INSERT INTO methods (class_fqcn, name, signature, return_type, params_json, is_static, visibility, file, line, doc) VALUES (?,?,?,?,?,?,?,?,?,?)',
	'Vendor\\Service', 'run', 'run(): void', 'void', '[]', 0, 'public', factoryServiceFile, 9, '',
);

// Встроенный \DateTime (стаб) и Bitrix-обёртка: получатель после приведения типа
// не должен «переезжать» на внешний вызов в аргументах.
const phpStubFile = '<phpstub>/DateTime.php';
const bitrixDateTimeFile = path.join(bitrix, 'modules/main/lib/type/datetime.php');
mkdirSync(path.dirname(bitrixDateTimeFile), { recursive: true });
writeFileSync(bitrixDateTimeFile, ['<?php', 'namespace Bitrix\\Main\\Type;', '', 'class DateTime', '{', '    /** @return static */', '    public static function createFromPhp(\\DateTime $date)', '    {', '        return new static();', '    }', '}', ''].join('\n'));
insertGlobal(
	'INSERT INTO classes (fqcn, name, namespace, kind, module, file, line) VALUES (?,?,?,?,?,?,?)',
	'DateTime', 'DateTime', '', 'class', 'main', phpStubFile, 0,
);
insertGlobal(
	'INSERT INTO methods (class_fqcn, name, signature, return_type, params_json, is_static, visibility, file, line, doc) VALUES (?,?,?,?,?,?,?,?,?,?)',
	'DateTime', 'sub', 'sub(\\DateInterval $interval)', 'static', JSON.stringify([{ name: 'interval', type: '\\DateInterval', default: null, variadic: false, byRef: false }]), 0, 'public', phpStubFile, 0, '',
);
insertGlobal(
	'INSERT INTO classes (fqcn, name, namespace, kind, module, file, line) VALUES (?,?,?,?,?,?,?)',
	'Bitrix\\Main\\Type\\DateTime', 'DateTime', 'Bitrix\\Main\\Type', 'class', 'main', bitrixDateTimeFile, 5,
);
insertGlobal(
	'INSERT INTO methods (class_fqcn, name, signature, return_type, params_json, is_static, visibility, file, line, doc) VALUES (?,?,?,?,?,?,?,?,?,?)',
	'Bitrix\\Main\\Type\\DateTime', 'createFromPhp', 'createFromPhp(\\DateTime $date)', 'static', JSON.stringify([{ name: 'date', type: '\\DateTime', default: null, variadic: false, byRef: false }]), 1, 'public', bitrixDateTimeFile, 7, '/** @return static */',
);

// Enum: у BackedEnum встроены from()/tryFrom()/cases() — они не объявлены в теле.
const statusEnumFile = path.join(site, 'local/modules/demo/lib/status_enum.php');
writeFileSync(
	statusEnumFile,
	['<?php', 'namespace Vendor\\Enums;', '', 'enum Status: string', '{', "    case Active = 'active';", '', '    public function label(): string', '    {', '        return $this->value;', '    }', '}', ''].join('\n'),
);
insertGlobal(
	'INSERT INTO classes (fqcn, name, namespace, kind, module, file, line) VALUES (?,?,?,?,?,?,?)',
	'Vendor\\Enums\\Status', 'Status', 'Vendor\\Enums', 'enum', 'demo', statusEnumFile, 5,
);
insertGlobal(
	'INSERT INTO methods (class_fqcn, name, signature, return_type, params_json, is_static, visibility, file, line, doc) VALUES (?,?,?,?,?,?,?,?,?,?)',
	'Vendor\\Enums\\Status', 'label', 'label(): string', 'string', '[]', 0, 'public', statusEnumFile, 8, '',
);

// Класс с родителем, которого нет в индексе: проверить методы нельзя.
const missingParentFile = path.join(site, 'local/modules/demo/lib/missing_parent.php');
writeFileSync(
	missingParentFile,
	['<?php', 'namespace Vendor;', '', 'class MissingParent extends \\League\\Container\\Container', '{', '}', ''].join('\n'),
);
insertGlobal(
	'INSERT INTO classes (fqcn, name, namespace, kind, module, file, line, extends) VALUES (?,?,?,?,?,?,?,?)',
	'Vendor\\MissingParent', 'MissingParent', 'Vendor', 'class', 'demo', missingParentFile, 5,
	'League\\Container\\Container',
);

// Легаси: `CDatabase::Query()` и `$res = $DB->Query(...)` → CDBResult без @return.
const cdbResultFile = path.join(site, 'local/modules/demo/lib/legacy_cdbresult.php');
writeFileSync(
	cdbResultFile,
	['<?php', 'class CDBResult', '{', '    public function Fetch()', '    {', '        return false;', '    }', '}', ''].join('\n'),
);
const cdatabaseFile = path.join(site, 'local/modules/demo/lib/legacy_cdatabase.php');
writeFileSync(
	cdatabaseFile,
	['<?php', 'class CDatabase', '{', '    public function Query($sql)', '    {', '        return new CDBResult();', '    }', '}', ''].join('\n'),
);
const legacyGroupsFile = path.join(site, 'local/modules/demo/lib/legacy_groups.php');
writeFileSync(
	legacyGroupsFile,
	['<?php', 'class LegacyGroups', '{', '    public static function GetList()', '    {', '        $res = $DB->Query("select 1");', '', '        return $res;', '    }', '}', ''].join('\n'),
);
insertGlobal(
	'INSERT INTO classes (fqcn, name, namespace, kind, module, file, line) VALUES (?,?,?,?,?,?,?)',
	'CDBResult', 'CDBResult', '', 'class', 'main', cdbResultFile, 2,
);
insertGlobal(
	'INSERT INTO methods (class_fqcn, name, signature, return_type, params_json, is_static, visibility, file, line, doc) VALUES (?,?,?,?,?,?,?,?,?,?)',
	'CDBResult', 'Fetch', 'Fetch()', '', '[]', 0, 'public', cdbResultFile, 4, '',
);
insertGlobal(
	'INSERT INTO classes (fqcn, name, namespace, kind, module, file, line) VALUES (?,?,?,?,?,?,?)',
	'CDatabase', 'CDatabase', '', 'class', 'main', cdatabaseFile, 2,
);
insertGlobal(
	'INSERT INTO methods (class_fqcn, name, signature, return_type, params_json, is_static, visibility, file, line, doc) VALUES (?,?,?,?,?,?,?,?,?,?)',
	'CDatabase', 'Query', 'Query($sql)', '', '[]', 0, 'public', cdatabaseFile, 4, '',
);
insertGlobal(
	'INSERT INTO classes (fqcn, name, namespace, kind, module, file, line) VALUES (?,?,?,?,?,?,?)',
	'LegacyGroups', 'LegacyGroups', '', 'class', 'demo', legacyGroupsFile, 2,
);
insertGlobal(
	'INSERT INTO methods (class_fqcn, name, signature, return_type, params_json, is_static, visibility, file, line, doc) VALUES (?,?,?,?,?,?,?,?,?,?)',
	'LegacyGroups', 'GetList', 'GetList()', '', '[]', 1, 'public', legacyGroupsFile, 4, '',
);
// Стабы и vendor: класс из библиотеки и встроенная функция.
const vendorFile = path.join(site, 'vendor/acme/lib/src/thing.php');
mkdirSync(path.dirname(vendorFile), { recursive: true });
writeFileSync(vendorFile, ['<?php', 'namespace Acme\\Lib;', '', 'class Thing', '{', '    public function run(): void {}', '}', ''].join('\n'));
insertGlobal(
	'INSERT INTO classes (fqcn, name, namespace, kind, module, file, line) VALUES (?,?,?,?,?,?,?)',
	'Acme\\Lib\\Thing',
	'Thing',
	'Acme\\Lib',
	'class',
	null,
	vendorFile,
	5,
);
insertGlobal(
	'INSERT INTO methods (class_fqcn, name, signature, return_type, params_json, is_static, visibility, file, line, doc) VALUES (?,?,?,?,?,?,?,?,?,?)',
	'Acme\\Lib\\Thing',
	'run',
	'run(): void',
	'void',
	'[]',
	0,
	'public',
	vendorFile,
	7,
	'',
);
insertGlobal(
	'INSERT INTO php_functions (name, namespace, fqcn, signature, return_type, params_json, doc, deprecated, file, line) VALUES (?,?,?,?,?,?,?,?,?,?)',
	'str_contains',
	'',
	'str_contains',
	'str_contains(string $haystack, string $needle): bool',
	'bool',
	JSON.stringify([
		{ name: 'haystack', type: 'string', variadic: false, byRef: false },
		{ name: 'needle', type: 'string', variadic: false, byRef: false },
	]),
	'',
	0,
	'<phpstub>/str_contains.php',
	1,
);
// Файлы для references: объявление на диске и вызов в соседнем файле.
mkdirSync(path.dirname(methodFilePath), { recursive: true });
writeFileSync(
	methodFilePath,
	[
		'<?php',
		'namespace Vendor\\Demo;',
		'',
		'class ItemTable',
		'{',
		'    public static function find(',
		'    public static function getMap(): array',
		'    {',
		'        return [];',
		'    }',
		'}',
		'',
	].join('\n'),
);
const referenceUsagePath = path.join(site, 'local/php_interface/item_usage.php');
writeFileSync(
	referenceUsagePath,
	['<?php', 'namespace Vendor\\Demo;', '', '$table = new ItemTable();', '$table->getMap();', ''].join('\n'),
);
for (const indexed of [methodFilePath, referenceUsagePath]) {
	const stat = statSync(indexed);
	db.run(
		'INSERT OR REPLACE INTO file_hashes (path, hash, size, mtime) VALUES (?,?,?,?)',
		indexed,
		'e2e',
		stat.size,
		Math.floor(stat.mtimeMs / 1000),
	);
}


// --- Иерархия для проверки наследования, интерфейсов, трейтов и self/static/parent ---
const hierarchyDir = path.join(site, 'local/php_interface/hier');
mkdirSync(hierarchyDir, { recursive: true });
const hierarchyFile = (name) => path.join(hierarchyDir, `${name}.php`);
const addClass = (fqcn, name, kind, file, line, extra = {}) => {
	db.run(
		'INSERT INTO classes (fqcn, name, namespace, kind, module, file, line, extends, implements, traits_json) VALUES (?,?,?,?,?,?,?,?,?,?)',
		fqcn,
		name,
		'Demo',
		kind,
		'demo',
		file,
		line,
		extra.extends ?? null,
		JSON.stringify(extra.implements ?? []),
		JSON.stringify(extra.traits ?? []),
	);
};
const addMethod = (fqcn, name, signature, returnType, params, file, line, doc, isStatic = 0) => {
	db.run(
		'INSERT INTO methods (class_fqcn, name, signature, return_type, params_json, is_static, visibility, is_abstract, deprecated, doc, file, line) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
		fqcn,
		name,
		signature,
		returnType,
		JSON.stringify(params),
		isStatic,
		'public',
		0,
		0,
		doc,
		file,
		line,
	);
};
const chainFiles = {};
let chainParent = null;
for (const [index, className] of ['Base0', 'Base1', 'Base2', 'Base3', 'Base4'].entries()) {
	const file = hierarchyFile(className);
	writeFileSync(
		file,
		`<?php\nnamespace Demo;\n\nclass ${className}${chainParent === null ? '' : ' extends ' + chainParent}\n{\n}\n`,
	);
	chainFiles[className] = file;
	addClass(`Demo\\${className}`, className, 'class', file, 1, { extends: chainParent });
	addMethod(`Demo\\${className}`, `method${index}`, `method${index}(string $arg${index}): string`, 'string', [
		{ name: `arg${index}`, type: 'string' },
	], file, 5, `Метод ${className}.`);
	chainParent = `Demo\\${className}`;
}
// Переопределение в Base3: подсказка и hover должны брать именно его.
db.run('DELETE FROM methods WHERE class_fqcn = ? AND name = ?', 'Demo\\Base3', 'method0');
addMethod(
	'Demo\\Base3',
	'method0',
	'method0(string $arg0, int $extra = 0): string',
	'string',
	[{ name: 'arg0', type: 'string' }, { name: 'extra', type: 'int', default: '0' }],
	chainFiles.Base3,
	7,
	'Переопределено в Base3.',
);
addMethod('Demo\\Base0', 'create', 'create(): static', 'static', [], chainFiles.Base0, 9, 'Создаёт экземпляр.', 1);
writeFileSync(
	hierarchyFile('Leaf'),
	'<?php\nnamespace Demo;\n\nclass Leaf extends Base4\n{\n}\n',
);
addClass('Demo\\Leaf', 'Leaf', 'class', hierarchyFile('Leaf'), 1, { extends: 'Demo\\Base4' });

for (const [index, name] of ['I1', 'I2', 'I3'].entries()) {
	const file = hierarchyFile(name);
	writeFileSync(file, `<?php\nnamespace Demo;\n\ninterface ${name}\n{\n}\n`);
	addClass(`Demo\\${name}`, name, 'interface', file, 1);
	addMethod(`Demo\\${name}`, `iface${index + 1}`, `iface${index + 1}(int $a): void`, 'void', [{ name: 'a', type: 'int' }], file, 3, `Метод интерфейса ${name}.`);
}
writeFileSync(hierarchyFile('Multi'), '<?php\nnamespace Demo;\n\nclass Multi extends Base4 implements I1, I2, I3\n{\n}\n');
addClass('Demo\\Multi', 'Multi', 'class', hierarchyFile('Multi'), 1, {
	extends: 'Demo\\Base4',
	implements: ['Demo\\I1', 'Demo\\I2', 'Demo\\I3'],
});
writeFileSync(hierarchyFile('T'), '<?php\nnamespace Demo;\n\ntrait T\n{\n}\n');
addClass('Demo\\T', 'T', 'trait', hierarchyFile('T'), 1);
addMethod('Demo\\T', 'traitMethod', 'traitMethod(): bool', 'bool', [], hierarchyFile('T'), 3, 'Метод трейта.');
writeFileSync(hierarchyFile('WithTrait'), '<?php\nnamespace Demo;\n\nclass WithTrait extends Base4\n{\n    use T;\n}\n');
addClass('Demo\\WithTrait', 'WithTrait', 'class', hierarchyFile('WithTrait'), 1, {
	extends: 'Demo\\Base4',
	traits: ['Demo\\T'],
});

db.exec('COMMIT;');




db.close();

const phpBinary = process.env.BITRIX_LSP_PHP || 'php';
const phpEntry = process.env.BITRIX_LSP_ENTRY || path.join(repoRoot, 'server/src/main.php');
const server = spawn(phpBinary, [phpEntry], {
	env: {
		...process.env,
		BITRIX_DB: dbPath,
		BITRIX_ROOT: site,
		BITRIX_BITRIX_PATH: bitrix,
		BITRIX_JS_LIB_CHECK: '1',
		BITRIX_LSP_LOG: '0',
	},
	stdio: ['pipe', 'pipe', 'pipe'],
});
let stderr = '';
server.stderr.on('data', (chunk) => {
	stderr += chunk;
});

let buffer = Buffer.alloc(0);
const messages = [];
const waiters = [];
server.stdout.on('data', (chunk) => {
	buffer = Buffer.concat([buffer, chunk]);
	for (;;) {
		const sep = buffer.indexOf('\r\n\r\n');
		if (sep === -1) {
			break;
		}
		const header = buffer.subarray(0, sep).toString('utf8');
		const match = /Content-Length:\s*(\d+)/i.exec(header);
		if (!match) {
			throw new Error(`Некорректный заголовок: ${header}`);
		}
		const length = Number(match[1]);
		if (buffer.length < sep + 4 + length) {
			break;
		}
		const body = buffer.subarray(sep + 4, sep + 4 + length).toString('utf8');
		buffer = buffer.subarray(sep + 4 + length);
		const message = JSON.parse(body);
		messages.push(message);
		for (const waiter of [...waiters]) {
			if (waiter.predicate(message)) {
				waiters.splice(waiters.indexOf(waiter), 1);
				waiter.resolve(message);
			}
		}
	}
});

function send(message) {
	const json = Buffer.from(JSON.stringify(message), 'utf8');
	server.stdin.write(`Content-Length: ${json.length}\r\n\r\n`);
	server.stdin.write(json);
}

function waitFor(predicate, timeout = 5000) {
	const existing = messages.find(predicate);
	if (existing) {
		return Promise.resolve(existing);
	}
	return new Promise((resolve, reject) => {
		const waiter = { predicate, resolve };
		waiters.push(waiter);
		setTimeout(() => {
			const index = waiters.indexOf(waiter);
			if (index !== -1) {
				waiters.splice(index, 1);
			}
			reject(new Error('Таймаут ожидания сообщения LSP'));
		}, timeout);
	});
}

let nextId = 1;
const request = (method, params) => ({ jsonrpc: '2.0', id: nextId++, method, params });

const jsUri = pathToFileURL(path.join(site, 'local/js/app/script.js')).toString();
const jsText = 'BX.Main.Popup.show();\nBX.SomeLib.run();\nfunction f() { BX.Main. }\n';

send(request('initialize', {
	processId: process.pid,
	rootUri: pathToFileURL(site).toString(),
	capabilities: {},
	initializationOptions: { dbPath, bitrixRoot: site, bitrixPath: bitrix, jsLibraryCheck: true },
}));
const initialize = await waitFor((message) => message.id === 1);
check(Boolean(initialize.result?.capabilities?.completionProvider), 'initialize: completionProvider');
check(initialize.result?.capabilities?.textDocumentSync?.change === 1, 'initialize: full sync');
send({ jsonrpc: '2.0', method: 'initialized', params: {} });

send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: jsUri, languageId: 'javascript', version: 1, text: jsText } },
});
const jsDiagnostics = await waitFor((message) => message.method === 'textDocument/publishDiagnostics');
const diagnostics = jsDiagnostics.params.diagnostics;
check(
	diagnostics.some((item) => item.code === 'bitrix.js.library-not-loaded' && item.data?.extension === 'main.popup'),
	'JS: диагностика неподключённой main.popup',
);
check(
	!diagnostics.some((item) => item.data?.extension === 'main.core'),
	'JS: main.core считается загруженным',
);

send(request('textDocument/completion', {
	textDocument: { uri: jsUri },
	position: { line: 2, character: 23 },
}));
const completion = await waitFor((message) => message.id === 2);
check(Array.isArray(completion.result) && completion.result.some((item) => item.label === 'Popup'), 'JS: completion BX.Main. → Popup');

send(request('textDocument/hover', {
	textDocument: { uri: jsUri },
	position: { line: 0, character: 8 },
}));
const hover = await waitFor((message) => message.id === 3);
check(hover.result?.contents?.value?.includes('main.popup'), 'JS: hover с расширением');

send(request('textDocument/definition', {
	textDocument: { uri: jsUri },
	position: { line: 0, character: 8 },
}));
const definition = await waitFor((message) => message.id === 4);
check(
	definition.result?.[0]?.uri?.endsWith('/bitrix/js/main/popup/popup.js'),
	'JS: definition → popup.js',
);

send(request('textDocument/codeAction', {
	textDocument: { uri: jsUri },
	range: diagnostics[0].range,
	context: { diagnostics },
}));
const jsActions = await waitFor((message) => message.id === 5);
check(
	jsActions.result.some((action) => action.title.includes("BX.loadExt('main.popup')")),
	'JS: quick fix BX.loadExt',
);

// PHP-шаблон без подключения библиотеки → диагностика и два PHP-quickfix.
const phpUri = pathToFileURL(path.join(site, 'local/components/vendor/comp/templates/.default/template.php')).toString();
const phpText = '<?php\n?>\n<script>BX.Main.Popup.show();</script>\n';
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: phpUri, languageId: 'php', version: 1, text: phpText } },
});
const phpDiagnostics = await waitFor(
	(message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === phpUri,
);
const phpDiags = phpDiagnostics.params.diagnostics.filter((item) => item.data?.kind === 'library-not-loaded');
check(phpDiags.length === 1, 'PHP: диагностика неподключённой библиотеки');
send(request('textDocument/codeAction', {
	textDocument: { uri: phpUri },
	range: phpDiags[0].range,
	context: { diagnostics: phpDiags },
}));
const phpActions = await waitFor((message) => message.id === 6);
const titles = phpActions.result.map((action) => action.title);
check(titles.some((title) => title.includes('CJSCore::Init')), 'PHP: quick fix CJSCore::Init');
check(titles.some((title) => title.includes('Extension::load')), 'PHP: quick fix Extension::load');
const phpEdit = phpActions.result.find((action) => action.title.includes('Extension::load'))?.edit?.changes?.[phpUri]?.[0];
check(phpEdit?.newText === "\\Bitrix\\Main\\UI\\Extension::load('main.popup');\n", 'PHP: текст вставки корректен');
check(phpEdit?.range?.start?.line === 1, 'PHP: вставка после строки <?php');

// PHP с CJSCore::Init(['main.popup']) → диагностика снимается.
const phpOkUri = pathToFileURL(path.join(site, 'local/components/vendor/comp/templates/.default/template2.php')).toString();
const phpOkText = "<?php\nCJSCore::Init(['main.popup']);\n?>\n<script>BX.Main.Popup.show();</script>\n";
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: phpOkUri, languageId: 'php', version: 1, text: phpOkText } },
});
const phpOkDiagnostics = await waitFor(
	(message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === phpOkUri,
);
check(
	!phpOkDiagnostics.params.diagnostics.some((item) => item.data?.kind === 'library-not-loaded'),
	'PHP: CJSCore::Init снимает диагностику',
);

// Расширение-владелец файла: rel-зависимость ghost.lib отсутствует в индексе.
const vendorUri = pathToFileURL(path.join(site, 'local/js/vendor/example/script.js')).toString();
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: vendorUri, languageId: 'javascript', version: 1, text: 'BX.Vendor.Ext.run();\n' } },
});
const vendorDiagnostics = await waitFor(
	(message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === vendorUri,
);
check(
	vendorDiagnostics.params.diagnostics.some((item) => item.code === 'bitrix.js.missing-dependency'),
	'JS: диагностика отсутствующей rel-зависимости',
);

// PHP-диагностики: необъявленный $arParams и deprecated-класс.
const phpParamUri = pathToFileURL(path.join(componentPath, 'templates/.default/template3.php')).toString();
const phpParamText = '<?php\nuse Vendor\\Legacy\\Old;\n\n$arParams[\'DECLARED\'];\n$arParams[\'UNDECLARED\'];\nnew Old();\n$arParams[\'\n';
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: phpParamUri, languageId: 'php', version: 1, text: phpParamText } },
});
const phpParamDiagnostics = await waitFor(
	(message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === phpParamUri,
);
const codes = phpParamDiagnostics.params.diagnostics.map((item) => item.code);
check(
	!codes.includes('bitrix.php.undeclared-param'),
	'PHP: проверка необъявленных $arParams отключена (слишком шумная)',
);
check(codes.includes('bitrix.php.deprecated-class'), 'PHP: диагностика @deprecated');

const semanticUri = pathToFileURL(path.join(site, 'local/php_interface/semantic.php')).toString();
send({
	jsonrpc: '2.0',
	method: 'workspace/didChangeConfiguration',
	params: { settings: { bitrix: { php: { ignoreSymbols: ['d'] } } } },
});
const semanticText = `<?php
declare(strict_types=1);
test_helper();
test_helper(123);
missing_function();
$notDeclared;
$bag['x']['y'] = 1;
$bag['x']['z'] = 2;
$arrowList = array_map(fn($item) => $item + 1, []);
/** @var \\Vendor\\Demo\\Item $annotated */
$annotated;
d('debug');
function no_return(): array { $x = 1; }
function wrong_return(): array { return 'x'; }
function union_return(): array|false { return 5; }
function ok_return(): array|false { return []; }
function fine_void(): void { return; }
function number(): int { return '5'; }
expect_worker(new \\Vendor\\Demo\\ChildWorker());
expect_worker(new \\Vendor\\Demo\\Item());
test_helper(null);
`;
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: semanticUri, languageId: 'php', version: 1, text: semanticText } },
});
const semanticDiagnostics = await waitFor(
	(message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === semanticUri,
);
const semanticCodes = semanticDiagnostics.params.diagnostics.map((item) => item.code);
check(semanticCodes.includes('bitrix.php.argument-count'), 'PHP: семантика — число аргументов');
check(semanticCodes.includes('bitrix.php.argument-type'), 'PHP: семантика — тип аргумента');
check(semanticCodes.includes('bitrix.php.unknown-function'), 'PHP: семантика — неизвестная функция');
const unknownMessages = semanticDiagnostics.params.diagnostics
	.filter((item) => item.code === 'bitrix.php.unknown-function')
	.map((item) => String(item.message));
check(
	unknownMessages.some((message) => message.includes('missing_function')),
	'PHP: unknown-function находит missing_function',
);
check(
	!unknownMessages.some((message) => message.includes('d()')),
	'PHP: bitrix.php.ignoreSymbols применяется после старта сервера',
);
check(semanticCodes.includes('bitrix.php.undefined-variable'), 'PHP: семантика — неизвестная переменная');
const undefinedMessages = semanticDiagnostics.params.diagnostics
	.filter((item) => item.code === 'bitrix.php.undefined-variable')
	.map((item) => String(item.message));
check(
	undefinedMessages.length === 1 && undefinedMessages[0].includes('$notDeclared'),
	`PHP: undefined-variable только для $notDeclared (${undefinedMessages.join('; ')})`,
);
check(semanticCodes.includes('bitrix.php.return-type'), 'PHP: семантика — тип возврата');
const returnMessages = semanticDiagnostics.params.diagnostics
	.filter((item) => item.code === 'bitrix.php.return-type')
	.map((item) => String(item.message));
check(returnMessages.length >= 3, `PHP: return-type сработал ${returnMessages.length} раз`);
check(!returnMessages.some((message) => message.includes('ok_return')), 'PHP: корректный array|false не ругается');
check(!returnMessages.some((message) => message.includes('fine_void')), 'PHP: void с return; не ругается');

const argumentMessages = semanticDiagnostics.params.diagnostics
	.filter((item) => item.code === 'bitrix.php.argument-type')
	.map((item) => String(item.message));
check(
	argumentMessages.some((message) => message.includes('strict_types=1')),
	'PHP: strict_types отмечен в сообщении о типе аргумента',
);
check(
	argumentMessages.some((message) => message.includes('передан null')),
	'PHP: null в non-nullable параметр — ошибка',
);
check(
	!argumentMessages.some((message) => message.includes('ChildWorker')),
	'PHP: наследник подходит под тип родителя',
);
check(
	argumentMessages.some((message) => message.includes('передан Vendor\\Demo\\Item')),
	'PHP: посторонний класс не подходит под тип параметра',
);
check(
	returnMessages.some((message) => message.includes('strict_types=1')),
	'PHP: strict_types отмечен в сообщении о типе возврата',
);

const hoverPosition = (text, index) => {
	const before = text.slice(0, index);
	const line = before.split('\n').length - 1;
	return { line, character: index - before.lastIndexOf('\n') - 1 };
};
const hoverText = '<?php\nfunction hoverDemo(array $settings): void\n{\n    $bitrix = $settings;\n    foreach ($bitrix as $key => $item) {\n        $item;\n    }\n}\n';
const hoverUri = pathToFileURL(path.join(site, 'local/php_interface/hover.php')).toString();
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: hoverUri, languageId: 'php', version: 1, text: hoverText } },
});
await waitFor((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === hoverUri);
const settingsOffset = hoverText.indexOf('$settings') + 2;
const paramHoverRequest = request('textDocument/hover', {
	textDocument: { uri: hoverUri },
	position: hoverPosition(hoverText, settingsOffset),
});
send(paramHoverRequest);
const paramHover = await waitFor((message) => message.id === paramHoverRequest.id);
check(
	paramHover.result?.contents?.value?.includes('параметр') &&
		paramHover.result?.contents?.value?.includes('array'),
	'PHP: hover параметра функции',
);
const bitrixOffset = hoverText.indexOf('$bitrix') + 2;
const localHoverRequest = request('textDocument/hover', {
	textDocument: { uri: hoverUri },
	position: hoverPosition(hoverText, bitrixOffset),
});
send(localHoverRequest);
const localHover = await waitFor((message) => message.id === localHoverRequest.id);
check(
	localHover.result?.contents?.value?.includes('локальная переменная') &&
		localHover.result?.contents?.value?.includes('array'),
	'PHP: hover локальной переменной',
);
const foreachOffset = hoverText.indexOf('foreach') + 2;
const keywordHoverRequest = request('textDocument/hover', {
	textDocument: { uri: hoverUri },
	position: hoverPosition(hoverText, foreachOffset),
});
send(keywordHoverRequest);
const keywordHover = await waitFor((message) => message.id === keywordHoverRequest.id);
check(
	keywordHover.result?.contents?.value?.includes('foreach') &&
		keywordHover.result?.contents?.value?.includes('Перебирает'),
	'PHP: hover конструкции foreach',
);

const unresolvedUri = pathToFileURL(path.join(site, 'local/php_interface/unresolved.php')).toString();
const unresolvedText = '<?php\nnew ItemTable();\n';
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: unresolvedUri, languageId: 'php', version: 1, text: unresolvedText } },
});
const unresolvedDiagnostics = await waitFor(
	(message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === unresolvedUri,
);
const unresolved = unresolvedDiagnostics.params.diagnostics.find(
	(item) => item.code === 'bitrix.php.unresolved-class',
);
check(Boolean(unresolved), 'PHP: диагностика класса без use');
check(unresolved?.data?.name === 'ItemTable', 'PHP: диагностика предлагает короткое имя класса');
check(unresolved?.range?.start?.character === 4, 'PHP: диапазон диагностики указывает на имя класса');

const paramCompletionRequest = request('textDocument/completion', {
	textDocument: { uri: phpParamUri },
	position: { line: 6, character: 12 },
});
send(paramCompletionRequest);
const paramCompletion = await waitFor((message) => message.id === paramCompletionRequest.id);
check(
	Array.isArray(paramCompletion.result) && paramCompletion.result.some((item) => item.label === 'DECLARED'),
	'PHP: completion $arParams[\' → DECLARED',
);

// PHP-методы: completion, hover с return type, definition, signature help.
const methodUri = pathToFileURL(methodFilePath).toString();
const methodText = [
	'<?php',
	'namespace Vendor\\Demo;',
	'',
	'class ItemTable',
	'{',
	'    public function foo(): void',
	'    {',
	'        self::getMap();',
	'        $this->getMap();',
	'        self::find(',
	'        $item = self::create();',
	'        $item->getData();',
	'        ChainContainer::getInstance()->getFactory(1)->make();',
	'        ChainContainer::getInstance()->getF',
	'        new ItemTable();',
	'    }',
	'}',
	'',
].join('\n');
const positionAt = (text, index) => {
	const before = text.slice(0, index);
	const line = before.split('\n').length - 1;
	return { line, character: index - before.lastIndexOf('\n') - 1 };
};
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: methodUri, languageId: 'php', version: 1, text: methodText } },
});
await waitFor((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === methodUri);

const getMapCall = methodText.indexOf('self::getMap');
const methodCompletionRequest = request('textDocument/completion', {
	textDocument: { uri: methodUri },
	position: positionAt(methodText, getMapCall + 'self::getMa'.length),
});
send(methodCompletionRequest);
const methodCompletion = await waitFor((message) => message.id === methodCompletionRequest.id);
check(
	Array.isArray(methodCompletion.result) && methodCompletion.result.some((item) => item.label === 'getMap'),
	'PHP: completion self::get → getMap',
);
const thisCall = methodText.indexOf('$this->getMap');
const thisCompletionRequest = request('textDocument/completion', {
	textDocument: { uri: methodUri },
	position: positionAt(methodText, thisCall + '$this->getMa'.length),
});
send(thisCompletionRequest);
const thisCompletion = await waitFor((message) => message.id === thisCompletionRequest.id);
check(
	Array.isArray(thisCompletion.result) && thisCompletion.result.some((item) => item.label === 'getMap'),
	'PHP: completion $this->get → getMap',
);

// Переопределения: имя метода в теле класса → готовая сигнатура предка.
// Файл намеренно не сохранён (его нет в индексе) — предок берётся из текста.
const overrideText = [
	'<?php',
	'namespace Vendor\\Demo\\Orm;',
	'',
	'use Bitrix\\Main\\ORM\\Data\\DataManager;',
	'use Demo\\I1;',
	'',
	'class NewTable extends DataManager',
	'{',
	'    getL',
	'}',
	'',
	'class OverriddenTable extends OrmTable',
	'{',
	'    public static function getList(array $parameters = []): QueryResult',
	'    {',
	'    }',
	'',
	'    getL',
	'}',
	'',
	'class ImplTable implements I1',
	'{',
	'    iface',
	'}',
	'',
].join('\n');
const overrideUri = pathToFileURL(path.join(site, 'local/php_interface/override_completion.php')).toString();
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: overrideUri, languageId: 'php', version: 1, text: overrideText } },
});
await waitFor((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === overrideUri);

const overridePrefix = overrideText.indexOf('\n    getL\n') + '\n    '.length;
const overridePosition = positionAt(overrideText, overridePrefix + 'getL'.length);
const overrideRequest = request('textDocument/completion', {
	textDocument: { uri: overrideUri },
	position: overridePosition,
});
send(overrideRequest);
const overrideCompletion = await waitFor((message) => message.id === overrideRequest.id);
const overrideItems = Array.isArray(overrideCompletion.result) ? overrideCompletion.result : [];
const getListOverride = overrideItems.find((item) => item.label === 'getList');
check(Boolean(getListOverride), 'PHP: completion переопределения getL → getList');
const overrideSnippet = getListOverride?.textEdit?.newText ?? '';
check(
	overrideSnippet.includes('public static function getList(array $parameters = []): QueryResult'),
	'PHP: сниппет переопределения берёт видимость, static и возвращаемый тип родителя',
);
check(overrideSnippet.includes('{\n\t$0\n}'), 'PHP: сниппет переопределения с телом и курсором');
check(
	getListOverride?.textEdit?.range?.start?.line === overridePosition.line &&
		getListOverride?.textEdit?.range?.start?.character === overridePosition.character - 'getL'.length &&
		getListOverride?.textEdit?.range?.end?.character === overridePosition.character,
	'PHP: сниппет заменяет набранное имя, а не всю строку',
);
const overridePhpVersion = (() => {
	const configured = process.env.BITRIX_PHP_VERSION;
	if (configured && configured !== 'auto') {
		return configured;
	}
	try {
		return execFileSync(phpBinary, ['-r', 'echo PHP_VERSION;'], { encoding: 'utf8' }).trim();
	} catch {
		return '0.0';
	}
})();
const [phpMajor, phpMinor] = overridePhpVersion.split('.').map((part) => Number.parseInt(part, 10));
const overrideAttributeExpected = phpMajor > 8 || (phpMajor === 8 && phpMinor >= 3);
check(
	overrideSnippet.startsWith(overrideAttributeExpected ? '#[\\Override]\npublic static' : 'public static'),
	'PHP: переопределение помечается #[\\Override] на PHP 8.3+',
);

const declaredOverrideIndex = overrideText.indexOf('\n    getL\n', overridePrefix) + '\n    '.length;
const declaredOverrideRequest = request('textDocument/completion', {
	textDocument: { uri: overrideUri },
	position: positionAt(overrideText, declaredOverrideIndex + 'getL'.length),
});
send(declaredOverrideRequest);
const declaredOverrideCompletion = await waitFor((message) => message.id === declaredOverrideRequest.id);
const declaredOverrideItems = Array.isArray(declaredOverrideCompletion.result)
	? declaredOverrideCompletion.result
	: [];
check(
	!declaredOverrideItems.some((item) => item.label === 'getList'),
	'PHP: уже объявленный в классе метод не предлагается как переопределение',
);

// Интерфейс без родительского класса: методы тоже должны подсказываться.
const implOffset = overrideText.lastIndexOf('\n    iface\n') + '\n    '.length;
const implRequest = request('textDocument/completion', {
	textDocument: { uri: overrideUri },
	position: positionAt(overrideText, implOffset + 'iface'.length),
});
send(implRequest);
const implCompletion = await waitFor((message) => message.id === implRequest.id);
const implItems = Array.isArray(implCompletion.result) ? implCompletion.result : [];
const implOverride = implItems.find((item) => item.label === 'iface1');
check(Boolean(implOverride), 'PHP: переопределение метода интерфейса (implements)');
check(
	(implOverride?.textEdit?.newText ?? '').includes('public function iface1(int $a): void'),
	'PHP: сниппет интерфейса берёт сигнатуру метода',
);

const methodHoverRequest = request('textDocument/hover', {
	textDocument: { uri: methodUri },
	position: positionAt(methodText, getMapCall + 'self::get'.length),
});
send(methodHoverRequest);
const methodHover = await waitFor((message) => message.id === methodHoverRequest.id);
check(
	methodHover.result?.contents?.value?.includes('getMap') &&
		methodHover.result?.contents?.value?.includes('array'),
	'PHP: hover метода с возвращаемым типом',
);

const methodDefinitionRequest = request('textDocument/definition', {
	textDocument: { uri: methodUri },
	position: positionAt(methodText, getMapCall + 'self::get'.length),
});
send(methodDefinitionRequest);
const methodDefinition = await waitFor((message) => message.id === methodDefinitionRequest.id);
check(
	methodDefinition.result?.[0]?.uri?.endsWith('/item_table.php') &&
		methodDefinition.result?.[0]?.range?.start?.line === 6,
	'PHP: definition метода → файл класса',
);

const getMapReferences = request('textDocument/references', {
	textDocument: { uri: methodUri },
	position: positionAt(methodText, getMapCall + 'self::get'.length),
	context: { includeDeclaration: true },
});
send(getMapReferences);
const referencesResult = await waitFor((message) => message.id === getMapReferences.id);
const referenceLocations = Array.isArray(referencesResult.result) ? referencesResult.result : [];
const declarationLocation = referenceLocations.find((item) => item.uri?.endsWith('/item_table.php'));
const usageLocation = referenceLocations.find((item) => item.uri?.endsWith('/item_usage.php'));
check(Boolean(declarationLocation), 'PHP: references находит объявление метода');
check(
	declarationLocation?.range?.start?.line === 6 &&
		declarationLocation?.range?.end?.character > declarationLocation?.range?.start?.character,
	'PHP: references подсвечивает имя в объявлении, а не всю строку',
);
check(
	usageLocation?.range?.start?.line === 4 && usageLocation?.range?.start?.character === 8,
	'PHP: references находит вызов в другом файле',
);

const highlightRequest = request('textDocument/documentHighlight', {
	textDocument: { uri: methodUri },
	position: positionAt(methodText, getMapCall + 'self::get'.length),
});
send(highlightRequest);
const highlightResult = await waitFor((message) => message.id === highlightRequest.id);
const highlightRanges = Array.isArray(highlightResult.result) ? highlightResult.result : [];
const cursorLine = positionAt(methodText, getMapCall + 'self::get'.length).line;
check(highlightRanges.length === 2, 'PHP: documentHighlight находит все вхождения в файле');
check(
	highlightRanges.some((item) => item.range?.start?.line === cursorLine) &&
		highlightRanges.every((item) => item.kind === 1),
	'PHP: documentHighlight попадает в строку курсора',
);

const navText = [
	'<?php',
	'namespace Vendor\\Demo;',
	'',
	'function useWorker(\\Vendor\\Demo\\ParentWorker $worker): void',
	'{',
	'    $worker->work();',
	'}',
	'',
].join('\n');
const navUri = pathToFileURL(path.join(site, 'local/php_interface/navigation.php')).toString();
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: navUri, languageId: 'php', version: 1, text: navText } },
});
await waitFor((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === navUri);

const typeDefinitionRequest = request('textDocument/typeDefinition', {
	textDocument: { uri: navUri },
	position: { line: 5, character: 6 },
});
send(typeDefinitionRequest);
const typeDefinition = await waitFor((message) => message.id === typeDefinitionRequest.id);
check(
	Array.isArray(typeDefinition.result) && typeDefinition.result[0]?.uri?.endsWith('/parent_worker.php'),
	'PHP: typeDefinition переменной → её класс',
);

const classImplementationRequest = request('textDocument/implementation', {
	textDocument: { uri: navUri },
	position: { line: 3, character: 26 },
});
send(classImplementationRequest);
const classImplementation = await waitFor((message) => message.id === classImplementationRequest.id);
check(
	Array.isArray(classImplementation.result) && classImplementation.result.some((item) => item.uri?.endsWith('/child_worker.php')),
	'PHP: implementation класса → наследник',
);

const methodImplementationRequest = request('textDocument/implementation', {
	textDocument: { uri: navUri },
	position: { line: 5, character: 15 },
});
send(methodImplementationRequest);
const methodImplementation = await waitFor((message) => message.id === methodImplementationRequest.id);
check(
	Array.isArray(methodImplementation.result) && methodImplementation.result.some((item) => item.uri?.endsWith('/child_worker.php')),
	'PHP: implementation метода → переопределение в наследнике',
);

const narrowText = [
	'<?php',
	'namespace Vendor\\Demo;',
	'',
	'function narrow(mixed $value): void',
	'{',
	'    if ($value instanceof \\Vendor\\Demo\\ParentWorker) {',
	'        $value->work();',
	'    }',
	'}',
	'',
].join('\n');
const narrowUri = pathToFileURL(path.join(site, 'local/php_interface/narrow.php')).toString();
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: narrowUri, languageId: 'php', version: 1, text: narrowText } },
});
await waitFor((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === narrowUri);

const narrowHoverRequest = request('textDocument/hover', {
	textDocument: { uri: narrowUri },
	position: { line: 6, character: 10 },
});
send(narrowHoverRequest);
const narrowHover = await waitFor((message) => message.id === narrowHoverRequest.id);
check(
	String(narrowHover.result?.contents?.value ?? '').replace(/<[^>]+>/g, '').includes('ParentWorker'),
	'PHP: тип переменной сужен внутри instanceof',
);

const narrowTypeRequest = request('textDocument/typeDefinition', {
	textDocument: { uri: narrowUri },
	position: { line: 6, character: 10 },
});
send(narrowTypeRequest);
const narrowType = await waitFor((message) => message.id === narrowTypeRequest.id);
check(
	Array.isArray(narrowType.result) && narrowType.result[0]?.uri?.endsWith('/parent_worker.php'),
	'PHP: typeDefinition учитывает сужение instanceof',
);

const hintText = [
	'<?php',
	'namespace Vendor\\Demo;',
	'',
	'test_helper(5);',
	'test_helper(value: 5);',
	'test_helper($missing);',
	'',
].join('\n');
const hintUri = pathToFileURL(path.join(site, 'local/php_interface/inlay.php')).toString();
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: hintUri, languageId: 'php', version: 1, text: hintText } },
});
await waitFor((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === hintUri);

const hintArgsText = [
	'<?php',
	'namespace Vendor\\Demo;',
	'',
	"run_limit('company', $userId, function (): array {",
	'    return [];',
	'});',
	'',
].join('\n');
const hintArgsUri = pathToFileURL(path.join(site, 'local/php_interface/inlay_args.php')).toString();
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: hintArgsUri, languageId: 'php', version: 1, text: hintArgsText } },
});
await waitFor((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === hintArgsUri);
const hintArgsRequest = request('textDocument/inlayHint', {
	textDocument: { uri: hintArgsUri },
	range: { start: { line: 0, character: 0 }, end: { line: 10, character: 0 } },
});
send(hintArgsRequest);
const hintArgs = await waitFor((message) => message.id === hintArgsRequest.id);
const argHints = Array.isArray(hintArgs.result) ? hintArgs.result : [];
const callLine = hintArgsText.split('\n')[3];
const positions = argHints.map((hint) => `${hint.label}@${hint.position.character}`);
check(
	argHints.length === 3 &&
		argHints[0]?.position?.character === callLine.indexOf("'company'") &&
		argHints[1]?.position?.character === callLine.indexOf('$userId') &&
		argHints[2]?.position?.character === callLine.indexOf('function'),
	`PHP: inlayHint ставится ПЕРЕД аргументом (${positions.join(', ')})`,
);

const hintThisText = [
	'<?php',
	'namespace Vendor\\Demo;',
	'',
	'class HintThis',
	'{',
	'    private int $id = 1;',
	'',
	'    public function run(): void',
	'    {',
	"        run_limit('company', $this->id, function (): array {",
	'            return [];',
	'        });',
	'    }',
	'}',
	'',
].join('\n');
const hintThisUri = pathToFileURL(path.join(site, 'local/php_interface/inlay_this.php')).toString();
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: hintThisUri, languageId: 'php', version: 1, text: hintThisText } },
});
await waitFor((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === hintThisUri);
const hintThisRequest = request('textDocument/inlayHint', {
	textDocument: { uri: hintThisUri },
	range: { start: { line: 0, character: 0 }, end: { line: 20, character: 0 } },
});
send(hintThisRequest);
const hintThis = await waitFor((message) => message.id === hintThisRequest.id);
const thisHints = Array.isArray(hintThis.result) ? hintThis.result : [];
const thisLine = hintThisText.split('\n')[9];
check(
	thisHints.length === 3 &&
		thisHints[1]?.label === 'id: ' &&
		thisHints[1]?.position?.character === thisLine.indexOf('$this->id'),
	'PHP: подпись есть и у аргумента, повторяющего имя параметра ($this->id)',
);

const hintRequest = request('textDocument/inlayHint', {
	textDocument: { uri: hintUri },
	range: { start: { line: 0, character: 0 }, end: { line: 10, character: 0 } },
});
send(hintRequest);
const hintResult = await waitFor((message) => message.id === hintRequest.id);
const hints = Array.isArray(hintResult.result) ? hintResult.result : [];
check(
	hints.length === 2 && hints.every((hint) => hint.label === 'value: ' && hint.kind === 2),
	'PHP: inlayHint подписывает аргументы, кроме именованных',
);
check(
	hints[0]?.position?.line === 3 && hints[1]?.position?.line === 5,
	'PHP: inlayHint приходит в позиции аргумента',
);

const renameText = [
	'<?php',
	'namespace Vendor\\Demo;',
	'',
	'function rename_me(int $value): void',
	'{',
	'    $value = $value + 1;',
	'    echo $value;',
	'}',
	'',
].join('\n');
const renameUri = pathToFileURL(path.join(site, 'local/php_interface/rename.php')).toString();
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: renameUri, languageId: 'php', version: 1, text: renameText } },
});
await waitFor((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === renameUri);

const prepareRenameRequest = request('textDocument/prepareRename', {
	textDocument: { uri: renameUri },
	position: { line: 5, character: 6 },
});
send(prepareRenameRequest);
const prepareRename = await waitFor((message) => message.id === prepareRenameRequest.id);
check(
	prepareRename.result?.placeholder === 'value' && prepareRename.result?.range?.start?.character === 4,
	'PHP: prepareRename для локальной переменной',
);
const prepareRenameEcho = request('textDocument/prepareRename', {
	textDocument: { uri: renameUri },
	position: { line: 6, character: 6 },
});
send(prepareRenameEcho);
const prepareRenameEchoResult = await waitFor((message) => message.id === prepareRenameEcho.id);
check(prepareRenameEchoResult.result === null, 'PHP: prepareRename не для переменной → null');

const renameRequest = request('textDocument/rename', {
	textDocument: { uri: renameUri },
	position: { line: 5, character: 6 },
	newName: 'amount',
});
send(renameRequest);
const renameResult = await waitFor((message) => message.id === renameRequest.id);
const renameEdits = renameResult.result?.changes?.[renameUri] ?? [];
check(renameEdits.length === 4, 'PHP: rename переименовывает параметр и все использования');
check(
	renameEdits.every((edit) => edit.newText === 'amount') &&
		renameEdits.some((edit) => edit.range.start.line === 3),
	'PHP: rename покрывает объявление параметра',
);
const renameStringRequest = request('textDocument/rename', {
	textDocument: { uri: renameUri },
	position: { line: 5, character: 6 },
	newName: 'bad-name',
});
send(renameStringRequest);
const renameStringResult = await waitFor((message) => message.id === renameStringRequest.id);
check(renameStringResult.result === null, 'PHP: rename с недопустимым именем → отказ');

const genericsText = [
	'<?php',
	'namespace Vendor\\Demo;',
	'',
	'function collect(): void',
	'{',
	'    /** @var \\Vendor\\Demo\\ParentWorker[] $workers */',
	'    $workers = [];',
	'    foreach ($workers as $worker) {',
	'        $worker->work();',
	'    }',
	'    $first = $workers[0];',
	'    $first->work();',
	'}',
	'',
].join('\n');
const genericsUri = pathToFileURL(path.join(site, 'local/php_interface/generics.php')).toString();
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: genericsUri, languageId: 'php', version: 1, text: genericsText } },
});
await waitFor((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === genericsUri);

const foreachTypeRequest = request('textDocument/typeDefinition', {
	textDocument: { uri: genericsUri },
	position: { line: 8, character: 10 },
});
send(foreachTypeRequest);
const foreachType = await waitFor((message) => message.id === foreachTypeRequest.id);
check(
	Array.isArray(foreachType.result) && foreachType.result[0]?.uri?.endsWith('/parent_worker.php'),
	'PHP: тип элемента массива в foreach по @var Foo[]',
);

const shapeText = [
	'<?php',
	'namespace Vendor\\Demo;',
	'',
	'class ShapeDemo',
	'{',
	'    /** @var array{ITEMS: \\Vendor\\Demo\\ParentWorker[], COUNT: int} */',
	'    private array $result = [];',
	'',
	'    public function collect(): void',
	'    {',
	"        foreach ($this->result['ITEMS'] as $shapeItem) {",
	'            $shapeItem->work();',
	'        }',
	'    }',
	'}',
	'',
].join('\n');
const shapeUri = pathToFileURL(path.join(site, 'local/php_interface/shape.php')).toString();
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: shapeUri, languageId: 'php', version: 1, text: shapeText } },
});
await waitFor((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === shapeUri);
const shapeTypeRequest = request('textDocument/typeDefinition', {
	textDocument: { uri: shapeUri },
	position: { line: 11, character: 14 },
});
send(shapeTypeRequest);
const shapeType = await waitFor((message) => message.id === shapeTypeRequest.id);
check(
	Array.isArray(shapeType.result) && shapeType.result[0]?.uri?.endsWith('/parent_worker.php'),
	'PHP: тип элемента из array{KEY: Foo[]}',
);

const indexTypeRequest = request('textDocument/typeDefinition', {
	textDocument: { uri: genericsUri },
	position: { line: 11, character: 10 },
});
send(indexTypeRequest);
const indexType = await waitFor((message) => message.id === indexTypeRequest.id);
check(
	Array.isArray(indexType.result) && indexType.result[0]?.uri?.endsWith('/parent_worker.php'),
	'PHP: тип элемента при `$items[0]` по @var Foo[]',
);

const lensPath = path.join(site, 'local/php_interface/parent_worker.php');
const lensUri = pathToFileURL(lensPath).toString();
const lensText = [
	'<?php',
	'namespace Vendor\\Demo;',
	'',
	'class ParentWorker',
	'{',
	'    public function work(): void',
	'    {',
	'    }',
	'}',
	'',
].join('\n');
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: lensUri, languageId: 'php', version: 1, text: lensText } },
});
await waitFor((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === lensUri);

const lensRequest = request('textDocument/codeLens', {
	textDocument: { uri: lensUri },
	range: { start: { line: 0, character: 0 }, end: { line: 20, character: 0 } },
});
send(lensRequest);
const lensResult = await waitFor((message) => message.id === lensRequest.id);
const lenses = Array.isArray(lensResult.result) ? lensResult.result : [];
check(lenses.length === 2, 'PHP: codeLens — наследники класса и переопределение метода');
check(
	lenses[0]?.command?.title === '1 наследник' &&
		lenses[0]?.range?.start?.line < lenses[1]?.range?.start?.line,
	'PHP: codeLens «1 наследник» над классом',
);
check(
	lenses[1]?.command?.title === '1 переопределение' &&
		lenses[1]?.command?.arguments?.[2]?.[0]?.uri?.endsWith('/child_worker.php'),
	'PHP: codeLens «переопределение» ведёт к реализации',
);

const foldingRequest = request('textDocument/foldingRange', { textDocument: { uri: methodUri } });
send(foldingRequest);
const foldingResult = await waitFor((message) => message.id === foldingRequest.id);
const folding = Array.isArray(foldingResult.result) ? foldingResult.result : [];
const classFold = folding.find((item) => item.startLine === 3 && item.endLine === 16);
const methodFold = folding.find((item) => item.startLine === 5 && item.endLine === 15);
check(Boolean(classFold), 'PHP: foldingRange сворачивает тело класса');
check(Boolean(methodFold), 'PHP: foldingRange сворачивает тело метода');
check(
	folding.every((item) => item.endLine > item.startLine),
	'PHP: foldingRange не отдаёт однострочные диапазоны',
);

const findCall = methodText.indexOf('self::find(');
const signatureHelpRequest = request('textDocument/signatureHelp', {
	textDocument: { uri: methodUri },
	position: positionAt(methodText, findCall + 'self::find('.length),
});
send(signatureHelpRequest);
const signatureHelp = await waitFor((message) => message.id === signatureHelpRequest.id);
check(
	signatureHelp.result?.signatures?.[0]?.label?.includes('find') &&
		signatureHelp.result?.signatures?.[0]?.parameters?.length === 2,
	'PHP: signature help с параметрами',
);

const createCall = methodText.indexOf('self::create');
const getDataCall = methodText.indexOf('getData(', createCall);
const inferredHoverRequest = request('textDocument/hover', {
	textDocument: { uri: methodUri },
	position: positionAt(methodText, getDataCall + 2),
});
send(inferredHoverRequest);
const inferredHover = await waitFor((message) => message.id === inferredHoverRequest.id);
// hover приходит с цветными <span>, поэтому сверяем текст без разметки.
const plainHover = (value) => String(value ?? '').replace(/<[^>]+>/g, '');
check(
	plainHover(inferredHover.result?.contents?.value).includes('Item::getData'),
	'PHP: тип переменной выведен из возвращаемого типа метода',
);
const newCall = methodText.indexOf('new ItemTable(');
const newSignatureRequest = request('textDocument/signatureHelp', {
	textDocument: { uri: methodUri },
	position: positionAt(methodText, newCall + 'new ItemTable('.length),
});
send(newSignatureRequest);
const newSignature = await waitFor((message) => message.id === newSignatureRequest.id);
check(
	newSignature.result?.signatures?.[0]?.label?.includes('__construct'),
	'PHP: signatureHelp в new ItemTable( показывает конструктор',
);

const chainCall = methodText.indexOf('getFactory');
const chainHoverRequest = request('textDocument/hover', {
	textDocument: { uri: methodUri },
	position: positionAt(methodText, chainCall + 2),
});
send(chainHoverRequest);
const chainHover = await waitFor((message) => message.id === chainHoverRequest.id);
check(
	chainHover.result?.contents?.value?.includes('getFactory') &&
		chainHover.result?.contents?.value?.includes('ChainContainer'),
	'PHP: hover в цепочке Container::getInstance()->getFactory()',
);
const chainCompletionRequest = request('textDocument/completion', {
	textDocument: { uri: methodUri },
	position: positionAt(methodText, methodText.lastIndexOf('getF') + 'getF'.length),
});
send(chainCompletionRequest);
const chainCompletion = await waitFor((message) => message.id === chainCompletionRequest.id);
console.log('DEBUG chaincomp', JSON.stringify(chainCompletion));
check(
	Array.isArray(chainCompletion.result) && chainCompletion.result.some((item) => item.label === 'getFactory'),
	'PHP: completion в цепочке getInstance()->getF',
);

const fluentText = [
	'<?php',
	'use Vendor\\Demo\\OrmTable;',
	'',
	'$rows = OrmTable::query()',
	"    ->setSelect(['ID'])",
	"    ->where('ID', '=', 1)",
	'    ->',
].join('\n');
const fluentUri = pathToFileURL(ormUsagePath).toString();
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: fluentUri, languageId: 'php', version: 1, text: fluentText } },
});
await waitFor((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === fluentUri);
const fluentCompletionRequest = request('textDocument/completion', {
	textDocument: { uri: fluentUri },
	position: positionAt(fluentText, fluentText.length),
});
send(fluentCompletionRequest);
const fluentCompletion = await waitFor((message) => message.id === fluentCompletionRequest.id);
const fluentLabels = (Array.isArray(fluentCompletion.result) ? fluentCompletion.result : []).map((item) => item.label);
check(
	fluentLabels.includes('setSelect') && fluentLabels.includes('where') && fluentLabels.includes('fetchAll'),
	'PHP: completion в многострочной fluent-цепочке query()->setSelect()->where()->',
);

// Второе звено цепочки после скобочной группы: `(new Foo())->setSelect()->`.
// Раньше такая цепочка обрывалась (0 подсказок) из-за скобок вокруг `new`.
const parenText = [
	'<?php',
	'use Vendor\\Demo\\OrmChildQuery;',
	'',
	'$query = (new OrmChildQuery())',
	"    ->setSelect(['ID'])",
	'    ->',
].join('\n');
const parenUri = pathToFileURL(path.join(site, 'local/php_interface/orm_paren.php')).toString();
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: parenUri, languageId: 'php', version: 1, text: parenText } },
});
await waitFor((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === parenUri);
const parenCompletionRequest = request('textDocument/completion', {
	textDocument: { uri: parenUri },
	position: positionAt(parenText, parenText.length),
});
send(parenCompletionRequest);
const parenCompletion = await waitFor((message) => message.id === parenCompletionRequest.id);
const parenLabels = (Array.isArray(parenCompletion.result) ? parenCompletion.result : []).map((item) => item.label);
check(
	parenLabels.includes('onlyChild') && parenLabels.includes('fetchAll') && parenLabels.includes('setSelect'),
	'PHP: completion во 2-м звене цепочки (new Foo())->setSelect()-> (@return $this + скобки)',
);

// Конструкции PHP вставляются готовым сниппетом: `foreach (...) { ... }`.
const snippetText = '<?php\nfunction run(array $items)\n{\n    fore\n}\n';
const snippetUri = pathToFileURL(path.join(site, 'local/php_interface/snippet.php')).toString();
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: snippetUri, languageId: 'php', version: 1, text: snippetText } },
});
await waitFor((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === snippetUri);
const snippetRequest = request('textDocument/completion', {
	textDocument: { uri: snippetUri },
	position: positionAt(snippetText, snippetText.indexOf('fore') + 'fore'.length),
});
send(snippetRequest);
const snippetCompletion = await waitFor((message) => message.id === snippetRequest.id);
const snippetItem = (Array.isArray(snippetCompletion.result) ? snippetCompletion.result : []).find((item) => item.label === 'foreach');
check(
	Boolean(snippetItem) && String(snippetItem.textEdit?.newText ?? '').includes('{\n'),
	'PHP: foreach подсказывается готовой конструкцией с фигурными скобками',
);

// `return`/`break`/`continue` — тоже готовые инструкции, а не только имена.
const returnText = '<?php\nfunction f(): int\n{\n    ret\n}\n';
const returnUri = pathToFileURL(path.join(site, 'local/php_interface/return.php')).toString();
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: returnUri, languageId: 'php', version: 1, text: returnText } },
});
await waitFor((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === returnUri);
const returnRequest = request('textDocument/completion', {
	textDocument: { uri: returnUri },
	position: positionAt(returnText, returnText.indexOf('ret') + 'ret'.length),
});
send(returnRequest);
const returnCompletion = await waitFor((message) => message.id === returnRequest.id);
const returnItem = (Array.isArray(returnCompletion.result) ? returnCompletion.result : []).find((item) => item.label === 'return');
check(
	Boolean(returnItem) && String(returnItem.textEdit?.newText ?? '').includes('return'),
	'PHP: return подсказывается готовой инструкцией',
);

// Открывающий тег: `<?` даёт варианты `<?php`, `<?=`, `<?` с закрывающим `?>`.
const tagText = '<div class="wrap">\n<';
const tagUri = pathToFileURL(path.join(site, 'local/php_interface/tag.php')).toString();
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: tagUri, languageId: 'php', version: 1, text: tagText } },
});
await waitFor((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === tagUri);
const tagRequest = request('textDocument/completion', {
	textDocument: { uri: tagUri },
	position: positionAt(tagText, tagText.length),
});
send(tagRequest);
const tagCompletion = await waitFor((message) => message.id === tagRequest.id);
const tagItems = Array.isArray(tagCompletion.result) ? tagCompletion.result : [];
const phpTag = tagItems.find((item) => item.label === '<?php');
check(
	Boolean(phpTag) &&
		tagItems.some((item) => item.label === '<?=') &&
		tagItems.some((item) => item.label === '<?') &&
		String(phpTag?.textEdit?.newText ?? '').endsWith('?>'),
	'PHP: на `<` подсказываются `<?php`/`<?=`/`<?` с закрывающим `?>`',
);

const shortTagText = '<div>\n<php';
const shortTagUri = pathToFileURL(path.join(site, 'local/php_interface/tag-short.php')).toString();
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: shortTagUri, languageId: 'php', version: 1, text: shortTagText } },
});
await waitFor((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === shortTagUri);
const shortTagRequest = request('textDocument/completion', {
	textDocument: { uri: shortTagUri },
	position: positionAt(shortTagText, shortTagText.length),
});
send(shortTagRequest);
const shortTagCompletion = await waitFor((message) => message.id === shortTagRequest.id);
check(
	(Array.isArray(shortTagCompletion.result) ? shortTagCompletion.result : []).some((item) => item.label === '<?php'),
	'PHP: `<php` подсказывает `<?php`',
);

// Enum: `->value`/`->name` и значения после `::`.
const enumText = '<?php\nuse Vendor\\Demo\\Status;\n\n$status = Status::Active;\n$status->\n';
const enumUri = pathToFileURL(path.join(site, 'local/php_interface/enum.php')).toString();
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: enumUri, languageId: 'php', version: 1, text: enumText } },
});
await waitFor((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === enumUri);
const enumRequest = request('textDocument/completion', {
	textDocument: { uri: enumUri },
	position: positionAt(enumText, enumText.length),
});
send(enumRequest);
const enumCompletion = await waitFor((message) => message.id === enumRequest.id);
const enumLabels = (Array.isArray(enumCompletion.result) ? enumCompletion.result : []).map((item) => item.label);
check(
	enumLabels.includes('value') && enumLabels.includes('name'),
	`PHP: enum — после $status-> подсказываются value/name (${enumLabels.join(', ')})`,
);

const enumStaticText = '<?php\nuse Vendor\\Demo\\Status;\n\nStatus::\n';
const enumStaticUri = pathToFileURL(path.join(site, 'local/php_interface/enum-static.php')).toString();
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: enumStaticUri, languageId: 'php', version: 1, text: enumStaticText } },
});
await waitFor((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === enumStaticUri);
const enumStaticRequest = request('textDocument/completion', {
	textDocument: { uri: enumStaticUri },
	position: positionAt(enumStaticText, enumStaticText.length),
});
send(enumStaticRequest);
const enumStaticCompletion = await waitFor((message) => message.id === enumStaticRequest.id);
const enumCase = (Array.isArray(enumStaticCompletion.result) ? enumStaticCompletion.result : []).find((item) => item.label === 'Active');
check(Boolean(enumCase) && enumCase.kind === 20, 'PHP: enum — после `Status::` подсказывается значение Active');

// В HTML-разметке шаблона PHP-подсказок быть не должно: там атрибуты и текст.
const markupText = '<?php $x = 1; ?>\n<div class="Te"></div>\n';
const markupUri = pathToFileURL(path.join(site, 'local/php_interface/markup.php')).toString();
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: markupUri, languageId: 'php', version: 1, text: markupText } },
});
await waitFor((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === markupUri);
const markupRequest = request('textDocument/completion', {
	textDocument: { uri: markupUri },
	position: positionAt(markupText, markupText.indexOf('class="Te') + 'class="Te'.length),
});
send(markupRequest);
const markupCompletion = await waitFor((message) => message.id === markupRequest.id);
check(
	(Array.isArray(markupCompletion.result) ? markupCompletion.result : []).length === 0,
	'PHP: в HTML-разметке шаблона нет PHP-подсказок',
);

// Hover в разметке не должен показывать описания конструкций PHP (`class`, `for`).
const markupHoverRequest = request('textDocument/hover', {
	textDocument: { uri: markupUri },
	position: positionAt(markupText, markupText.indexOf('class="Te') + 2),
});
send(markupHoverRequest);
const markupHover = await waitFor((message) => message.id === markupHoverRequest.id);
check(
	markupHover.result === null || markupHover.result === undefined,
	'PHP: в HTML-разметке hover по `class` не показывает подсказку PHP',
);

// Переход из разметки тоже не должен искать PHP-объявления.
const markupDefinitionRequest = request('textDocument/definition', {
	textDocument: { uri: markupUri },
	position: positionAt(markupText, markupText.indexOf('class="Te') + 2),
});
send(markupDefinitionRequest);
const markupDefinition = await waitFor((message) => message.id === markupDefinitionRequest.id);
check(
	Array.isArray(markupDefinition.result) && markupDefinition.result.length === 0,
	'PHP: в HTML-разметке definition по `class` не уходит в PHP-индекс',
);

// JS: встроенные объекты, их подписи параметров и методы на литералах.
const nativeText = ['JSON.stringify({ a: 1 });', 'JSON.', "'abc'.replace("].join('\n');
const nativeUri = pathToFileURL(path.join(site, 'local/js/app/native.js')).toString();
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: nativeUri, languageId: 'javascript', version: 1, text: nativeText } },
});
await waitFor((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === nativeUri);
const jsonCompletionRequest = request('textDocument/completion', {
	textDocument: { uri: nativeUri },
	position: positionAt(nativeText, nativeText.indexOf('JSON.') + 'JSON.'.length),
});
send(jsonCompletionRequest);
const jsonCompletion = await waitFor((message) => message.id === jsonCompletionRequest.id);
check(
	(Array.isArray(jsonCompletion.result) ? jsonCompletion.result : []).some((item) => item.label === 'stringify'),
	'JS: completion после JSON. → stringify',
);

const jsonSignatureRequest = request('textDocument/signatureHelp', {
	textDocument: { uri: nativeUri },
	position: positionAt(nativeText, nativeText.indexOf('JSON.stringify(') + 'JSON.stringify('.length),
});
send(jsonSignatureRequest);
const jsonSignature = await waitFor((message) => message.id === jsonSignatureRequest.id);
check(
	String(jsonSignature.result?.signatures?.[0]?.label ?? '').includes('value'),
	'JS: подпись параметров у JSON.stringify(',
);

const literalSignatureRequest = request('textDocument/signatureHelp', {
	textDocument: { uri: nativeUri },
	position: positionAt(nativeText, nativeText.indexOf("'abc'.replace(") + "'abc'.replace(".length),
});
send(literalSignatureRequest);
const literalSignature = await waitFor((message) => message.id === literalSignatureRequest.id);
check(
	String(literalSignature.result?.signatures?.[0]?.label ?? '').includes('replaceValue'),
	"JS: подпись параметров у 'строка'.replace(",
);

const elementText = "document.querySelector('.x').";
const elementUri = pathToFileURL(path.join(site, 'local/js/app/element.js')).toString();
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: elementUri, languageId: 'javascript', version: 1, text: elementText } },
});
await waitFor((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === elementUri);
const elementRequest = request('textDocument/completion', {
	textDocument: { uri: elementUri },
	position: positionAt(elementText, elementText.length),
});
send(elementRequest);
const elementCompletion = await waitFor((message) => message.id === elementRequest.id);
check(
	(Array.isArray(elementCompletion.result) ? elementCompletion.result : []).some((item) => item.label === 'addEventListener'),
	'JS: completion после document.querySelector(...). → методы элемента',
);

const localFnText = 'function showUser(id, role) {}\nshowUser(';
const localFnUri = pathToFileURL(path.join(site, 'local/js/app/localfn.js')).toString();
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: localFnUri, languageId: 'javascript', version: 1, text: localFnText } },
});
await waitFor((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === localFnUri);
const localFnRequest = request('textDocument/signatureHelp', {
	textDocument: { uri: localFnUri },
	position: positionAt(localFnText, localFnText.length),
});
send(localFnRequest);
const localFnSignature = await waitFor((message) => message.id === localFnRequest.id);
check(
	String(localFnSignature.result?.signatures?.[0]?.label ?? '') === 'showUser(id, role)',
	'JS: подпись параметров у функции из этого же файла',
);

// DOM-переменная: `const el = document.createElement(...)` → методы элемента.
const domText = "const overlay = document.createElement('div');\noverlay.";
const domUri = pathToFileURL(path.join(site, 'local/js/app/dom.js')).toString();
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: domUri, languageId: 'javascript', version: 1, text: domText } },
});
await waitFor((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === domUri);
const domCompletionRequest = request('textDocument/completion', {
	textDocument: { uri: domUri },
	position: positionAt(domText, domText.length),
});
send(domCompletionRequest);
const domCompletion = await waitFor((message) => message.id === domCompletionRequest.id);
check(
	(Array.isArray(domCompletion.result) ? domCompletion.result : []).some((item) => item.label === 'setAttribute'),
	'JS: completion после переменной-элемента (document.createElement)',
);

const domSigText = "const overlay = document.createElement('div');\noverlay.setAttribute(";
const domSigUri = pathToFileURL(path.join(site, 'local/js/app/dom-sig.js')).toString();
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: domSigUri, languageId: 'javascript', version: 1, text: domSigText } },
});
await waitFor((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === domSigUri);
const domSigRequest = request('textDocument/signatureHelp', {
	textDocument: { uri: domSigUri },
	position: positionAt(domSigText, domSigText.length),
});
send(domSigRequest);
const domSig = await waitFor((message) => message.id === domSigRequest.id);
check(
	String(domSig.result?.signatures?.[0]?.label ?? '') === 'setAttribute(name: string, value: string)',
	'JS: подпись параметров у overlay.setAttribute(',
);

// Inlay hints: имена параметров прямо в вызове (как в PHP).
const inlayText = "const overlay = document.createElement('div');\noverlay.setAttribute('role', 'alertdialog');\n";
const inlayUri = pathToFileURL(path.join(site, 'local/js/app/inlay.js')).toString();
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: inlayUri, languageId: 'javascript', version: 1, text: inlayText } },
});
await waitFor((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === inlayUri);
const inlayRequest = request('textDocument/inlayHint', {
	textDocument: { uri: inlayUri },
	range: {
		start: { line: 0, character: 0 },
		end: { line: 2, character: 0 },
	},
});
send(inlayRequest);
const inlay = await waitFor((message) => message.id === inlayRequest.id);
const inlayLabels = (Array.isArray(inlay.result) ? inlay.result : []).map((hint) => String(hint.label ?? '').trim());
check(
	inlayLabels.includes('name:') && inlayLabels.includes('value:'),
	'JS: inlay hints с именами параметров в overlay.setAttribute(',
);
const membersText = '<?php\nnamespace Vendor\\Demo;\nclass HoverMembers\n{\n    private const LIMIT = 10;\n    private ?string $cache;\n}\n';
const membersUri = pathToFileURL(membersPath).toString();
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: membersUri, languageId: 'php', version: 1, text: membersText } },
});
await waitFor((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === membersUri);
for (const [needle, expected, label] of [
	['LIMIT', 'константа', 'PHP: hover объявления константы'],
	['$cache', 'свойство', 'PHP: hover объявления свойства'],
]) {
	const offset = membersText.indexOf(needle) + (needle.startsWith('$') ? 2 : 2);
	const memberHoverRequest = request('textDocument/hover', {
		textDocument: { uri: membersUri },
		position: positionAt(membersText, offset),
	});
	send(memberHoverRequest);
	const memberHover = await waitFor((message) => message.id === memberHoverRequest.id);
	check(memberHover.result?.contents?.value?.includes(expected), label);
}

// JS: сигнатура и параметры в hover/signature help.
const demoUri = pathToFileURL(path.join(site, 'local/js/demo/action.js')).toString();
const demoText = "BX.Demo.runAction('test', {\n\tmode: 'ajax',\n});\n";
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: demoUri, languageId: 'javascript', version: 1, text: demoText } },
});
await waitFor((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === demoUri);
const demoCall = demoText.indexOf('BX.Demo.runAction');
const hoverRequest = request('textDocument/hover', {
	textDocument: { uri: demoUri },
	position: positionAt(demoText, demoCall + 'BX.Demo.'.length + 2),
});
send(hoverRequest);
const demoHover = await waitFor((message) => message.id === hoverRequest.id);
check(
	demoHover.result?.contents?.value?.includes('Параметры') &&
		demoHover.result?.contents?.value?.includes('string'),
	'JS: hover с таблицей параметров и типами',
);
const signatureRequest = request('textDocument/signatureHelp', {
	textDocument: { uri: demoUri },
	position: positionAt(demoText, demoCall + 'BX.Demo.runAction('.length),
});
send(signatureRequest);
const demoSignature = await waitFor((message) => message.id === signatureRequest.id);
check(
	demoSignature.result?.signatures?.[0]?.parameters?.length === 2,
	'JS: signature help для BX.ajax-подобного метода',
);

// PHP-иерархия: методы/свойства из traits и интерфейсов.
const articleText = [
	'<?php',
	'namespace Vendor\\Demo;',
	'',
	'class Article implements MetaInterface',
	'{',
	'    use HasMeta;',
	'',
	'    public function foo(): void',
	'    {',
	'        $this->meta();',
	'        $this->describe();',
	'        $this->title;',
	'        self::KIND;',
	'    }',
	'}',
	'',
].join('\n');
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: pathToFileURL(articlePath).toString(), languageId: 'php', version: 1, text: articleText } },
});
await waitFor((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === pathToFileURL(articlePath).toString());
const articleUri = pathToFileURL(articlePath).toString();
const traitHoverRequest = request('textDocument/hover', {
	textDocument: { uri: articleUri },
	position: positionAt(articleText, articleText.indexOf('$this->meta') + '$this->met'.length),
});
send(traitHoverRequest);
const traitHover = await waitFor((message) => message.id === traitHoverRequest.id);
check(traitHover.result?.contents?.value?.includes('meta'), 'PHP: hover метода из trait');
const traitDefinitionRequest = request('textDocument/definition', {
	textDocument: { uri: articleUri },
	position: positionAt(articleText, articleText.indexOf('$this->meta') + '$this->met'.length),
});
send(traitDefinitionRequest);
const traitDefinition = await waitFor((message) => message.id === traitDefinitionRequest.id);
check(
	traitDefinition.result?.[0]?.uri?.endsWith('/has_meta.php'),
	'PHP: переход к методу trait',
);
const interfaceCompletionRequest = request('textDocument/completion', {
	textDocument: { uri: articleUri },
	position: positionAt(articleText, articleText.indexOf('$this->describe') + '$this->des'.length),
});
send(interfaceCompletionRequest);
const interfaceCompletion = await waitFor((message) => message.id === interfaceCompletionRequest.id);
check(
	Array.isArray(interfaceCompletion.result) && interfaceCompletion.result.some((item) => item.label === 'describe'),
	'PHP: completion метода интерфейса через реализующий класс',
);
const propertyHoverRequest = request('textDocument/hover', {
	textDocument: { uri: articleUri },
	position: positionAt(articleText, articleText.indexOf('$this->title') + '$this->title'.length - 1),
});
send(propertyHoverRequest);
const propertyHover = await waitFor((message) => message.id === propertyHoverRequest.id);
check(propertyHover.result?.contents?.value?.includes('title'), 'PHP: hover свойства из trait');
const constantCompletionRequest = request('textDocument/completion', {
	textDocument: { uri: articleUri },
	position: positionAt(articleText, articleText.indexOf('self::KIND') + 'self::K'.length),
});
send(constantCompletionRequest);
const constantCompletion = await waitFor((message) => message.id === constantCompletionRequest.id);
check(
	Array.isArray(constantCompletion.result) && constantCompletion.result.some((item) => item.label === 'KIND'),
	'PHP: completion константы интерфейса',
);

// PHP: глобальные функции/константы и hover объявления унаследованного метода.
const globalText = [
	'<?php',
	'$x = test_helper(',
	'TEST_FLAG;',
	'',
].join('\n');
const globalUri = pathToFileURL(path.join(site, 'local/php_interface/global.php')).toString();
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: globalUri, languageId: 'php', version: 1, text: globalText } },
});
await waitFor((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === globalUri);
const helperCall = globalText.indexOf('test_helper');
const helperHoverRequest = request('textDocument/hover', {
	textDocument: { uri: globalUri },
	position: positionAt(globalText, helperCall + 2),
});
send(helperHoverRequest);
const helperHover = await waitFor((message) => message.id === helperHoverRequest.id);
check(
	helperHover.result?.contents?.value?.includes('глобальная функция') &&
		helperHover.result?.contents?.value?.includes('value'),
	'PHP: hover глобальной функции',
);
const helperCompletionRequest = request('textDocument/completion', {
	textDocument: { uri: globalUri },
	position: positionAt(globalText, helperCall + 'test_he'.length),
});
send(helperCompletionRequest);
const helperCompletion = await waitFor((message) => message.id === helperCompletionRequest.id);
check(
	Array.isArray(helperCompletion.result) && helperCompletion.result.some((item) => item.label === 'test_helper'),
	'PHP: completion глобальной функции',
);
const helperDefinitionRequest = request('textDocument/definition', {
	textDocument: { uri: globalUri },
	position: positionAt(globalText, helperCall + 2),
});
send(helperDefinitionRequest);
const helperDefinition = await waitFor((message) => message.id === helperDefinitionRequest.id);
check(
	helperDefinition.result?.[0]?.uri?.endsWith('/functions.php'),
	'PHP: definition глобальной функции',
);
const helperSignatureRequest = request('textDocument/signatureHelp', {
	textDocument: { uri: globalUri },
	position: positionAt(globalText, helperCall + 'test_helper('.length),
});
send(helperSignatureRequest);
const helperSignature = await waitFor((message) => message.id === helperSignatureRequest.id);
check(
	helperSignature.result?.signatures?.[0]?.label?.includes('test_helper') &&
		helperSignature.result?.signatures?.[0]?.parameters?.length === 1,
	'PHP: signature help глобальной функции',
);
const constantOffset = globalText.indexOf('TEST_FLAG');
const constantHoverRequest = request('textDocument/hover', {
	textDocument: { uri: globalUri },
	position: positionAt(globalText, constantOffset + 2),
});
send(constantHoverRequest);
const constantHover = await waitFor((message) => message.id === constantHoverRequest.id);
check(
	constantHover.result?.contents?.value?.includes('глобальная константа'),
	'PHP: hover глобальной константы',
);

const functionSymbolRequest = request('workspace/symbol', { query: 'test_helper' });
send(functionSymbolRequest);
const functionSymbols = await waitFor((message) => message.id === functionSymbolRequest.id);
check(
	Array.isArray(functionSymbols.result) &&
		functionSymbols.result.some((item) => item.name === 'test_helper' && item.kind === 12),
	'PHP: workspace/symbol находит глобальную функцию',
);
const functionDocSymbolRequest = request('textDocument/documentSymbol', {
	textDocument: { uri: pathToFileURL(functionsPath).toString() },
});
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: {
		textDocument: {
			uri: pathToFileURL(functionsPath).toString(),
			languageId: 'php',
			version: 1,
			text: '<?php\n',
		},
	},
});
send(functionDocSymbolRequest);
const functionDocSymbols = await waitFor((message) => message.id === functionDocSymbolRequest.id);
check(
	Array.isArray(functionDocSymbols.result) &&
		functionDocSymbols.result.some((item) => item.name === 'test_helper()') &&
		functionDocSymbols.result.some((item) => item.name === 'TEST_FLAG'),
	'PHP: documentSymbol включает функцию и константу',
);

const childText = [
	'<?php',
	'namespace Vendor\\Demo;',
	'',
	'class ChildWorker extends ParentWorker',
	'{',
	'    public function work(): void',
	'    {',
	'    }',
	'}',
	'',
].join('\n');
const childUri = pathToFileURL(childPath).toString();
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: childUri, languageId: 'php', version: 1, text: childText } },
});
await waitFor((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === childUri);
const workOffset = childText.indexOf('function work');
const declarationRequest = request('textDocument/hover', {
	textDocument: { uri: childUri },
	position: positionAt(childText, workOffset + 'function wor'.length),
});
send(declarationRequest);
const declarationHover = await waitFor((message) => message.id === declarationRequest.id);
check(
	declarationHover.result?.contents?.value?.includes('Выполняет работу компонента') &&
		declarationHover.result?.contents?.value?.includes('Переопределяет'),
	'PHP: hover объявления подхватывает doc родителя',
);

// CodeLens над переопределением: чей метод и переход к объявлению родителя.
const overrideLensRequest = request('textDocument/codeLens', {
	textDocument: { uri: childUri },
	range: { start: { line: 0, character: 0 }, end: { line: 20, character: 0 } },
});
send(overrideLensRequest);
const overrideLensResult = await waitFor((message) => message.id === overrideLensRequest.id);
const childLenses = Array.isArray(overrideLensResult.result) ? overrideLensResult.result : [];
const overrideLens = childLenses.find((item) => item.command?.title === 'переопределяет ParentWorker::work()');
check(Boolean(overrideLens), 'PHP: codeLens «переопределяет Предок::метод()» над объявлением');
check(
	overrideLens?.command?.arguments?.[2]?.[0]?.uri?.endsWith('/parent_worker.php'),
	'PHP: codeLens переопределения ведёт к методу родителя',
);

// PHP: $arResult в шаблоне компонента.
const resultUri = pathToFileURL(path.join(componentPath, 'templates/.default/template-result.php')).toString();
const resultText = '<?php\n$arResult[\'ITEM\'];\n';
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: resultUri, languageId: 'php', version: 1, text: resultText } },
});
await waitFor((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === resultUri);
const resultHoverRequest = request('textDocument/hover', {
	textDocument: { uri: resultUri },
	position: positionAt(resultText, resultText.indexOf('$arResult') + 3),
});
send(resultHoverRequest);
const resultHover = await waitFor((message) => message.id === resultHoverRequest.id);
check(resultHover.result?.contents?.value?.includes('результат компонента'), 'PHP: hover $arResult');
const resultCompletionRequest = request('textDocument/completion', {
	textDocument: { uri: resultUri },
	position: positionAt(resultText, resultText.indexOf("$arResult['") + "$arResult['".length),
});
send(resultCompletionRequest);
const resultCompletion = await waitFor((message) => message.id === resultCompletionRequest.id);
check(
	Array.isArray(resultCompletion.result) &&
		resultCompletion.result.some((item) => item.label === 'ITEMS') &&
		resultCompletion.result.some((item) => item.label === 'TITLE') &&
		resultCompletion.result.some((item) => item.label === 'DYNAMIC_KEY') &&
		resultCompletion.result.some((item) => item.label === 'CHAIN_KEY'),
	'PHP: completion ключей $arResult (включая @return array{…}, цепочки и локальные)',
);

// JS: ES-класс, this.* и .d.ts-подобные члены.
const classUri = pathToFileURL(classJs).toString();
const classText = 'class Profile {\n\t/** Выполняет действие. */\n\texecute(name) {}\n\trun() {\n\t\tthis.exec\n\t}\n}\nconst p = new Profile();\np.exec\nnew Profile().exec\n';
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: classUri, languageId: 'javascript', version: 1, text: classText } },
});
await waitFor((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === classUri);
const thisCallOffset = classText.indexOf('this.exec');
const jsThisCompletionRequest = request('textDocument/completion', {
	textDocument: { uri: classUri },
	position: positionAt(classText, thisCallOffset + 'this.exec'.length),
});
send(jsThisCompletionRequest);
const jsThisCompletion = await waitFor((message) => message.id === jsThisCompletionRequest.id);
check(
	Array.isArray(jsThisCompletion.result) && jsThisCompletion.result.some((item) => item.label === 'execute'),
	'JS: completion this.exec → execute в ES-классе',
);
const methodCallOffset = classText.indexOf('execute(name)') + 2;
const classHoverRequest = request('textDocument/hover', {
	textDocument: { uri: classUri },
	position: positionAt(classText, methodCallOffset),
});
send(classHoverRequest);
const classHover = await waitFor((message) => message.id === classHoverRequest.id);
check(classHover.result?.contents?.value?.includes('Profile.execute'), 'JS: hover метода ES-класса');
const inferredCompletionRequest = request('textDocument/completion', {
	textDocument: { uri: classUri },
	position: positionAt(classText, classText.lastIndexOf('p.exec') + 'p.exec'.length),
});
send(inferredCompletionRequest);
const inferredCompletion = await waitFor((message) => message.id === inferredCompletionRequest.id);
check(
	Array.isArray(inferredCompletion.result) && inferredCompletion.result.some((item) => item.label === 'execute'),
	'JS: completion метода через const p = new Profile()',
);
const directCompletionRequest = request('textDocument/completion', {
	textDocument: { uri: classUri },
	position: positionAt(classText, classText.lastIndexOf('new Profile().exec') + 'new Profile().exec'.length),
});
send(directCompletionRequest);
const directCompletion = await waitFor((message) => message.id === directCompletionRequest.id);
check(
	Array.isArray(directCompletion.result) && directCompletion.result.some((item) => item.label === 'execute'),
	'JS: completion метода через new Profile().',
);

// JS: import-алиасы, относительные модули и node_modules/@types.
const moduleFile = path.join(moduleDir, 'main.js');
const moduleText = "import { Helper as H } from './dep.js';\nimport * as NS from './dep.js';\nimport { Reexported } from './barrel.js';\nnew H();\nH.\nNS.Helper;\nnew Reexported();\nimport { Foo } from 'foo';\nimport { Helper as AliasHelper } from '@app/dep.js';\n/** @type {Helper} */\nconst docTyped = makeHelper();\ndocTyped.\nnew Foo();\nnew Fo\nnew AliasHelper();\nBX.\nBX.UI.Button({\nBX.UI.Typed({\nconst made = BX.Demo.create();\nmade.\n";
const moduleUri = pathToFileURL(moduleFile).toString();
writeFileSync(moduleFile, moduleText);
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: moduleUri, languageId: 'javascript', version: 1, text: moduleText } },
});
await waitFor((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === moduleUri);
const aliasOffset = moduleText.indexOf('new H') + 4;
const moduleHoverRequest = request('textDocument/hover', {
	textDocument: { uri: moduleUri },
	position: positionAt(moduleText, aliasOffset),
});
send(moduleHoverRequest);
const moduleHover = await waitFor((message) => message.id === moduleHoverRequest.id);
check(
	moduleHover.result?.contents?.value?.includes('dep.js') &&
		moduleHover.result?.contents?.value?.includes('Helper'),
	'JS: hover import-алиаса из относительного модуля',
);
const moduleDefinitionRequest = request('textDocument/definition', {
	textDocument: { uri: moduleUri },
	position: positionAt(moduleText, aliasOffset),
});
send(moduleDefinitionRequest);
const moduleDefinition = await waitFor((message) => message.id === moduleDefinitionRequest.id);
check(moduleDefinition.result?.[0]?.uri?.endsWith('/dep.js'), 'JS: definition import-алиаса');
const typesOffset = moduleText.indexOf('new Foo') + 4;
const typesHoverRequest = request('textDocument/hover', {
	textDocument: { uri: moduleUri },
	position: positionAt(moduleText, typesOffset),
});
send(typesHoverRequest);
const typesHover = await waitFor((message) => message.id === typesHoverRequest.id);
check(
	typesHover.result?.contents?.value?.includes('@types/foo') &&
		typesHover.result?.contents?.value?.includes('Foo'),
	'JS: hover декларации из node_modules/@types',
);
const tsconfigOffset = moduleText.indexOf('new AliasHelper') + 4;
const tsconfigHoverRequest = request('textDocument/hover', {
	textDocument: { uri: moduleUri },
	position: positionAt(moduleText, tsconfigOffset),
});
send(tsconfigHoverRequest);
const tsconfigHover = await waitFor((message) => message.id === tsconfigHoverRequest.id);
check(
	tsconfigHover.result?.contents?.value?.includes('dep.js') &&
		tsconfigHover.result?.contents?.value?.includes('Helper'),
	'JS: hover import-алиаса из tsconfig paths',
);
const docTypedCompletionRequest = request('textDocument/completion', {
	textDocument: { uri: moduleUri },
	position: positionAt(moduleText, moduleText.indexOf('docTyped.') + 'docTyped.'.length),
});
send(docTypedCompletionRequest);
const docTypedCompletion = await waitFor((message) => message.id === docTypedCompletionRequest.id);
check(
	Array.isArray(docTypedCompletion.result) && docTypedCompletion.result.some((item) => item.label === 'run'),
	'JS: completion по JSDoc @type',
);
const bxCompletionRequest = request('textDocument/completion', {
	textDocument: { uri: moduleUri },
	position: positionAt(moduleText, moduleText.indexOf('BX.\n') + 'BX.'.length),
});
send(bxCompletionRequest);
const bxCompletion = await waitFor((message) => message.id === bxCompletionRequest.id);
check(
	Array.isArray(bxCompletion.result) &&
		bxCompletion.result.some((item) => item.label === 'Fake149') &&
		bxCompletion.result.some((item) => item.label === 'UI'),
	'JS: BX. показывает все сегменты без лимита 100',
);
const objectKeysRequest = request('textDocument/completion', {
	textDocument: { uri: moduleUri },
	position: positionAt(moduleText, moduleText.lastIndexOf('BX.UI.Button({') + 'BX.UI.Button({'.length),
});
send(objectKeysRequest);
const objectKeys = await waitFor((message) => message.id === objectKeysRequest.id);
check(
	Array.isArray(objectKeys.result) && objectKeys.result.some((item) => item.label === 'size'),
	'JS: ключи объекта в BX.UI.Button({ … })',
);
const typedKeysRequest = request('textDocument/completion', {
	textDocument: { uri: moduleUri },
	position: positionAt(moduleText, moduleText.lastIndexOf('BX.UI.Typed({') + 'BX.UI.Typed({'.length),
});
send(typedKeysRequest);
const typedKeys = await waitFor((message) => message.id === typedKeysRequest.id);
const typedLabels = (typedKeys.result ?? []).map((item) => item.label);
check(
	typedLabels.includes('size') && typedLabels.includes('color') && typedLabels.includes('icon'),
	'JS: ключи из TS-типа (extends + собственные)',
);
const newCompletionRequest = request('textDocument/completion', {
	textDocument: { uri: moduleUri },
	position: positionAt(moduleText, moduleText.lastIndexOf('new Fo') + 'new Fo'.length),
});
send(newCompletionRequest);
const newCompletion = await waitFor((message) => message.id === newCompletionRequest.id);
check(
	Array.isArray(newCompletion.result) && newCompletion.result.some((item) => item.label === 'Foo'),
	'JS: completion импортированного класса после new',
);
const memberCompletionRequest = request('textDocument/completion', {
	textDocument: { uri: moduleUri },
	position: positionAt(moduleText, moduleText.indexOf('H.') + 'H.'.length),
});
send(memberCompletionRequest);
const memberCompletion = await waitFor((message) => message.id === memberCompletionRequest.id);
check(
	Array.isArray(memberCompletion.result) && memberCompletion.result.some((item) => item.label === 'run'),
	'JS: completion методов импортированного класса',
);
const namespaceOffset = moduleText.indexOf('NS.Helper') + 'NS.'.length;
const namespaceHoverRequest = request('textDocument/hover', {
	textDocument: { uri: moduleUri },
	position: positionAt(moduleText, namespaceOffset),
});
send(namespaceHoverRequest);
const namespaceHover = await waitFor((message) => message.id === namespaceHoverRequest.id);
check(
	namespaceHover.result?.contents?.value?.includes('Helper') &&
		namespaceHover.result?.contents?.value?.includes('dep.js'),
	'JS: hover члена namespace-импорта',
);
const reexportOffset = moduleText.indexOf('Reexported') + 2;
const reexportHoverRequest = request('textDocument/hover', {
	textDocument: { uri: moduleUri },
	position: positionAt(moduleText, reexportOffset),
});
send(reexportHoverRequest);
const reexportHover = await waitFor((message) => message.id === reexportHoverRequest.id);
check(
	reexportHover.result?.contents?.value?.includes('Helper') &&
		reexportHover.result?.contents?.value?.includes('dep.js'),
	'JS: hover re-export-алиаса',
);

// JS: локальные переменные несохранённого документа.
const jsLocalText = 'function demo(param) {\n\tconst localValue = 1;\n\tlocalVa\n}\n';
const jsLocalUri = pathToFileURL(path.join(site, 'local/js/app/local.js')).toString();
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: jsLocalUri, languageId: 'javascript', version: 1, text: jsLocalText } },
});
const jsLocalRequest = request('textDocument/completion', {
	textDocument: { uri: jsLocalUri },
	position: { line: 2, character: jsLocalText.split('\n')[2].indexOf('localVa') + 'localVa'.length },
});
send(jsLocalRequest);
const jsLocalResult = await waitFor((message) => message.id === jsLocalRequest.id);
check(
	Array.isArray(jsLocalResult.result) && jsLocalResult.result.some((item) => item.label === 'localValue'),
	'JS: локальная переменная до сохранения',
);

// JS: локальные переменные ограничены текущей функцией.
const jsScopeText = 'function a() { const alpha = 1; }\nfunction b() { const beta = 2; be }\n';
const jsScopeUri = pathToFileURL(path.join(site, 'local/js/app/scope.js')).toString();
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: jsScopeUri, languageId: 'javascript', version: 1, text: jsScopeText } },
});
const jsScopeRequest = request('textDocument/completion', {
	textDocument: { uri: jsScopeUri },
	position: { line: 1, character: jsScopeText.split('\n')[1].indexOf('be') + 2 },
});
send(jsScopeRequest);
const jsScopeResult = await waitFor((message) => message.id === jsScopeRequest.id);
const jsScopeLabels = (jsScopeResult.result ?? []).map((item) => item.label);
check(jsScopeLabels.includes('beta') && !jsScopeLabels.includes('alpha'), 'JS: переменные только из текущей функции');

// PHP: переменные ограничены текущей функцией.
const scopeText = '<?php\nfunction a() { $alpha = 1; }\nfunction b() { $beta = 2; $ }\n';
const scopeUri = pathToFileURL(path.join(site, 'scope.php')).toString();
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: scopeUri, languageId: 'php', version: 1, text: scopeText } },
});
const scopeRequest = request('textDocument/completion', {
	textDocument: { uri: scopeUri },
	position: { line: 2, character: scopeText.split('\n')[2].lastIndexOf('$') + 1 },
});
send(scopeRequest);
const scopeResult = await waitFor((message) => message.id === scopeRequest.id);
const scopeLabels = (scopeResult.result ?? []).map((item) => item.label);
check(!scopeLabels.includes('$alpha') && scopeLabels.includes('$beta'), 'PHP: переменные только из текущей функции');

// PHP: переменные из несохранённого документа и untitled (без индекса).
const unsavedText = '<?php\n$order = [];\n$ord';
for (const [uri, label] of [
	[pathToFileURL(path.join(site, 'public-page.php')).toString(), 'несохранённый файл в корне'],
	['untitled:Untitled-1', 'untitled'],
]) {
	send({
		jsonrpc: '2.0',
		method: 'textDocument/didOpen',
		params: { textDocument: { uri, languageId: 'php', version: 1, text: unsavedText } },
	});
	const varRequest = request('textDocument/completion', {
		textDocument: { uri },
		position: { line: 2, character: unsavedText.split('\n')[2].length },
	});
	send(varRequest);
	const varResult = await waitFor((message) => message.id === varRequest.id);
	const varLabels = (varResult.result ?? []).map((item) => item.label);
	check(varLabels.includes('$order'), `PHP: локальная переменная (${label})`);
	const hoverRequest = request('textDocument/hover', {
		textDocument: { uri },
		position: { line: 1, character: 2 },
	});
	send(hoverRequest);
	const hoverResult = await waitFor((message) => message.id === hoverRequest.id);
	check(
		/локальная переменная/i.test(String(hoverResult.result?.contents?.value ?? '')),
		`PHP: hover переменной (${label})`,
	);
}

const madeCompletionRequest = request('textDocument/completion', {
	textDocument: { uri: moduleUri },
	position: positionAt(moduleText, moduleText.lastIndexOf('made.') + 'made.'.length),
});
send(madeCompletionRequest);
const madeCompletion = await waitFor((message) => message.id === madeCompletionRequest.id);
console.error('MADE', JSON.stringify((madeCompletion.result ?? []).map((item) => item.label)));
check(
	Array.isArray(madeCompletion.result) && madeCompletion.result.some((item) => item.label === 'run'),
	'JS: тип переменной из @returns фабрики',
);

const callUri = pathToFileURL(methodFilePath).toString();
const callText = [
	'<?php',
	'namespace Vendor\\Demo;',
	'',
	'class ItemTable',
	'{',
	'    public static function find(): ?static',
	'    {',
	'        return null;',
	'    }',
	'',
	'    public static function getMap(): array',
	'    {',
	'        return [];',
	'    }',
	'}',
	'',
].join('\n');
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: callUri, languageId: 'php', version: 1, text: callText } },
});
await waitFor((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === callUri);
const prepareCallsRequest = request('textDocument/prepareCallHierarchy', {
	textDocument: { uri: callUri },
	position: { line: 10, character: 28 },
});
send(prepareCallsRequest);
const prepareCalls = await waitFor((message) => message.id === prepareCallsRequest.id);
const callItem = prepareCalls.result?.[0];
check(callItem?.name === 'getMap' && callItem?.kind === 6, 'PHP: prepareCallHierarchy → метод');
const incomingCallsRequest = request('callHierarchy/incomingCalls', { item: callItem });
send(incomingCallsRequest);
const incomingCalls = await waitFor((message) => message.id === incomingCallsRequest.id);
const incoming = Array.isArray(incomingCalls.result) ? incomingCalls.result : [];
check(
	incoming.length >= 1 && incoming.every((call) => (call.fromRanges ?? []).length >= 1),
	'PHP: incomingCalls находит вызов метода',
);
const outgoingCallsRequest = request('callHierarchy/outgoingCalls', { item: callItem });
send(outgoingCallsRequest);
const outgoingCalls = await waitFor((message) => message.id === outgoingCallsRequest.id);
check(Array.isArray(outgoingCalls.result), 'PHP: outgoingCalls отвечает списком');

const typesUri = pathToFileURL(path.join(site, 'local/php_interface/child_worker.php')).toString();
const typesText = [
	'<?php',
	'namespace Vendor\\Demo;',
	'',
	'class ChildWorker extends ParentWorker',
	'{',
	'}',
	'',
].join('\n');
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: typesUri, languageId: 'php', version: 1, text: typesText } },
});
await waitFor((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === typesUri);
const prepareTypesRequest = request('textDocument/prepareTypeHierarchy', {
	textDocument: { uri: typesUri },
	position: { line: 3, character: 8 },
});
send(prepareTypesRequest);
const prepareTypes = await waitFor((message) => message.id === prepareTypesRequest.id);
const typeItem = prepareTypes.result?.[0];
check(typeItem?.name === 'ChildWorker' && typeItem?.kind === 5, 'PHP: prepareTypeHierarchy → класс');
const supertypesRequest = request('typeHierarchy/supertypes', { item: typeItem });
send(supertypesRequest);
const supertypes = await waitFor((message) => message.id === supertypesRequest.id);
check(
	Array.isArray(supertypes.result) && supertypes.result.some((item) => item.uri?.endsWith('/parent_worker.php')),
	'PHP: typeHierarchy/supertypes → родитель',
);
const subtypesRequest = request('typeHierarchy/subtypes', { item: typeItem });
send(subtypesRequest);
const subtypes = await waitFor((message) => message.id === subtypesRequest.id);
check(Array.isArray(subtypes.result), 'PHP: typeHierarchy/subtypes отвечает списком');

const linkDir = path.join(site, 'local/php_interface/inc');
mkdirSync(linkDir, { recursive: true });
writeFileSync(path.join(linkDir, 'target.php'), '<?php\n');
const linkUri = pathToFileURL(path.join(site, 'local/php_interface/links.php')).toString();
const linkText = [
	'<?php',
	'namespace Vendor\\Demo;',
	'',
	"require_once __DIR__ . '/inc/target.php';",
	"require_once __DIR__ . '/inc/missing.php';",
	'',
].join('\n');
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: linkUri, languageId: 'php', version: 1, text: linkText } },
});
await waitFor((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === linkUri);
const linksRequest = request('textDocument/documentLink', { textDocument: { uri: linkUri } });
send(linksRequest);
const links = await waitFor((message) => message.id === linksRequest.id);
check(
	Array.isArray(links.result) &&
		links.result.length === 1 &&
		links.result[0]?.target?.endsWith('/inc/target.php') &&
		links.result[0]?.range?.start?.line === 3,
	'PHP: documentLink для require с существующим файлом',
);

const formatUri = pathToFileURL(path.join(site, 'local/php_interface/fmt.php')).toString();
const formatText = '<?php\nnamespace Vendor\\Demo;   \n\nclass Fmt\n{\n}\n\n';
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: formatUri, languageId: 'php', version: 1, text: formatText } },
});
await waitFor((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === formatUri);
const formattingRequest = request('textDocument/formatting', {
	textDocument: { uri: formatUri },
	options: { tabSize: 4, insertSpaces: true },
});
send(formattingRequest);
const formatting = await waitFor((message) => message.id === formattingRequest.id);
const formatEdits = Array.isArray(formatting.result) ? formatting.result : [];
check(formatEdits.length === 2, 'PHP: formatting — хвостовые пробелы и перевод строки');
check(
	formatEdits[0]?.newText === '' && formatEdits[0]?.range?.start?.line === 1,
	'PHP: formatting убирает пробелы в конце строки',
);
check(formatEdits[1]?.newText === '\n', 'PHP: formatting оставляет один перевод строки в конце');

const stubUri = pathToFileURL(path.join(site, 'local/php_interface/stubs.php')).toString();
const stubText = [
	'<?php',
	'namespace Vendor\\Demo;',
	'',
	'$ok = str_con;',
	'$thing = new \\Acme\\Lib\\Thing();',
	"$text = 'abc';",
	'$found = str_contains($text, \'a\');',
	'',
].join('\n');
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: stubUri, languageId: 'php', version: 1, text: stubText } },
});
await waitFor((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === stubUri);
const slashText = ['<?php', 'namespace Vendor\\Demo;', '', '$x = \\str_con;', ''].join('\n');
const slashUri = pathToFileURL(path.join(site, 'local/php_interface/slash.php')).toString();
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: slashUri, languageId: 'php', version: 1, text: slashText } },
});
await waitFor((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === slashUri);
const slashCompletionRequest = request('textDocument/completion', {
	textDocument: { uri: slashUri },
	position: { line: 3, character: 12 },
});
send(slashCompletionRequest);
const slashCompletion = await waitFor((message) => message.id === slashCompletionRequest.id);
const slashItems = Array.isArray(slashCompletion.result) ? slashCompletion.result : (slashCompletion.result?.items ?? []);
check(
	!slashItems.some((item) => item.label === 'str_contains'),
	'PHP: после ведущего \\\\ не предлагаются функции (это позиция класса)',
);

const stubsCompletionRequest = request('textDocument/completion', {
	textDocument: { uri: stubUri },
	position: { line: 3, character: 13 },
});
send(stubsCompletionRequest);
const stubsCompletion = await waitFor((message) => message.id === stubsCompletionRequest.id);
const stubItems = Array.isArray(stubsCompletion.result) ? stubsCompletion.result : (stubsCompletion.result?.items ?? []);
check(
	stubItems.some((item) => item.label === 'str_contains'),
	'PHP: стабы в индексе — подсказка str_contains',
);
const vendorDefinitionRequest = request('textDocument/definition', {
	textDocument: { uri: stubUri },
	position: { line: 4, character: 18 },
});
send(vendorDefinitionRequest);
const vendorDefinition = await waitFor((message) => message.id === vendorDefinitionRequest.id);
check(
	Array.isArray(vendorDefinition.result) && vendorDefinition.result[0]?.uri?.endsWith('/vendor/acme/lib/src/thing.php'),
	'PHP: vendor-класс — переход к определению',
);
const stubDefinitionRequest = request('textDocument/definition', {
	textDocument: { uri: stubUri },
	position: { line: 6, character: 15 },
});
send(stubDefinitionRequest);
const stubDefinition = await waitFor((message) => message.id === stubDefinitionRequest.id);
check(
	(Array.isArray(stubDefinition.result) ? stubDefinition.result.length : 1) === 0,
	'PHP: у стаба нет файла — definition пустой, а не битый uri',
);

const stubsJson = JSON.parse(readFileSync(path.join(repoRoot, 'server/data/php-stubs.json'), 'utf8'));
const stubFunctionNames = new Set((stubsJson.functions ?? []).map((fn) => fn.name));
check(
	stubFunctionNames.has('filter_var') && stubFunctionNames.has('curl_init') && stubFunctionNames.has('str_contains'),
	'PHP: стабы содержат функции стандартных расширений (filter, curl)',
);
check(
	(stubsJson.functions ?? []).length > 1500,
	'PHP: стабов больше 1500 функций (собраны полным PHP, а не минимальным бинарником)',
);

const ormUri = pathToFileURL(path.join(site, 'local/php_interface/orm_alias.php')).toString();
const ormText = [
	'<?php',
	'namespace Vendor\\Demo;',
	'',
	'use Vendor\\Demo\\Orm\\OrmTable;',
	'',
	'$task = OrmTable::getList([\'select\' => [\'ID\']])->fetch();',
	'',
].join('\n');
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: ormUri, languageId: 'php', version: 1, text: ormText } },
});
const ormDiagnostics = await waitFor(
	(message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === ormUri,
);
const ormCodes = (ormDiagnostics?.params?.diagnostics ?? []).map((item) => item.code);
check(
	!ormCodes.includes('bitrix.php.unknown-method'),
	'PHP: @return QueryResult резолвится через use объявляющего класса',
);
const ormFetchRequest = request('textDocument/definition', {
	textDocument: { uri: ormUri },
	position: { line: 5, character: ormText.split('\n')[5].indexOf('fetch') + 2 },
});
send(ormFetchRequest);
const ormFetch = await waitFor((message) => message.id === ormFetchRequest.id);
check(
	Array.isArray(ormFetch.result) && ormFetch.result[0]?.uri?.endsWith('/orm/query/result.php'),
	'PHP: definition fetch() в цепочке ORM → Result',
);

const legacyUri = pathToFileURL(path.join(site, 'local/php_interface/legacy_case.php')).toString();
const legacyText = [
	'<?php',
	'namespace Vendor\\Demo;',
	'',
	'$id = CaseDemo::GetId();',
	'$request = \\Vendor\\Union\\Context::getRequest();',
	'$request->onlyChild();',
	'',
].join('\n');
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: legacyUri, languageId: 'php', version: 1, text: legacyText } },
});
const legacyDiagnostics = await waitFor(
	(message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === legacyUri,
);
const legacyCodes = (legacyDiagnostics?.params?.diagnostics ?? [])
	.filter((item) => item.code === 'bitrix.php.unknown-method')
	.map((item) => String(item.message));
check(
	legacyCodes.length === 0,
	`PHP: регистр метода и union-тип возврата не дают ложных предупреждений (${legacyCodes.join('; ')})`,
);

// `@return static` у метода трейта: тип получателя — класс, у которого вызван
// метод, а не трейт, где он объявлен.
const staticLateUri = pathToFileURL(path.join(site, 'local/php_interface/static_late.php')).toString();
const staticLateText = ['<?php', 'use Vendor\\Service;', '', 'Service::create()->run();', ''].join('\n');
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: staticLateUri, languageId: 'php', version: 1, text: staticLateText } },
});
const staticLateDiagnostics = await waitFor(
	(message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === staticLateUri,
);
const staticLateUnknown = (staticLateDiagnostics?.params?.diagnostics ?? [])
	.filter((item) => item.code === 'bitrix.php.unknown-method')
	.map((item) => String(item.message));
check(
	staticLateUnknown.length === 0,
	`PHP: @return static в трейте даёт класс получателя (${staticLateUnknown.join('; ')})`,
);

// Псевдокласс-алиас ядра: методы ORM находятся через extends на актуальный класс.
const aliasUri = pathToFileURL(path.join(site, 'local/php_interface/alias_orm.php')).toString();
const aliasText = [
	'<?php',
	'use Vendor\\Demo\\Orm\\AliasTable;',
	'',
	'AliasTable::getList([\'select\' => [\'ID\']])->fetch();',
	'',
].join('\n');
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: aliasUri, languageId: 'php', version: 1, text: aliasText } },
});
const aliasDiagnostics = await waitFor(
	(message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === aliasUri,
);
const aliasUnknown = (aliasDiagnostics?.params?.diagnostics ?? [])
	.filter((item) => item.code === 'bitrix.php.unknown-method')
	.map((item) => String(item.message));
check(
	aliasUnknown.length === 0,
	`PHP: алиас Bitrix\\Main\\Entity\\DataManager даёт методы ORM (${aliasUnknown.join('; ')})`,
);

// Приведение типа не должно подменять получателя внешним вызовом из аргументов:
// `(new \DateTime())->sub(...)` — это \DateTime, а не Bitrix-обёртка DateTime.
const castUri = pathToFileURL(path.join(site, 'local/php_interface/cast_receiver.php')).toString();
const castText = [
	'<?php',
	'use Bitrix\\Main\\Type\\DateTime;',
	'',
	"$date = DateTime::createFromPhp((new \\DateTime())->sub(new \\DateInterval('P1Y')));",
	'',
].join('\n');
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: castUri, languageId: 'php', version: 1, text: castText } },
});
const castDiagnostics = await waitFor(
	(message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === castUri,
);
const castUnknown = (castDiagnostics?.params?.diagnostics ?? [])
	.filter((item) => item.code === 'bitrix.php.unknown-method')
	.map((item) => String(item.message));
check(
	castUnknown.length === 0,
	`PHP: получатель с приведением типа не берёт тип внешнего вызова (${castUnknown.join('; ')})`,
);

// Enum: встроенные from()/cases() не считаются неизвестными методами.
const enumBuiltinUri = pathToFileURL(path.join(site, 'local/php_interface/enum_builtin.php')).toString();
const enumBuiltinText = [
	'<?php',
	'use Vendor\\Enums\\Status;',
	'',
	"$status = Status::from('active');",
	'$all = Status::cases();',
	'',
].join('\n');
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: enumBuiltinUri, languageId: 'php', version: 1, text: enumBuiltinText } },
});
const enumBuiltinDiagnostics = await waitFor(
	(message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === enumBuiltinUri,
);
const enumBuiltinUnknown = (enumBuiltinDiagnostics?.params?.diagnostics ?? [])
	.filter((item) => item.code === 'bitrix.php.unknown-method')
	.map((item) => String(item.message));
check(enumBuiltinUnknown.length === 0, `PHP: enum::from/cases встроены (${enumBuiltinUnknown.join('; ')})`);

// Трейт: `$this->` может быть методом класса-пользователя, а не трейта.
const traitSelfUri = pathToFileURL(path.join(site, 'local/php_interface/trait_self.php')).toString();
const traitSelfText = [
	'<?php',
	'namespace Vendor\\Probe;',
	'',
	'trait ProbeTrait',
	'{',
	'    public function probe(): void',
	'    {',
	'        $this->missingInTrait();',
	'    }',
	'}',
	'',
].join('\n');
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: traitSelfUri, languageId: 'php', version: 1, text: traitSelfText } },
});
const traitSelfDiagnostics = await waitFor(
	(message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === traitSelfUri,
);
const traitSelfUnknown = (traitSelfDiagnostics?.params?.diagnostics ?? [])
	.filter((item) => item.code === 'bitrix.php.unknown-method')
	.map((item) => String(item.message));
check(traitSelfUnknown.length === 0, `PHP: $this в трейте не даёт unknown-method (${traitSelfUnknown.join('; ')})`);

// Родитель не в индексе: «метод не найден» утверждать нельзя.
const missingParentUri = pathToFileURL(path.join(site, 'local/php_interface/missing_parent_call.php')).toString();
const missingParentText = [
	'<?php',
	'use Vendor\\MissingParent;',
	'',
	'$object = new MissingParent();',
	'$object->magicFromParent();',
	'',
].join('\n');
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: missingParentUri, languageId: 'php', version: 1, text: missingParentText } },
});
const missingParentDiagnostics = await waitFor(
	(message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === missingParentUri,
);
const missingParentUnknown = (missingParentDiagnostics?.params?.diagnostics ?? [])
	.filter((item) => item.code === 'bitrix.php.unknown-method')
	.map((item) => String(item.message));
check(missingParentUnknown.length === 0, `PHP: неиндексированный родитель не даёт unknown-method (${missingParentUnknown.join('; ')})`);

// Контроль: настоящая опечатка в методе по-прежнему видна.
const typoUri = pathToFileURL(path.join(site, 'local/php_interface/typo_control.php')).toString();
const typoText = ['<?php', 'use Vendor\\Service;', '', 'Service::create()->noSuchMethod();', ''].join('\n');
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: typoUri, languageId: 'php', version: 1, text: typoText } },
});
const typoDiagnostics = await waitFor(
	(message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === typoUri,
);
const typoUnknown = (typoDiagnostics?.params?.diagnostics ?? [])
	.filter((item) => item.code === 'bitrix.php.unknown-method');
check(typoUnknown.length === 1, `PHP: настоящая опечатка метода ловится (${typoUnknown.length})`);

// `case (…)` — не вызов функции; метод с пробелом перед именем (`$db -> Fetch()`)
// тоже не функция.
const keywordUri = pathToFileURL(path.join(site, 'local/php_interface/case_and_spaced_call.php')).toString();
const keywordText = [
	'<?php',
	'class Probe',
	'{',
	'    public function fetch(): array',
	'    {',
	'        return [];',
	'    }',
	'}',
	'',
	'$probe = new Probe();',
	'$row = $probe -> fetch();',
	"switch (1) {",
	"    case (strpos('a', 'b') !== false):",
	'        break;',
	'}',
	'',
].join('\n');
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: keywordUri, languageId: 'php', version: 1, text: keywordText } },
});
const keywordDiagnostics = await waitFor(
	(message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === keywordUri,
);
const keywordUnknown = (keywordDiagnostics?.params?.diagnostics ?? [])
	.filter((item) => item.code === 'bitrix.php.unknown-function')
	.map((item) => String(item.message));
check(keywordUnknown.length === 0, `PHP: case и метод с пробелом не функции (${keywordUnknown.join('; ')})`);

// Легаси без @return: `$DB->Query()` и `return $res` дают CDBResult — есть Fetch.
const legacyDbUri = pathToFileURL(path.join(site, 'local/php_interface/legacy_db.php')).toString();
const legacyDbText = [
	'<?php',
	'$dbGroups = LegacyGroups::GetList();',
	'$row = $dbGroups->Fetch();',
	'$db = new CDatabase();',
	"$row2 = $db->Query('select 1')->Fetch();",
	'',
].join('\n');
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: legacyDbUri, languageId: 'php', version: 1, text: legacyDbText } },
});
const legacyDbDiagnostics = await waitFor(
	(message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === legacyDbUri,
);
const legacyDbUnknown = (legacyDbDiagnostics?.params?.diagnostics ?? [])
	.filter((item) => item.code === 'bitrix.php.unknown-method' || item.code === 'bitrix.php.unknown-function')
	.map((item) => String(item.message));
check(legacyDbUnknown.length === 0, `PHP: CDatabase::Query/return $res → CDBResult (${legacyDbUnknown.join('; ')})`);

// --- Типы, чейнинг с переносами, иерархия, объявления ---
const askLsp = async (method, params) => {
	const id = nextId;
	send(request(method, params));
	return (await waitFor((message) => message.id === id)).result;
};
const openPhp = async (name, source) => {
	const file = path.join(hierarchyDir, `${name}.php`);
	writeFileSync(file, source);
	const uri = pathToFileURL(file).toString();
	send({
		jsonrpc: '2.0',
		method: 'textDocument/didOpen',
		params: { textDocument: { uri, languageId: 'php', version: 1, text: source } },
	});
	return uri;
};
const completionAt = async (uri, line, character) =>
	(await askLsp('textDocument/completion', { textDocument: { uri }, position: { line, character } })) ?? [];
const labels = (items) => items.map((item) => String(item.label));

const typeCases = [
	['тип возврата', '<?php\nclass A {\n    public function test(): str', 2, 29, 'string'],
	['тип возврата с переносом', '<?php\nclass A {\n    public function test():\n        int', 3, 11, 'int'],
	['тип параметра', '<?php\nfunction run(str', 1, 16, 'string'],
	['тип параметра в несколько строк', '<?php\nclass A {\n    public function test(\n        string $a,\n        arr', 4, 11, 'array'],
	['тип свойства nullable', '<?php\nclass A {\n    private ?flo', 2, 16, 'float'],
	['union-тип', '<?php\nclass A {\n    public function test(): string|arr', 2, 37, 'array'],
	['intersection-тип', '<?php\nclass A {\n    public function test(): Countable&arr', 2, 41, 'array'],
];
for (const [index, [label, source, line, character, expected]] of typeCases.entries()) {
	const uri = await openPhp(`types${index}`, source);
	const items = await completionAt(uri, line, character);
	check(labels(items).includes(expected), `PHP: ${label} → ${expected} (${labels(items).join(', ')})`);
}

const leafUri = await openPhp('chain-leaf', '<?php\n$leaf = new \\Demo\\Leaf();\n$leaf\n    ->');
check(
	labels(await completionAt(leafUri, 3, 6)).includes('method4'),
	'PHP: чейнинг `$var` с переносом строки',
);
const thisUri = await openPhp(
	'chain-this',
	'<?php\nnamespace Demo;\nclass Leaf extends Base4\n{\n    public function run(): void\n    {\n        $this\n            ->\n    }\n}\n',
);
check(
	labels(await completionAt(thisUri, 7, 14)).includes('method4'),
	'PHP: `$this->` с переносом строки',
);
const staticUri = await openPhp('chain-static', '<?php\n\\Demo\\Leaf\n    ::');
check(
	labels(await completionAt(staticUri, 2, 6)).includes('create'),
	'PHP: статический вызов `::` с переносом строки',
);

const leafItems = await completionAt(leafUri, 3, 6);
const leafLabels = labels(leafItems);
check(
	['method4', 'method3', 'method2', 'method1', 'method0'].every((name) => leafLabels.includes(name)),
	`PHP: методы со всех 5 уровней наследования (${leafLabels.join(', ')})`,
);
const multiUri = await openPhp('chain-multi', '<?php\n$multi = new \\Demo\\Multi();\n$multi->');
const multiLabels = labels(await completionAt(multiUri, 2, 8));
check(
	['iface1', 'iface2', 'iface3'].every((name) => multiLabels.includes(name)),
	`PHP: методы трёх интерфейсов (${multiLabels.join(', ')})`,
);
const traitUri = await openPhp('chain-trait', '<?php\n$w = new \\Demo\\WithTrait();\n$w->');
check(labels(await completionAt(traitUri, 2, 4)).includes('traitMethod'), 'PHP: метод трейта в подсказках');

const indexedLeaf = '<?php\nnamespace Demo;\nclass Leaf extends Base4\n{\n    public function run(): void\n    {\n        KEYWORD::\n    }\n}\n';
for (const keyword of ['self', 'static', 'parent']) {
	const uri = await openPhp(`kw-${keyword}`, indexedLeaf.replace('KEYWORD', keyword));
	const line = 6;
	const items = await completionAt(uri, line, 8 + keyword.length + 2);
	check(labels(items).includes('method4'), `PHP: ${keyword}:: для класса из индекса`);
}
const unsavedUri = await openPhp(
	'kw-self-unsaved',
	'<?php\nnamespace Demo;\nclass BrandNew extends Base4\n{\n    public function ownMethod(int $a): void {}\n    public function run(): void\n    {\n        self::\n    }\n}\n',
);
const unsavedLabels = labels(await completionAt(unsavedUri, 7, 14));
check(
	unsavedLabels.includes('ownMethod') && unsavedLabels.includes('method4'),
	`PHP: self:: у ещё не проиндексированного класса (${unsavedLabels.join(', ')})`,
);

const hierarchyDoc = '<?php\n$leaf = new \\Demo\\Leaf();\n$leaf->method0("x");\n';
const hierarchyUri = await openPhp('hierarchy-call', hierarchyDoc);
const hoverResult = await askLsp('textDocument/hover', {
	textDocument: { uri: hierarchyUri },
	position: { line: 2, character: 9 },
});
check(String(hoverResult?.contents?.value ?? '').includes('Переопределено в Base3'), 'PHP: hover берёт doc переопределённого метода');
const definitionResult = await askLsp('textDocument/definition', {
	textDocument: { uri: hierarchyUri },
	position: { line: 2, character: 9 },
});
check(
	String(definitionResult?.[0]?.uri ?? '').endsWith('Base3.php'),
	'PHP: definition унаследованного метода ведёт в объявление',
);
const signatureDoc = '<?php\n$leaf = new \\Demo\\Leaf();\n$leaf->method0();\n';
const signatureUri = await openPhp('signature-call', signatureDoc);
const signatureResult = await askLsp('textDocument/signatureHelp', {
	textDocument: { uri: signatureUri },
	position: { line: 2, character: 15 },
});
const signatureLabel = String(signatureResult?.signatures?.[0]?.label ?? '');
check(signatureLabel.includes('int $extra'), `PHP: параметры унаследованного метода (${signatureLabel})`);

const declarationUri = await openPhp('declaration', '<?php\nclass A {\n    public func');
check(labels(await completionAt(declarationUri, 2, 15)).includes('function'), 'PHP: объявление после модификатора `public func`');

const jsChainUri = pathToFileURL(path.join(site, 'local/js/app/chain.js')).toString();
const jsChainText = 'BX.Main\n    .\n';
writeFileSync(path.join(site, 'local/js/app/chain.js'), jsChainText);
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: jsChainUri, languageId: 'javascript', version: 1, text: jsChainText } },
});
check(
	labels(await completionAt(jsChainUri, 1, 5)).includes('Popup'),
	'JS: чейнинг с переносом строки перед точкой',
);
check(
	labels(await completionAt(jsChainUri, 1, 5)).includes('Popup'),
	'JS: члены после точки с переносом строки',
);

// Проверка всего проекта: режим «весь local» обходит папку на диске, а не
// только индекс, поэтому попадает и файл шаблона, которого в индексе нет.
const templateDir = path.join(site, 'local/templates/demo');
mkdirSync(templateDir, { recursive: true });
const templatePath = path.join(templateDir, 'template.php');
writeFileSync(templatePath, '<?php\nnew ItemTable();\n');
const templateUri = pathToFileURL(templatePath).toString();

// Проход идёт порциями: клиент повторяет запрос с scanId, пока не придёт done.
const diagnoseAll = async (params) => {
	const chunks = [];
	let scanId = '';
	let last;
	do {
		const sliceRequest = request('workspace/diagnoseAll', { ...params, scanId });
		send(sliceRequest);
		last = (await waitFor((message) => message.id === sliceRequest.id)).result;
		chunks.push(last);
		scanId = last?.scanId ?? '';
	} while (last && !last.done);
	return { ...last, chunks };
};

const localDiagnose = await diagnoseAll({ limit: 1, scope: 'local' });
check(
	localDiagnose.files > 1,
	`Проверка проекта: режим local обходит все файлы (${localDiagnose.files})`,
);
check(localDiagnose.truncated === false, 'Проверка проекта: в режиме local лимит не применяется');
check(
	localDiagnose.cursor === localDiagnose.total,
	'Проверка проекта: порции доходят до конца списка файлов',
);
const templateDiagnostics = await waitFor(
	(message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === templateUri,
);
check(
	templateDiagnostics.params.diagnostics.some((item) => item.code === 'bitrix.php.unresolved-class'),
	'Проверка проекта: диагностика файла вне индекса',
);

// Подсказки не ждут конца проверки: сервер считает одну порцию (~60 мс) и
// возвращается к очереди запросов. Проверяем на папке с сотней файлов: запрос
// подсказок, отправленный вместе с первой порцией, должен ответить до конца
// прохода (при проверке одним запросом он ответил бы после него).
const manyDir = path.join(site, 'local/diagmany');
mkdirSync(manyDir, { recursive: true });
for (let i = 0; i < 4000; i++) {
	writeFileSync(
		path.join(manyDir, `case${i}.php`),
		`<?php\nnamespace Diag\\Case${i};\n\nclass Item${i}\n{\n\tpublic function run(): string\n\t{\n\t\treturn 'x';\n\t}\n}\n`,
	);
}
const hintsUri = await openPhp('during-scan', '<?php\n$leaf = new \\Demo\\Leaf();\n$leaf->');
const firstSlice = request('workspace/diagnoseAll', {
	limit: 500,
	scope: 'local',
	localFolders: ['diagmany'],
});
const hintsDuringScan = request('textDocument/completion', {
	textDocument: { uri: hintsUri },
	position: { line: 2, character: 7 },
});
send(firstSlice);
send(hintsDuringScan);
const hintsAnswer = await waitFor((message) => message.id === hintsDuringScan.id, 15000);
const hintsAnsweredAt = Date.now();
check(
	labels(hintsAnswer.result ?? []).includes('method0'),
	'Проверка проекта: подсказки во время прохода работают',
);
let slice = (await waitFor((message) => message.id === firstSlice.id)).result;
check(typeof slice?.scanId === 'string' && slice.scanId.length > 0, 'Проверка проекта: порция отдаёт scanId');
let scanSlices = 1;
while (slice && !slice.done) {
	const nextRequest = request('workspace/diagnoseAll', {
		limit: 500,
		scope: 'local',
		localFolders: ['diagmany'],
		scanId: slice.scanId,
	});
	send(nextRequest);
	slice = (await waitFor((message) => message.id === nextRequest.id)).result;
	scanSlices++;
}
const scanEndedAt = Date.now();
check(scanSlices > 1, `Проверка проекта: проход разбит на порции (${scanSlices})`);
check(
	hintsAnsweredAt < scanEndedAt,
	'Проверка проекта: подсказки ответили до конца прохода',
);

// Выбор папок внутри local: обходится только отмеченная папка.
const scopedStart = messages.length;
const scopedDiagnose = await diagnoseAll({
	limit: 500,
	scope: 'local',
	localFolders: ['templates'],
});
check(
	scopedDiagnose.files === 1,
	`Проверка проекта: выбранная папка ограничивает обход (${scopedDiagnose.files})`,
);
const scopedPublished = messages
	.slice(scopedStart)
	.some((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === templateUri);
check(scopedPublished, 'Проверка проекта: файл из выбранной папки проверен');

// Несуществующая папка и путь за пределы local ничего не проверяют.
const ghostDiagnose = await diagnoseAll({ limit: 500, scope: 'local', localFolders: ['ghost'] });
check(ghostDiagnose.files === 0, 'Проверка проекта: несуществующая папка — 0 файлов');
const escapeDiagnose = await diagnoseAll({ limit: 500, scope: 'local', localFolders: ['../bitrix'] });
check(escapeDiagnose.files === 0, 'Проверка проекта: путь за пределы local игнорируется');

// Подсказки по вложенным namespace: на `namespace Vendor\De` должен быть
// виден `Vendor\Demo` (раньше эта позиция не давала ничего).
const nsText = '<?php\nnamespace Vendor\\De;\n';
const nsUri = pathToFileURL(path.join(site, 'local/php_interface/ns-demo.php')).toString();
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: nsUri, languageId: 'php', version: 1, text: nsText } },
});
await waitFor((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === nsUri);
const nsRequest = request('textDocument/completion', {
	textDocument: { uri: nsUri },
	position: positionAt(nsText, nsText.indexOf('Vendor\\De') + 'Vendor\\De'.length),
});
send(nsRequest);
const nsCompletion = await waitFor((message) => message.id === nsRequest.id);
check(
	Array.isArray(nsCompletion.result) &&
		nsCompletion.result.some((item) => String(item.label).startsWith('Vendor\\Demo')),
	'PHP: completion namespace → вложенный Vendor\\Demo',
);

// Нативная типизация свойства: `$this->provider->` резолвится по тексту
// документа, пока сам класс сервиса не попал в индекс.
const typedText = [
	'<?php',
	'namespace Master\\Parkx\\Service;',
	'use Master\\Parkx\\Provider\\ParkxProvider;',
	'',
	'class SenderService',
	'{',
	'    private ParkxProvider $provider;',
	'    public function go() { $this->provider-> }',
	'}',
	'',
].join('\n');
const typedUri = pathToFileURL(path.join(site, 'local/php_interface/typed-property.php')).toString();
send({
	jsonrpc: '2.0',
	method: 'textDocument/didOpen',
	params: { textDocument: { uri: typedUri, languageId: 'php', version: 1, text: typedText } },
});
await waitFor((message) => message.method === 'textDocument/publishDiagnostics' && message.params.uri === typedUri);
const typedRequest = request('textDocument/completion', {
	textDocument: { uri: typedUri },
	position: positionAt(typedText, typedText.indexOf('$this->provider->') + '$this->provider->'.length),
});
send(typedRequest);
const typedCompletion = await waitFor((message) => message.id === typedRequest.id);
check(
	Array.isArray(typedCompletion.result) &&
		typedCompletion.result.some((item) => item.label === 'getParkingInfo'),
	'PHP: completion $this->provider-> по нативному типу свойства',
);

send(request('shutdown', {}));



await waitFor((message) => message.id === nextId - 1);
send({ jsonrpc: '2.0', method: 'exit', params: {} });
server.kill();

if (stderr.trim() !== '' && !stderr.includes('[bitrix-lsp]')) {
	console.error(stderr);
}
if (failures.length > 0) {
	console.error(`\nE2E FAILED: ${failures.length}`);
	process.exit(1);
}
console.log(`\nE2E OK (php: ${phpBinary}, entry: ${path.basename(phpEntry)})`);
