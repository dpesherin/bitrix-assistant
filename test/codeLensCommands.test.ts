import './support/vscodeMock';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as vscode from 'vscode';
import { normalizeShowReferencesLenses } from '../src/lsp/codeLensCommands';

function lensWith(command: string, args: unknown[]): vscode.CodeLens {
	return {
		range: new vscode.Range(new vscode.Position(0, 0), new vscode.Position(0, 0)),
		command: { title: 'test', command, arguments: args },
	} as unknown as vscode.CodeLens;
}

test('CodeLens showReferences: аргументы из JSON становятся типами VS Code', () => {
	const lens = lensWith('editor.action.showReferences', [
		'file:///tmp/child.php',
		{ line: 3, character: 2 },
		[
			{
				uri: 'file:///tmp/parent.php',
				range: { start: { line: 1, character: 0 }, end: { line: 1, character: 9 } },
			},
		],
	]);

	normalizeShowReferencesLenses([lens]);

	const args = lens.command?.arguments ?? [];
	assert.ok(args[0] instanceof vscode.Uri, 'первый аргумент — Uri');
	assert.equal((args[0] as vscode.Uri).fsPath, '/tmp/child.php');
	assert.ok(args[1] instanceof vscode.Position, 'второй аргумент — Position');
	assert.equal((args[1] as vscode.Position).line, 3);
	assert.equal((args[1] as vscode.Position).character, 2);
	assert.ok(Array.isArray(args[2]) && args[2][0] instanceof vscode.Location, 'третий — Location[]');
	const location = (args[2] as vscode.Location[])[0];
	assert.ok(location.range instanceof vscode.Range);
	assert.ok(location.range.start instanceof vscode.Position);
	assert.equal(location.uri.fsPath, '/tmp/parent.php');
});

test('CodeLens: чужие команды и сырые аргументы не трогаем', () => {
	const other = lensWith('vscode.open', ['file:///tmp/a.php']);
	normalizeShowReferencesLenses([other]);
	assert.equal(other.command?.command, 'vscode.open');
	assert.equal(other.command?.arguments?.[0], 'file:///tmp/a.php');

	const broken = lensWith('editor.action.showReferences', ['file:///tmp/a.php']);
	normalizeShowReferencesLenses([broken]);
	assert.equal(broken.command?.arguments?.length, 1);
});
