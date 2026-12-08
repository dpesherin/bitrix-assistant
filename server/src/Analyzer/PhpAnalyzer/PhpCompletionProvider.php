<?php

declare(strict_types=1);

namespace BitrixLsp\Analyzer\PhpAnalyzer;

use BitrixLsp\Config;
use BitrixLsp\Index\Repository;
use BitrixLsp\Support\DocBlock;
use BitrixLsp\Support\HoverColor;
use BitrixLsp\Support\Paths;
use BitrixLsp\Support\PhpSource;
use BitrixLsp\Support\TextDocument;

/**
 * Автодополнение PHP: FQCN, методы класса (`::`, `$this->`, `$var->`),
 * ключи `$arParams` компонента и переопределения методов предка.
 */
final class PhpCompletionProvider
{
	/** Объявления после модификаторов: `public func`, `private const`. */
	private const DECLARATIONS = [
		'function' => "function \${1:name}(\${2}) {\n\t\$0\n}",
		'const' => 'const \${1:NAME} = \${2:null};',
	];

	/** Магические методы: объявление целиком по префиксу `__con`. */
	private const MAGIC_METHODS = [
		'__construct',
		'__destruct',
		'__call',
		'__callStatic',
		'__get',
		'__set',
		'__isset',
		'__unset',
		'__sleep',
		'__wakeup',
		'__serialize',
		'__unserialize',
		'__toString',
		'__invoke',
		'__set_state',
		'__clone',
		'__debugInfo',
	];

	/** Слова в теле класса, по которым нельзя начинать переопределение метода. */
	private const NON_METHOD_WORDS = [
		'use', 'namespace', 'const', 'case', 'public', 'protected', 'private',
		'static', 'abstract', 'final', 'readonly', 'function', 'class',
		'interface', 'trait', 'enum',
	];

	public function __construct(
		private readonly Repository $repository,
		private readonly PhpTypeInference $inference,
		private readonly PhpSnippetProvider $snippets = new PhpSnippetProvider(),
		private readonly PhpTypeCompletion $types = new PhpTypeCompletion(),
		private readonly ?Config $config = null,
	) {
	}

	/**
	 * @return array<int, array<string, mixed>>
	 */
	public function provide(TextDocument $document, int $offset): array
	{
		// Открывающий тег набирается раньше, чем начинается PHP-код: `<?`,
		// `<?=`, `<php` — сразу готовый сниппет с закрывающим тегом.
		$tags = $this->tagItems($document, $offset);
		if ($tags !== []) {
			return $tags;
		}

		$from = max(0, $offset - 300);
		$before = substr($document->text, $from, $offset - $from);

		$declaration = $this->methodDeclarationItems($document, $offset, $before);
		if ($declaration !== []) {
			return $declaration;
		}

		// `public func`, `private const` — объявление целиком после модификаторов.
		$declarations = $this->declarationItems($document, $offset, $before);
		if ($declarations !== []) {
			return $declarations;
		}

		// Имя метода в теле класса: готовая сигнатура из предка (переопределение).
		$overrides = $this->overrideMethodItems($document, $offset, $before);
		if ($overrides !== []) {
			return $overrides;
		}

		// `namespace Foo\Bar` / `use Foo\Bar` — подсказки по вложенным
		// пространствам имён и классам. Раньше эта позиция попадала в общую
		// ветку, которая явно исключала слова `namespace`/`use`, и не было
		// ничего до тех пор, пока не наберёшь имя класса целиком.
		if (preg_match('/(?:^|[\n;{}>])\s*(namespace|use)\s+([\\\\A-Za-z0-9_]*)$/i', $before, $nsMatch) === 1) {
			$nsItems = $this->namespaceItems($document, $offset, strtolower($nsMatch[1]), $nsMatch[2]);
			if ($nsItems !== []) {
				return $nsItems;
			}
		}

		// Встроенные типы PHP в позиции типа: `function f(): str`, `f(str`,
		// `public ?arr`, `string|arr`. Окно больше обычного: сигнатура может
		// занимать несколько строк.
		$typeWindow = substr($document->text, max(0, $offset - 4000), min($offset, 4000));
		$typeItems = $this->types->provide($document, $offset, $typeWindow);
		if ($typeItems !== []) {
			return $typeItems;
		}

		if (preg_match('/\$arParams\[\s*[\'"]([A-Za-z0-9_]*)$/', $before, $matches) === 1) {
			return $this->paramItems($document, $offset, $matches[1]);
		}

		if (preg_match('/\$arResult\[\s*[\'"]([A-Za-z0-9_]*)$/', $before, $matches) === 1) {
			return $this->resultItems($document, $offset, $matches[1]);
		}

		// Легаси-форма `$GLOBALS['APPLICATION']->` — тип известен из таблицы глобалов.
		if (preg_match('/\$GLOBALS\s*\[\s*[\'"]([A-Za-z_][A-Za-z0-9_]*)[\'"]\s*\]\s*->\s*([A-Za-z_][A-Za-z0-9_]*)?$/', $before, $globalsMatch) === 1) {
			$globalClass = PhpDocumentContext::globalClass($globalsMatch[1]);
			if ($globalClass !== null) {
				return $this->memberItems($document, $offset, $globalClass, $globalsMatch[2] ?? '', true, false);
			}
		}

		if (preg_match('/\$([A-Za-z_][A-Za-z0-9_]*)\s*->\s*([A-Za-z_][A-Za-z0-9_]*)?$/', $before, $matches) === 1) {
			$context = PhpDocumentContext::create($document);
			return $this->methodsForVariable($document, $offset, $context, $matches[1], $matches[2] ?? '');
		}

		if (preg_match('/->\s*([A-Za-z_][A-Za-z0-9_]*)?$/', $before, $chainMatch) === 1) {
			$arrow = strrpos($before, '->');
			$expression = $arrow === false ? '' : $this->lastExpression(substr($before, 0, $arrow));
			if ($expression !== '' && (str_contains($expression, '(') || str_contains($expression, '->'))) {
				$context = PhpDocumentContext::create($document);
				$classes = $this->inference->expressionCandidatesFor($context, $expression, $offset);
				foreach ($classes as $class) {
					$items = $this->memberItems($document, $offset, $class, $chainMatch[1] ?? '', true, true);
					if ($items !== []) {
						return $items;
					}
				}
			}
		}

		if (preg_match('/([\\\\A-Za-z0-9_]+)\s*::\s*([A-Za-z_][A-Za-z0-9_]*)?$/', $before, $matches) === 1) {
			$context = PhpDocumentContext::create($document);
			return $this->methodsForClassName($document, $offset, $context, $matches[1], $matches[2] ?? '');
		}

		// Локальные переменные: `$`, `$it` — по тексту текущего документа,
		// без сохранения и без индекса (работает и для untitled, и для public).
		if (preg_match('/\$([A-Za-z_][A-Za-z0-9_]*)?$/', $before, $varMatch) === 1) {
			$prefix = $varMatch[0];
			$prior = substr($before, 0, strlen($before) - strlen($prefix));
			if (preg_match('/(?:->|::|\$)\s*$/', $prior) !== 1) {
				return $this->variableItems($document, $offset, $varMatch[1] ?? '');
			}
		}

		// Глобальные функции и константы: только в обычной позиции имени,
		// не после `->`, `::`, `\`, `$` и не в объявлении.
		if (preg_match('/(?<![$\\\\:>])([A-Za-z_][A-Za-z0-9_]*)$/', $before, $matches) === 1) {
			$prefix = $matches[1];
			$prior = rtrim(substr($before, 0, strlen($before) - strlen($prefix)));
			// Абсолютное имя или namespace-путь (`\\CF`, `\\Bitrix\\Main\\Lo`) —
			// это позиция класса, её обрабатывает клиентский провайдер. Функции
			// здесь не предлагаем: иначе на `\\CF` регулярка ниже начинала
			// совпадение с середины имени (`F`) и отдавала функции `F*`.
			if (preg_match('/[\\\\][A-Za-z0-9_\\\\]*$/', $before) === 1) {
				return [];
			}
			if (preg_match('/(?:->|::|\\$|\b(?:new|function|class|interface|trait|enum|use|namespace|extends|implements|const|public|protected|private|static))$/i', $prior) !== 1) {
				$items = $this->globalItems($document, $offset, $prefix);
				// Конструкции языка (`if`, `foreach`, `switch`…) предлагаем только
				// в начале инструкции — и сразу готовым сниппетом с фигурными скобками.
				if ($this->atStatementStart($prior)) {
					$items = array_merge($this->snippets->items($document, $offset, $prefix), $items);
				}
				// `str_con_`: точных совпадений нет. Чтобы виджет не показывал
				// залипший старый список, отдаём ближайший валидный префикс,
				// растянув filterText и диапазон на весь введённый текст.
				if ($items === [] && str_contains($prefix, '_')) {
					$trimmed = rtrim($prefix, '_');
					if ($trimmed !== '' && $trimmed !== $prefix) {
						$fallback = $this->globalItems($document, $offset, $trimmed);
						$range = $document->range($offset - strlen($prefix), $offset);
						foreach ($fallback as &$fallbackItem) {
							$label = (string) ($fallbackItem['label'] ?? '');
							$fallbackItem['filterText'] = $prefix . substr($label, strlen($trimmed));
							$fallbackItem['textEdit'] = [
								'range' => $range,
								'newText' => $label . ((int) ($fallbackItem['kind'] ?? 0) === 3 ? '($0)' : ''),
							];
						}
						unset($fallbackItem);
						$items = $fallback;
					}
				}
				return $items;
			}
		}

		// Автодополнение классов перенесено в нативный VS Code-провайдер
		// (src/features/phpClassCompletion.ts): он умеет вставлять `use`
		// и не конфликтует с определением слова в PHP (обратный слэш).
		return [];
	}

