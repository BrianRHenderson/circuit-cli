# Circuit documentation

Source for the Circuit documentation site, built with [VitePress](https://vitepress.dev).

```sh
cd documentation
pnpm install
pnpm dev       # local server with hot reload
pnpm build     # static site in .vitepress/dist
pnpm preview   # serve the built site
```

Set `DOCS_BASE` when deploying under a sub-path, for example `DOCS_BASE=/circuit-cli/ pnpm build` for GitHub Pages.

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
