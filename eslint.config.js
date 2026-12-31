import config from 'eslint-config-metarhia';

export default [
  ...config,
  { languageOptions: { sourceType: 'module' } },
  {
    rules: {
      'max-len': [
        'error',
        { code: 100, ignoreComments: true, ignoreStrings: true, ignoreTemplateLiterals: true },
      ],
      'lines-between-class-members': ['error', 'always', { exceptAfterSingleLine: true }],
      'no-extra-parens': 'off',
      'consistent-return': ['error', { treatUndefinedAsUnspecified: false }],
    },
  },
];
