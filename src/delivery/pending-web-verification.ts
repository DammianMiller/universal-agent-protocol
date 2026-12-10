/**
 * Bounded static verification for transactionally replayed web modules.
 *
 * Uses UAP's own pinned TypeScript parser, never the target project's
 * dependencies. Only deterministic local-module facts are checked; package
 * imports, URLs, import maps, dynamic expressions, and wildcard-export
 * ambiguity are deliberately left to execution/browser verification.
 */
import { createRequire } from 'node:module';
import { readFileSync, statSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import type * as TypeScript from 'typescript';

type TsApi = typeof TypeScript;

export interface PendingWebCoverage {
  complete: boolean;
  reason: string;
}

export interface PendingWebVerification {
  applicable: boolean;
  available: boolean;
  passed: boolean;
  checkedFiles: string[];
  errors: string[];
}

interface Dependency {
  source: string;
  imported: string[];
}

interface ExportLink {
  source: string;
  imported: string;
  exported: string;
}

interface ModuleRecord {
  file: string;
  baseDir: string;
  bindings: Set<string>;
  directExports: Set<string>;
  localExports: Array<{ local: string; exported: string }>;
  exportLinks: ExportLink[];
  wildcardSources: string[];
  dependencies: Dependency[];
}

interface ExportCheck {
  importer: string;
  target: string;
  imported: string;
}

const CODE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts']);
const HTML_EXTENSIONS = new Set(['.html', '.htm']);
const MAX_FILES = 200;
const MAX_FILE_BYTES = 2_000_000;
const MAX_TOTAL_BYTES = 16_000_000;
const MAX_ERRORS = 50;
const MAX_DURATION_MS = 5_000;

let cachedParser: TsApi | null | undefined;
let parserUnavailableReason = '';

function loadParser(): TsApi | null {
  if (cachedParser !== undefined) return cachedParser;
  try {
    const require = createRequire(import.meta.url);
    cachedParser = require('typescript') as TsApi;
  } catch (error) {
    cachedParser = null;
    parserUnavailableReason = `pinned TypeScript parser unavailable: ${error instanceof Error ? error.message : String(error)}`;
  }
  return cachedParser;
}

function isCodeFile(file: string): boolean {
  return CODE_EXTENSIONS.has(extname(file).toLowerCase());
}

function isHtmlFile(file: string): boolean {
  return HTML_EXTENSIONS.has(extname(file).toLowerCase());
}

function isWebFile(file: string): boolean {
  return isCodeFile(file) || isHtmlFile(file);
}

function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function isRemote(specifier: string): boolean {
  return /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(specifier);
}

function isLocalSpecifier(specifier: string): boolean {
  return specifier.startsWith('./') || specifier.startsWith('../') || specifier.startsWith('/');
}

function cleanSpecifier(specifier: string): string {
  return specifier.split(/[?#]/, 1)[0] ?? specifier;
}

function scriptKind(ts: TsApi, file: string): TypeScript.ScriptKind {
  switch (extname(file).toLowerCase()) {
    case '.jsx': return ts.ScriptKind.JSX;
    case '.ts':
    case '.mts':
    case '.cts': return ts.ScriptKind.TS;
    case '.tsx': return ts.ScriptKind.TSX;
    default: return ts.ScriptKind.JS;
  }
}

/** Whether existing targets can be admitted without a required fast gate. */
export function pendingWebFallbackCoverage(files: readonly string[]): PendingWebCoverage {
  const unsupported = files.filter((file) => !isWebFile(file));
  if (unsupported.length > 0) {
    return { complete: false, reason: `no static fallback verifier for: ${unsupported.join(', ')}` };
  }
  if (files.length > 0 && !loadParser()) {
    return { complete: false, reason: parserUnavailableReason || 'pinned TypeScript parser unavailable' };
  }
  return { complete: true, reason: files.length > 0 ? 'bounded JavaScript/HTML static verifier' : 'no existing targets' };
}

class PendingWebVerifier {
  private readonly root: string;
  private readonly ts: TsApi;
  private readonly records = new Map<string, ModuleRecord>();
  private readonly invalid = new Set<string>();
  private readonly checked = new Set<string>();
  private readonly checks: ExportCheck[] = [];
  private readonly errors: string[] = [];
  private readonly startedAt = Date.now();
  private totalBytes = 0;

  constructor(root: string, ts: TsApi) {
    this.root = resolve(root);
    this.ts = ts;
  }

  run(changedFiles: readonly string[]): PendingWebVerification {
    for (const file of changedFiles) {
      if (Date.now() - this.startedAt > MAX_DURATION_MS) {
        this.error(`static verifier exceeded ${MAX_DURATION_MS}ms`);
        break;
      }
      const abs = resolve(this.root, file);
      if (!this.contained(abs)) {
        this.error(`changed file escapes project root: ${file}`);
      } else if (isHtmlFile(abs)) {
        this.visitHtml(abs);
      } else if (isCodeFile(abs)) {
        this.visitCode(abs, dirname(abs));
      }
    }
    this.bindLocalExports();
    this.validateExports();
    return {
      applicable: true,
      available: true,
      passed: this.errors.length === 0,
      checkedFiles: [...this.checked].sort(),
      errors: this.errors,
    };
  }

  private contained(file: string): boolean {
    const rel = relative(this.root, file);
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  }

  private display(file: string): string {
    return relative(this.root, file).split('\\').join('/') || file;
  }

  private error(message: string): void {
    if (this.errors.length < MAX_ERRORS) this.errors.push(message);
    if (this.errors.length === MAX_ERRORS && this.errors[MAX_ERRORS - 1] !== 'static verifier error limit reached') {
      this.errors.push('static verifier error limit reached');
    }
  }

  private withinBudget(file: string, bytes: number): boolean {
    if (this.checked.size >= MAX_FILES) {
      this.error(`static verifier file bound exceeded (${MAX_FILES}) at ${this.display(file)}`);
      return false;
    }
    if (bytes > MAX_FILE_BYTES) {
      this.error(`${this.display(file)} exceeds the ${MAX_FILE_BYTES}-byte source bound`);
      return false;
    }
    this.totalBytes += bytes;
    if (this.totalBytes > MAX_TOTAL_BYTES) {
      this.error(`static verifier total source bound exceeded (${MAX_TOTAL_BYTES} bytes)`);
      return false;
    }
    return true;
  }

  private resolveLocal(fromFile: string, baseDir: string, specifier: string, htmlSource: boolean): string | null {
    const clean = cleanSpecifier(specifier);
    const raw = clean.startsWith('/') ? resolve(this.root, '.' + clean) : resolve(baseDir, clean);
    if (!this.contained(raw)) {
      this.error(`${this.display(fromFile)}: local reference escapes project root: ${specifier}`);
      return null;
    }
    if (isFile(raw)) return raw;
    if (htmlSource) {
      this.error(`${this.display(fromFile)}: missing local script ${specifier}`);
      return null;
    }
    const candidates: string[] = [];
    const extension = extname(raw).toLowerCase();
    const stem = raw.slice(0, raw.length - extension.length);
    if (extension === '.js') candidates.push(stem + '.ts', stem + '.tsx');
    if (extension === '.mjs') candidates.push(stem + '.mts');
    if (extension === '.cjs') candidates.push(stem + '.cts');
    if (!extension) {
      for (const ext of CODE_EXTENSIONS) candidates.push(raw + ext);
      for (const ext of CODE_EXTENSIONS) candidates.push(join(raw, 'index' + ext));
    }
    const found = candidates.find(isFile);
    if (found) return found;
    this.error(`${this.display(fromFile)}: missing local module ${specifier}`);
    return null;
  }

  private visitHtml(file: string): void {
    if (this.records.has(file)) return;
    let html: string;
    try {
      const bytes = statSync(file).size;
      if (!this.withinBudget(file, bytes)) return;
      html = readFileSync(file, 'utf-8');
    } catch (error) {
      this.error(`${this.display(file)}: cannot read HTML: ${String(error)}`);
      return;
    }
    this.records.set(file, {
      file,
      baseDir: dirname(file),
      bindings: new Set(),
      directExports: new Set(),
      localExports: [],
      exportLinks: [],
      wildcardSources: [],
      dependencies: [],
    });
    this.checked.add(this.display(file));
    const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
    let index = 0;
    for (const match of html.matchAll(scriptRe)) {
      const attrs = match[1] ?? '';
      const body = match[2] ?? '';
      const type = /\btype\s*=\s*["']?([^"'\s>]+)/i.exec(attrs)?.[1]?.toLowerCase() ?? '';
      if (type === 'importmap' || (type && !/^(?:module|text\/javascript|application\/javascript)$/.test(type))) continue;
      const src = /\bsrc\s*=\s*["']?([^"'\s>]+)/i.exec(attrs)?.[1];
      index += 1;
      if (src) {
        if (isRemote(src)) continue;
        const target = this.resolveLocal(file, dirname(file), src, true);
        if (target && isCodeFile(target)) {
          if (type !== 'module') this.verifyClassicHtmlScript(target);
          this.visitCode(target, dirname(target));
        }
      } else {
        const inline = `${file}#script-${index}.js`;
        if (this.withinBudget(inline, Buffer.byteLength(body))) {
          if (type !== 'module') this.verifyClassicHtmlScript(inline, body);
          this.visitCode(inline, dirname(file), body);
        }
      }
    }
  }

  private visitCode(file: string, baseDir: string, inline?: string): void {
    if (this.records.has(file)) return;
    let source: string;
    try {
      if (inline === undefined) {
        if (!this.withinBudget(file, statSync(file).size)) return;
        source = readFileSync(file, 'utf-8');
      } else {
        source = inline;
      }
    } catch (error) {
      this.error(`${this.display(file)}: cannot read module: ${String(error)}`);
      return;
    }
    const parsed = this.ts.createSourceFile(file, source, this.ts.ScriptTarget.Latest, true, scriptKind(this.ts, file));
    const diagnostics = (parsed as TypeScript.SourceFile & { parseDiagnostics?: readonly TypeScript.Diagnostic[] }).parseDiagnostics ?? [];
    if (diagnostics.length > 0) {
      this.invalid.add(file);
      for (const diagnostic of diagnostics.slice(0, 5)) {
        const pos = diagnostic.start === undefined ? undefined : parsed.getLineAndCharacterOfPosition(diagnostic.start);
        const where = pos ? `:${pos.line + 1}:${pos.character + 1}` : '';
        this.error(`${this.display(file)}${where}: ${this.ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ')}`);
      }
    }
    const record: ModuleRecord = {
      file,
      baseDir,
      bindings: new Set(),
      directExports: new Set(),
      localExports: [],
      exportLinks: [],
      wildcardSources: [],
      dependencies: [],
    };
    this.records.set(file, record);
    this.checked.add(this.display(file));
    for (const statement of parsed.statements) this.collectStatement(record, parsed, statement);
    this.collectRequires(record, parsed);
    for (const dependency of record.dependencies) {
      if (!isLocalSpecifier(dependency.source) || isRemote(dependency.source)) continue;
      const target = this.resolveLocal(file, baseDir, dependency.source, false);
      if (!target) continue;
      if (isCodeFile(target)) {
        this.visitCode(target, dirname(target));
        for (const imported of dependency.imported) this.checks.push({ importer: file, target, imported });
      }
    }
  }

  private collectStatement(record: ModuleRecord, source: TypeScript.SourceFile, statement: TypeScript.Statement): void {
    const ts = this.ts;
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      const imported: string[] = [];
      const clause = statement.importClause;
      if (clause?.name) {
        imported.push('default');
        record.bindings.add(clause.name.text);
      }
      const bindings = clause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          imported.push((element.propertyName ?? element.name).text);
          record.bindings.add(element.name.text);
        }
      } else if (bindings && ts.isNamespaceImport(bindings)) {
        record.bindings.add(bindings.name.text);
      }
      record.dependencies.push({ source: statement.moduleSpecifier.text, imported });
      return;
    }
    if (ts.isExportDeclaration(statement)) {
      const moduleSpecifier = statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)
        ? statement.moduleSpecifier.text
        : null;
      const clause = statement.exportClause;
      if (moduleSpecifier && !clause) {
        record.wildcardSources.push(moduleSpecifier);
        record.dependencies.push({ source: moduleSpecifier, imported: [] });
      } else if (clause && ts.isNamedExports(clause)) {
        for (const element of clause.elements) {
          const exported = element.name.text;
          if (moduleSpecifier) {
            record.exportLinks.push({ source: moduleSpecifier, imported: (element.propertyName ?? element.name).text, exported });
            record.dependencies.push({ source: moduleSpecifier, imported: [(element.propertyName ?? element.name).text] });
          } else {
            record.localExports.push({ local: (element.propertyName ?? element.name).text, exported });
          }
        }
      } else if (moduleSpecifier && clause && ts.isNamespaceExport(clause)) {
        record.directExports.add(clause.name.text);
        record.dependencies.push({ source: moduleSpecifier, imported: [] });
      }
      return;
    }
    if (ts.isExportAssignment(statement)) {
      if (!statement.isExportEquals) record.directExports.add('default');
      return;
    }
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        this.bindingNames(declaration.name, record.bindings);
      }
      if (this.hasModifier(statement, ts.SyntaxKind.ExportKeyword)) {
        for (const declaration of statement.declarationList.declarations) {
          this.bindingNames(declaration.name, record.directExports);
        }
      }
      return;
    }
    if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isInterfaceDeclaration(statement) ||
      ts.isTypeAliasDeclaration(statement) || ts.isEnumDeclaration(statement) || ts.isModuleDeclaration(statement)) {
      if (statement.name && ts.isIdentifier(statement.name)) record.bindings.add(statement.name.text);
      if (this.hasModifier(statement, ts.SyntaxKind.ExportKeyword)) {
        if (this.hasModifier(statement, ts.SyntaxKind.DefaultKeyword)) {
          record.directExports.add('default');
        } else if (statement.name && ts.isIdentifier(statement.name)) {
          record.directExports.add(statement.name.text);
        }
      }
      return;
    }
    if (ts.isExpressionStatement(statement) && ts.isBinaryExpression(statement.expression)) {
      const left = statement.expression.left.getText(source);
      if (left === 'module.exports') record.directExports.add('default');
      const named = /^(?:exports|module\.exports)\.([A-Za-z_$][\w$]*)$/.exec(left);
      if (named?.[1]) record.directExports.add(named[1]);
    }
  }

  private collectRequires(record: ModuleRecord, source: TypeScript.SourceFile): void {
    const visit = (node: TypeScript.Node): void => {
      if (this.ts.isCallExpression(node) && this.ts.isIdentifier(node.expression) && node.expression.text === 'require') {
        const argument = node.arguments[0];
        if (node.arguments.length === 1 && argument && this.ts.isStringLiteral(argument)) {
          record.dependencies.push({ source: argument.text, imported: [] });
        }
      }
      this.ts.forEachChild(node, visit);
    };
    visit(source);
  }

  private verifyClassicHtmlScript(file: string, inline?: string): void {
    try {
      if (inline === undefined && statSync(file).size > MAX_FILE_BYTES) return;
      const source = inline ?? readFileSync(file, 'utf-8');
      const parsed = this.ts.createSourceFile(file, source, this.ts.ScriptTarget.Latest, true, scriptKind(this.ts, file));
      const moduleSyntax = parsed.statements.some((statement) =>
        this.ts.isImportDeclaration(statement) || this.ts.isImportEqualsDeclaration(statement) ||
        this.ts.isExportDeclaration(statement) || this.ts.isExportAssignment(statement) ||
        this.hasModifier(statement, this.ts.SyntaxKind.ExportKeyword));
      if (moduleSyntax) {
        this.invalid.add(file);
        this.error(`${this.display(file)}: classic HTML scripts cannot contain import/export declarations; use type="module"`);
      }
    } catch {
      // visitCode reports source-read failures through the common error path.
    }
  }

  private bindLocalExports(): void {
    for (const record of this.records.values()) {
      for (const link of record.localExports) {
        if (!record.bindings.has(link.local)) {
          this.error(`${this.display(record.file)}: exported binding '${link.local}' is not declared or imported`);
          continue;
        }
        record.directExports.add(link.exported);
      }
    }
  }

  private hasModifier(node: TypeScript.Node, kind: TypeScript.SyntaxKind): boolean {
    return this.ts.canHaveModifiers(node) && (this.ts.getModifiers(node)?.some((modifier) => modifier.kind === kind) ?? false);
  }

  private bindingNames(name: TypeScript.BindingName, exports: Set<string>): void {
    if (this.ts.isIdentifier(name)) {
      exports.add(name.text);
    } else {
      for (const element of name.elements) {
        if (!this.ts.isOmittedExpression(element)) this.bindingNames(element.name, exports);
      }
    }
  }

  private validateExports(): void {
    for (const check of this.checks) {
      if (this.exportStatus(check.target, check.imported, new Set()) === false) {
        this.error(`${this.display(check.importer)}: ${check.imported === 'default' ? 'default' : `named '${check.imported}'`} export missing from ${this.display(check.target)}`);
      }
    }
  }

  private exportStatus(file: string, name: string, visiting: Set<string>): boolean | undefined {
    if (this.invalid.has(file) || visiting.has(file)) return undefined;
    const record = this.records.get(file);
    if (!record) return undefined;
    if (record.directExports.has(name)) return true;
    visiting.add(file);
    let unknown = false;
    for (const link of record.exportLinks.filter((candidate) => candidate.exported === name)) {
      if (!isLocalSpecifier(link.source) || isRemote(link.source)) {
        unknown = true;
        continue;
      }
      const target = this.resolveExisting(record, link.source);
      const status = target ? this.exportStatus(target, link.imported, visiting) : undefined;
      if (status === true) {
        visiting.delete(file);
        return true;
      }
      if (status === false) {
        visiting.delete(file);
        return false;
      }
      unknown = true;
    }
    visiting.delete(file);
    if (unknown || record.wildcardSources.length > 0) return undefined;
    return false;
  }

  private resolveExisting(record: ModuleRecord, specifier: string): string | null {
    const clean = cleanSpecifier(specifier);
    const raw = clean.startsWith('/') ? resolve(this.root, '.' + clean) : resolve(record.baseDir, clean);
    if (isFile(raw)) return raw;
    const extension = extname(raw).toLowerCase();
    const stem = raw.slice(0, raw.length - extension.length);
    const candidates = extension === '.js' ? [stem + '.ts', stem + '.tsx']
      : extension === '.mjs' ? [stem + '.mts']
        : extension === '.cjs' ? [stem + '.cts']
          : !extension ? [...CODE_EXTENSIONS].map((ext) => raw + ext) : [];
    return candidates.find(isFile) ?? null;
  }
}

/** Verify changed JavaScript/TypeScript and HTML after the queue snapshot is applied. */
export function verifyPendingWeb(projectRoot: string, changedFiles: readonly string[]): PendingWebVerification {
  const selected = changedFiles.filter(isWebFile);
  if (selected.length === 0) {
    return { applicable: false, available: true, passed: true, checkedFiles: [], errors: [] };
  }
  const parser = loadParser();
  if (!parser) {
    return {
      applicable: true,
      available: false,
      passed: false,
      checkedFiles: [],
      errors: [parserUnavailableReason || 'pinned TypeScript parser unavailable'],
    };
  }
  return new PendingWebVerifier(projectRoot, parser).run(selected);
}
