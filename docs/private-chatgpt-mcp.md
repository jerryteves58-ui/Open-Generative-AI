# Private ChatGPT MCP adapter (experimental)

The original Open Generative AI website remains unchanged. A separate stateless MCP JSON-RPC endpoint is added at `/api/mcp`.

## Preparation

1. Review and merge the MCP pull request only after testing.
2. In **Render → Environment**, set:
   - `MCP_ACCESS_TOKEN`: a cryptographically random secret of at least 32 bytes. This token authenticates the *MCP client*.
   - `MUAPI_KEY`: your Muapi generation API key. This stays **on the server** and must not be committed to GitHub.
3. Deploy the revised branch and test `POST https://<your-host>/api/mcp` with a client that can set an `Authorization: Bearer <MCP_ACCESS_TOKEN>` header.
4. Only after testing should you connect the endpoint to ChatGPT. **Do not paste `/studio`, a GitHub URL, or an untested `/api/mcp` URL into ChatGPT's MCP form.**

**Important:** This adapter uses a fixed bearer token, **not OAuth**. ChatGPT's custom MCP UI may require OAuth or another supported mechanism; if it does not support an arbitrary bearer header, add a genuine OAuth authorization layer before connecting. Do **not** mark the token as OAuth or attempt to pass it in the URL.

## Tools

- `list_models`: attempts `GET https://api.muapi.ai/api/v1/models`
- `submit_generation`: attempts `POST https://api.muapi.ai/api/v1/{model_endpoint}` using the exact endpoint and JSON body from Muapi documentation
- `check_generation`: attempts `GET https://api.muapi.ai/api/v1/predictions/{request_id}/result`

**These upstream endpoints have not yet been integration-tested on your account.** Validate the current Muapi API documentation/model schema before spending credits. Some providers may use different paths. A generation request may incur charges. Existing first-party Studio functionality is untouched.

## Local protocol smoke test

Set the environment variables and run the Next.js application, then:

```sh
curl -i http://localhost:3000/api/mcp
# Expect HTTP 401 without credentials, or HTTP 503 if not configured.

curl -X POST http://localhost:3000/api/mcp \
  -H "Authorization: Bearer $MCP_ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"test","version":"1"}}}'
```

Expect a JSON-RPC `result` with `serverInfo` and `capabilities`. Then test `tools/list`. This is a limited, stateless HTTP JSON-RPC implementation and requires interoperability testing with the actual ChatGPT MCP client; it does not provide full SSE or OAuth support.

## Security

Never post `MUAPI_KEY` or `MCP_ACCESS_TOKEN` in a chat message, screenshot, GitHub commit, or public issue. Anyone able to authenticate to this endpoint can invoke paid generation operations. Rotate tokens if exposed.