	/**
	 * Открывающие теги PHP по мере набора: `<`, `<?`, `<?=`, `<php`.
	 * Выбор вставляет тег сразу с закрывающим тегом.
	 *
	 * @return array<int, array<string, mixed>>
	 */
	public function tagItems(TextDocument $document, int $offset): array
	{
		$from = max(0, $offset - 16);
		$before = substr($document->text, $from, $offset - $from);
		if (preg_match('/(<|<ph(?:p)?|<\?(?:p(?:h(?:p)?)?|=)?)$/i', $before, $matches) !== 1) {
			return [];
		}
		$token = $matches[1];
		$tokenStart = $offset - strlen($token);
		// Если перед `<` уже открыт PHP-блок, это оператор сравнения, а не тег.
		$prefix = substr($document->text, 0, max(0, $tokenStart));
		$open = strrpos($prefix, '<?');
		$close = strrpos($prefix, '?>');
		if ($open !== false && ($close === false || $open > $close)) {
			return [];
		}
		$typed = strtolower($token);
		$variants = [
			'<?php' => [
				'label' => '<?php',
				'newText' => '<?php $0 ?>',
				'sort' => '0_php',
				'doc' => '`<?php … ?>` — блок PHP в шаблоне. Вставляется сразу с закрывающим `?>`.',
			],
			'<?=' => [
				'label' => '<?=',
				'newText' => '<?= $0 ?>',
				'sort' => '1_echo',
				'doc' => '`<?= … ?>` — короткий вывод значения. Вставляется сразу с закрывающим `?>`.',
			],
			'<?' => [
				'label' => '<?',
				'newText' => '<? $0 ?>',
				'sort' => '2_short',
				'doc' => '`<? … ?>` — короткий открывающий тег. Вставляется сразу с закрывающим `?>`.',
			],
		];
		$range = $document->range($tokenStart, $offset);
		$items = [];
		foreach ($variants as $tag => $variant) {
			// `<php`/`<ph` — частая опечатка вместо `<?php`; остальные варианты
			// подбираются по префиксу набранного тега.
			$matchesTyped = $typed === '<' || (
				str_starts_with($typed, '<?')
					? str_starts_with($tag, $typed)
					: $tag === '<?php'
			);
			if (!$matchesTyped) {
				continue;
			}
			$items[] = [
				'label' => $variant['label'],
				'kind' => 14, // CompletionItemKind.Keyword
				'detail' => 'открывающий тег PHP',
				'filterText' => $token,
				'sortText' => $variant['sort'],
				'textEdit' => ['range' => $range, 'newText' => $variant['newText']],
				'insertTextFormat' => 2,
				'documentation' => ['kind' => 'markdown', 'value' => $variant['doc']],
			];
		}
		return $items;
	}

