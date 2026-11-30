import './support/vscodeMock';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { BitrixIndexer } from '../src/indexer/indexer';
import { mockFolder, mockState } from './support/vscodeMock';

function write(file: string, content: string): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, content);
}

function makeSite(root: string): { siteRoot: string; storageRoot: string } {
	const siteRoot = path.join(root, 'site');
	write(path.join(siteRoot, 'bitrix', 'modules', 'main', 'include.php'), '<?php\n');
	mockState.folders = [mockFolder(siteRoot)];
	mockState.settings = {
		index: { enabled: true, phpStubs: false, vendor: false, exclude: [], bitrixPath: 'bitrix' },
	};
	return { siteRoot, storageRoot: path.join(root, 'storage') };
}

function makeIndexer(siteRoot: string, storageRoot: string): BitrixIndexer {
	return new BitrixIndexer({
		extensionPath: siteRoot,
		storageUri: { fsPath: storageRoot },
		globalStorageUri: { fsPath: storageRoot },
	} as never);
}

test('индекс: классы проекта в completion идут раньше классов ядра', async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bitrix-completion-'));
	let indexer: BitrixIndexer | undefined;
	try {
		const { siteRoot, storageRoot } = makeSite(root);
		// Пять десятков классов ядра с тем же префиксом — раньше они занимали
		// весь лимит, и класс проекта не попадал в подсказки до `StatusE`.
		for (let index = 0; index < 60; index++) {
			write(
				path.join(siteRoot, 'bitrix', 'modules', 'main', 'lib', `stcore${index}.php`),
				`<?php\nnamespace Bitrix\\Main;\nclass StCore${index} {}\n`,
			);
		}
		const projectFile = path.join(siteRoot, 'local/modules/master.parkx/lib/enum/statusenum.php');
		write(projectFile, '<?php\nnamespace Master\\Parkx\\Enum;\nenum StatusEnum: string { case SUCCESS = "SUCCESS"; }\n');

		indexer = makeIndexer(siteRoot, storageRoot);
		await indexer.rebuild(() => undefined);
		const rows = await indexer.completionClasses('St', false, 50, 'Master\\Parkx\\Service');
		assert.equal(rows[0]?.fqcn, 'Master\\Parkx\\Enum\\StatusEnum');
	} finally {
		indexer?.dispose();
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test('индекс: новый lib/util/config.php индексируется как PHP, а не только как конфиг JS', async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bitrix-config-reindex-'));
	let indexer: BitrixIndexer | undefined;
	try {
		const { siteRoot, storageRoot } = makeSite(root);
		indexer = makeIndexer(siteRoot, storageRoot);
		await indexer.rebuild(() => undefined);

		const configFile = path.join(siteRoot, 'local/modules/master.parkx/lib/util/config.php');
		write(
			configFile,
			'<?php\nnamespace Master\\Parkx\\Util;\nclass Config { public static function getConfig(): array { return []; } }\n',
		);
		const changed = await indexer.reindexFile({ scheme: 'file', fsPath: configFile } as never);
		assert.equal(changed, true);

		const db = await indexer.ensureOpen();
		const row = db?.all<{ fqcn: string }>('SELECT fqcn FROM classes WHERE fqcn = ?', 'Master\\Parkx\\Util\\Config');
		assert.equal(row?.[0]?.fqcn, 'Master\\Parkx\\Util\\Config');
	} finally {
		indexer?.dispose();
		fs.rmSync(root, { recursive: true, force: true });
	}
});
