// Lint rules in three levels: loose, then strict, then functional (`fp`, the default).
import prettier from 'eslint-config-prettier'
import functional from 'eslint-plugin-functional'
import { flatConfigs as importConfigs, importX } from 'eslint-plugin-import-x'
import jsdocPlugin from 'eslint-plugin-jsdoc'
import prettierPlugin from 'eslint-plugin-prettier'
import globals from 'globals'
import tseslint from 'typescript-eslint'

const PRINT_WIDTH = 140
const TAB_WIDTH = 2
const MAX_LINES = 300

const formatting = {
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
}

const unusedExpressions = { allowShortCircuit: false, allowTernary: false, allowTaggedTemplates: false, enforceForJSX: false }
const unusedVars = { vars: 'all', args: 'after-used', ignoreRestSiblings: false, argsIgnorePattern: '^_', varsIgnorePattern: '^_' }
const maxLines = { max: MAX_LINES, skipBlankLines: true, skipComments: true }
const magicNumbers = { ignore: [0, 1, -1], ignoreArrayIndexes: true, enforceConst: true, detectObjects: true }

const loose = {
  'no-unused-vars': 'off',
  'no-extra-semi': 'off',
  '@typescript-eslint/adjacent-overload-signatures': 'warn',
  '@typescript-eslint/ban-ts-comment': 'off',
  '@typescript-eslint/consistent-type-definitions': ['warn', 'type'],
  '@typescript-eslint/no-dynamic-delete': 'warn',
  '@typescript-eslint/no-empty-function': 'warn',
  '@typescript-eslint/no-empty-object-type': 'warn',
  '@typescript-eslint/no-explicit-any': 'warn',
  '@typescript-eslint/no-extraneous-class': 'warn',
  '@typescript-eslint/no-invalid-void-type': 'warn',
  '@typescript-eslint/no-require-imports': 'warn',
  '@typescript-eslint/no-this-alias': 'warn',
  '@typescript-eslint/no-unsafe-function-type': 'warn',
  '@typescript-eslint/no-unused-expressions': ['warn', unusedExpressions],
  '@typescript-eslint/no-unused-vars': ['warn', unusedVars],
  '@typescript-eslint/prefer-for-of': 'warn',
  '@typescript-eslint/unified-signatures': 'warn',
  camelcase: 'warn',
  'default-case': 'warn',
  'max-lines': ['warn', maxLines],
  'no-case-declarations': 'warn',
  'no-cond-assign': 'warn',
  'no-constant-binary-expression': 'warn',
  'no-empty': 'warn',
  'no-magic-numbers': ['warn', magicNumbers],
  'no-prototype-builtins': 'warn',
  'no-redeclare': 'off',
  'no-setter-return': 'warn',
  'no-undef': 'warn',
  'no-unsafe-finally': 'warn',
  'no-useless-escape': 'warn',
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

const strict = {
  '@typescript-eslint/adjacent-overload-signatures': 'error',
  '@typescript-eslint/ban-ts-comment': 'error',
  '@typescript-eslint/consistent-type-definitions': ['error', 'type'],
  '@typescript-eslint/no-dynamic-delete': 'error',
  '@typescript-eslint/no-empty-function': 'error',
  '@typescript-eslint/no-empty-object-type': 'error',
  '@typescript-eslint/no-explicit-any': 'error',
  '@typescript-eslint/no-extraneous-class': 'error',
  '@typescript-eslint/no-invalid-void-type': 'error',
  '@typescript-eslint/no-require-imports': 'error',
  '@typescript-eslint/no-this-alias': 'error',
  '@typescript-eslint/no-unsafe-function-type': 'error',
  '@typescript-eslint/no-unused-expressions': ['error', unusedExpressions],
  '@typescript-eslint/no-unused-vars': ['error', unusedVars],
  '@typescript-eslint/prefer-for-of': 'error',
  '@typescript-eslint/unified-signatures': 'error',
  '@typescript-eslint/no-inferrable-types': 'error',
  '@typescript-eslint/prefer-as-const': 'error',
  'arrow-body-style': ['error', 'as-needed'],
  'arrow-parens': ['error', 'always'],
  'arrow-spacing': 'error',
  camelcase: 'error',
  'default-case': 'error',
  'max-lines': ['error', maxLines],
  'no-case-declarations': 'error',
  'no-cond-assign': 'error',
  'no-const-assign': 'error',
  'no-constant-binary-expression': 'error',
  'no-duplicate-imports': 'error',
  'no-else-return': 'error',
  'no-empty': 'error',
  'no-loop-func': 'error',
  'no-magic-numbers': ['error', magicNumbers],
  'no-prototype-builtins': 'error',
  'no-redeclare': 'off',
  'no-return-assign': 'error',
  'no-setter-return': 'error',
  'no-undef': 'error',
  'no-unsafe-finally': 'error',
  'no-useless-constructor': 'error',
  'no-useless-escape': 'error',
  'no-var': 'error',
  'prefer-arrow-callback': 'error',
  'prefer-const': 'error',
  'prefer-template': 'error',
  'template-curly-spacing': 'error',
  yoda: 'error',
  quotes: ['error', 'single'],
  'import-x/no-anonymous-default-export': 'error',
}

const documentation = {
  'jsdoc/require-jsdoc': [
    'error',
    {
      publicOnly: true,
      require: { FunctionDeclaration: true, MethodDefinition: true, ClassDeclaration: true },
      checkConstructors: true,
      checkGetters: true,
      checkSetters: true,
      enableFixer: true,
      exemptEmptyConstructors: false,
      exemptEmptyFunctions: false,
    },
  ],
  'jsdoc/check-param-names': 'error',
  'jsdoc/check-types': 'error',
  'jsdoc/require-returns': 'off',
  'jsdoc/require-param': 'off',
  'jsdoc/require-param-type': 'off',
  'jsdoc/require-returns-type': 'off',
}

const fp = {
  'functional/immutable-data': 'error',
  'import-x/no-mutable-exports': 'error',
  'functional/prefer-readonly-type': 'error',
}

const levels = { loose: [loose], strict: [loose, strict, documentation], fp: [loose, strict, documentation, fp] }
const level = levels[process.env.SCREEB_LINT_LEVEL ?? 'fp']

const config = [
  {
    ignores: [
      '**/node_modules/**',
      '**/build/**',
      '**/dist/**',
      '**/coverage/**',
      '**/*.d.ts',
      '**/.wrangler/**',
      '**/.vscode/**',
      '**/docs/**',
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
    plugins: {
      '@typescript-eslint': tseslint.plugin,
      prettier: prettierPlugin,
      jsdoc: jsdocPlugin,
      functional,
      'import-x': importX,
    },
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      parser: tseslint.parser,
      parserOptions: { ecmaFeatures: { jsx: true }, projectService: true, tsconfigRootDir: import.meta.dirname },
      globals: { ...globals.browser, ...globals.es2021, ...globals.node, WebSocketPair: 'readable' },
    },
    rules: Object.assign({}, formatting, importConfigs.recommended.rules, importConfigs.typescript.rules, ...level),
  },
  {
    // Scripts and tests are plain modules outside the TypeScript project, so rules that need type information cannot run on them.
    files: ['**/*.js', '**/*.mjs'],
    languageOptions: { parserOptions: { projectService: false } },
    rules: { 'functional/immutable-data': 'off', 'functional/prefer-readonly-type': 'off' },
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
        KVNamespace: 'readonly',
        SqlStorage: 'readonly',
      },
    },
  },
  {
    files: ['tests/**', 'dashboard/tests/**'],
    rules: { 'functional/immutable-data': 'off', 'no-magic-numbers': 'warn', '@typescript-eslint/no-explicit-any': 'warn' },
  },
  prettier,
]

export default config
