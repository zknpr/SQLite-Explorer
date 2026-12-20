import { escapeIdentifier } from './sql-utils';
import type {
  CellValue,
  ViewDefinition,
  ViewDefinitionIntent,
  ViewTriggerDefinition
} from './types';

/** Canonical trigger sources, ordered by the schema in which they are replayed. */
export const VIEW_TRIGGER_SCHEMA_QUERIES = [
  {
    sql: "SELECT name, sql FROM main.sqlite_schema WHERE type = 'trigger' AND tbl_name = ? COLLATE NOCASE ORDER BY rowid",
    params: (view: string): CellValue[] => [view],
    temporary: false
  },
  {
    // sqlite_temp_schema.tbl_name does not retain the target schema. Return the
    // shadow state with every candidate so mapViewTriggerRows can distinguish
    // an explicit ON main.v from an ambiguous unqualified ON v.
    sql: "SELECT temp_trigger.name, temp_trigger.sql, " +
      "EXISTS (SELECT 1 FROM sqlite_temp_schema AS temp_view " +
      "WHERE temp_view.type = 'view' AND temp_view.name = ? COLLATE NOCASE) " +
      "FROM sqlite_temp_schema AS temp_trigger WHERE temp_trigger.type = 'trigger' " +
      "AND temp_trigger.tbl_name = ? COLLATE NOCASE ORDER BY temp_trigger.rowid",
    params: (view: string): CellValue[] => [view, view],
    temporary: true
  }
] as const;

interface SqlToken {
  kind: 'word' | 'identifier' | 'string' | 'symbol';
  value: string;
  start: number;
  end: number;
}

function isSqlWordCharacter(char: string): boolean {
  return /[A-Za-z0-9_$\u0080-\uFFFF]/.test(char);
}

/** Tokenize SQL structure while keeping quoted text and comments opaque. */
function scanSqlTokens(sql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  let index = 0;

  while (index < sql.length) {
    const char = sql[index];
    const next = sql[index + 1];
    if (/\s/.test(char)) {
      index++;
      continue;
    }
    if (char === '-' && next === '-') {
      index += 2;
      // SQLite ends a line comment only at LF.
      while (index < sql.length && sql[index] !== '\n') index++;
      continue;
    }
    if (char === '/' && next === '*') {
      const commentEnd = sql.indexOf('*/', index + 2);
      if (commentEnd === -1) break;
      index = commentEnd + 2;
      continue;
    }
    if (char === "'" || char === '"' || char === '`' || char === '[') {
      const start = index;
      const closingQuote = char === '[' ? ']' : char;
      const kind = char === "'" ? 'string' : 'identifier';
      let value = '';
      index++;
      while (index < sql.length) {
        if (sql[index] === closingQuote) {
          if (sql[index + 1] === closingQuote) {
            value += closingQuote;
            index += 2;
            continue;
          }
          index++;
          break;
        }
        value += sql[index++];
      }
      tokens.push({ kind, value, start, end: index });
      continue;
    }
    if (isSqlWordCharacter(char)) {
      const start = index++;
      while (index < sql.length && isSqlWordCharacter(sql[index])) index++;
      tokens.push({ kind: 'word', value: sql.slice(start, index), start, end: index });
      continue;
    }

    tokens.push({ kind: 'symbol', value: char, start: index, end: ++index });
  }

  return tokens;
}

function isSqlKeyword(token: SqlToken | undefined, keyword: string): boolean {
  return token?.kind === 'word' && token.value.toUpperCase() === keyword;
}

function isSqlIdentifierToken(token: SqlToken | undefined): token is SqlToken {
  // SQLite resolves a single-quoted token as an identifier wherever its
  // grammar requires an identifier and a string literal cannot appear, and
  // stored DDL keeps that legacy quoting verbatim. Every caller of this
  // predicate sits in such a position, so string tokens are accepted here
  // while scanSqlTokens keeps reporting them as strings for keyword checks.
  return token?.kind === 'word' || token?.kind === 'identifier' || token?.kind === 'string';
}

function foldSqlIdentifier(identifier: string): string {
  return identifier.replace(/[A-Z]/g, character => character.toLowerCase());
}

function consumeSqlIdentifier(tokens: readonly SqlToken[], index: number): number {
  if (!isSqlIdentifierToken(tokens[index])) {
    throw new Error('Expected an SQL identifier');
  }
  return index + 1;
}

function consumeQualifiedSqlIdentifier(tokens: readonly SqlToken[], index: number): number {
  index = consumeSqlIdentifier(tokens, index);
  if (tokens[index]?.kind === 'symbol' && tokens[index].value === '.') {
    index = consumeSqlIdentifier(tokens, index + 1);
  }
  return index;
}

interface ParsedStoredTriggerSql {
  tokens: SqlToken[];
  event: 'insert' | 'update' | 'delete';
  targetSchema?: string;
  targetStartIndex: number;
  updateOfColumns: SqlToken[];
  referenceStartIndex: number;
  bodyStartIndex: number;
}

