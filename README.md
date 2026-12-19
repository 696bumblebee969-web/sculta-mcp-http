# sculta-mcp-http

Remote **Streamable HTTP** MCP server wrapping `sculta-3d@0.4.7`'s stdio `sculta-mcp` binary. Each `Mcp-Session-Id` runs its own sandboxed `sculta-mcp --root <tmp>` subprocess so scene state, scalar variables, and `tx` checkpoints persist across turns.

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/696bumblebee969-web/sculta-mcp-http)

## Endpoints

- `GET /health` (also `/` and `HEAD /health`) — Health and active session count
- `POST / GET / DELETE /mcp` — Stateful Streamable HTTP MCP endpoint

## Environment Variables

- `PORT` — Automatically injected by Render (defaults to `7860`)
- `MCP_AUTH_TOKEN` — Optional. When set, `/mcp` requires `Authorization: Bearer <token>`

## Smoke Test

```bash
curl -i -s -X POST https://<your-service>.onrender.com/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "initialize",
    "params": {
      "protocolVersion": "2024-11-05",
      "capabilities": {},
      "clientInfo": { "name": "smoke-test", "version": "1.0.0" }
    }
  }'
```

## Notes

- **Free-tier sleep:** Render Free Web Services spin down after 15 minutes of inactivity and take around a minute to wake on the next request.
- **Ephemeral files:** Exported mesh files (`.glb`, `.stl`, `.step`, `.svg`, etc.) live in each session's temporary `/tmp/sculta-*` folder and are deleted when the session expires (30 minutes idle) or closes.
- **Node version:** Pinned to Node `22` via `.node-version` with `engines.node` set to `>=18 <25`.