	/**
	 * Подсказки в объявлении namespace и в use: вложенные пространства имён,
	 * а для use — ещё и классы. Раньше на `namespace ` и `use ` не было
	 * ничего: общая ветка явно исключала эти слова.
	 *
	 * @return array<int, array<string, mixed>>
	 */
	private function namespaceItems(TextDocument $document, int $offset, string $keyword, string $prefix): array
	{
		$leading = str_starts_with($prefix, '\\');
		$bare = ltrim($prefix, '\\');
		$lead = $leading ? '\\' : '';
		$range = $document->range($offset - strlen($prefix), $offset);
		$items = [];
		$seen = [];
		$add = function (string $full, int $kind, string $detail, string $sort) use (&$items, &$seen, $lead, $range): void {
			$full = trim($full, '\\');
			if ($full === '') {
				return;
			}
			$key = strtolower($full);
			if (isset($seen[$key])) {
				return;
			}
			$seen[$key] = true;
			$insert = $lead . $full;
			$items[] = [
				'label' => $full,
				'kind' => $kind,
				'detail' => $detail,
				'filterText' => $insert,
				'sortText' => $sort . '_' . strtolower($full),
				'textEdit' => ['range' => $range, 'newText' => $insert],
				'documentation' => [
					'kind' => 'markdown',
					'value' => ($kind === 9 ? '**namespace** `' : '**класс** `') . $full . '`',
				],
			];
		};

		$namespaces = [];
		if ($bare === '') {
			foreach ($this->repository->namespaceRoots(100) as $row) {
				$root = ltrim((string) ($row['namespace'] ?? ''), '\\');
				if ($root !== '') {
					$namespaces[$root] = true;
				}
			}
		} else {
			foreach ($this->repository->namespacesByPrefix($bare, 100) as $row) {
				$namespace = ltrim((string) ($row['namespace'] ?? ''), '\\');
				if ($namespace === '' || stripos($namespace, $bare) !== 0) {
					continue;
				}
				// Показываем каждый уровень вложенности, а не только полный
				// namespace: набрав `Master\`, получаем и `Master\Parkx`,
				// и `Master\Parkx\Models`, и `Master\Parkx\Models\Traits`.
				$accumulated = '';
				foreach (explode('\\', $namespace) as $segment) {
					$accumulated = $accumulated === '' ? $segment : $accumulated . '\\' . $segment;
					if (strlen($accumulated) > strlen($bare) && stripos($accumulated, $bare) === 0) {
						$namespaces[$accumulated] = true;
					}
				}
			}
		}
		$namespaces = array_keys($namespaces);
		sort($namespaces, SORT_NATURAL | SORT_FLAG_CASE);
		foreach (array_slice($namespaces, 0, 100) as $namespace) {
			$add((string) $namespace, 9, 'namespace', '0');
		}

		if ($keyword === 'use' && $bare !== '') {
			foreach ($this->repository->classesByPrefix($bare, 100) as $row) {
				$add(ltrim((string) ($row['fqcn'] ?? ''), '\\'), 7, 'класс', '1');
			}
		}
		return $items;
	}

	/**
	 * Позиция начала инструкции — только здесь предлагаем конструкции языка.
	 * `:` из типа возврата (`function f(): Foo`) и тернарника сюда не попадает:
	 * ветка `case`/`default` проверяется отдельно.
	 */
	private function atStatementStart(string $prior): bool
	{
		$text = rtrim($prior);
		if ($text === '') {
			return true;
		}
		if (preg_match('/(?:[;{}]|<\?(?:php|=)?)$/i', $text) === 1) {
			return true;
		}
		return preg_match('/(?:\bcase\s+[^:;{}]+|\bdefault)\s*:$/i', $text) === 1;
	}

	/**
	 * Объявление магического метода в теле класса: `__con` → полная конструкция.
	 *
	 * @return array<int, array<string, mixed>>
	 */
	/**
	 * Объявления членов класса после модификаторов: `public func` → функция,
	 * `private const` → константа. Без этого на `public func` не было ничего:
	 * общая ветка подсказок исключает позиции после `public`/`private`.
	 *
	 * @return array<int, array<string, mixed>>
	 */
	private function declarationItems(TextDocument $document, int $offset, string $before): array
	{
		if (preg_match(
			'/(?:^|[;{}\s])(?:(?:public|protected|private|static|final|abstract|readonly)\s+)+([A-Za-z_][A-Za-z0-9_]*)$/',
			$before,
			$matches,
		) !== 1) {
			return [];
		}
		$prefix = strtolower($matches[1]);
		$range = $document->range($offset - strlen($matches[1]), $offset);
		$items = [];
		foreach (self::DECLARATIONS as $keyword => $snippet) {
			if (!str_starts_with($keyword, $prefix)) {
				continue;
			}
			$items[] = [
				'label' => $keyword,
				'kind' => 15, // Snippet
				'detail' => 'объявление',
				'labelDetails' => ['detail' => 'член класса'],
				'filterText' => $keyword,
				'sortText' => '0_' . $keyword,
				'textEdit' => ['range' => $range, 'newText' => $snippet],
				'insertTextFormat' => 2,
				'documentation' => self::documentation(
					$keyword . ' …',
					'Объявление с телом и полями для подстановки.',
					[],
				),
			];
		}
		return $items;
	}

	private function methodDeclarationItems(TextDocument $document, int $offset, string $before): array
	{
		if (preg_match('/(?<![\w$>:\\\\])(__[A-Za-z0-9_]*)$/', $before, $matches) !== 1) {
			return [];
		}
		$prefix = $matches[1];
		$context = PhpDocumentContext::create($document);
		if ($context->classAt($offset) === null || $context->isInMethodBody($offset)) {
			return [];
		}
		// `function __con` — `function` уже набран, второй раз его не пишем.
		$prior = substr($before, 0, strlen($before) - strlen($prefix));
		$afterFunction = preg_match('/\bfunction\s+$/', $prior) === 1;
		$visibility = $afterFunction ? '' : 'public function ';
		$range = $document->range($offset - strlen($prefix), $offset);
		$items = [];
		foreach (self::MAGIC_METHODS as $name) {
			if (stripos($name, $prefix) !== 0) {
				continue;
			}
			$items[] = [
				'label' => $name,
				'kind' => 2,
				'detail' => 'объявление',
				'labelDetails' => ['detail' => '()'],
				'filterText' => $name,
				'sortText' => '0_' . strtolower($name),
				'textEdit' => [
					'range' => $range,
					'newText' => $visibility . $name . '($0)' . "\n{\n}",
				],
				'insertTextFormat' => 2,
				'documentation' => self::documentation(
					$visibility . $name . '()',
					'Магический метод: объявление с телом.',
					[],
				),
			];
		}
		return $items;
	}

	/** Часть сигнатуры для серой подписи в списке: `(params): return`. */
	private static function signatureDetail(string $signature): string
	{
		$open = strpos($signature, '(');
		return $open === false ? '' : trim(substr($signature, $open));
	}