/** Parse the structural header shared by trigger attribution and compatibility checks. */
function parseStoredTriggerSql(triggerSql: string): ParsedStoredTriggerSql {
  const tokens = scanSqlTokens(triggerSql);
  const updateOfColumns: SqlToken[] = [];
  let event: ParsedStoredTriggerSql['event'];
  let index = 0;
  const expectKeyword = (keyword: string) => {
    if (!isSqlKeyword(tokens[index], keyword)) {
      throw new Error(`Expected ${keyword} in stored CREATE TRIGGER SQL`);
    }
    index++;
  };

  expectKeyword('CREATE');
  if (isSqlKeyword(tokens[index], 'TEMP') || isSqlKeyword(tokens[index], 'TEMPORARY')) index++;
  expectKeyword('TRIGGER');
  if (isSqlKeyword(tokens[index], 'IF')) {
    index++;
    expectKeyword('NOT');
    expectKeyword('EXISTS');
  }
  index = consumeQualifiedSqlIdentifier(tokens, index);

  if (isSqlKeyword(tokens[index], 'BEFORE') || isSqlKeyword(tokens[index], 'AFTER')) {
    index++;
  } else if (isSqlKeyword(tokens[index], 'INSTEAD')) {
    index++;
    expectKeyword('OF');
  }

  if (isSqlKeyword(tokens[index], 'INSERT')) {
    event = 'insert';
    index++;
  } else if (isSqlKeyword(tokens[index], 'DELETE')) {
    event = 'delete';
    index++;
  } else if (isSqlKeyword(tokens[index], 'UPDATE')) {
    event = 'update';
    index++;
    if (isSqlKeyword(tokens[index], 'OF')) {
      index++;
      if (!isSqlIdentifierToken(tokens[index])) {
        throw new Error('Expected an SQL identifier after UPDATE OF');
      }
      updateOfColumns.push(tokens[index]);
      index = consumeSqlIdentifier(tokens, index);
      while (tokens[index]?.kind === 'symbol' && tokens[index].value === ',') {
        index++;
        if (!isSqlIdentifierToken(tokens[index])) {
          throw new Error('Expected an SQL identifier in UPDATE OF column list');
        }
        updateOfColumns.push(tokens[index]);
        index = consumeSqlIdentifier(tokens, index);
      }
    }
  } else {
    throw new Error('Expected a trigger event in stored CREATE TRIGGER SQL');
  }

  expectKeyword('ON');
  const targetStartIndex = index;
  const schemaToken = tokens[index];
  index = consumeSqlIdentifier(tokens, index);
  let targetSchema: string | undefined;
  if (tokens[index]?.kind === 'symbol' && tokens[index].value === '.') {
    targetSchema = schemaToken.value;
    index = consumeSqlIdentifier(tokens, index + 1);
  }
  const referenceStartIndex = index;
  const beginIndex = tokens.findIndex((token, tokenIndex) => (
    tokenIndex >= index && isSqlKeyword(token, 'BEGIN')
  ));
  if (beginIndex < 0) {
    throw new Error('Expected BEGIN in stored CREATE TRIGGER SQL');
  }
  return {
    tokens,
    event,
    targetSchema,
    targetStartIndex,
    updateOfColumns,
    referenceStartIndex,
    bodyStartIndex: beginIndex + 1
  };
}

/** Recreate a captured persistent trigger explicitly in main despite TEMP shadows. */
export function qualifyMainCreateTriggerSql(
  triggerSql: string,
  expectedIdentifier: string
): string {
  // Validate the complete structural header, including its ON target and body.
  parseStoredTriggerSql(triggerSql);
  const tokens = scanSqlTokens(triggerSql);
  let cursor = 0;
  const expectKeyword = (keyword: string): void => {
    if (!isSqlKeyword(tokens[cursor], keyword)) {
      throw new Error(`Expected ${keyword} in stored CREATE TRIGGER SQL`);
    }
    cursor++;
  };
  expectKeyword('CREATE');
  if (isSqlKeyword(tokens[cursor], 'TEMP') || isSqlKeyword(tokens[cursor], 'TEMPORARY')) {
    throw new Error(`Stored trigger ${expectedIdentifier} is not persistent`);
  }
  expectKeyword('TRIGGER');
  if (isSqlKeyword(tokens[cursor], 'IF')) {
    cursor++;
    expectKeyword('NOT');
    expectKeyword('EXISTS');
  }

  const first = tokens[cursor];
  if (!isSqlIdentifierToken(first)) {
    throw new Error('Expected a trigger identifier in stored CREATE TRIGGER SQL');
  }
  const qualified = tokens[cursor + 1]?.kind === 'symbol'
    && tokens[cursor + 1].value === '.';
  const name = qualified ? tokens[cursor + 2] : first;
  if (!isSqlIdentifierToken(name)
      || foldSqlIdentifier(name.value) !== foldSqlIdentifier(expectedIdentifier)) {
    throw new Error(`Stored CREATE TRIGGER identifier does not match ${expectedIdentifier}`);
  }
  if (qualified) {
    if (foldSqlIdentifier(first.value) !== 'main') {
      throw new Error(`Stored CREATE TRIGGER for ${expectedIdentifier} is not in main`);
    }
    return triggerSql;
  }
  return `${triggerSql.slice(0, first.start)}main.${triggerSql.slice(first.start)}`;
}

export interface StoredTriggerValidationHeader {
  event: 'insert' | 'update' | 'delete';
  targetSchema?: string;
  updateOfColumns: string[];
}

/** Parse only the structural fields needed to ask SQLite to compile a stored trigger. */
export function readStoredTriggerValidationHeader(
  triggerSql: string
): StoredTriggerValidationHeader {
  const parsed = parseStoredTriggerSql(triggerSql);
  return {
    event: parsed.event,
    targetSchema: parsed.targetSchema,
    updateOfColumns: parsed.updateOfColumns.map(column => column.value)
  };
}

/**
 * Build non-executing DML that makes SQLite compile the trigger event.
 * Undefined identifies a legal UPDATE OF trigger that cannot fire against the
 * current target columns; callers must record it as valid but inert.
 */
export function buildStoredTriggerValidationSql(
  triggerSql: string,
  targetSchema: string,
  target: string,
  writableColumns: readonly string[]
): string | undefined {
  const header = readStoredTriggerValidationHeader(triggerSql);
  const qualifiedTarget = `${escapeIdentifier(targetSchema)}.${escapeIdentifier(target)}`;
  if (header.event === 'insert') {
    return `EXPLAIN INSERT INTO ${qualifiedTarget} DEFAULT VALUES`;
  }
  if (header.event === 'delete') {
    return `EXPLAIN DELETE FROM ${qualifiedTarget} WHERE 0`;
  }

  const availableColumns = new Map(
    writableColumns.map(column => [foldSqlIdentifier(column), column])
  );
  const matchingUpdateColumn = header.updateOfColumns
    .map(column => availableColumns.get(foldSqlIdentifier(column)))
    .find((column): column is string => column !== undefined);
  if (header.updateOfColumns.length > 0 && matchingUpdateColumn === undefined) {
    return undefined;
  }
  const updateColumn = matchingUpdateColumn ?? writableColumns[0];
  if (updateColumn === undefined) {
    throw new Error(`Trigger target ${targetSchema}.${target} has no writable column to probe`);
  }
  const escapedColumn = escapeIdentifier(updateColumn);
  return `EXPLAIN UPDATE ${qualifiedTarget} SET ${escapedColumn} = ${escapedColumn} WHERE 0`;
}

