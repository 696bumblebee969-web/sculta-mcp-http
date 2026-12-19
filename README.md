# sculta-mcp-http

Remote **Streamable HTTP** MCP server wrapping `sculta-3d@0.4.7`'s stdio `sculta-mcp` binary. Each `Mcp-Session-Id` runs its own sandboxed `sculta-mcp --root <tmp>` subprocess so scene state, scalar variables, and `tx` checkpoints persist across turns.

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/696bumblebee969-web/sculta-mcp-http)

## Endpoints

- `GET /health` (also `/` and `HEAD /health`) — Health, version, features, and active session/artifact counts
- `POST / GET / DELETE /mcp` — Stateful Streamable HTTP MCP endpoint
- `GET /files/<token>/<filename>` — Temporary HTTPS serving for generated `.png`, `.glb`, `.stl`, `.step`, `.3mf`, `.obj`, `.svg`, `.blend` artifacts (`?download=1` forces download)
- `GET /view/<token>/<filename>` — Interactive touch/mouse 3D viewer (`@google/model-viewer`) for exported `.glb`/`.gltf` files

## Visual Feedback & Output Links

Gemini's custom MCP connector currently strips `type: "image"` blocks before reaching the model. To work around that with zero extra API keys or dependencies:

1. Every file created by `eval` or `export` (plus any inline base64 image block) is copied to an ephemeral artifact store under a 128-bit random token and appended as clickable HTTPS links in the tool's text response.
2. `vision.mjs` decodes rendered 8-bit PNGs in pure Node.js (`zlib`) and appends framing telemetry (subject coverage, bbox, edge clipping flags, connected island count, dominant RGB hex colors, quadrant balance), a shaded ASCII render, and a Braille edge/hole contour map so the model can visually inspect geometry while iterating.

## Environment Variables

- `PORT` — Automatically injected by Render (defaults to `7860`)
- `PUBLIC_BASE_URL` — Optional override for generated artifact URLs (otherwise uses `RENDER_EXTERNAL_URL` or request headers)
- `MCP_AUTH_TOKEN` — Optional. When set, `/mcp` requires `Authorization: Bearer <token>` (`/files` and `/view` remain gated by unguessable 128-bit random tokens)

## Notes

- **Free-tier sleep:** Render Free Web Services spin down after 15 minutes of inactivity and clear ephemeral `/tmp` artifacts on restart.
- **Artifact limits:** While awake, artifacts live up to 24 hours (capped at 200 files / 100 MB total / 25 MB per file).
- **Node version:** Pinned to Node `22` via `.node-version` with `engines.node` set to `>=18 <25`.
