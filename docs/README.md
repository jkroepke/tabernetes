# Documentation of Tabernetes

With the exception of this `README.md`, the Markdown files in this directory
are published to the
[Tabernetes wiki](https://github.com/jkroepke/tabernetes/wiki) by
`.github/workflows/wiki.yaml` on every push to `main`.

- `Home.md` is the landing page of the wiki.
- `_Sidebar.md` is the navigation on every page.
- `_Footer.md` links readers back to this directory, where changes to the
  docs are reviewed.

The workflow removes the first line of every published file, because the wiki
shows the page name itself. Keep the title on the first line of a page, so the
files read well in the repository. `_Footer.md` has no title: its first
line is a markdownlint comment that the workflow drops.

When you add or rename a page, update `Home.md` and `_Sidebar.md`. Link pages
without the `.md` suffix and with `%20` for spaces:

```markdown
[Joining Nodes](Joining%20Nodes)
```

Diagrams are [Mermaid](https://mermaid.js.org/) code blocks; GitHub renders
them in the wiki and in the repository.