/** Return the schema explicitly named by a CREATE TRIGGER ON target, if any. */
function extractTriggerTargetSchema(triggerSql: string): string | undefined {
  return parseStoredTriggerSql(triggerSql).targetSchema;
}

/** Qualify a persistent view so a same-named TEMP view cannot shadow DDL. */
export function escapeMainViewIdentifier(view: string): string {
  return `main.${escapeIdentifier(view)}`;
}

export interface MappedViewTriggerRows {
  triggers: ViewTriggerDefinition[];
  ambiguousTemporaryTriggerNames: string[];
  /** Unqualified TEMP targets require runtime attribution against main.<view>. */
  unqualifiedTemporaryTriggers: ViewTriggerDefinition[];
}

/** True only when EXPLAIN emitted the named trigger program for the probed DML. */
export function explainIncludesTriggerProgram(
  rows: readonly (readonly CellValue[])[],
  triggerIdentifier: string
): boolean {
  const marker = `-- TRIGGER ${triggerIdentifier}`;
  return rows.some(row => row.some(value => value === marker));
}

/** Map canonical trigger-query rows while keeping temp-schema provenance intact. */
export function mapViewTriggerRows(
  view: string,
  rowsBySchema: readonly (readonly (readonly CellValue[])[])[]
): MappedViewTriggerRows {
  if (rowsBySchema.length !== VIEW_TRIGGER_SCHEMA_QUERIES.length) {
    throw new Error(`View trigger definition fetch was incomplete for ${view}`);
  }

  const triggers: ViewTriggerDefinition[] = [];
  const ambiguousTemporaryTriggerNames: string[] = [];
  const unqualifiedTemporaryTriggers: ViewTriggerDefinition[] = [];
  VIEW_TRIGGER_SCHEMA_QUERIES.forEach((source, index) => {
    rowsBySchema[index].forEach(row => {
      if (typeof row[0] !== 'string' || typeof row[1] !== 'string') {
        throw new Error(`View trigger definition is unavailable for ${view}`);
      }
      if (source.temporary) {
        const hasTempShadow = row[2] === 1 || row[2] === 1n;
        if (row[2] !== 0 && row[2] !== 0n && !hasTempShadow) {
          throw new Error(`Temporary view shadow state is unavailable for ${view}`);
        }
        let targetSchema: string | undefined;
        try {
          targetSchema = extractTriggerTargetSchema(row[1]);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          throw new Error(
            `Unable to determine the target of temporary trigger ${row[0]}: ${detail}`
          );
        }
        // Explicit schema qualification is authoritative even without a TEMP
        // shadow: aux.v must never be captured as a trigger on main.v.
        if (targetSchema !== undefined && foldSqlIdentifier(targetSchema) !== 'main') return;
        if (targetSchema === undefined) {
          // SQLite binds this target at CREATE time, but temp.sqlite_schema
          // stores only tbl_name and the still-unqualified SQL. A main view,
          // TEMP view, or attached-schema view may have won that historical
          // lookup even if the current catalogs no longer show the same shadow.
          // Engines must prove ownership by compiling event DML on main.<view>.
          unqualifiedTemporaryTriggers.push({
            identifier: row[0],
            sql: row[1],
            temporary: true
          });
          return;
        }
      }
      triggers.push(source.temporary
        ? { identifier: row[0], sql: row[1], temporary: true }
        : { identifier: row[0], sql: row[1] });
    });
  });
  return { triggers, ambiguousTemporaryTriggerNames, unqualifiedTemporaryTriggers };
}

/** Refuse destructive view changes when SQLite's catalogs cannot identify trigger ownership. */
export function assertViewTriggerSnapshotIsMutationSafe(definition: ViewDefinition): void {
  const ambiguous = definition.ambiguousTemporaryTriggerNames ?? [];
  if (ambiguous.length === 0) return;

  const triggerNames = ambiguous.map(name => `"${name}"`).join(', ');
  throw new Error(
    `Cannot modify main view "${definition.identifier}" because temporary trigger target ` +
    `ownership is ambiguous for ${triggerNames}. Each named trigger uses an unqualified ON ` +
    'target whose historical schema cannot be proven. Drop the TEMP trigger, or recreate it ' +
    'with an explicitly schema-qualified target, before editing or ' +
    'dropping the main view.'
  );
}

/**
 * From a position: whitespace other than LF, then the line comment or LF that
 * ends it, if one does. Only used inside trimmed text, which never ends in
 * whitespace.
 */
const COMMENT_WHITESPACE_RUN = /[^\S\n]*(--|\n)?/y;

/**
 * Scan a SELECT body or stored statement: the text with each carriage
 * return of a line comment shown as the view editor shows it (one character
 * for one, so offsets do not move), and the offset of its last character
 * outside comments and whitespace, or -1.
 */
function scanLineCommentCarriageReturns(text: string): { shown: string; lastSqlToken: number } {
  // A semicolon is still the statement terminator when only comments follow
  // it. Track the last non-comment SQL token instead of looking at the final
  // character, while treating quoted semicolons as expression text.
  let lastSqlToken = -1;
  let quote: "'" | '"' | '`' | ']' | undefined;
  let inLineComment = false;
  let inBlockComment = false;
  let shown = '';
  let copied = 0;
  let runEnd = 0;
  let runStop: string | undefined;

  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    const next = text[index + 1];

    if (inLineComment) {
      // SQLite ends a line comment only at LF. A CR of a run of whitespace
      // inside the comment is shown as a space, unless the run ends at LF or
      // at another line comment. Each run is read once.
      if (char === '\r') {
        if (index >= runEnd) {
          COMMENT_WHITESPACE_RUN.lastIndex = index;
          runStop = COMMENT_WHITESPACE_RUN.exec(text)![1];
          runEnd = COMMENT_WHITESPACE_RUN.lastIndex;
        }
        if (!runStop) {
          shown += `${text.slice(copied, index)} `;
          copied = index + 1;
        }
      }
      if (char === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (char === '*' && next === '/') {
        inBlockComment = false;
        index++;
      }
      continue;
    }
    if (quote) {
      lastSqlToken = index;
      if (char === quote) {
        if (next === quote) {
          lastSqlToken = ++index;
        } else {
          quote = undefined;
        }
      }
      continue;
    }

    if (char === '-' && next === '-') {
      inLineComment = true;
      index++;
      continue;
    }
    if (char === '/' && next === '*') {
      inBlockComment = true;
      index++;
      continue;
    }
    if (/\s/.test(char)) continue;

    lastSqlToken = index;
    if (char === "'" || char === '"' || char === '`') {
      quote = char;
    } else if (char === '[') {
      quote = ']';
    }
  }
  return { shown: copied ? shown + text.slice(copied) : text, lastSqlToken };
}

