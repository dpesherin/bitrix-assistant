<?php

declare(strict_types=1);

namespace BitrixLsp\Analyzer\PhpAnalyzer;

use BitrixLsp\Analyzer\JsAnalyzer\JsScanner;
use BitrixLsp\Index\Repository;
use BitrixLsp\Support\PhpSource;

/**
 * Вывод типа переменной по коду: `$x = new Foo()`, `$x = Class::method()`,
 * `$x = $this->method()`, `$x = $obj->method()` — с рекурсией по возвращаемым типам.
 */
final class PhpTypeInference
{
	private const MAX_DEPTH = 6;

	/** @var array<string, array<string, string>> use-карты файлов объявлений (кэш) */
	private array $fileUsesCache = [];

	/** @var array<string, bool> владелец метода — трейт (кэш по FQCN) */
	private array $traitCache = [];

	/** @var array<string, string|null> тела методов для легаси-вывода (кэш) */
	private array $methodBodyCache = [];

	public function __construct(private readonly Repository $repository)
	{
	}

	/**
	 * @return array<int, string> FQCN-кандидаты
	 */
	public function variableCandidates(
		PhpDocumentContext $context,
		string $variable,
		int $offset,
		int $depth = 0,
	): array {
		$variable = ltrim($variable, '$');
		if ($variable === '' || $depth > self::MAX_DEPTH) {
			return [];
		}
		$base = $this->baseCandidates($context, $variable, $offset, $depth);
		$element = $this->elementCandidates($context, $variable, $offset, $depth);
		if ($element !== []) {
			$base = array_values(array_unique(array_merge($element, $base)));
		}
		$narrowed = $this->narrowedType($context, $variable, $offset);
		if ($narrowed === null) {
			return $base;
		}
		return array_values(array_unique(array_merge([$narrowed], $base)));
	}

	/**
	 * Вывод без учёта сужения типа (`instanceof`, `assert`).
	 *
	 * @return array<int, string>
	 */
	private function baseCandidates(PhpDocumentContext $context, string $variable, int $offset, int $depth): array
	{
		$base = $context->typeCandidatesOfVariable('$' . $variable, $offset);
		if ($base !== []) {
			return $base;
		}
		$rhs = $this->assignmentRightHandSide($context->text(), $variable, $offset);
		if ($rhs === null) {
			return [];
		}
		return $this->expressionCandidates($context, $rhs, $offset, $depth + 1);
	}

	/**
	 * Тип элемента массива: `foreach ($items as $item)` и `$first = $items[0]`,
	 * где `$items` типизирован как `Foo[]` в `@var`/`@param`/`@return`.
	 *
	 * @return array<int, string>
	 */
	private function elementCandidates(PhpDocumentContext $context, string $variable, int $offset, int $depth): array
	{
		$source = null;
		$bounds = $this->foreachSource($context->masked(), $variable, $offset);
		if ($bounds !== null) {
			// Источник берём из исходного текста: маска прячет строковые ключи.
			$source = trim(substr($context->text(), $bounds[0], max(0, $bounds[1] - $bounds[0])));
		}
		if ($source === null) {
			$rhs = $this->assignmentRightHandSide($context->text(), $variable, $offset);
			if ($rhs !== null && preg_match('/^(.*)\[[^\[\]]*\]\s*$/', $rhs, $match) === 1) {
				$source = trim($match[1]);
			}
		}
		if ($source === null) {
			return [];
		}
		$type = $this->elementTypeOf($context, $source, $offset, $depth);
		if ($type === null) {
			return [];
		}
		$candidates = [];
		foreach ($context->classCandidates($type) as $candidate) {
			if ($this->repository->classByName($candidate) !== null) {
				$candidates[] = $candidate;
			}
		}
		return $candidates;
	}

	/**
	 * Границы источника `foreach ($source as $key => $variable)` в документе.
	 *
	 * @return array{0: int, 1: int}|null
	 */
	private function foreachSource(string $masked, string $variable, int $offset): ?array
	{
		if (preg_match_all('/\bforeach\s*\(/', $masked, $matches, PREG_OFFSET_CAPTURE) === false) {
			return null;
		}
		$source = null;
		foreach ($matches[0] as $match) {
			$open = $match[1] + strlen($match[0]) - 1;
			$close = $this->matchingParen($masked, $open);
			if ($close <= $open || $close >= $offset) {
				continue;
			}
			$inside = substr($masked, $open + 1, $close - $open - 1);
			$parts = preg_split('/\bas\b/', $inside, 2);
			if (!is_array($parts) || count($parts) !== 2) {
				continue;
			}
			$targets = [];
			foreach (explode('=>', $parts[1]) as $target) {
				if (preg_match('/&?\s*(\$[A-Za-z_][A-Za-z0-9_]*)/', $target, $targetMatch) === 1) {
					$targets[] = $targetMatch[1];
				}
			}
			if ($targets === [] || $targets[count($targets) - 1] !== '$' . $variable) {
				continue;
			}
			$rawPart = substr($masked, $open + 1, strlen($parts[0]));
			$leading = strlen($rawPart) - strlen(ltrim($rawPart));
			$source = [$open + 1 + $leading, $open + 1 + strlen(rtrim($rawPart))];
		}
		return $source;
	}