	/**
	 * Переопределение метода предка: по имени в теле класса подставляется
	 * готовая сигнатура как у родителя или интерфейса (видимость, static,
	 * параметры, возвращаемый тип) и тело с курсором. Для PHP 8.3+ — с
	 * `#[\Override]`.
	 *
	 * Работает и для ещё не сохранённого файла: предки берутся из текста
	 * документа (`extends`/`implements`), а методы — из индекса.
	 *
	 * @return array<int, array<string, mixed>>
	 */
	private function overrideMethodItems(TextDocument $document, int $offset, string $before): array
	{
		// Набираемое имя метода и текст до него (для проверки «начало инструкции»).
		if (preg_match('/(?<![\w$>:\\\\])([A-Za-z_][A-Za-z0-9_]*)$/', $before, $matches) === 1) {
			$prefix = $matches[1];
			$prior = substr($before, 0, strlen($before) - strlen($prefix));
			// `use Trait;`, `const`, модификаторы — не имя объявляемого метода.
			if (in_array(strtolower($prefix), self::NON_METHOD_WORDS, true)) {
				return [];
			}
		} elseif (preg_match('/[;{}]\s*$/', $before) === 1) {
			// Ctrl+Space в пустой строке класса: показываем все переопределения.
			$prefix = '';
			$prior = $before;
		} else {
			return [];
		}
		if (!$this->atStatementStart($prior)) {
			return [];
		}

		$context = PhpDocumentContext::create($document);
		$class = $context->classAt($offset);
		if ($class === null || $context->isInMethodBody($offset)) {
			return [];
		}
		$ancestors = $this->overrideAncestors($context, $class);
		if ($ancestors === []) {
			return [];
		}

		// Уже объявленные в этом классе методы (по тексту документа) не предлагаем.
		$declared = [];
		foreach ((array) ($class['methods'] ?? []) as $method) {
			$name = strtolower((string) ($method['name'] ?? ''));
			if ($name !== '') {
				$declared[$name] = true;
			}
		}

		$range = $document->range($offset - strlen($prefix), $offset);
		$attribute = $this->overrideAttributeEnabled() ? "#[\\Override]\n" : '';
		$prefixLower = strtolower($prefix);
		$items = [];
		// Методы прямых предков: родитель важнее интерфейсов.
		$parentMethods = [];
		foreach ($ancestors as $ancestor) {
			foreach ($this->repository->methodsForClassWithParents($ancestor) as $name => $method) {
				if (!isset($parentMethods[$name])) {
					$parentMethods[$name] = $method;
				}
			}
		}
		foreach ($parentMethods as $method) {
			$name = (string) ($method['name'] ?? '');
			$lower = strtolower($name);
			// Магические методы (включая `__construct`) отдаёт отдельная ветка.
			if ($name === '' || str_starts_with($name, '__') || isset($declared[$lower])) {
				continue;
			}
			if ((string) ($method['visibility'] ?? 'public') === 'private') {
				continue;
			}
			if ($prefixLower !== '' && !str_starts_with($lower, $prefixLower)) {
				continue;
			}
			$declaredIn = ltrim((string) ($method['class_fqcn'] ?? $ancestors[0]), '\\');
			$signature = self::methodSignature($method);
			$visibility = (string) ($method['visibility'] ?? 'public');
			$declaration = $visibility
				. ((int) ($method['is_static'] ?? 0) === 1 ? ' static' : '')
				. ' function ' . $signature;
			$items[] = [
				'label' => $name,
				'kind' => 2, // Method
				'detail' => 'переопределение · ' . $declaredIn,
				'labelDetails' => ['detail' => self::signatureDetail($signature)],
				'filterText' => $name,
				'sortText' => '0_' . $lower,
				'textEdit' => [
					'range' => $range,
					'newText' => $attribute . $declaration . "\n{\n\t\$0\n}",
				],
				'insertTextFormat' => 2,
				'documentation' => self::documentation(
					$declaration,
					'Переопределение: сигнатура скопирована у ' . $declaredIn . '.',
					['Класс' => $declaredIn],
					$method['file'] ?? null,
					isset($method['line']) ? (int) $method['line'] : null,
				),
			];
		}
		return $items;
	}

	/**
	 * Предки, методы которых можно переопределить: родитель и реализуемые
	 * интерфейсы. Для класса из индекса — его прямые предки; для ещё не
	 * сохранённого — из текста документа с разрешением через `use`.
	 *
	 * @param array<string, mixed> $class
	 * @return array<int, string>
	 */
	private function overrideAncestors(PhpDocumentContext $context, array $class): array
	{
		$fqcn = ltrim((string) ($class['fqcn'] ?? ''), '\\');
		if ($fqcn !== '' && $this->repository->classByName($fqcn) !== null) {
			return $this->repository->directAncestorsOf($fqcn);
		}
		$names = [];
		$extends = $class['extends'] ?? null;
		if (is_string($extends) && $extends !== '') {
			$names[] = $extends;
		}
		foreach ((array) ($class['implements'] ?? []) as $implemented) {
			if (is_string($implemented) && $implemented !== '') {
				$names[] = $implemented;
			}
		}
		$resolved = [];
		foreach ($names as $name) {
			foreach ($context->classCandidates($name) as $candidate) {
				if ($this->repository->classByName($candidate) !== null) {
					$resolved[] = $candidate;
					break;
				}
			}
		}
		return array_values(array_unique($resolved));
	}

	/**
	 * Сигнатура метода из индекса; возвращаемый тип дополняется, если в
	 * сохранённой строке его не было (старые записи индекса).
	 *
	 * @param array<string, mixed> $method
	 */
	private static function methodSignature(array $method): string
	{
		$name = (string) ($method['name'] ?? '');
		$signature = trim((string) ($method['signature'] ?? ''));
		if ($signature === '' || !str_contains($signature, '(')) {
			$signature = $name . '()';
		}
		$returnType = trim((string) ($method['return_type'] ?? ''));
		if ($returnType !== '' && preg_match('/\)\s*:/', $signature) !== 1) {
			$signature .= ': ' . $returnType;
		}
		return $signature;
	}

	/** `#[\Override]` существует только с PHP 8.3 — на старых версиях не пишем. */
	private function overrideAttributeEnabled(): bool
	{
		$version = $this->config?->phpVersion ?? 'auto';
		if ($version === 'auto') {
			$version = PHP_VERSION;
		}
		return version_compare($version, '8.3', '>=');
	}

	/** Короткое значение константы для подписи в списке. */
	private static function shortValue(string $value, int $limit = 38): string
	{
		$value = trim(preg_replace('/\s+/', ' ', $value) ?? '');
		if ($value === '') {
			return '';
		}
		$length = function_exists('mb_strlen') ? mb_strlen($value) : strlen($value);
		if ($length <= $limit) {
			return $value;
		}
		$cut = function_exists('mb_substr') ? mb_substr($value, 0, $limit - 1) : substr($value, 0, $limit - 1);
		return $cut . '…';
	}

	/** Модуль по пути файла: `/bitrix/modules/main/...` → `main`. */
	private static function moduleOf(?string $file): string
	{
		if ($file !== null && preg_match('#/modules/([A-Za-z0-9_.]+)/#', $file, $match) === 1) {
			return $match[1];
		}
		return 'bitrix';
	}

	/**
	 * Единая карточка подсказки: сигнатура, описание, происхождение, файл.
	 *
	 * @param array<string, string> $meta
	 * @return array{kind: string, value: string}
	 */
	private static function documentation(
		string $code,
		string $description,
		array $meta,
		?string $file = null,
		?int $line = null,
		bool $deprecated = false,
		?string $deprecatedNote = null,
		?string $paramsBlock = null,
	): array {
		$chunks = [HoverColor::signature($code)];
		if ($description !== '') {
			$chunks[] = $description;
		}
		if ($paramsBlock !== null && $paramsBlock !== '') {
			$chunks[] = $paramsBlock;
		}
		if ($deprecated) {
			$note = $deprecatedNote !== null && $deprecatedNote !== '' ? ' ' . $deprecatedNote : ' не используйте в новом коде.';
			$chunks[] = '**Устарело:**' . $note;
		}
		$metaLine = [];
		foreach ($meta as $label => $value) {
			if ($value !== '') {
				$metaLine[] = '**' . $label . ':** `' . $value . '`';
			}
		}
		if ($metaLine !== []) {
			$chunks[] = implode(' · ', $metaLine);
		}
		if ($file !== null && $file !== '') {
			$chunks[] = HoverColor::sourceLine($file, $line);
		}
		return ['kind' => 'markdown', 'value' => implode("\n\n", $chunks)];
	}