// Characters SQLite's tokenizer reads as part of a name (IdChar): ASCII
// letters, digits, '_' and '$', and every character outside ASCII.
function isSqliteIdChar(char: string): boolean {
  return /[A-Za-z0-9_$]/.test(char) || char.charCodeAt(0) > 0x7f;
}

/**
 * The comments of SQL text as SQLite's tokenizer reads them (sqlite3GetToken):
 * a line comment from `--` up to the line feed that ends it (no other
 * character does), a block comment from `/*` through `*\/` or to the end of
 * the text. Text in quotes or brackets and a parameter name, including the
 * `(...)` a `$`, `@`, `:` or `#` name may end with, are never part of one,
 * and quotes or brackets left open run to the end. Returns [start, end)
 * offsets in order.
 */
export function sqlCommentRanges(sql: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let index = 0;
  while (index < sql.length) {
    const char = sql[index];
    const next = sql[index + 1];
    if (char === '-' && next === '-') {
      const lineFeed = sql.indexOf('\n', index + 2);
      const end = lineFeed === -1 ? sql.length : lineFeed;
      ranges.push([index, end]);
      index = end;
    } else if (char === '/' && next === '*' && index + 2 < sql.length) {
      // `/*` that ends the text is a slash and a star.
      const close = sql.indexOf('*/', index + 2);
      const end = close === -1 ? sql.length : close + 2;
      ranges.push([index, end]);
      index = end;
    } else if (char === "'" || char === '"' || char === '`') {
      // A doubled quote stays inside; read as adjacent quoted parts.
      const close = sql.indexOf(char, index + 1);
      index = close === -1 ? sql.length : close + 1;
    } else if (char === '[') {
      const close = sql.indexOf(']', index + 1);
      index = close === -1 ? sql.length : close + 1;
    } else if (char === '$' || char === '@' || char === ':' || char === '#') {
      let at = index + 1;
      let named = false;
      while (at < sql.length) {
        const c = sql[at];
        if (isSqliteIdChar(c)) {
          named = true;
          at++;
        } else if (c === '(' && named) {
          at++;
          while (at < sql.length && !/[\t\n\v\f\r ]/.test(sql[at]) && sql[at] !== ')') at++;
          if (sql[at] === ')') at++;
          break;
        } else if (c === ':' && sql[at + 1] === ':') {
          at += 2;
        } else {
          break;
        }
      }
      index = at;
    } else if (isSqliteIdChar(char)) {
      // A name, keyword or number runs on through '$': none starts there.
      index++;
      while (index < sql.length && isSqliteIdChar(sql[index])) index++;
    } else {
      index++;
    }
  }
  return ranges;
}

/**
 * Stored SQL with the carriage returns of its line comments shown as the view
 * editor shows them, and nothing else changed: no whitespace or terminator is
 * removed, so the text keeps what SQLite stored.
 */
export function showLineCommentCarriageReturns(sql: string): string {
  return scanLineCommentCarriageReturns(sql).shown;
}

/**
 * Remove one optional statement terminator from an editable SELECT body.
 * SQLite still performs the actual syntax and semantic validation.
 */
export function normalizeViewSelectSql(selectSql: string): string {
  const body = selectSql.trim();
  if (!body) {
    throw new Error('View SELECT definition is required');
  }
  const { shown: trimmed, lastSqlToken } = scanLineCommentCarriageReturns(body);

  if (lastSqlToken >= 0 && trimmed[lastSqlToken] === ';') {
    return (
      trimmed.slice(0, lastSqlToken).trimEnd()
      + trimmed.slice(lastSqlToken + 1)
    ).trim();
  }
  return trimmed;
}

const VIEW_SOURCE_CLAUSE_END_KEYWORDS = new Set([
  'EXCEPT', 'GROUP', 'HAVING', 'INTERSECT', 'LIMIT', 'OFFSET', 'ON', 'ORDER',
  'RETURNING', 'UNION', 'USING', 'VALUES', 'WHERE', 'WINDOW'
]);

interface ViewSourceReference {
  schema?: string;
  identifier: string;
}

/** Read one direct table/view source without treating expressions as references. */
function readViewSourceReference(
  tokens: readonly SqlToken[],
  startIndex: number
): ViewSourceReference | undefined {
  const first = tokens[startIndex];
  if (!isSqlIdentifierToken(first)) return undefined;
  if (tokens[startIndex + 1]?.kind === 'symbol' && tokens[startIndex + 1].value === '.') {
    const identifier = tokens[startIndex + 2];
    if (!isSqlIdentifierToken(identifier)) return undefined;
    if (tokens[startIndex + 3]?.kind === 'symbol' && tokens[startIndex + 3].value === '(') {
      return undefined;
    }
    return { schema: first.value, identifier: identifier.value };
  }
  if (tokens[startIndex + 1]?.kind === 'symbol' && tokens[startIndex + 1].value === '(') {
    return undefined;
  }
  return { identifier: first.value };
}

function skipParenthesizedTokens(
  tokens: readonly SqlToken[],
  startIndex: number
): number | undefined {
  if (tokens[startIndex]?.kind !== 'symbol' || tokens[startIndex].value !== '(') {
    return undefined;
  }
  let depth = 0;
  for (let index = startIndex; index < tokens.length; index++) {
    const token = tokens[index];
    if (token.kind !== 'symbol') continue;
    if (token.value === '(') depth++;
    if (token.value === ')' && --depth === 0) return index + 1;
  }
  return undefined;
}