	/** Строка типа элемента массива для выражения-источника. */
	private function elementTypeOf(PhpDocumentContext $context, string $source, int $offset, int $depth): ?string
	{
		$source = trim($source);
		$type = null;
		if (preg_match('/^\$([A-Za-z_][A-Za-z0-9_]*)$/', $source, $match) === 1) {
			$type = $this->docTypeOfVariable($context, $match[1], $offset);
		} elseif (preg_match('/^\$([A-Za-z_][A-Za-z0-9_]*)\s*\[\s*[\'"]?([A-Za-z_][A-Za-z0-9_]*)[\'"]?\s*\]$/', $source, $match) === 1) {
			// `@var array{ITEMS: Item[]}`: тип по ключу shape-аннотации.
			$declared = $this->docTypeOfVariable($context, $match[1], $offset);
			$member = $declared === null ? null : self::shapeMemberType($declared, $match[2]);
			return $member === null ? null : self::elementTypeFromString($member);
		} elseif (preg_match('/^\$this\s*->\s*([A-Za-z_][A-Za-z0-9_]*)\s*\[\s*[\'"]?([A-Za-z_][A-Za-z0-9_]*)[\'"]?\s*\]$/', $source, $match) === 1) {
			// `$this->result['ITEMS']` для `@var array{ITEMS: Item[]}`.
			$class = $context->classAt($offset);
			if ($class !== null) {
				$property = $this->repository->findPropertyInHierarchy($class['fqcn'], $match[1]);
				$declared = $property === null
					? $this->documentPropertyType($context, $match[1])
					: (self::annotationType((string) ($property['doc'] ?? ''), 'var')
						?? trim((string) ($property['type'] ?? '')));
				$member = $declared === null ? null : self::shapeMemberType($declared, $match[2]);
				return $member === null ? null : self::elementTypeFromString($member);
			}
		} elseif (preg_match('/^\$this\s*->\s*([A-Za-z_][A-Za-z0-9_]*)$/', $source, $match) === 1) {
			$class = $context->classAt($offset);
			if ($class !== null) {
				$property = $this->repository->findPropertyInHierarchy($class['fqcn'], $match[1]);
				if ($property !== null) {
					// В колонке только нативный тип (`array`), поэтому `@var Foo[]` точнее.
					$type = self::annotationType((string) ($property['doc'] ?? ''), 'var')
						?? trim((string) ($property['type'] ?? ''));
				} else {
					$type = $this->documentPropertyType($context, $match[1]);
				}
			}
		} elseif (preg_match('/^\$this\s*->\s*([A-Za-z_][A-Za-z0-9_]*)\s*\(\s*\)$/', $source, $match) === 1) {
			$class = $context->classAt($offset);
			if ($class !== null) {
				$type = $this->docReturnType($class['fqcn'], $match[1]);
			}
		} elseif (preg_match('/^\$([A-Za-z_][A-Za-z0-9_]*)\s*->\s*([A-Za-z_][A-Za-z0-9_]*)\s*\(\s*\)$/', $source, $match) === 1) {
			foreach ($this->variableCandidates($context, '$' . $match[1], $offset, $depth + 1) as $receiver) {
				$type = $this->docReturnType($receiver, $match[2]);
				if ($type !== null) {
					break;
				}
			}
		}
		if ($type === null) {
			return null;
		}
		return self::elementTypeFromString($type);
	}

	/**
	 * Тип свойства прямо из документа — фолбэк, когда файл ещё не в индексе
	 * (несохранённый класс, только что добавленное свойство). Поддерживаются
	 * и `@var`, и нативная типизация PHP 7.4+ (`private ParkxProvider $provider;`).
	 */
	private function documentPropertyType(PhpDocumentContext $context, string $name): ?string
	{
		$text = $context->text();
		$pattern = '/\$' . preg_quote($name, '/') . '\s*(?:=[^;]*)?;/';
		if (preg_match_all($pattern, $text, $matches, PREG_OFFSET_CAPTURE) === false) {
			return null;
		}
		$nativePattern = '/(?:(?:public|protected|private|static|readonly|var)\s+)+'
			. '([?\\\\A-Za-z_][^\s=;,()]*)\s+\$' . preg_quote($name, '/') . '\s*(?:=[^;]*)?;/';
		foreach ($matches[0] as $match) {
			$before = substr($text, max(0, $match[1] - 400), min(400, $match[1]));
			if (preg_match_all('/@var\s+([^\n*]+)/', $before, $vars) !== false && $vars[1] !== []) {
				$type = self::annotationType('@var ' . end($vars[1]), 'var');
				if ($type !== null) {
					return $type;
				}
			}
			$window = substr(
				$context->masked(),
				max(0, $match[1] - 400),
				400 + strlen($name) + 2,
			);
			if (preg_match($nativePattern, $window, $native) === 1) {
				return trim($native[1]);
			}
		}
		return null;
	}

