import prettier from 'eslint-config-prettier'
import { flatConfigs as importConfigs, importX } from 'eslint-plugin-import-x'
import prettierPlugin from 'eslint-plugin-prettier'
import globals from 'globals'
import tseslint from 'typescript-eslint'

const PRINT_WIDTH = 140
const TAB_WIDTH = 2
const MAX_LINES = 300
const SPACED = ['multiline-block-like', 'multiline-const', 'multiline-let', 'class']

// Everything here warns except the arrow-callback rule, so `eslint . --quiet` passes while the warnings are worked down.
const rules = {
  'prettier/prettier': [
    'warn',
    {
      useTabs: false,
      printWidth: PRINT_WIDTH,
      tabWidth: TAB_WIDTH,
      singleQuote: true,
      trailingComma: 'all',
      semi: false,
      arrowParens: 'always',
      bracketSpacing: true,
      endOfLine: 'lf',
    },
  ],
  'no-unused-vars': 'off',
  'no-extra-semi': 'off',
  '@typescript-eslint/adjacent-overload-signatures': 'warn',
  '@typescript-eslint/ban-ts-comment': 'off',
  '@typescript-eslint/consistent-type-definitions': ['warn', 'type'],
  '@typescript-eslint/no-dynamic-delete': 'warn',
  // Empty arrows are the usual way to write a no-op callback.
  '@typescript-eslint/no-empty-function': ['warn', { allow: ['arrowFunctions'] }],
  '@typescript-eslint/no-empty-object-type': 'warn',
  '@typescript-eslint/no-explicit-any': 'warn',
  '@typescript-eslint/no-extraneous-class': 'warn',
  '@typescript-eslint/no-invalid-void-type': 'warn',
  '@typescript-eslint/no-require-imports': 'warn',
  '@typescript-eslint/no-this-alias': 'warn',
  '@typescript-eslint/no-unsafe-function-type': 'warn',
  '@typescript-eslint/no-unused-expressions': [
    'warn',
    { allowShortCircuit: false, allowTernary: false, allowTaggedTemplates: false, enforceForJSX: false },
  ],
  '@typescript-eslint/no-unused-vars': [
    'warn',
    { vars: 'all', args: 'after-used', ignoreRestSiblings: false, argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
  ],
  '@typescript-eslint/prefer-for-of': 'warn',
  '@typescript-eslint/unified-signatures': 'warn',
  // Property names are left alone: OAuth and API payloads use snake_case.
  camelcase: ['warn', { properties: 'never', ignoreDestructuring: true, ignoreImports: true }],
  'default-case': 'warn',
  'max-lines': ['warn', { max: MAX_LINES, skipBlankLines: true, skipComments: true }],
  'no-case-declarations': 'warn',
  'no-cond-assign': 'warn',
  'no-constant-binary-expression': 'warn',
  'no-empty': 'warn',
  'no-magic-numbers': ['warn', { ignore: [0, 1, -1, 2], ignoreArrayIndexes: true, enforceConst: true, detectObjects: true }],
  'no-prototype-builtins': 'warn',
  'no-redeclare': 'off',
  'no-setter-return': 'warn',
  'no-undef': 'warn',
  'no-unsafe-finally': 'warn',
  'no-useless-escape': 'warn',
  'func-style': ['warn', 'expression'],
  // Blank lines set off anything that spans lines, and separate a run of declarations from the logic that follows it.
  'padding-line-between-statements': [
    'warn',
    { blankLine: 'always', prev: '*', next: SPACED },
    { blankLine: 'always', prev: SPACED, next: '*' },
    { blankLine: 'always', prev: ['const', 'let'], next: '*' },
    { blankLine: 'any', prev: ['singleline-const', 'singleline-let'], next: ['singleline-const', 'singleline-let'] },
    { blankLine: 'always', prev: 'import', next: '*' },
    { blankLine: 'any', prev: 'import', next: 'import' },
  ],
  'prefer-arrow-callback': ['error', { allowNamedFunctions: false, allowUnboundThis: true }],
  'sort-imports': ['warn', { ignoreCase: false, ignoreDeclarationSort: true, ignoreMemberSort: false }],
  'import-x/no-anonymous-default-export': 'off',
  'import-x/default': 'off',
  'import-x/no-dynamic-require': 'warn',
  'import-x/no-nodejs-modules': 'off',
  'import-x/no-unresolved': 'off',
  'import-x/order': [
    'warn',
    {
      groups: [
        ['builtin', 'external'],
        ['internal', 'sibling', 'parent', 'index'],
      ],
      'newlines-between': 'always',
    },
  ],
}

const config = [
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/coverage/**',
      '**/*.d.ts',
      '**/.wrangler/**',
      'docs/**',
      '.local/**',
      'node-compile-cache/**',
      'public/**',
      'dashboard/.output/**',
      'dashboard/.vinxi/**',
      'dashboard/.nitro/**',
    ],
  },
  {
    files: ['**/*.ts', '**/*.tsx', '**/*.js', '**/*.jsx', '**/*.mjs'],
    plugins: { '@typescript-eslint': tseslint.plugin, prettier: prettierPlugin, 'import-x': importX },
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      parser: tseslint.parser,
      parserOptions: { ecmaFeatures: { jsx: true } },
      globals: { ...globals.browser, ...globals.es2021, ...globals.node },
    },
    rules: { ...importConfigs.recommended.rules, ...importConfigs.typescript.rules, ...rules },
  },
  {
    // Wrangler declares the Worker's globals in type declarations, which the core no-undef rule does not read.
    files: ['src/**/*.ts'],
    languageOptions: {
      globals: {
        DurableObjectNamespace: 'readonly',
        DurableObjectState: 'readonly',
        DurableObjectStorage: 'readonly',
        DurableObjectTransaction: 'readonly',
        ExecutionContext: 'readonly',
        ExportedHandler: 'readonly',
        HTMLRewriter: 'readonly',
        KVNamespace: 'readonly',
        SqlStorage: 'readonly',
      },
    },
  },
  {
    // Tests, scripts and the model evaluations are full of literal fixture values, and long test files are fine.
    files: ['tests/**', 'dashboard/tests/**', 'scripts/**'],
    rules: { 'no-magic-numbers': 'off', 'max-lines': 'off' },
  },
  {
    // Bungie's numbers get their names in the first two. The reviewer demo account and the dashboard samples are fixture data.
    files: [
      'src/domain/components.ts',
      'src/domain/enums.ts',
      'src/infrastructure/bungie/reviewData.ts',
      'src/infrastructure/bungie/reviewClient.ts',
      'dashboard/src/sample/**',
    ],
    rules: { 'no-magic-numbers': 'off' },
  },
  prettier,
]

export default config