	private function lastExpression(string $text): string
	{
		$text = rtrim($text);
		$length = strlen($text);
		$depth = 0;
		$start = $length;
		$isChar = static function (string $char): bool {
			return $char === '\\' || $char === '$' || $char === '_' || $char === '>' || $char === '<' || $char === ':' || $char === '-'
				|| ($char >= 'A' && $char <= 'Z') || ($char >= 'a' && $char <= 'z')
				|| ($char >= '0' && $char <= '9');
		};
		for ($i = $length - 1; $i >= 0; $i--) {
			$char = $text[$i];
			if ($char === ')') {
				$depth++;
				$start = $i;
				continue;
			}
			if ($char === '(') {
				$depth--;
				$start = $i;
				continue;
			}
			if ($depth > 0) {
				$start = $i;
				continue;
			}
			// Перенос строки внутри fluent-цепочки: `->where(...)` на следующей
			// строке. Пробел допустим, только если он примыкает к `->`/`::`
			// (иначе выражение бы «съело» соседние инструкции).
			if ($char === ' ' || $char === "\t" || $char === "\n" || $char === "\r") {
				$left = rtrim(substr($text, 0, $i));
				$right = ltrim(substr($text, $i + 1));
				if (preg_match('/(?:->|::)$/', $left) === 1 || preg_match('/^(?:->|::)/', $right) === 1) {
					$start = $i;
					continue;
				}
				break;
			}
			if ($isChar($char)) {
				$start = $i;
				continue;
			}
			break;
		}
		return trim(substr($text, $start));
	}

	/**
	 * Глобальные функции и константы по префиксу.
	 *
	 * @return array<int, array<string, mixed>>
	 */
	private function globalItems(TextDocument $document, int $offset, string $prefix): array
	{
		$range = $document->range($offset - strlen($prefix), $offset);
		$items = [];
		foreach ($this->repository->functionsByPrefix($prefix, 30) as $function) {
			$name = (string) $function['name'];
			$docInfo = DocBlock::parse((string) ($function['doc'] ?? ''));
			$signature = (string) ($function['signature'] ?? ($name . '()'));
			$module = self::moduleOf(isset($function['file']) ? (string) $function['file'] : null);
			$items[] = [
				'label' => $name,
				'kind' => 3,
				'detail' => $module,
				'labelDetails' => ['detail' => self::signatureDetail($signature)],
				'filterText' => $name,
				'sortText' => '3_' . strtolower($name),
				'textEdit' => ['range' => $range, 'newText' => $name . '($0)'],
				'insertTextFormat' => 2,
				'documentation' => self::documentation(
					'function ' . $signature,
					$docInfo['description'],
					['Модуль' => $module],
					$function['file'] ?? null,
					isset($function['line']) ? (int) $function['line'] : null,
					false,
					null,
					DocBlock::renderParams(
						(array) (json_decode((string) ($function['params_json'] ?? '[]'), true) ?: []),
						$docInfo['params'],
						$docInfo['paramTypes'] ?? [],
					),
				),
			];
		}
		foreach ($this->repository->globalConstantsByPrefix($prefix, 20) as $constant) {
			$name = (string) $constant['name'];
			$value = trim((string) ($constant['value'] ?? ''));
			$docInfo = DocBlock::parse((string) ($constant['doc'] ?? ''));
			$module = self::moduleOf(isset($constant['file']) ? (string) $constant['file'] : null);
			$items[] = [
				'label' => $name,
				'kind' => 21,
				'detail' => $module,
				'labelDetails' => ['detail' => $value !== '' ? '= ' . self::shortValue($value, 24) : ''],
				'filterText' => $name,
				'sortText' => '4_' . strtolower($name),
				'textEdit' => ['range' => $range, 'newText' => $name],
				'documentation' => self::documentation(
					'const ' . $name . ($value !== '' ? ' = ' . self::shortValue($value, 120) : ''),
					$docInfo['description'],
					['Модуль' => $module],
					$constant['file'] ?? null,
					isset($constant['line']) ? (int) $constant['line'] : null,
				),
			];
		}
		return $items;
	}

	/**
	 * @return array<int, array<string, mixed>>
	 */
	private function methodsForVariable(
		TextDocument $document,
		int $offset,
		PhpDocumentContext $context,
		string $variable,
		string $partial,
	): array {
		if (strtolower($variable) === 'this') {
			$class = $context->classAt($offset);
			if ($class !== null && $this->repository->classByName(ltrim((string) $class['fqcn'], '\\')) === null) {
				return $this->documentClassItems($document, $offset, $context, $class, $partial);
			}
		}
		foreach ($this->inference->variableCandidates($context, '$' . $variable, $offset) as $candidate) {
			if ($this->repository->classByName($candidate) !== null) {
				return $this->memberItems(
					$document,
					$offset,
					$candidate,
					$partial,
					true,
					false,
					strtolower($variable) === 'this',
				);
			}
		}
		return [];
	}

	/** FQCN предка: из индекса, а для ещё не сохранённого класса — из объявления. */
	private function parentFqcn(PhpDocumentContext $context, array $class): ?string
	{
		$fqcn = ltrim((string) ($class['fqcn'] ?? ''), '\\');
		$row = $fqcn === '' ? null : $this->repository->classByName($fqcn);
		if ($row !== null) {
			return $this->repository->parentClassName($row);
		}
		$extends = $class['extends'] ?? null;
		if (!is_string($extends) || $extends === '') {
			return null;
		}
		foreach ($context->classCandidates($extends) as $candidate) {
			if ($this->repository->classByName($candidate) !== null) {
				return $candidate;
			}
		}
		return ltrim($extends, '\\');
	}