	/** `@var Foo[] $items` / `@param Foo[] $items` в документе до курсора. */
	private function docTypeOfVariable(PhpDocumentContext $context, string $variable, int $offset): ?string
	{
		$text = $context->text();
		$start = 0;
		if (preg_match_all('/\bfunction\b/', substr($text, 0, $offset), $functions, PREG_OFFSET_CAPTURE) > 0 && $functions[0] !== []) {
			$start = $functions[0][count($functions[0]) - 1][1]; // только текущая функция
		}
		$before = substr($text, $start, $offset - $start);
		$type = null;
		foreach (['var', 'param'] as $tag) {
			if (preg_match_all('/@' . $tag . '\s+(\S+)\s+\$' . preg_quote($variable, '/') . '\b/', $before, $matches) !== false && $matches[1] !== []) {
				$type = $matches[1][count($matches[1]) - 1];
			}
		}
		return $type;
	}

	/** `@return Foo[]` у метода из индекса. */
	private function docReturnType(string $class, string $method): ?string
	{
		$row = $this->repository->findMethodInHierarchy($class, $method);
		if ($row === null) {
			return null;
		}
		$type = self::annotationType((string) ($row['doc'] ?? ''), 'return');
		return $type;
	}

	/**
	 * Тип из аннотации: учитывает вложенность (`array{ITEMS: Foo[]}`), описание
	 * после типа и имя переменной в `@var Type $name`.
	 */
	private static function annotationType(string $doc, string $tag): ?string
	{
		if (preg_match('/@' . $tag . '\s+(.+)$/m', $doc, $match) !== 1) {
			return null;
		}
		$rest = trim((string) preg_replace('/\*\/\s*$/', '', trim($match[1])));
		$rest = (string) preg_replace('/\s+\$[A-Za-z_][A-Za-z0-9_]*\s*$/', '', $rest);
		$depth = 0;
		$type = '';
		$length = strlen($rest);
		for ($i = 0; $i < $length; $i++) {
			$ch = $rest[$i];
			if ($ch === '{' || $ch === '<' || $ch === '[' || $ch === '(') {
				$depth++;
			} elseif ($ch === '}' || $ch === '>' || $ch === ']' || $ch === ')') {
				$depth = max(0, $depth - 1);
			}
			if (ctype_space($ch) && $depth === 0) {
				break;
			}
			$type .= $ch;
		}
		return $type === '' ? null : $type;
	}

	/** Тип поля из shape-аннотации `array{KEY: Type, ...}`. */
	private static function shapeMemberType(string $type, string $key): ?string
	{
		if (preg_match('/array\s*\{/', $type, $match, PREG_OFFSET_CAPTURE) !== 1) {
			return null;
		}
		if (preg_match('/[\'"]?' . preg_quote($key, '/') . '[\'"]?\s*:\s*([^,}]+)/', $type, $found) === 1) {
			return trim($found[1]);
		}
		return null;
	}

	/** `Foo[]`, `array<Foo>`, `list<Foo>` → `Foo`; union перебирается слева направо. */
	private static function elementTypeFromString(string $type): ?string
	{
		foreach (explode('|', $type) as $part) {
			$part = trim($part);
			$part = ltrim($part, '?');
			$part = rtrim($part, ',');
			if (preg_match('/^(?:array|list|iterable)<(.+)>$/i', $part, $match) === 1) {
				$inner = trim($match[1]);
				if (str_contains($inner, ',')) {
					$inner = trim(substr($inner, strrpos($inner, ',') + 1));
				}
				return $inner !== '' && $inner !== $part ? $inner : null;
			}
			if (preg_match('/^(.+)\[\]$/', $part, $match) === 1) {
				$inner = trim($match[1]);
				if ($inner !== '' && $inner !== 'array' && $inner !== 'mixed') {
					return $inner;
				}
			}
		}
		return null;
	}

	private function matchingParen(string $text, int $open): int
	{
		$depth = 0;
		$length = strlen($text);
		for ($i = $open; $i < $length; $i++) {
			if ($text[$i] === '(') {
				$depth++;
			} elseif ($text[$i] === ')') {
				$depth--;
				if ($depth === 0) {
					return $i;
				}
			}
		}
		return $length;
	}