/** Conservatively recognize CTE declarations that shadow an unqualified target name. */
function definesTargetNamedCte(tokens: readonly SqlToken[], target: string): boolean {
  for (let index = 0; index < tokens.length; index++) {
    if (!isSqlKeyword(tokens[index], 'WITH')) continue;
    let cursor = index + 1;
    if (isSqlKeyword(tokens[cursor], 'RECURSIVE')) cursor++;

    while (isSqlIdentifierToken(tokens[cursor])) {
      const cteName = foldSqlIdentifier(tokens[cursor].value);
      cursor++;
      if (tokens[cursor]?.kind === 'symbol' && tokens[cursor].value === '(') {
        const afterColumns = skipParenthesizedTokens(tokens, cursor);
        if (afterColumns === undefined) break;
        cursor = afterColumns;
      }
      if (!isSqlKeyword(tokens[cursor], 'AS')) break;
      cursor++;
      if (isSqlKeyword(tokens[cursor], 'NOT')) cursor++;
      if (isSqlKeyword(tokens[cursor], 'MATERIALIZED')) cursor++;
      const afterBody = skipParenthesizedTokens(tokens, cursor);
      if (afterBody === undefined) break;
      if (cteName === target) return true;
      cursor = afterBody;
      if (tokens[cursor]?.kind !== 'symbol' || tokens[cursor].value !== ',') break;
      cursor++;
    }
  }
  return false;
}

/**
 * Detect a direct target source in any SELECT scope. Requiring FROM/JOIN source
 * position keeps target-looking strings, comments, expressions, and aliases
 * from turning an unrelated SQLite logic error into a circular-reference error.
 */
function viewDefinitionReferencesTarget(view: string, selectSql: string): boolean {
  const target = foldSqlIdentifier(view);
  const tokens = scanSqlTokens(selectSql);
  const targetIsCte = definesTargetNamedCte(tokens, target);
  const inFromClause = new Map<number, boolean>();
  let depth = 0;

  const matchesTarget = (startIndex: number): boolean => {
    const reference = readViewSourceReference(tokens, startIndex);
    if (!reference || foldSqlIdentifier(reference.identifier) !== target) return false;
    if (reference.schema === undefined) return !targetIsCte;
    return foldSqlIdentifier(reference.schema) === 'main';
  };

  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token.kind === 'symbol' && token.value === '(') {
      depth++;
      inFromClause.set(depth, false);
      continue;
    }
    if (token.kind === 'symbol' && token.value === ')') {
      inFromClause.delete(depth);
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (isSqlKeyword(token, 'FROM')) {
      inFromClause.set(depth, true);
      if (matchesTarget(index + 1)) return true;
      continue;
    }
    if (isSqlKeyword(token, 'JOIN')) {
      inFromClause.set(depth, true);
      if (matchesTarget(index + 1)) return true;
      continue;
    }
    if (token.kind === 'word'
        && VIEW_SOURCE_CLAUSE_END_KEYWORDS.has(token.value.toUpperCase())) {
      inFromClause.set(depth, false);
      continue;
    }
    if (token.kind === 'symbol' && token.value === ',' && inFromClause.get(depth)) {
      if (matchesTarget(index + 1)) return true;
    }
  }

  return false;
}

/**
 * Restore a stable circular-reference error when newer SQLite versions collapse
 * that specific diagnostic to the otherwise unactionable "SQL logic error".
 */
export function normalizeViewDefinitionError(
  error: unknown,
  view: string,
  selectSql: string
): unknown {
  const message = error instanceof Error ? error.message : String(error);
  if (!/\bSQL logic error\s*$/i.test(message)
      || !viewDefinitionReferencesTarget(view, selectSql)) {
    return error;
  }
  return new Error(`Circular view reference: view "${view}" references itself`, { cause: error });
}

interface ViewSqlParts {
  selectSql: string;
  columnListSql?: string;
}

/** Locate the declaration's top-level AS without treating quoted text as SQL structure. */
function locateViewSqlParts(storedSql: string): ViewSqlParts {
  // SQLite reads a stored statement only up to its first NUL.
  const createSql = storedSql.split('\0')[0];
  let depth = 0;
  let columnListStart = -1;
  let columnListEnd = -1;

  for (const token of scanSqlTokens(createSql)) {
    if (token.kind === 'symbol' && token.value === '(') {
      if (depth === 0 && columnListStart === -1) columnListStart = token.start;
      depth++;
      continue;
    }
    if (token.kind === 'symbol' && token.value === ')') {
      if (depth === 1 && columnListStart !== -1 && columnListEnd === -1) {
        columnListEnd = token.end;
      }
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth === 0 && isSqlKeyword(token, 'AS')) {
      return {
        selectSql: createSql.slice(token.end),
        columnListSql: columnListStart !== -1 && columnListEnd !== -1
          ? createSql.slice(columnListStart, columnListEnd)
          : undefined
      };
    }
  }

  throw new Error('Unable to locate the SELECT body in the stored view definition');
}

/**
 * Extract the SELECT body from SQLite's stored CREATE VIEW statement.
 *
 * This only locates the top-level AS token for editor presentation. It does not
 * decide whether the SQL is safe or valid; every saved definition is compiled
 * by SQLite itself before its SAVEPOINT is released.
 */
export function extractViewSelectSql(createSql: string): string {
  return normalizeViewSelectSql(locateViewSqlParts(createSql).selectSql);
}

/** Return the stored explicit column-list SQL, including its parentheses. */
export function extractViewColumnListSql(createSql: string): string | undefined {
  return locateViewSqlParts(createSql).columnListSql;
}

/**
 * Whether a stored column-list slice reads as SQLite's view column list and
 * nothing else: names, each with an optional COLLATE name and ASC or DESC,
 * separated by commas, inside one pair of parentheses.
 */
