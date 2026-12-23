// Konfigurasi ESLint datar (flat config, ESLint 9). Tanpa plugin tambahan:
// aturannya dipilih untuk menangkap kesalahan nyata, bukan selera gaya.
//
// Alasan no-undef jadi error: bug "mediaType is not defined" (23 Des 2026)
// lolos ke produksi dan mematikan semua kiriman media di DM. Aturan ini
// menangkapnya saat lint, bukan saat pesan gagal.

const commonGlobals = {
    require: 'readonly',
    module: 'writable',
    exports: 'writable',
    __dirname: 'readonly',
    __filename: 'readonly',
    process: 'readonly',
    console: 'readonly',
    Buffer: 'readonly',
    URL: 'readonly',
    URLSearchParams: 'readonly',
    TextDecoder: 'readonly',
    TextEncoder: 'readonly',
    setTimeout: 'readonly',
    clearTimeout: 'readonly',
    setInterval: 'readonly',
    clearInterval: 'readonly',
    setImmediate: 'readonly',
    queueMicrotask: 'readonly',
    global: 'readonly',
    fetch: 'readonly',
    AbortController: 'readonly',
    AbortSignal: 'readonly',
    structuredClone: 'readonly',
};

export default [
    {
        ignores: ['node_modules/**', 'auth-state/**', '*.bak', 'tests/fixtures/**'],
    },
    {
        files: ['**/*.js', '**/*.cjs', '**/*.mjs'],
        languageOptions: {
            ecmaVersion: 2023,
            sourceType: 'commonjs',
            globals: commonGlobals,
        },
        rules: {
            'no-undef': 'error',
            'no-dupe-keys': 'error',
            'no-dupe-args': 'error',
            'no-unreachable': 'error',
            'no-redeclare': 'error',
            'no-const-assign': 'error',
            'no-func-assign': 'error',
            'no-self-assign': 'error',
            'no-self-compare': 'error',
            'no-cond-assign': ['error', 'except-parens'],
            'valid-typeof': 'error',
            'no-unused-vars': ['warn', { args: 'none', varsIgnorePattern: '^_' }],
            'no-var': 'warn',
            'no-empty': ['warn', { allowEmptyCatch: true }],
        },
    },
];