	/**
	 * Сужение типа по guard-проверкам до позиции курсора:
	 * `if ($x instanceof Foo) { … }`, `if (!$x instanceof Foo) { return; }`,
	 * `assert($x instanceof Foo);` — тип после проверки.
	 */
	private function narrowedType(PhpDocumentContext $context, string $variable, int $offset): ?string
	{
		$text = $context->masked();
		$pattern = '/\$' . preg_quote($variable, '/') . '\s+instanceof\s+(\\\\?[A-Za-z_][A-Za-z0-9_\\\\]*)/';
		if (preg_match_all($pattern, $text, $matches, PREG_OFFSET_CAPTURE) === false) {
			return null;
		}
		$best = null;
		$bestStart = -1;
		foreach ($matches[0] as $index => $whole) {
			$start = $whole[1];
			if ($start >= $offset || $start < $bestStart) {
				continue;
			}
			$class = $this->narrowedClass($context, $matches[1][$index][0]);
			if ($class === null) {
				continue;
			}
			$after = $start + strlen($whole[0]);
			if ($this->isNegated($text, $start)) {
				if ($this->afterEarlyExit($text, $after, $offset)) {
					$best = $class;
					$bestStart = $start;
				}
				continue;
			}
			if ($this->insideGuardedBlock($text, $after, $offset) || $this->afterAssert($text, $start, $after, $offset)) {
				$best = $class;
				$bestStart = $start;
			}
		}
		return $best;
	}

	/** @return string|null FQCN класса из индекса */
	private function narrowedClass(PhpDocumentContext $context, string $name): ?string
	{
		foreach ($context->classCandidates(ltrim($name, '\\')) as $candidate) {
			if ($this->repository->classByName($candidate) !== null) {
				return $candidate;
			}
		}
		return null;
	}

	/** `!$x instanceof Foo` / `!($x instanceof Foo)` — отрицание именно этой переменной. */
	private function isNegated(string $text, int $start): bool
	{
		return str_contains(substr($text, max(0, $start - 2), min(2, $start)), '!');
	}

	/** Курсор внутри блока `if (… instanceof …) { … }`. */
	private function insideGuardedBlock(string $text, int $after, int $offset): bool
	{
		$brace = strpos($text, '{', $after);
		if ($brace === false) {
			return false;
		}
		$semicolon = strpos($text, ';', $after);
		if ($semicolon !== false && $semicolon < $brace) {
			return false;
		}
		$close = $this->matchingBrace($text, $brace);
		return $close > $brace && $offset > $brace && $offset < $close;
	}

	/** После `if (!$x instanceof Foo) { return; }` тип сужается до Foo. */
	private function afterEarlyExit(string $text, int $after, int $offset): bool
	{
		$semicolon = strpos($text, ';', $after);
		if ($semicolon === false) {
			return false;
		}
		$brace = strpos($text, '{', $after);
		if ($brace !== false && $brace < $semicolon) {
			$close = $this->matchingBrace($text, $brace);
			if ($close <= $brace || $offset <= $close) {
				return false;
			}
			$block = substr($text, $brace, $close - $brace);
			return preg_match('/\b(?:return|throw|continue|break)\b/', $block) === 1;
		}
		$statement = substr($text, $after, $semicolon - $after);
		if (preg_match('/\b(?:return|throw|continue|break)\b/', $statement) !== 1) {
			return false;
		}
		return $offset > $semicolon;
	}

	/** `assert($x instanceof Foo);` — сужение после оператора. */
	private function afterAssert(string $text, int $start, int $after, int $offset): bool
	{
		$lineStart = strrpos(substr($text, 0, $start), "\n");
		$from = $lineStart === false ? 0 : $lineStart;
		$prefix = substr($text, $from, $start - $from);
		if (preg_match('/\bassert\s*\(/', $prefix) !== 1) {
			return false;
		}
		$semicolon = strpos($text, ';', $after);
		return $semicolon !== false && $offset > $semicolon;
	}

	private function matchingBrace(string $text, int $open): int
	{
		$depth = 0;
		$length = strlen($text);
		for ($i = $open; $i < $length; $i++) {
			if ($text[$i] === '{') {
				$depth++;
			} elseif ($text[$i] === '}') {
				$depth--;
				if ($depth === 0) {
					return $i;
				}
			}
		}
		return $length;
	}

	/**
	 * @return array<int, string>
	 */
	public function expressionCandidatesFor(
		PhpDocumentContext $context,
		string $expression,
		int $offset,
	): array {
		return $this->expressionCandidates($context, $expression, $offset, 0);
	}

	private function assignmentRightHandSide(string $text, string $variable, int $offset): ?string
	{
		$pattern = '/\$' . preg_quote($variable, '/') . '\s*=\s*(?![=>])/';
		if (preg_match_all($pattern, $text, $matches, PREG_OFFSET_CAPTURE) === false) {
			return null;
		}
		$start = null;
		foreach ($matches[0] as $match) {
			if ($match[1] >= $offset) {
				break;
			}
			$start = $match[1] + strlen($match[0]);
		}
		if ($start === null) {
			return null;
		}
		$semicolon = strpos($text, ';', $start);
		$end = $semicolon === false ? strlen($text) : $semicolon;
		$rhs = trim(substr($text, $start, min($end - $start, 400)));
		return $rhs === '' ? null : $rhs;
	}