	/**
	 * Члены класса, которого ещё нет в индексе: методы из документа плюс
	 * унаследованные от предка, который в индексе уже есть.
	 *
	 * @param array<string, mixed> $class
	 * @return array<int, array<string, mixed>>
	 */
	private function documentClassItems(
		TextDocument $document,
		int $offset,
		PhpDocumentContext $context,
		array $class,
		string $partial,
	): array {
		$range = $document->range($offset - strlen($partial), $offset);
		$items = [];
		// Свойства из текста документа: без индекса `$this->pro` показывал
		// только методы, хотя `private ParkxProvider $provider;` уже написано.
		foreach ((array) ($class['properties'] ?? []) as $property) {
			$propertyName = (string) ($property['name'] ?? '');
			if ($propertyName === '') {
				continue;
			}
			$propertyType = trim((string) ($property['type'] ?? ''));
			$items[] = [
				'label' => $propertyName,
				'kind' => 5, // Field
				'detail' => $propertyType !== '' ? $propertyType . ' $' . $propertyName : 'свойство этого класса',
				'filterText' => $propertyName,
				'sortText' => '0_' . strtolower($propertyName),
				'textEdit' => ['range' => $range, 'newText' => $propertyName],
				'documentation' => self::documentation(
					($propertyType !== '' ? $propertyType . ' ' : '') . '$' . $propertyName,
					'Объявление в этом файле.',
					[],
				),
			];
		}
		foreach ((array) ($class['methods'] ?? []) as $method) {
			$methodName = (string) ($method['name'] ?? '');
			if ($methodName === '' || str_starts_with($methodName, '__')) {
				continue;
			}
			$params = [];
			foreach ((array) ($method['params'] ?? []) as $paramName => $paramType) {
				$params[] = trim((string) $paramType . ' $' . $paramName);
			}
			$signature = $methodName . '(' . implode(', ', $params) . ')';
			$items[] = [
				'label' => $methodName,
				'kind' => 2, // Method
				'detail' => 'метод этого класса',
				'labelDetails' => ['detail' => self::signatureDetail($signature)],
				'filterText' => $methodName,
				'sortText' => '1_' . strtolower($methodName),
				'textEdit' => ['range' => $range, 'newText' => $methodName . '($0)'],
				'insertTextFormat' => 2,
				'documentation' => self::documentation(
					'function ' . $signature,
					'Объявление в этом файле.',
					[],
				),
			];
		}
		$parent = $this->parentFqcn($context, $class);
		if ($parent !== null && $this->repository->classByName($parent) !== null) {
			$seen = array_fill_keys(array_map(static fn (array $item): string => strtolower((string) $item['label']), $items), true);
			foreach ($this->memberItems($document, $offset, $parent, $partial, false, true, true) as $item) {
				if (!isset($seen[strtolower((string) $item['label'])])) {
					$items[] = $item;
					$seen[strtolower((string) $item['label'])] = true;
				}
			}
		}
		return $items;
	}

	/**
	 * @return array<int, array<string, mixed>>
	 */
	private function methodsForClassName(
		TextDocument $document,
		int $offset,
		PhpDocumentContext $context,
		string $name,
		string $partial,
	): array {
		$lower = strtolower($name);
		if ($lower === 'self' || $lower === 'static' || $lower === 'parent') {
			$class = $context->classAt($offset);
			if ($class === null) {
				return [];
			}
			$fqcn = ltrim((string) $class['fqcn'], '\\');
			if ($lower === 'parent') {
				$parent = $this->parentFqcn($context, $class);
				if ($parent === null) {
					return [];
				}
				$fqcn = $parent;
			}
			// Класс ещё не в индексе (файл только создан, не сохранён, untitled):
			// показываем объявленные в этом документе методы и предка из индекса,
			// иначе `self::` в новом классе не подсказывал вообще ничего.
			if ($lower !== 'parent' && $this->repository->classByName($fqcn) === null) {
				return $this->documentClassItems($document, $offset, $context, $class, $partial);
			}
			return $this->memberItems(
				$document,
				$offset,
				$fqcn,
				$partial,
				false,
				true,
				strcasecmp(ltrim((string) ($context->classAt($offset)['fqcn'] ?? ''), '\\'), ltrim($fqcn, '\\')) === 0,
			);
		}
		foreach ($context->classCandidates($name) as $candidate) {
			if ($this->repository->classByName($candidate) !== null) {
				return $this->memberItems(
					$document,
					$offset,
					$candidate,
					$partial,
					false,
					true,
					strcasecmp(ltrim($context->classAt($offset)['fqcn'] ?? '', '\\'), ltrim($candidate, '\\')) === 0,
				);
			}
		}
		return [];
	}

