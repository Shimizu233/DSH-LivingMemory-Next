import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const moduleFiles = fs.readdirSync(path.join(root, 'src')).filter(file => file.endsWith('.ts'));
const seen = new Set();

function exportedNames(file) {
  const source = fs.readFileSync(file, 'utf8');
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const names = new Set();
  function visit(node) {
    if (ts.isExpressionStatement(node) && ts.isBinaryExpression(node.expression)
      && node.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && node.expression.left.getText(parsed) === 'module.exports'
      && ts.isObjectLiteralExpression(node.expression.right)) {
      for (const property of node.expression.right.properties) {
        if (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property) || ts.isMethodDeclaration(property)) {
          if (property.name) names.add(property.name.getText(parsed).replace(/["']/g, ''));
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(parsed);
  return [...names];
}

function normalizeName(name) {
  if (/^[A-Za-z_$][\w$]*$/.test(name)) return name;
  return JSON.stringify(name);
}

function writeDeclarations(relativeSource, names, extras = '') {
  const target = path.join(dist, relativeSource.replace(/\.tsx?$/, '.d.ts'));
  const lines = [
    '/** CommonJS public API generated from the plugin source. */',
    ...names.map(name => `export declare const ${normalizeName(name)}: any;`),
    'export declare const __cjsModule: Record<string, any>;',
    'export default __cjsModule;',
  ];
  if (extras) lines.push(extras);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, lines.join('\n') + '\n', 'utf8');
}

for (const sourceFile of moduleFiles) {
  const names = exportedNames(path.join(root, 'src', sourceFile));
  writeDeclarations(path.join('src', sourceFile), names);
}

const indexNames = exportedNames(path.join(root, 'index.ts'));
writeDeclarations('index.ts', indexNames, [
  'export interface PluginContext { logger?: any; effect?: (fn: () => any) => any; inject?: (...args: any[]) => any; on?: (...args: any[]) => any; }',
  'export declare function apply(ctx: PluginContext, rawConfig?: Record<string, any>): void;',
].join('\n'));

for (const file of fs.readdirSync(path.join(root, 'src')).filter(file => file.endsWith('.d.ts'))) {
  const source = fs.readFileSync(path.join(root, 'src', file), 'utf8');
  fs.writeFileSync(path.join(dist, 'src', file), source, 'utf8');
}

console.log(`generated declarations for ${moduleFiles.length + 1} Host modules`);