	/**
	 * @return array<int, string>
	 */
	private function expressionCandidates(
		PhpDocumentContext $context,
		string $expression,
		int $offset,
		int $depth,
	): array {
		if ($depth > self::MAX_DEPTH) {
			return [];
		}
		// `(new StatusChanged([...]))->fillNillable()`: скобки вокруг выражения
		// не меняют тип, но мешают разбору — снимаем внешние.
		$current = self::stripOuterParens(trim($expression));
		$candidates = [];
		if (preg_match('/^\$([A-Za-z_][A-Za-z0-9_]*)\s*->\s*([A-Za-z_][A-Za-z0-9_]*)$/', $current, $propertyMatch) === 1) {
			$receivers = $propertyMatch[1] === 'this'
				? [($context->classAt($offset)['fqcn'] ?? '')]
				: $this->variableCandidates($context, '$' . $propertyMatch[1], $offset, $depth + 1);
			$result = [];
			$documentClass = ltrim((string) ($context->classAt($offset)['fqcn'] ?? ''), '\\');
			foreach (array_filter($receivers) as $receiver) {
				$receiver = ltrim((string) $receiver, '\\');
				$property = $this->repository->findPropertyInHierarchy($receiver, $propertyMatch[2]);
				$type = $property !== null ? trim((string) ($property['type'] ?? '')) : '';
				$owner = $property !== null
					? trim((string) ($property['class_fqcn'] ?? $receiver))
					: $receiver;
				// Класс ещё не в индексе (файл только что создан/изменён):
				// тип нативного свойства берём из текста документа.
				if ($type === '' && $documentClass !== '' && strcasecmp($owner, $documentClass) === 0) {
					$type = (string) $this->documentPropertyType($context, $propertyMatch[2]);
				}
				if ($type !== '') {
					$result = array_merge($result, $this->typeCandidatesFor($type, $owner, $context));
				}
			}
			return array_values(array_unique($result));
		}
		// `$status = OrderStatus::Active;` — значение enum имеет тип самого enum.
		if (preg_match(
			'/^(?:(self|static|parent)|(\\\\?[A-Za-z_][A-Za-z0-9_\\\\]*))::([A-Za-z_][A-Za-z0-9_]*)$/',
			$current,
			$enumMatch,
		) === 1) {
			$receivers = [];
			if (($enumMatch[1] ?? '') !== '') {
				$class = $context->classAt($offset);
				if ($class !== null) {
					if (strtolower($enumMatch[1]) === 'parent') {
						$row = $this->repository->classByName($class['fqcn']);
						$parent = $row !== null ? $this->repository->parentClassName($row) : null;
						if ($parent !== null) {
							$receivers[] = $parent;
						}
					} else {
						$receivers[] = $class['fqcn'];
					}
				}
			} else {
				$receivers = $context->classCandidates($enumMatch[2]);
			}
			foreach (array_values(array_unique($receivers)) as $receiver) {
				$constant = $this->repository->findConstantInHierarchy((string) $receiver, $enumMatch[3]);
				if ($constant !== null && (string) ($constant['type'] ?? '') === 'case') {
					return [ltrim((string) $receiver, '\\')];
				}
			}
			return [];
		}
		for ($guard = 0; $guard < self::MAX_DEPTH; $guard++) {
			$next = null;
			// `(new IntegerField('ID'))->configurePrimary()`: скобки закрываются
			// раньше конца выражения, поэтому stripOuterParens их не снимает
			// (он убирает только скобки вокруг всего выражения). Разбираем
			// группу отдельно, хвост цепочки — обычным шагом ниже.
			if ($candidates === [] && $current !== '' && $current[0] === '(') {
				$close = $this->matchingParen($current, 0);
				if ($close > 0 && $close < strlen($current) - 1) {
					$candidates = $this->expressionCandidates(
						$context,
						substr($current, 1, $close - 1),
						$offset,
						$depth + 1,
					);
					if ($candidates === []) {
						return [];
					}
					$current = ltrim(substr($current, $close + 1));
					if ($current === '') {
						return $candidates;
					}
					continue;
				}
			}
			// Продолжение цепочки: `->method()` к уже известному результату.
			// Раньше шаг цепочки обрабатывался только сразу после вызова, поэтому
			// третья и последующие ссылки (`a()->b()->c()->d()`) терялись.
			if ($candidates !== [] && preg_match('/^\s*->\s*([A-Za-z_][A-Za-z0-9_]*)\s*\(/', $current, $chainNext) === 1) {
				$candidates = $this->methodCallReturnCandidates($candidates, $chainNext[1], $context);
				if ($candidates === []) {
					return [];
				}
				$current = $this->afterCall($current, strlen($chainNext[0]) - 1);
				if ($current === null) {
					return $candidates;
				}
				continue;
			}
			if (preg_match('/^\$GLOBALS\s*\[\s*[\'"]([A-Za-z_][A-Za-z0-9_]*)[\'"]\s*\]$/', $current, $globalsMatch) === 1) {
			$class = PhpDocumentContext::globalClass($globalsMatch[1]);
			return $class !== null ? [$class] : [];
		}
		if (preg_match('/^new\s+([\\\\A-Za-z_][\\\\A-Za-z0-9_]*)/', $current, $match) === 1) {
				$candidates = $this->existing($context->classCandidates($match[1]));
				$next = $this->afterCall($current, strlen($match[0]));
			} elseif (preg_match(
				'/^(?:(self|static|parent)|(\\\\?[A-Za-z_][A-Za-z0-9_\\\\]*))::([A-Za-z_][A-Za-z0-9_]*)\s*\(/',
				$current,
				$match,
			) === 1) {
				$receivers = [];
				if (($match[1] ?? '') !== '') {
					$class = $context->classAt($offset);
					if ($class !== null) {
						if (strtolower($match[1]) === 'parent') {
							$row = $this->repository->classByName($class['fqcn']);
							$parent = $row !== null ? $this->repository->parentClassName($row) : null;
							if ($parent !== null) {
								$receivers[] = $parent;
							}
						} else {
							$receivers[] = $class['fqcn'];
						}
					}
				} else {
					$receivers = $context->classCandidates($match[2]);
				}
				$candidates = $this->methodCallReturnCandidates($receivers, $match[3], $context);
				$next = $this->afterCall($current, strlen($match[0]) - 1);
			} elseif (preg_match('/^\$([A-Za-z_][A-Za-z0-9_]*)\s*->\s*([A-Za-z_][A-Za-z0-9_]*)\s*\(/', $current, $match) === 1) {
				$receivers = $this->variableCandidates($context, '$' . $match[1], $offset, $depth + 1);
				$candidates = $this->methodCallReturnCandidates($receivers, $match[2], $context);
				$next = $this->afterCall($current, strlen($match[0]) - 1);
			} else {
				return $candidates;
			}
			if ($candidates === []) {
				return [];
			}
			if ($next === null || preg_match('/^\s*->\s*([A-Za-z_][A-Za-z0-9_]*)\s*\(/', $next, $chain) !== 1) {
				return $candidates;
			}
			$candidates = $this->methodCallReturnCandidates($candidates, $chain[1], $context);
			$current = $this->afterCall($next, strlen($chain[0]) - 1);
			if ($current === null) {
				return $candidates;
			}
		}
		return $candidates;
	}