	/**
	 * @return array<int, array<string, mixed>>
	 */
	private function memberItems(
		TextDocument $document,
		int $offset,
		string $class,
		string $partial,
		bool $includeProperties,
		bool $includeConstants,
		bool $fromInside = false,
	): array {
		$range = $document->range($offset - strlen($partial), $offset);
		$items = [];
		$seen = [];
		// Enum: значения (`case`) индексируются как константы, а `->name` и
		// `->value` — встроенные readonly-свойства самого enum, а не объявленные.
		$classRow = $this->repository->classByName($class);
		$isEnum = $classRow !== null && strtolower((string) ($classRow['kind'] ?? '')) === 'enum';
		$enumConstants = $isEnum ? $this->repository->constantsForClassWithParents($class) : [];
		$enumBacked = false;
		foreach ($enumConstants as $enumConstant) {
			if (
				(string) ($enumConstant['type'] ?? '') === 'case'
				&& trim((string) ($enumConstant['value'] ?? '')) !== ''
			) {
				$enumBacked = true;
				break;
			}
		}
		// Фильтрацию по введённому префиксу делает VS Code (filterText): если
		// отфильтровать на сервере и не останется совпадений, редактор добавит
		// «слова» из всех открытых файлов — в большом проекте это сотни чужих имён.
		$matches = static fn (string $name): bool => true;
		// Порядок: свои члены класса (0) → унаследованные (1) → магические (2),
		// внутри каждой группы — по алфавиту.
		$owner = ltrim($class, '\\');
		$sortGroup = static function (string $name, string $declaredIn) use ($owner): string {
			if (str_starts_with($name, '__')) {
				return '2';
			}
			return strcasecmp(ltrim($declaredIn, '\\'), $owner) === 0 ? '0' : '1';
		};

		foreach ($this->repository->methodsForClassWithParents($class) as $method) {
			$name = (string) $method['name'];
			if (!$matches($name)) {
				continue;
			}
			// Магические методы (`__construct` и т.п.) не предлагаем после `->`/`::`:
			// вызвать их явно нельзя, а в списке они путают.
			if (str_starts_with($name, '__')) {
				continue;
			}
			if (!$fromInside && (string) ($method['visibility'] ?? 'public') !== 'public') {
				continue;
			}
			$declaredIn = ltrim((string) ($method['class_fqcn'] ?? $class), '\\');
			$signature = (string) ($method['signature'] ?? ($name . '()'));
			$isStatic = (int) ($method['is_static'] ?? 0) === 1;
			$isDeprecated = (int) ($method['deprecated'] ?? 0) === 1;
			$docInfo = DocBlock::parse((string) ($method['doc'] ?? ''));
			$item = [
				'label' => $name,
				'kind' => 2,
				'detail' => $declaredIn,
				'labelDetails' => ['detail' => self::signatureDetail($signature)],
				'filterText' => $name,
				'sortText' => $sortGroup($name, $declaredIn) . '_' . strtolower($name),
				'textEdit' => ['range' => $range, 'newText' => $name . '($0)'],
				'insertTextFormat' => 2,
				'documentation' => self::documentation(
					((string) ($method['visibility'] ?? 'public')) . ' ' . ($isStatic ? 'static ' : '') . 'function ' . $signature,
					$docInfo['description'],
					['Класс' => $declaredIn],
					$method['file'] ?? null,
					isset($method['line']) ? (int) $method['line'] : null,
					$isDeprecated,
					null,
					DocBlock::renderParams(
						(array) (json_decode((string) ($method['params_json'] ?? '[]'), true) ?: []),
						$docInfo['params'],
						$docInfo['paramTypes'] ?? [],
					),
				),
			];
			if ($isDeprecated) {
				$item['tags'] = [1];
			}
			$items[] = $item;
			$seen[$name] = true;
		}

		if ($includeProperties) {
			foreach ($this->repository->propertiesForClassWithParents($class) as $property) {
				$name = (string) $property['name'];
				if (!$matches($name) || isset($seen[$name])) {
					continue;
				}
				if (!$fromInside && (string) ($property['visibility'] ?? 'public') !== 'public') {
					continue;
				}
				$declaredIn = ltrim((string) ($property['class_fqcn'] ?? $class), '\\');
				$type = trim((string) ($property['type'] ?? ''));
				$isStatic = (int) ($property['is_static'] ?? 0) === 1;
				$docInfo = DocBlock::parse((string) ($property['doc'] ?? ''));
				$items[] = [
					'label' => $name,
					'kind' => 10,
					'detail' => $declaredIn,
					'labelDetails' => ['detail' => $type !== '' ? ': ' . $type : ''],
					'filterText' => $name,
					'sortText' => $sortGroup($name, $declaredIn) . '_' . strtolower($name),
					'textEdit' => ['range' => $range, 'newText' => $name],
					'documentation' => self::documentation(
						((string) ($property['visibility'] ?? 'public')) . ' ' . ($isStatic ? 'static ' : '')
							. ($type !== '' ? $type . ' ' : '') . '$' . $name,
						$docInfo['description'],
						['Класс' => $declaredIn],
						$property['file'] ?? null,
						isset($property['line']) ? (int) $property['line'] : null,
					),
				];
				$seen[$name] = true;
			}
		}

		if ($isEnum && $includeProperties) {
			$virtual = [
				'name' => [
					'type' => 'string',
					'doc' => 'Имя варианта enum.',
				],
			];
			if ($enumBacked) {
				$virtual['value'] = [
					'type' => 'int|string',
					'doc' => 'Значение варианта backed-enum (то, что записано после `=`).',
				];
			}
			foreach ($virtual as $name => $info) {
				if (isset($seen[$name])) {
					continue;
				}
				$items[] = [
					'label' => $name,
					'kind' => 10,
					'detail' => $owner,
					'labelDetails' => ['detail' => ': ' . $info['type']],
					'filterText' => $name,
					'sortText' => '0_' . $name,
					'textEdit' => ['range' => $range, 'newText' => $name],
					'documentation' => self::documentation(
						'public readonly ' . $info['type'] . ' $' . $name,
						$info['doc'],
						['Класс' => $owner],
					),
				];
				$seen[$name] = true;
			}
		}

		if ($includeConstants) {
			$constants = $isEnum ? $enumConstants : $this->repository->constantsForClassWithParents($class);
			foreach ($constants as $constant) {
				$name = (string) $constant['name'];
				if (!$matches($name) || isset($seen[$name])) {
					continue;
				}
				$declaredIn = ltrim((string) ($constant['class_fqcn'] ?? $class), '\\');
				$value = trim((string) ($constant['value'] ?? ''));
				$docInfo = DocBlock::parse((string) ($constant['doc'] ?? ''));
				$isCase = (string) ($constant['type'] ?? '') === 'case';
				$items[] = [
					'label' => $name,
					'kind' => $isCase ? 20 : 21, // EnumMember / Constant
					'detail' => $declaredIn,
					'labelDetails' => ['detail' => $value !== '' ? '= ' . self::shortValue($value, 24) : ''],
					'filterText' => $name,
					'sortText' => $sortGroup($name, $declaredIn) . '_' . strtolower($name),
					'textEdit' => ['range' => $range, 'newText' => $name],
					'documentation' => self::documentation(
						($isCase ? 'case ' : 'const ') . $name
							. ($value !== '' ? ' = ' . self::shortValue($value, 120) : ''),
						$docInfo['description'],
						['Класс' => $declaredIn],
						$constant['file'] ?? null,
						isset($constant['line']) ? (int) $constant['line'] : null,
					),
				];
				$seen[$name] = true;
			}
		}

		return $items;
	}

	/**
	 * @return array<int, array<string, mixed>>
	 */
	private function classItems(TextDocument $document, int $offset, string $token): array
	{
		$prefix = ltrim($token, '\\');
		$rows = $this->repository->classesByPrefix($prefix, 50);
		if ($rows === []) {
			return [];
		}
		$items = [];
		foreach ($rows as $row) {
			$fqcn = (string) $row['fqcn'];
			$documentation = null;
			if (!empty($row['doc'])) {
				$documentation = ['kind' => 'markdown', 'value' => (string) $row['doc']];
			}
			$item = [
				'label' => (string) $row['name'],
				'kind' => 7,
				'detail' => $fqcn,
				'filterText' => $fqcn,
				'sortText' => $fqcn,
				// Заменяем только текущее слово (`CF`), не трогая `\` перед ним:
				// иначе VS Code может отбросить textEdit, пересекающий разделитель.
				'insertText' => $fqcn,
			];
			if ($documentation !== null) {
				$item['documentation'] = $documentation;
			}
			$items[] = $item;
		}
		return $items;
	}

	/**
	 * Автодополнение классов по короткому имени: `CFile`, `CMain` и т.п.
	 *
	 * @return array<int, array<string, mixed>>
	 */
	private function classItemsByShortName(TextDocument $document, int $offset, string $token): array
	{
		$rows = $this->repository->classesByShortNamePrefix($token, 50);
		if ($rows === []) {
			return [];
		}
		$items = [];
		foreach ($rows as $row) {
			$fqcn = (string) $row['fqcn'];
			$item = [
				'label' => (string) $row['name'],
				'kind' => 7,
				'detail' => $fqcn,
				'filterText' => $fqcn,
				'sortText' => $fqcn,
				'insertText' => (string) $row['name'],
			];
			if (!empty($row['doc'])) {
				$item['documentation'] = ['kind' => 'markdown', 'value' => (string) $row['doc']];
			}
			$items[] = $item;
		}
		return $items;
	}

