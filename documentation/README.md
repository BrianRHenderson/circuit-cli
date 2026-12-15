# Circuit documentation

Source for the Circuit documentation site, built with [VitePress](https://vitepress.dev).

```sh
cd documentation
pnpm install
pnpm dev       # local server with hot reload
pnpm build     # static site in .vitepress/dist
pnpm preview   # serve the built site
```

The `Docs` workflow builds the site on every pull request that touches it, and deploys it to GitHub Pages (https://brianrhenderson.github.io/circuit-cli/) on each push to `main`. Set `DOCS_BASE` when you build for a sub-path yourself, for example `DOCS_BASE=/circuit-cli/ pnpm build`.

## Layout

| Path | Contents |
| --- | --- |
| `index.md` | Introduction (home page) |
| `guide/` | Task-oriented guides |
| `reference/` | CLI, configuration, matchers, API, schema, errors |
| `.vitepress/config.ts` | Navigation, sidebar and site settings |
| `.vitepress/theme/` | Theme overrides |
| `public/` | Static assets |

When you add a page, add it to the sidebar in `.vitepress/config.ts`.