	private static function stripOuterParens(string $expression): string
	{
		$current = $expression;
		while (strlen($current) > 2 && $current[0] === '(' && str_ends_with($current, ')')) {
			$depth = 0;
			$closesAtStart = false;
			$length = strlen($current);
			for ($i = 0; $i < $length; $i++) {
				if ($current[$i] === '(') {
					$depth++;
				} elseif ($current[$i] === ')') {
					$depth--;
					if ($depth === 0) {
						$closesAtStart = $i === $length - 1;
						break;
					}
				}
			}
			if (!$closesAtStart) {
				return $current;
			}
			$current = trim(substr($current, 1, -1));
		}
		return $current;
	}

	private function afterCall(string $expression, int $openOrPrefixLength): ?string
	{
		$open = strpos($expression, '(', max(0, $openOrPrefixLength - 1));
		if ($open === false) {
			return null;
		}
		$depth = 0;
		$length = strlen($expression);
		for ($i = $open; $i < $length; $i++) {
			if ($expression[$i] === '(') {
				$depth++;
			} elseif ($expression[$i] === ')') {
				$depth--;
				if ($depth === 0) {
					return substr($expression, $i + 1);
				}
			}
		}
		return null;
	}

	/**
	 * `$this`/`static` дают тип получателя (позднее статическое связывание),
	 * а не класс, где объявлен метод. Это верно и для `->`, и для `::`:
	 * `HeaderSections::getInstance()` с `@return static` возвращает HeaderSections,
	 * а не трейт Singleton, где объявлен `getInstance()`.
	 */
	private function methodCallReturnCandidates(
		array $receivers,
		string $methodName,
		PhpDocumentContext $context,
	): array {
		foreach (array_values(array_unique($receivers)) as $receiver) {
			if ($this->repository->classByName($receiver) === null) {
				continue;
			}
			$method = $this->repository->findMethodInHierarchy($receiver, $methodName);
			if ($method === null) {
				continue;
			}
			$candidates = $this->returnTypeCandidates($receiver, $method, $context);
			if ($candidates !== []) {
				return $candidates;
			}
		}
		return [];
	}

