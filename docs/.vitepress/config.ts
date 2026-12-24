import { readFileSync } from 'node:fs';
import { defineConfig } from 'vitepress';

// The nav shows the package's own version, so a release never has to bump it here.
const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };

const repo = 'https://github.com/BrianRHenderson/circuit-cli';
const base = process.env.DOCS_BASE ?? '/';

export default defineConfig({
  title: 'Circuit',
  description: 'Test TypeScript AI agents with Vitest. Mock tools and models, assert on frozen traces, measure pass rates.',
  lang: 'en-US',
  cleanUrls: true,
  // Internal notes live beside the site's source but aren't published.
  srcExclude: ['README.md', 'decisions.md', 'plans/**'],
  lastUpdated: true,
  base,
  head: [
    ['link', { rel: 'icon', type: 'image/svg+xml', href: `${base}logo-small.svg` }],
    ['meta', { name: 'theme-color', content: '#0d9488' }],
    ['meta', { property: 'og:type', content: 'website' }],
    ['meta', { property: 'og:title', content: 'Circuit | Test AI agents with Vitest' }],
  ],
  markdown: {
    theme: { light: 'github-light', dark: 'github-dark' },
  },
  themeConfig: {
    logo: '/logo-small.svg',
    siteTitle: 'Circuit',
    nav: [
      { text: 'Guide', link: '/guide/quickstart', activeMatch: '/guide/' },
      { text: 'Reference', link: '/reference/cli', activeMatch: '/reference/' },
      {
        text: version,
        items: [
          { text: 'Changelog', link: `${repo}/blob/main/CHANGELOG.md` },
          { text: 'npm', link: 'https://www.npmjs.com/package/circuit-cli' },
        ],
      },
    ],
    sidebar: [
      {
        text: 'Getting started',
        items: [
          { text: 'Introduction', link: '/' },
          { text: 'Quickstart', link: '/guide/quickstart' },
          { text: 'Test your existing agent', link: '/guide/wrapping-agents' },
          { text: 'Core concepts', link: '/guide/concepts' },
        ],
      },
      {
        text: 'Writing tests',
        items: [
          { text: 'Running agents', link: '/guide/running-agents' },
          { text: 'Mocking tools', link: '/guide/mocking-tools' },
          { text: 'Scripting models', link: '/guide/scripting-models' },
          { text: 'Assertions', link: '/guide/assertions' },
          { text: 'Conversations', link: '/guide/conversations' },
        ],
      },
      {
        text: 'Reliability',
        items: [
          { text: 'Trials and pass rates', link: '/guide/trials' },
          { text: 'Fixtures and cleanup', link: '/guide/fixtures' },
          { text: 'Datasets', link: '/guide/datasets' },
          { text: 'Budgets and timeouts', link: '/guide/budgets' },
        ],
      },
      {
        text: 'Evidence',
        items: [
          { text: 'Execution records', link: '/guide/execution-records' },
          { text: 'Replay', link: '/guide/replay' },
          { text: 'Redaction', link: '/guide/redaction' },
          { text: 'Model-graded evaluation', link: '/guide/evaluation' },
          { text: 'AI judges', link: '/guide/judges' },
          { text: 'Appeals', link: '/guide/appeals' },
          { text: 'Judge tests', link: '/guide/judge-tests' },
        ],
      },
      {
        text: 'Integrations',
        items: [
          { text: 'Vercel AI SDK', link: '/guide/ai-sdk' },
          { text: 'Live mode', link: '/guide/live-mode' },
          { text: 'CI and baselines', link: '/guide/ci' },
        ],
      },
      {
        text: 'Advanced',
        items: [
          { text: 'Custom matchers', link: '/guide/custom-matchers' },
          { text: 'Adapter conformance', link: '/guide/adapter-conformance' },
        ],
      },
      {
        text: 'Reference',
        items: [
          { text: 'Quick reference', link: '/reference/quick-reference' },
          { text: 'CLI', link: '/reference/cli' },
          { text: 'Configuration', link: '/reference/config' },
          { text: 'Matchers', link: '/reference/matchers' },
          { text: 'API', link: '/reference/api' },
          { text: 'Execution schema', link: '/reference/execution-schema' },
          { text: 'Errors and exit codes', link: '/reference/errors' },
          { text: 'Compatibility and upgrades', link: '/guide/compatibility' },
        ],
      },
    ],
    outline: { level: [2, 3], label: 'On this page' },
    search: { provider: 'local' },
    socialLinks: [
      { icon: 'github', link: repo },
      { icon: 'npm', link: 'https://www.npmjs.com/package/circuit-cli' },
    ],
    editLink: {
      pattern: `${repo}/edit/main/docs/:path`,
      text: 'Edit this page on GitHub',
    },
    footer: {
      message: 'Released under the MIT License.',
      copyright: 'Copyright © Circuit contributors',
    },
  },
});
