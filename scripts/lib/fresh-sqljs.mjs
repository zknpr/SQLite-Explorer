/**
 * The sql.js glue as a module whose init loads a new module on every call.
 *
 * The glue keeps the first module it loads and gives it to every later call.
 * WebAssembly memory never shrinks, so a module whose heap grew stays that
 * large while anything holds it. Run inside a function, the glue keeps
 * nothing: a document's engine can leave a grown module (releasingGrownHeap
 * in src/core/sqlite-db.ts), and VS Code for the Web frees a closed
 * document's module.
 */
export function freshSqlJsGlue(source) {
  return 'function sqliteExplorerSqlJsGlue() {\nvar module = { exports: {} }; var exports = module.exports; var define;\n'
    + source
    + '\nreturn module.exports;\n}\n'
    + 'module.exports = function initSqlJs(config) { return sqliteExplorerSqlJsGlue()(config); };\n'
    + 'module.exports.default = module.exports;\n';
}
