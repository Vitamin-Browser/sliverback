/**
 * The shared AST engine (`@vitamin-browser/js-ast`): structural normalization, scope-safe lexical
 * renaming and Source Map v3 builders. Sliverback, SourceMedic and Vitamin all run on that one
 * package; this module keeps the `@vitamin-browser/sliverback/ast` entry point pointing at it.
 */
export * from '@vitamin-browser/js-ast';