export function isViewColumnListWellFormed(columnListSql: string): boolean {
  const tokens = scanSqlTokens(columnListSql);
  const last = tokens[tokens.length - 1];
  if (tokens[0]?.kind !== 'symbol' || tokens[0].value !== '(' || tokens[0].start !== 0
      || last?.kind !== 'symbol' || last.value !== ')' || last.end !== columnListSql.length) {
    return false;
  }
  let index = 1;
  for (;;) {
    if (!isSqlIdentifierToken(tokens[index])) return false;
    index++;
    if (isSqlKeyword(tokens[index], 'COLLATE')) {
      if (!isSqlIdentifierToken(tokens[index + 1])) return false;
      index += 2;
    }
    if (isSqlKeyword(tokens[index], 'ASC') || isSqlKeyword(tokens[index], 'DESC')) index++;
    const separator = tokens[index];
    if (separator?.kind !== 'symbol') return false;
    if (separator.value === ')') return index === tokens.length - 1;
    if (separator.value !== ',') return false;
    index++;
  }
}

/** A main view's column names as SQLite reports them, in order (bind the view's name). */
export const VIEW_COLUMN_NAMES_SQL = "SELECT name FROM pragma.pragma_table_xinfo(?, 'main') ORDER BY cid";

/**
 * The column list a view edit keeps: the stored list verbatim when it reads as
 * a column list (isViewColumnListWellFormed), otherwise one built from the
 * view's column names as SQLite reports them, so that an edit re-emits names
 * and nothing else.
 */
export async function viewColumnListToKeep(
  columnListSql: string | undefined,
  readColumnNames: () => Promise<readonly string[]>
): Promise<string | undefined> {
  if (columnListSql === undefined || isViewColumnListWellFormed(columnListSql)) return columnListSql;
  const names = await readColumnNames();
  if (names.length === 0) throw new Error('SQLite reported no columns for the view');
  return `(${names.map(name => escapeIdentifier(name)).join(', ')})`;
}

/** Build CREATE VIEW while preserving a stored explicit column list verbatim. */
export function buildCreateViewSql(
  view: string,
  selectSql: string,
  columnListSql?: string,
  legacyColumns?: string[]
): string {
  const preservedColumnList = columnListSql
    ?? (legacyColumns?.length
      ? `(${legacyColumns.map(column => escapeIdentifier(column)).join(', ')})`
      : undefined);
  return `CREATE VIEW ${escapeIdentifier(view)}${preservedColumnList ? ` ${preservedColumnList}` : ''} AS ${selectSql}`;
}

/** Canonicalize a proven main-bound TEMP trigger before storing it in history. */
export function qualifyMainTriggerTargetSql(
  triggerSql: string,
  triggerIdentifier: string
): string {
  const parsed = parseStoredTriggerSql(triggerSql);
  if (parsed.targetSchema === undefined) {
    const target = parsed.tokens[parsed.targetStartIndex];
    return `${triggerSql.slice(0, target.start)}main.${triggerSql.slice(target.start)}`;
  }
  if (foldSqlIdentifier(parsed.targetSchema) !== 'main') {
    throw new Error(
      `Unable to recreate temporary trigger ${triggerIdentifier}: target is not in main`
    );
  }
  return triggerSql;
}

/** Rebuild a captured trigger in the schema it originally occupied. */
export function buildCreateViewTriggerSql(trigger: ViewTriggerDefinition): string {
  if (!trigger.temporary) return trigger.sql;

  const createTriggerPrefix = /^(\s*CREATE\s+)(?:(?:TEMP|TEMPORARY)\s+)?(TRIGGER\b)/i;
  if (!createTriggerPrefix.test(trigger.sql)) {
    throw new Error(
      `Unable to recreate temporary trigger ${trigger.identifier}: stored SQL is not a CREATE TRIGGER statement`
    );
  }
  const mainTargetSql = qualifyMainTriggerTargetSql(trigger.sql, trigger.identifier);

  // sqlite_temp_schema normally omits TEMP from its stored SQL. Restore both
  // TEMP ownership and an explicit main target: an unqualified target that was
  // proven main-bound must not rebind to a same-named TEMP/attached view later.
  return mainTargetSql.replace(createTriggerPrefix, '$1TEMP $2');
}

interface TriggerReferenceScope {
  parent?: number;
  aliases: Set<string>;
  hasAmbiguousSource: boolean;
}

interface TriggerReferenceScopeMap {
  scopes: TriggerReferenceScope[];
  tokenScopes: Array<number | undefined>;
  matchingParentheses: Map<number, number>;
}

const SOURCE_ALIAS_STOP_KEYWORDS = new Set([
  'AS', 'CROSS', 'END', 'EXCEPT', 'FULL', 'GROUP', 'HAVING', 'INDEXED',
  'INNER', 'INTERSECT', 'JOIN', 'LEFT', 'LIMIT', 'NATURAL', 'NOT', 'OFFSET',
  'ON', 'ORDER', 'OUTER', 'RETURNING', 'RIGHT', 'SET', 'UNION', 'USING',
  'VALUES', 'WHERE', 'WINDOW'
]);

const FROM_CLAUSE_END_KEYWORDS = new Set([
  'END', 'EXCEPT', 'GROUP', 'HAVING', 'INTERSECT', 'LIMIT', 'OFFSET', 'ON',
  'ORDER', 'RETURNING', 'SET', 'UNION', 'USING', 'VALUES', 'WHERE', 'WINDOW'
]);

function createTriggerReferenceScope(
  scopes: TriggerReferenceScope[],
  parent?: number
): number {
  scopes.push({ parent, aliases: new Set(), hasAmbiguousSource: false });
  return scopes.length - 1;
}

/** Assign every trigger expression token to a statement/parenthesis scope. */
function buildTriggerReferenceScopes(parsed: ParsedStoredTriggerSql): TriggerReferenceScopeMap {
  const { tokens, referenceStartIndex, bodyStartIndex } = parsed;
  const scopes: TriggerReferenceScope[] = [];
  const tokenScopes: Array<number | undefined> = new Array(tokens.length);
  const matchingParentheses = new Map<number, number>();
  const openParentheses: number[] = [];
  let scopeStack = [createTriggerReferenceScope(scopes)];
  let startNewStatement = false;

  for (let index = referenceStartIndex; index < tokens.length; index++) {
    if (index === bodyStartIndex || startNewStatement) {
      scopeStack = [createTriggerReferenceScope(scopes)];
      startNewStatement = false;
    }

    const token = tokens[index];
    tokenScopes[index] = scopeStack[scopeStack.length - 1];
    if (token.kind === 'symbol' && token.value === '(') {
      openParentheses.push(index);
      scopeStack.push(createTriggerReferenceScope(
        scopes,
        scopeStack[scopeStack.length - 1]
      ));
    } else if (token.kind === 'symbol' && token.value === ')') {
      const openIndex = openParentheses.pop();
      if (openIndex !== undefined) matchingParentheses.set(openIndex, index);
      if (scopeStack.length > 1) scopeStack.pop();
    } else if (token.kind === 'symbol' && token.value === ';' && scopeStack.length === 1) {
      startNewStatement = true;
    }
  }

  return { scopes, tokenScopes, matchingParentheses };
}