	/**
	 * @param array<string, mixed> $method
	 * @return array<int, string>
	 */
	private function returnTypeCandidates(
		string $declaringClass,
		array $method,
		PhpDocumentContext $context,
	): array {
		$receiver = $declaringClass;
		// Важно: тип объявлен в классе, где метод ОБЪЯВЛЕН (его namespace и use),
		// а не в классе получателя — иначе алиасы вроде `use Result as QueryResult`
		// не находятся у наследника.
		$owner = trim((string) ($method['class_fqcn'] ?? ''));
		if ($owner !== '') {
			$declaringClass = $owner;
		}
		$candidates = $this->typeCandidatesFor(
			(string) ($method['return_type'] ?? ''),
			$declaringClass,
			$context,
			$receiver,
		);
		if ($candidates !== []) {
			return $candidates;
		}
		// Легаси-методы Битрикса часто без @return: `CGroup::GetList()` возвращает
		// `$res = $DB->Query(...)`. Без этого после `->` не было `Fetch`, а вызов
		// `->Fetch()` выглядел неизвестным методом.
		return $this->legacyReturnCandidates($declaringClass, $method);
	}

	/**
	 * Вывод типа для метода без объявленного возврата: `return $var;`, где
	 * `$var = $DB->Query(...)`, и сам `CDatabase::Query()`.
	 *
	 * @param array<string, mixed> $method
	 * @return array<int, string>
	 */
	private function legacyReturnCandidates(string $owner, array $method): array
	{
		$name = strtolower((string) ($method['name'] ?? ''));
		if ($name === 'query' && $this->repository->classIsA($owner, 'CDatabase')) {
			return ['CDBResult'];
		}
		$body = $this->methodBody($method);
		if ($body === null) {
			return [];
		}
		if (preg_match_all(
			'/\$([A-Za-z_][A-Za-z0-9_]*)\s*=\s*\$DB\s*->\s*Query\s*\(/i',
			$body,
			$matches,
		) === false) {
			return [];
		}
		$result = [];
		foreach (array_unique($matches[1]) as $variable) {
			if (preg_match('/\breturn\s+\$' . preg_quote($variable, '/') . '\s*;/i', $body) === 1) {
				$result[] = 'CDBResult';
				break;
			}
		}
		return $result;
	}

	/**
	 * Тело метода из файла объявления (строки замаскированы, чтобы скобки в
	 * строках не сбивали поиск). Читаем один раз на метод.
	 *
	 * @param array<string, mixed> $method
	 */
	private function methodBody(array $method): ?string
	{
		$file = (string) ($method['file'] ?? '');
		$line = (int) ($method['line'] ?? 0);
		if ($file === '' || str_starts_with($file, '<') || $line <= 0) {
			return null;
		}
		$key = $file . ':' . $line;
		if (array_key_exists($key, $this->methodBodyCache)) {
			return $this->methodBodyCache[$key];
		}
		$text = @file_get_contents($file);
		if (!is_string($text)) {
			return $this->methodBodyCache[$key] = null;
		}
		$masked = JsScanner::maskCode(PhpSource::phpOnly($text), true);
		// Начало строки объявления.
		$offset = 0;
		for ($current = 1; $current < $line; $current++) {
			$next = strpos($masked, "\n", $offset);
			if ($next === false) {
				return $this->methodBodyCache[$key] = null;
			}
			$offset = $next + 1;
		}
		$open = strpos($masked, '{', $offset);
		if ($open === false) {
			return $this->methodBodyCache[$key] = null;
		}
		$depth = 0;
		$length = strlen($masked);
		for ($i = $open; $i < $length; $i++) {
			if ($masked[$i] === '{') {
				$depth++;
			} elseif ($masked[$i] === '}') {
				$depth--;
				if ($depth === 0) {
					return $this->methodBodyCache[$key] = substr($masked, $open, $i - $open + 1);
				}
			}
		}
		return $this->methodBodyCache[$key] = null;
	}

	/**
	 * @return array<int, string>
	 */
	private function typeCandidatesFor(
		string $type,
		string $declaringClass,
		PhpDocumentContext $context,
		?string $lateStaticClass = null,
	): array {
		$type = trim($type);
		if ($type === '') {
			return [];
		}
		$namespace = $this->namespaceOf($declaringClass);
		$result = [];
		foreach (preg_split('/[|&]/', $type) ?: [] as $part) {
			$part = trim($part, " \t\n\r\0\x0B?");
			if ($part === '') {
				continue;
			}
			$lower = strtolower($part);
			// `@return $this`/`@return static` — fluent-метод ORM-цепочки
			// (`setSelect()`, `where()`, `configureTitle()`) возвращает тот же
			// объект: тип остаётся типом получателя (позднее статическое
			// связывание), а не объявившего класса.
			if ($lower === '$this' || $lower === 'static') {
				$result[] = $lateStaticClass ?? $declaringClass;
				continue;
			}
			if ($lower === 'self') {
				// В трейте `self` — это класс, который трейт использует (PHP
				// подставляет трейт в класс), поэтому берём получателя.
				$result[] = $this->selfClass($declaringClass, $lateStaticClass);
				continue;
			}
			if ($lower === 'parent') {
				$owner = $this->selfClass($declaringClass, $lateStaticClass);
				$row = $this->repository->classByName($owner);
				$parent = $row !== null ? $this->repository->parentClassName($row) : null;
				if ($parent !== null) {
					$result[] = $parent;
				}
				continue;
			}
			if ($this->isBuiltin($part)) {
				continue;
			}
			$picked = $this->pickClassForType($part, $namespace, $context, $declaringClass);
			if ($picked !== null) {
				$result[] = $picked;
			}
		}
		return array_values(array_unique($result));
	}

