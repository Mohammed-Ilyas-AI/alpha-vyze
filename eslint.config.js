/**
 * ESLint — persistence boundary rules only (Phase 5, ADR 0001 rev. 2 §3b).
 *
 * Raw MongoDB driver access below the Mongoose tenant guard is allowed ONLY in the reviewed
 * server/persistence/mongo/system/ directory. Everywhere else in server/, scripts/ and
 * server.ts it is an error; the frontend (src/) may not import any database library at all.
 * tests/phase4-mongo-architecture.test.ts enforces the same boundary as a test, and
 * tests/phase5-eslint.test.ts proves these rules fire.
 *
 * Syntax-only (no type information), so no style or type-aware rules are enabled here.
 * typescript-eslint uses the TypeScript 6 API (`typescript` npm alias to
 * @typescript/typescript6); the compiler (`tsc`) is TypeScript 7 (@typescript/native).
 */
import tseslint from 'typescript-eslint';

const DRIVER_MEMBERS =
  '/^(db|collection|collections|admin|command|dropDatabase|listCollections|createCollection|aggregate|watch|databaseName)$/';

const RAW_ACCESS_SYNTAX = [
  {
    selector: "MemberExpression[property.name='collection'][parent.type='MemberExpression']",
    message: 'Model.collection bypasses the tenant guard. Use a repository, or add a reviewed function in server/persistence/mongo/system/.',
  },
  {
    selector: "CallExpression > MemberExpression.callee[property.name='collection']",
    message: 'connection.collection() bypasses the tenant guard (server/persistence/mongo/system/ only).',
  },
  {
    selector: "TSNonNullExpression > MemberExpression[property.name='db']",
    message: 'connection.db! is the raw driver handle (server/persistence/mongo/system/ only).',
  },
  {
    selector: `MemberExpression[object.property.name='db'][property.name=${DRIVER_MEMBERS}]`,
    message: 'connection.db.<driver member> is raw driver access (server/persistence/mongo/system/ only).',
  },
  {
    selector: `MemberExpression[object.type='TSNonNullExpression'][object.expression.property.name='db'][property.name=${DRIVER_MEMBERS}]`,
    message: 'connection.db!.<driver member> is raw driver access (server/persistence/mongo/system/ only).',
  },
  {
    selector: "CallExpression[callee.property.name='getClient']",
    message: 'getClient() exposes the raw MongoClient (server/persistence/mongo/system/ only).',
  },
  { selector: "Identifier[name='MongoClient']", message: 'MongoClient is raw driver access (server/persistence/mongo/system/ only).' },
  { selector: "CallExpression[callee.property.name='hydrate']", message: 'Model.hydrate() skips validation and the guard.' },
  {
    selector: "CallExpression[callee.property.name='bulkWrite'][callee.object.name=/^(conn|connection)$/]",
    message: 'Connection.bulkWrite() spans models without the guard.',
  },
];

export default tseslint.config(
  { ignores: ['dist/**', 'node_modules/**', '.data/**', 'design/**', 'tests/**'] },
  {
    files: ['server/**/*.ts', 'scripts/**/*.ts', 'server.ts', 'src/**/*.{ts,tsx}'],
    languageOptions: { parser: tseslint.parser, ecmaVersion: 'latest', sourceType: 'module' },
    linterOptions: { reportUnusedDisableDirectives: 'error' },
    rules: {
      'no-restricted-imports': [
        'error',
        { paths: [{ name: 'mongodb', message: 'Import the driver only in server/persistence/mongo/system/ (use Mongoose models via repositories).' }] },
      ],
      'no-restricted-syntax': ['error', ...RAW_ACCESS_SYNTAX],
    },
  },
  {
    // The frontend never talks to a database.
    files: ['src/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: ['mongodb', 'mongoose'].map((name) => ({ name, message: 'The frontend must not import a database library.' })),
          patterns: [{ group: ['**/server/persistence/**'], message: 'The frontend must not import server persistence code.' }],
        },
      ],
    },
  },
  {
    // The reviewed raw-access directory (see its README.md).
    files: ['server/persistence/mongo/system/**/*.ts'],
    rules: { 'no-restricted-imports': 'off', 'no-restricted-syntax': 'off' },
  }
);
