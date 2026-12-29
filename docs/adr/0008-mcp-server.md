# ADR 0008: MCP server for AI coding tools

## Decision

`htk mcp` serves the Model Context Protocol over stdin/stdout. The AI tool
starts it, so there is no port to protect. It works on `~/.htk` directly, like
`htk api run`, and does not need the desktop app or the daemon to be running.

It answers both protocol eras in one process: 2026-07-28 (stateless, version in
each request's `_meta`) and the older `initialize` handshake.

Tools: `list_collections`, `get_collection`, `list_environments`,
`create_collection`, `save_request`, `send_request`, `run_collection`.

## Limits

The AI reads responses it does not control, and those may try to steer it. The
limits are therefore enforced in code, not in the prompt.

| Risk | Limit |
| --- | --- |
| Used without the user knowing | Off until turned on in Settings; `mcp.json` is read again for every call |
| Tests change a live system | Only loopback and hosts the user approved. `ApiClient` checks each hop, so variables, redirects and token requests are covered |
| Secrets reach the AI provider | Secret-looking headers, fields and variables, extracted values and JWTs are shown as `[redacted]`. Sending that text back keeps the saved value |
| The AI acts as the signed-in user | Its own cookie jar (`mcp-cookies.json`) |
| Saved work is lost | No delete tool. An update changes only the fields it names |
| Duplicates | Requests match on method and path; `:id`, `{id}` and `{{id}}` are equal |

Masking works by name and shape. A secret under an ordinary name (`"code"`) is
not recognised.

An AI tool that can also edit files or run commands can change `mcp.json` or
call the API without HTK. These limits do not replace that tool's own
permissions.

## Two writers

The desktop keeps collections in memory. Both sides write through `ApiStore`
under a file lock, and while AI access is on the desktop checks for newer
collections every 3 seconds. Unsaved edits are merged by request id
(`merge-collections.ts`): new requests are added, a request edited on both
sides keeps the desktop's version, and nothing is removed.

## Not included

Scripts run only in the desktop app; results say so when a request has one.
Captured traffic, rules and breakpoints are not exposed yet.
