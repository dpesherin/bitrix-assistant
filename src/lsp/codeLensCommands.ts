import * as vscode from 'vscode';

/** Позиция в том виде, в каком её прислал LSP-сервер (простой JSON). */
interface LspPosition {
	line?: number;
	character?: number;
}

interface LspRange {
	start?: LspPosition;
	end?: LspPosition;
}

interface LspLocation {
	uri?: string;
	range?: LspRange;
}

/**
 * Команды CodeLens приходят от LSP как обычный JSON: `uri` — строка,
 * позиция — `{line, character}`. Встроенная `editor.action.showReferences`
 * проверяет аргументы через `instanceof` и падает с «argument does not match
 * one of these constraints». Превращаем аргументы в настоящие типы VS Code.
 */
export function normalizeShowReferencesLenses(lenses: vscode.CodeLens[]): vscode.CodeLens[] {
	for (const lens of lenses) {
		const command = lens.command;
		if (!command || command.command !== 'editor.action.showReferences') {
			continue;
		}
		const args = command.arguments;
		if (!Array.isArray(args) || args.length < 3) {
			continue;
		}
		const uri = asUri(args[0]);
		const position = asPosition(args[1]);
		const locations = asLocations(args[2]);
		if (!uri || !position || locations === undefined) {
			continue;
		}
		lens.command = { ...command, arguments: [uri, position, locations] };
	}
	return lenses;
}

function asUri(value: unknown): vscode.Uri | undefined {
	if (value instanceof vscode.Uri) {
		return value;
	}
	if (typeof value === 'string') {
		return vscode.Uri.parse(value);
	}
	return undefined;
}

function asPosition(value: unknown): vscode.Position | undefined {
	if (value instanceof vscode.Position) {
		return value;
	}
	if (typeof value !== 'object' || value === null) {
		return undefined;
	}
	const raw = value as LspPosition;
	const line = Number(raw.line);
	const character = Number(raw.character);
	if (!Number.isFinite(line) || !Number.isFinite(character)) {
		return undefined;
	}
	return new vscode.Position(line, character);
}

function asRange(value: unknown): vscode.Range | undefined {
	if (value instanceof vscode.Range) {
		return value;
	}
	if (typeof value !== 'object' || value === null) {
		return undefined;
	}
	const raw = value as LspRange;
	const start = asPosition(raw.start);
	const end = asPosition(raw.end);
	if (!start || !end) {
		return undefined;
	}
	return new vscode.Range(start, end);
}

function asLocations(value: unknown): vscode.Location[] | undefined {
	if (!Array.isArray(value)) {
		return undefined;
	}
	const locations: vscode.Location[] = [];
	for (const row of value) {
		if (typeof row !== 'object' || row === null) {
			continue;
		}
		const raw = row as LspLocation;
		const uri = asUri(raw.uri);
		const range = asRange(raw.range);
		if (!uri || !range) {
			continue;
		}
		locations.push(new vscode.Location(uri, range));
	}
	return locations;
}