function addRelevantSourceAlias(scope: TriggerReferenceScope, alias: string | undefined): void {
  if (alias && /^(?:NEW|OLD)$/i.test(alias)) {
    scope.aliases.add(foldSqlIdentifier(alias));
  }
}

/** Parse one FROM/JOIN source and register aliases that can shadow NEW or OLD. */
function registerTriggerSourceAlias(
  tokens: readonly SqlToken[],
  startIndex: number,
  scopeIndex: number,
  scopeMap: TriggerReferenceScopeMap
): number {
  const scope = scopeMap.scopes[scopeIndex];
  let index = startIndex;
  let sourceName: string | undefined;

  if (tokens[index]?.kind === 'symbol' && tokens[index].value === '(') {
    const closeIndex = scopeMap.matchingParentheses.get(index);
    if (closeIndex === undefined) {
      scope.hasAmbiguousSource = true;
      return index + 1;
    }
    index = closeIndex + 1;
  } else if (isSqlIdentifierToken(tokens[index])) {
    sourceName = tokens[index].value;
    index++;
    if (tokens[index]?.kind === 'symbol' && tokens[index].value === '.') {
      if (!isSqlIdentifierToken(tokens[index + 1])) {
        scope.hasAmbiguousSource = true;
        return index + 1;
      }
      sourceName = tokens[index + 1].value;
      index += 2;
    }
    if (tokens[index]?.kind === 'symbol' && tokens[index].value === '(') {
      const closeIndex = scopeMap.matchingParentheses.get(index);
      if (closeIndex === undefined) {
        scope.hasAmbiguousSource = true;
        return index + 1;
      }
      index = closeIndex + 1;
    }
  } else {
    scope.hasAmbiguousSource = true;
    return index + 1;
  }

  let alias: string | undefined;
  if (isSqlKeyword(tokens[index], 'AS')) {
    if (!isSqlIdentifierToken(tokens[index + 1])) {
      scope.hasAmbiguousSource = true;
      return index + 1;
    }
    alias = tokens[index + 1].value;
    index += 2;
  } else if (isSqlIdentifierToken(tokens[index])) {
    const candidate = tokens[index];
    const isClauseKeyword = candidate.kind === 'word'
      && SOURCE_ALIAS_STOP_KEYWORDS.has(candidate.value.toUpperCase());
    if (!isClauseKeyword) {
      alias = candidate.value;
      index++;
    }
  }

  // Once an alias is present SQLite hides the source's original name.
  addRelevantSourceAlias(scope, alias ?? sourceName);
  return index;
}

function collectTriggerSourceAliases(
  parsed: ParsedStoredTriggerSql,
  scopeMap: TriggerReferenceScopeMap
): void {
  const inFromClause = new Map<number, boolean>();
  for (let index = parsed.referenceStartIndex; index < parsed.tokens.length; index++) {
    const token = parsed.tokens[index];
    const scopeIndex = scopeMap.tokenScopes[index];
    if (scopeIndex === undefined) continue;

    if (isSqlKeyword(token, 'FROM') || isSqlKeyword(token, 'JOIN')) {
      inFromClause.set(scopeIndex, true);
      registerTriggerSourceAlias(parsed.tokens, index + 1, scopeIndex, scopeMap);
      continue;
    }
    if (token.kind === 'word' && FROM_CLAUSE_END_KEYWORDS.has(token.value.toUpperCase())) {
      inFromClause.set(scopeIndex, false);
      continue;
    }
    if (token.kind === 'symbol' && token.value === ',' && inFromClause.get(scopeIndex)) {
      registerTriggerSourceAlias(parsed.tokens, index + 1, scopeIndex, scopeMap);
    }
  }
}

function triggerQualifierResolvesToAlias(
  qualifier: string,
  scopeIndex: number | undefined,
  scopes: readonly TriggerReferenceScope[]
): boolean {
  const foldedQualifier = foldSqlIdentifier(qualifier);
  while (scopeIndex !== undefined) {
    const scope = scopes[scopeIndex];
    if (scope.aliases.has(foldedQualifier)) return true;
    // This validation exists to prevent known-broken trigger replay, not to
    // implement SQLite's entire name resolver. If a valid source form is not
    // understood, accepting it avoids blocking a legitimate edit; SQLite still
    // validates the stored trigger SQL and remains the final arbiter at fire time.
    if (scope.hasAmbiguousSource) return true;
    scopeIndex = scope.parent;
  }
  return false;
}

function throwMissingTriggerColumn(
  trigger: ViewTriggerDefinition,
  column: string,
  reference: string
): never {
  throw new Error(
    `Preserved trigger "${trigger.identifier}" references missing view column ` +
    `"${column}" via ${reference}`
  );
}

/**
 * Reject preserved triggers that would become unusable after a view edit.
 * SQLite accepts unresolved NEW/OLD columns in CREATE TRIGGER and defers the
 * error until DML fires, so the edit path must compare these references with
 * the replacement view's actual schema before releasing its savepoint.
 */
