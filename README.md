# Gurukulam

Project workspace. Currently holds the Google Stitch MCP integration; application
code lands here as the project takes shape.

## Stitch MCP

`.mcp.json` registers Google Stitch so Claude Code can generate and edit UI designs.

### Setup

```bash
cp .env.example .env.local
# add your key from https://stitch.withgoogle.com
```

Then restart Claude Code and approve the project MCP server when prompted. Verify with:

```bash
claude mcp list     # expect: stitch - Connected
```

### Why the proxy

Requests route through `scripts/stitch-mcp-proxy.mjs` instead of pointing Claude Code
straight at `https://stitch.googleapis.com/mcp`.

Stitch advertises a malformed tool schema: `upload_design_md` declares an `outputSchema`
that `$ref`s `#/$defs/ScreenInstance`, but the schema carries no `$defs` block. Claude Code
validates every tool schema and rejects the whole `tools/list` payload over that single bad
reference, so connecting directly yields **zero of the 15 tools** and fails with:

```
tools fetch failed — can't resolve reference #/$defs/ScreenInstance from id #
```

The proxy forwards JSON-RPC untouched except for `tools/list` results, where unresolvable
`$ref`s are swapped for a permissive schema. The repair is generic rather than pinned to
`ScreenInstance`, so a future upstream schema slip degrades one field instead of taking down
the whole server.

Delete the proxy and register the HTTP endpoint directly once Google fixes the schema:

```bash
claude mcp add stitch --transport http https://stitch.googleapis.com/mcp \
  --header "X-Goog-Api-Key: $STITCH_API_KEY"
```

Note the URL comes *before* `--header` — that flag is variadic and will otherwise swallow it,
failing with `error: missing required argument 'commandOrUrl'`.

### Available tools

Projects (`create_project`, `get_project`, `delete_project`, `list_projects`), screens
(`list_screens`, `get_screen`, `generate_screen_from_text`, `edit_screens`,
`generate_variants`), and design systems (`upload_design_md`, `create_design_system`,
`create_design_system_from_design_md`, `update_design_system`, `list_design_systems`,
`apply_design_system`).

## Requirements

Node 18+ (uses global `fetch`). No dependencies — the proxy is stdlib only.