	/**
	 * Локальные переменные документа: все `$name` в PHP-коде плюс superglobal.
	 *
	 * @return array<int, array<string, mixed>>
	 */
	private function variableItems(TextDocument $document, int $offset, string $prefix): array
	{
		$code = PhpSource::phpOnly($document->text);
		$names = [];
		$scope = $this->functionScopeAt($code, $offset);
		if ($scope !== null) {
			$body = substr($code, $scope['open'] + 1, $scope['close'] - $scope['open'] - 1);
			$this->collectVariables($body, $names);
			foreach ($scope['params'] as $name) {
				$names[$name] = true;
			}
		} else {
			$this->collectVariables($this->withoutFunctionBodies($code), $names);
		}
		$context = PhpDocumentContext::create($document);
		if ($context->classAt($offset) !== null) {
			$names['this'] = true;
		}
		$superglobals = [
			'GLOBALS', '_SERVER', '_GET', '_POST', '_FILES', '_COOKIE', '_SESSION',
			'_REQUEST', '_ENV', 'APPLICATION', 'USER', 'DB', 'arParams', 'arResult',
		];
		foreach ($superglobals as $name) {
			$names[$name] = true;
		}
		$range = $document->range($offset - strlen($prefix) - 1, $offset);
		$items = [];
		foreach (array_keys($names) as $name) {
			if ($prefix !== '' && stripos($name, $prefix) !== 0) {
				continue;
			}
			$isSuper = in_array($name, $superglobals, true);
			$items[] = [
				'label' => '$' . $name,
				'kind' => 6,
				'detail' => $isSuper ? 'superglobal variable' : 'local variable',
				'filterText' => '$' . $name,
				'sortText' => strtolower($name),
				'textEdit' => ['range' => $range, 'newText' => '$' . $name],
			];
		}
		usort($items, static fn (array $a, array $b): int => strcmp((string) $a['sortText'], (string) $b['sortText']));
		return $items;
	}

	/**
	 * @param array<string, bool> $names
	 */
	private function collectVariables(string $code, array &$names): void
	{
		if (preg_match_all('/\$([A-Za-z_][A-Za-z0-9_]*)/', $code, $matches) > 0) {
			foreach ($matches[1] as $name) {
				$names[$name] = true;
			}
		}
	}

	/**
	 * Ближайшая функция/метод, внутри тела которой находится offset.
	 *
	 * @return array{open: int, close: int, params: array<int, string>}|null
	 */
	private function functionScopeAt(string $code, int $offset): ?array
	{
		$best = null;
		if (preg_match_all('/\bfunction\s+&?\s*[A-Za-z_$]?[\w$]*\s*\(/', $code, $matches, PREG_OFFSET_CAPTURE) === false) {
			return null;
		}
		foreach ($matches[0] as $match) {
			$openParen = $match[1] + strpos($match[0], '(');
			$closeParen = $this->matchingDelimiter($code, $openParen, '(', ')');
			if ($closeParen <= $openParen) {
				continue;
			}
			$bodyOpen = $closeParen + 1;
			while ($bodyOpen < strlen($code) && ctype_space($code[$bodyOpen])) {
				$bodyOpen++;
			}
			if (($code[$bodyOpen] ?? '') !== '{') {
				continue;
			}
			$bodyClose = $this->matchingDelimiter($code, $bodyOpen, '{', '}');
			if ($offset <= $bodyOpen || $offset >= $bodyClose) {
				continue;
			}
			$params = [];
			if (preg_match_all('/\$([A-Za-z_][A-Za-z0-9_]*)/', substr($code, $openParen + 1, $closeParen - $openParen - 1), $paramMatches) > 0) {
				$params = $paramMatches[1];
			}
			$span = $bodyClose - $bodyOpen;
			if ($best === null || $span < $best['close'] - $best['open']) {
				$best = ['open' => $bodyOpen, 'close' => $bodyClose, 'params' => $params];
			}
		}
		return $best;
	}

	/** Маскирует тела всех функций, оставляя код верхнего уровня. */
	private function withoutFunctionBodies(string $code): string
	{
		$out = $code;
		$offset = 0;
		while (preg_match('/\bfunction\s+&?\s*[A-Za-z_$]?[\w$]*\s*\(/', $out, $match, PREG_OFFSET_CAPTURE, $offset) === 1) {
			$openParen = $match[0][1] + strpos($match[0][0], '(');
			$closeParen = $this->matchingDelimiter($out, $openParen, '(', ')');
			if ($closeParen <= $openParen) {
				break;
			}
			$bodyOpen = $closeParen + 1;
			while ($bodyOpen < strlen($out) && ctype_space($out[$bodyOpen])) {
				$bodyOpen++;
			}
			if (($out[$bodyOpen] ?? '') !== '{') {
				$offset = $closeParen + 1;
				continue;
			}
			$bodyClose = $this->matchingDelimiter($out, $bodyOpen, '{', '}');
			if ($bodyClose <= $bodyOpen) {
				break;
			}
			$out = substr($out, 0, $bodyOpen) . str_repeat(' ', $bodyClose - $bodyOpen + 1) . substr($out, $bodyClose + 1);
			$offset = $bodyClose + 1;
		}
		return $out;
	}

	private function matchingDelimiter(string $code, int $open, string $openChar, string $closeChar): int
	{
		$depth = 0;
		$length = strlen($code);
		for ($i = $open; $i < $length; $i++) {
			if ($code[$i] === $openChar) {
				$depth++;
			} elseif ($code[$i] === $closeChar) {
				$depth--;
				if ($depth === 0) {
					return $i;
				}
			}
		}
		return $length;
	}

	/**
	 * Ключи `$arResult['...']`, найденные в class.php компонента.
	 *
	 * @return array<int, array<string, mixed>>
	 */
	private function resultItems(TextDocument $document, int $offset, string $prefix): array
	{
		$path = Paths::uriToPath($document->uri);
		if ($path === null) {
			return [];
		}
		$component = $this->repository->componentForFile($path);
		if ($component === null) {
			return [];
		}
		$range = $document->range($offset - strlen($prefix), $offset);
		$items = [];
		foreach ($this->repository->resultKeysForComponent($component) as $name) {
			if ($prefix !== '' && stripos($name, $prefix) !== 0) {
				continue;
			}
			$items[] = [
				'label' => $name,
				'kind' => 10,
				'detail' => '$arResult[\'' . $name . '\']',
				'filterText' => $name,
				'sortText' => strtolower($name),
				'textEdit' => ['range' => $range, 'newText' => $name],
				'documentation' => [
					'kind' => 'markdown',
					'value' => "Ключ результата компонента `{$component['name']}`",
				],
			];
		}
		return $items;
	}

	/**
	 * @return array<int, array<string, mixed>>
	 */
	private function paramItems(TextDocument $document, int $offset, string $prefix): array
	{
		$path = Paths::uriToPath($document->uri);
		if ($path === null) {
			return [];
		}
		$component = $this->repository->componentForFile($path);
		if ($component === null) {
			return [];
		}
		$items = [];
		foreach ($this->repository->paramsForComponent((string) $component['name']) as $param) {
			$name = (string) $param['name'];
			if ($prefix !== '' && strncasecmp($name, $prefix, strlen($prefix)) !== 0) {
				continue;
			}
			$detail = trim(
				(string) ($param['type'] ?? '')
				. (($param['default_value'] !== null && $param['default_value'] !== '')
					? ' = ' . $param['default_value']
					: ''),
			);
			$items[] = [
				'label' => $name,
				'kind' => 10,
				'detail' => $detail === '' ? 'параметр компонента' : $detail,
				'documentation' => ['kind' => 'markdown', 'value' => "Параметр компонента `{$component['name']}`"],
				'filterText' => $name,
				'sortText' => $name,
			];
		}
		return array_slice($items, 0, 100);
	}
}
