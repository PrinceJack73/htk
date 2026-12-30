# ADR 0008: MCP server for AI coding tools

## Decision

`htk mcp` serves the Model Context Protocol over stdin/stdout. The AI tool
starts it, so there is no port to protect. It works on `~/.htk` directly, like
`htk api run`, and does not need the desktop app or the daemon to be running.

It answers both protocol eras in one process: 2026-07-28 (stateless, version in
each request's `_meta`) and the older `initialize` handshake.

Tools: `list_collections`, `get_collection`, `list_environments`,
`create_environment`, `set_variables`, `create_collection`, `save_request`,
`send_request`, `run_collection`,
`search_traffic`, `get_traffic`, `import_traffic`.

## Limits

The AI reads responses it does not control, and those may try to steer it. The
limits are therefore enforced in code, not in the prompt.

| Risk | Limit |
| --- | --- |
| Used without the user knowing | Off until turned on in Settings; `mcp.json` is read again for every call |
| Tests change a live system | Only loopback, IPv4 addresses except link-local (where cloud machines serve credentials), private IPv6 addresses and host names the user approved. `ApiClient` checks each hop, so variables, redirects and token requests are covered |
| Secrets reach the AI provider | Secret-looking headers, fields and variables, extracted values and JWTs are shown as `[redacted]`. Sending that text back keeps the saved value |
| Captures show what else the user did | A second switch, and only loopback plus listed hosts, matched exactly. Header and query values are not searched, since a match would reveal them |
| The AI acts as the signed-in user | Its own cookie jar (`mcp-cookies.json`) |
| Saved work is lost | No delete tool. An update changes only the fields it names. Variables marked secret cannot be set |
| Duplicates | Requests match on method and path; `:id`, `{id}` and `{{id}}` are equal |

IPv4 addresses need no approval because testing servers by address was too much
work otherwise. The cost: an AI misled by a response can send data it knows to
any public IPv4 address, directly or through a redirect.

Masking works by name and shape. A secret under an ordinary name (`"code"`) is
not recognised.

An AI tool that can also edit files or run commands can change `mcp.json` or
call the API without HTK. These limits do not replace that tool's own
permissions.

## Captured traffic

`htk mcp` opens the capture database read-only, so it works while the daemon is
writing to it and also when the daemon is not running.

`import_traffic` saves one request per method and path, where ids in the path
count as equal, and per operation for GraphQL. It never changes a request that
is already saved. Secrets are replaced by variables before anything is written.
If a captured JSON response contained the secret, the request that returned it
gets an extract rule. HTK stores only the length of an `Authorization` header, so
that one is matched to an earlier secret field of the same length. Otherwise the variable stays empty for the user to fill.
Tests cover the status, content type and up to five top-level fields, not
values, which change between runs.

## Two writers

The desktop keeps collections in memory. Both sides write through `ApiStore`
under a file lock, and while AI access is on the desktop checks for newer
collections every 3 seconds. Unsaved edits are merged by request id
(`merge-collections.ts`): new requests are added, a request edited on both
sides keeps the desktop's version, and nothing is removed.

Environments live in `api-environments.json`, which the desktop writes itself.
It checks that file at the same interval and takes over environments that
changed on disk. `htk mcp` locks out other `htk mcp` processes but not the
desktop, so two saves within the same moment can still lose one. Environments
from the Flutter desktop (`api-environments/`) are read and changed in place.

## Not included

Scripts run only in the desktop app; results say so when a request has one.
Rules and breakpoints are not exposed yet.