	/**
	 * Для короткого типа (`Item`) приоритет: namespace объявляющего класса →
	 * алиасы документа → поиск по короткому имени → глобальное имя.
	 * Глобальное `Item` может быть посторонним классом из другого файла.
	 */
	private function pickClassForType(
		string $part,
		string $namespace,
		PhpDocumentContext $context,
		?string $declaringClass = null,
	): ?string {
		if (str_starts_with($part, '\\')) {
			$absolute = ltrim($part, '\\');
			return $this->repository->classByName($absolute) !== null ? $absolute : null;
		}
		// `@return QueryResult` в файле с `use ...Result as QueryResult`:
		// имя резолвится в контексте ОБЪЯВЛЕНИЯ, а не по короткому имени
		// (иначе `Bitrix\Ldap\QueryResult` перебивает `Bitrix\Main\ORM\Query\Result`).
		$uses = $this->usesForClass($declaringClass);
		if ($uses !== []) {
			$resolved = PhpUseMap::resolve($part, $uses);
			if ($resolved !== $part && $this->repository->classByName($resolved) !== null) {
				return $resolved;
			}
		}
		$ordered = [];
		if ($namespace !== '' && !str_contains($part, '\\')) {
			$ordered[] = $namespace . '\\' . $part;
		}
		foreach ($context->classCandidates($part) as $candidate) {
			if ($candidate !== $part) {
				$ordered[] = $candidate;
			}
		}
		foreach (array_unique($ordered) as $candidate) {
			if ($this->repository->classByName($candidate) !== null) {
				return $candidate;
			}
		}
		// Глобальные легаси-классы (`CFile`, `CDBResult`) ищем как есть.
		// Поиск по короткому имени убран: он давал классы из чужих namespace.
		return $this->repository->classByName($part) !== null ? $part : null;
	}

	/**
	 * Класс, в котором реально исполняется метод: у трейта `self`/`static`/
	 * `parent` указывают на класс-пользователь, у обычного класса — на него самого.
	 */
	private function selfClass(string $declaringClass, ?string $lateStaticClass): string
	{
		if ($lateStaticClass !== null && $lateStaticClass !== '' && $this->ownerIsTrait($declaringClass)) {
			return $lateStaticClass;
		}
		return $declaringClass;
	}

	/** Объявлен ли класс трейтом (кэш: иначе по SQL на каждый вызов). */
	private function ownerIsTrait(string $fqcn): bool
	{
		$key = strtolower(ltrim($fqcn, '\\'));
		if (array_key_exists($key, $this->traitCache)) {
			return $this->traitCache[$key];
		}
		$row = $this->repository->classByName($fqcn);
		return $this->traitCache[$key] = $row !== null
			&& strtolower((string) ($row['kind'] ?? '')) === 'trait';
	}

	/**
	 * `use`-карта файла, где объявлен класс (кэш по FQCN).
	 *
	 * @return array<string, string>
	 */
	private function usesForClass(?string $declaringClass): array
	{
		if ($declaringClass === null || $declaringClass === '') {
			return [];
		}
		$key = strtolower(ltrim($declaringClass, '\\'));
		if (isset($this->fileUsesCache[$key])) {
			return $this->fileUsesCache[$key];
		}
		$row = $this->repository->classByName(ltrim($declaringClass, '\\'));
		$file = $row === null ? '' : (string) ($row['file'] ?? '');
		$uses = [];
		if ($file !== '' && !str_starts_with($file, '<')) {
			$text = @file_get_contents($file);
			if (is_string($text)) {
				$uses = PhpUseMap::parse($text);
			}
		}
		return $this->fileUsesCache[$key] = $uses;
	}

	/**
	 * @param array<int, string> $candidates
	 * @return array<int, string>
	 */
	private function existing(array $candidates): array
	{
		$result = [];
		foreach (array_unique($candidates) as $candidate) {
			if ($this->repository->classByName($candidate) !== null) {
				$result[] = $candidate;
			}
		}
		return $result;
	}

	private function namespaceOf(string $fqcn): string
	{
		$segments = explode('\\', ltrim($fqcn, '\\'));
		array_pop($segments);
		return implode('\\', $segments);
	}

	private function isBuiltin(string $type): bool
	{
		return in_array(strtolower($type), [
			'int', 'integer', 'float', 'double', 'string', 'bool', 'boolean', 'array',
			'object', 'mixed', 'void', 'null', 'never', 'callable', 'iterable', 'self',
			'static', 'parent', 'false', 'true',
		], true);
	}
}
