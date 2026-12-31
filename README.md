# Gianclaudio Carella

Personal site, selected work, and writing. Live URL: [https://gianclaudiocarella.com](https://gianclaudiocarella.com).

The site is a static Astro 7 project based on [Astro Keel](https://github.com/kpab/astro-keel) (MIT), pinned at revision `0c901a19ade116f6d0a8b6d3b48ec83b060334bb`. See `LICENSE` for the theme licence and for the copyright on original content.

## Run locally

Requires Node.js 22 or newer (see `.nvmrc`).

```bash
npm install
npm run dev
```

Then open http://localhost:4321.

```bash
npm run check          # type-check
npm run build          # production build, including the Pagefind search index
npm run preview        # serve the build
npm run format:check   # Prettier
```

## Add a post or a project

- Blog posts: Markdown or MDX in `src/content/blog/`.
- Projects: Markdown or MDX in `src/content/works/`.

Frontmatter fields and draft behaviour are documented in [docs/writing.md](docs/writing.md). Site name, description, navigation, and social links live in `src/consts.ts`. The about page is `src/pages/about/index.astro`.

Articles can be in English or Portuguese; the surrounding site is in English.

## Deploy

GitHub Actions builds every pull request and every push to `master` (`CI` workflow).

### Cloudflare

The site is published at https://gianclaudiocarella.com on Cloudflare Workers Static Assets. `wrangler.jsonc` configures the Worker `gianclaudiocarella-site`, which serves the `./dist` build, including the custom `404.html`.

Cloudflare Workers Builds (the Cloudflare Git integration) uses:

- Build command: `npm run build`
- Deploy command (pushes to `master`): `npx wrangler deploy`
- Preview command (other branches and pull requests): `npx wrangler preview`, which publishes a preview URL for each pull request

### Site chat assistant

An optional chat widget answers visitors' questions about Gianclaudio's work,
through a Worker proxy at `/api/chat` to the Allerac-one unit at
https://career.allerac.ai. It is off until configured. See [docs/chat.md](docs/chat.md).

### Old GitHub Pages address

The `Deploy to GitHub Pages` workflow runs only on a push or merge to `master`, or when started manually with `workflow_dispatch`. Pull requests do not deploy.

It publishes a small redirect site, generated separately into `redirect-site/`, which sends visitors from `https://gianclaudiocarella.github.io` to the same path on `https://gianclaudiocarella.com`. Unknown paths use a generated `404.html` that does the same with JavaScript. The repository Pages source must be **GitHub Actions**.

To generate and check the redirects locally:

```bash
npm run build
npm run redirects
npm run redirects:check
```

`site` in `astro.config.mjs` and the sitemap line in `public/robots.txt` point to `https://gianclaudiocarella.com`.