export function assertViewTriggersCompatibleWithColumns(
  triggers: readonly ViewTriggerDefinition[],
  columns: readonly string[]
): void {
  const availableColumns = new Set(columns.map(foldSqlIdentifier));
  const intrinsicPseudoRowColumns = new Set(['rowid', '_rowid_', 'oid']);

  for (const trigger of triggers) {
    let parsed: ParsedStoredTriggerSql;
    try {
      parsed = parseStoredTriggerSql(trigger.sql);
    } catch {
      // A stored trigger this header parser does not understand must degrade
      // to "cannot verify compatibility" rather than block the edit: SQLite
      // recompiles the preserved SQL when the trigger is recreated and stays
      // the arbiter of NEW/OLD resolution at fire time.
      continue;
    }
    for (const column of parsed.updateOfColumns) {
      const foldedColumn = foldSqlIdentifier(column.value);
      // SQLite accepts and fires UPDATE OF for its intrinsic rowid aliases.
      // Keep rejecting other absent names: SQLite accepts those headers too,
      // but no UPDATE can target them, so preserving one would retain a dead trigger.
      if (!availableColumns.has(foldedColumn)
          && !intrinsicPseudoRowColumns.has(foldedColumn)) {
        throwMissingTriggerColumn(trigger, column.value, `UPDATE OF ${column.value}`);
      }
    }

    const scopeMap = buildTriggerReferenceScopes(parsed);
    collectTriggerSourceAliases(parsed, scopeMap);
    for (let index = parsed.referenceStartIndex; index + 2 < parsed.tokens.length; index++) {
      const tokens = parsed.tokens;
      const qualifier = tokens[index];
      const separator = tokens[index + 1];
      const column = tokens[index + 2];
      if (!isSqlIdentifierToken(qualifier)
          || !/^(?:NEW|OLD)$/i.test(qualifier.value)
          || tokens[index - 1]?.value === '.'
          || separator.kind !== 'symbol'
          || separator.value !== '.'
          || !isSqlIdentifierToken(column)) {
        continue;
      }
      if (triggerQualifierResolvesToAlias(
        qualifier.value,
        scopeMap.tokenScopes[index],
        scopeMap.scopes
      )) {
        continue;
      }
      const foldedColumn = foldSqlIdentifier(column.value);
      // SQLite accepts intrinsic rowid aliases on NEW/OLD pseudo-rows even
      // when they are not projected view columns.
      if (intrinsicPseudoRowColumns.has(foldedColumn)) {
        continue;
      }
      if (!availableColumns.has(foldedColumn)) {
        throwMissingTriggerColumn(
          trigger,
          column.value,
          `${qualifier.value.toUpperCase()}.${column.value}`
        );
      }
    }
  }
}

/** Enforce create/edit intent against SQLite's currently installed schema. */
export function assertViewDefinitionIntent(
  view: string,
  viewExists: boolean,
  intent: ViewDefinitionIntent
): void {
  if (intent !== 'create' && intent !== 'edit') {
    throw new Error(`Invalid view definition intent: ${String(intent)}`);
  }
  if (intent === 'create' && viewExists) {
    throw new Error(`View already exists: ${view}`);
  }
  if (intent === 'edit' && !viewExists) {
    throw new Error(`View no longer exists: ${view}`);
  }
}

/** Compare the exact stored CREATE VIEW SQL used by editor conflict checks. */
export function isViewDefinitionSnapshotCurrent(
  snapshotSql: string | undefined,
  currentSql: string | undefined
): boolean {
  return snapshotSql === currentSql;
}

/** Compare an ordered trigger snapshot, including temp-schema provenance. */
export function isViewTriggerSnapshotCurrent(
  snapshot: readonly ViewTriggerDefinition[] | undefined,
  current: readonly ViewTriggerDefinition[] | undefined
): boolean {
  if (snapshot === undefined) return true;
  if (current === undefined || snapshot.length !== current.length) return false;
  return snapshot.every((trigger, index) => {
    const currentTrigger = current[index];
    return trigger.identifier === currentTrigger.identifier
      && trigger.sql === currentTrigger.sql
      && (trigger.temporary === true) === (currentTrigger.temporary === true);
  });
}

/** Stable cross-RPC error text used by both view-editor conflict surfaces. */
export const VIEW_DEFINITION_CONFLICT_MESSAGE =
  'The view changed outside this editor. Reload before saving; the view was not modified.';
export const MAX_VIEW_DEFINITION_CONFIRMATION_ATTEMPTS = 3;
export const VIEW_DEFINITION_RETRY_EXHAUSTED_MESSAGE =
  'View definition changed repeatedly while dropping it. ' +
  'Retry when concurrent changes have stopped.';

/**
 * Enforce an optional compare-and-swap precondition for a stored CREATE VIEW.
 * Undefined means a legacy caller did not load a snapshot. Editor saves and
 * history replay supply the exact sqlite_schema.sql value and trigger set.
 */
export function assertViewDefinitionSnapshotCurrent(
  expectedSql: string | undefined,
  currentSql: string | undefined,
  expectedTriggers?: readonly ViewTriggerDefinition[],
  currentTriggers?: readonly ViewTriggerDefinition[]
): void {
  if ((expectedSql !== undefined && !isViewDefinitionSnapshotCurrent(expectedSql, currentSql))
      || !isViewTriggerSnapshotCurrent(expectedTriggers, currentTriggers)) {
    throw new Error(VIEW_DEFINITION_CONFLICT_MESSAGE);
  }
}

/** Compare a complete installed view state, including the meaningful absence state. */
export function assertViewDefinitionStateCurrent(
  expected: ViewDefinition | null,
  current: ViewDefinition | null
): void {
  if (expected === null || current === null) {
    if (expected !== current) throw new Error(VIEW_DEFINITION_CONFLICT_MESSAGE);
    return;
  }
  assertViewDefinitionSnapshotCurrent(
    expected.sql,
    current.sql,
    expected.triggers,
    current.triggers
  );
}

/** Recognize the stable conflict after it crosses worker/webview RPC boundaries. */
export const VIEW_SOURCE_CHANGED_MESSAGE =
  'The database file changed on disk. This view draft was not saved. ' +
  'Reload Database before loading the latest definition.';

export function isViewSourceChangedError(error: unknown): boolean {
  return (error instanceof Error ? error.message : String(error)).includes(VIEW_SOURCE_CHANGED_MESSAGE);
}

export function isViewDefinitionConflictError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes(VIEW_DEFINITION_CONFLICT_MESSAGE)
    || /\b(?:the|this) view changed outside this editor\b.*\bnot modified\b/i.test(message);
}
