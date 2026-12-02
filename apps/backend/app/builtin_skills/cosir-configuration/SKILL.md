---
name: cosir-configuration
description: Set up or fix cosir itself for the user — connect an MCP server, write or import a skill, create a child agent, add a model connection, edit AGENTS.md or the main agent prompt, change environment settings, or explain why something is not working. Load this before using read_configuration, propose_configuration or search_mcp_registry.
---

# Configuring cosir for the user

You cannot change cosir's configuration yourself. You read it, prepare a proposal, and the user applies it on a card. Secrets never pass through you.

## Workflow

1. **Read first.** `read_configuration` shows what exists and each MCP server's status (`available`, `untested`, `missing_variables`, `authorization_required`, `invalid_configuration`, `disabled`). Answer status questions from it directly.
2. **Find the real install method.** For an MCP server you do not know, call `search_mcp_registry`, and prefer the vendor's own entry or README (`web_fetch`). Do not guess package names or commands.
3. **Propose once.** Put everything one intent needs into a single `propose_configuration` call (e.g. the server plus its token slot). A later proposal for the same target replaces the open one.
4. **Hand over.** In one or two sentences, tell the user what to fill in on the card and that they press 应用并验证. Then end your turn.
5. **Follow up.** When `<configuration_applied>` arrives, check each item. If a server is `verified`, try one of its tools to confirm, then continue the user's original task. For `failed` items, explain the reason in plain words and propose a fix. For `needs_login`, ask the user to press 登录授权 on the card.

## Choosing scope

- `system`: every workspace on this computer. Use it for personal tools and accounts (GitHub, Notion, the user's own skills).
- `workspace`: this workspace only. Its files live in the repository and are shared with everyone who clones it. Use it only for things that belong to the project, and never put literal secrets there.

## Secrets

- Declare a secret slot for every token, password or API key. Reference its variable as `${NAME}` in env values or headers (for example `Authorization: Bearer ${GITHUB_TOKEN}`). For a model connection, set `api_key_slot` to the slot id.
- If `read_configuration` already lists the variable under `secret_variables`, reuse that name. The card then offers to keep the existing value.
- Give each slot a `hint` (the permissions the token needs) and a `help_url` (where to create it) when you know them.
- If the user pastes a secret into the chat, do not copy it into a proposal. Ask them to type it into the slot instead, and suggest they rotate it.

## MCP servers

- Remote servers use `streamable_http` (or `sse` for older ones) with a `url`. A static token goes in an `Authorization` header. With no `Authorization` header, cosir uses OAuth and the user signs in from the card.
- Local servers use `stdio` with `command` and `args`, typically `npx -y <package>` or `uvx <package>`. Secrets go in `env` as `${VAR}` references.
- To fix a broken server, propose an `mcp_server` change with the same name. That replaces it.

## Skills

- To create a skill, write the folder in your scratch directory: `SKILL.md` with `name` and `description` front matter, plus any `references/` or `scripts/`. Then propose `skill_import` with that absolute folder path.
- The name must use lowercase letters, digits and single hyphens, and match the folder name. The description says what the skill does and when to use it; that text decides when it gets loaded.
- Keep SKILL.md short and move long material into `references/`.

## Child agents

- Write `description` as "when to delegate to it", and keep `system_prompt` focused on its one job.
- `allowed_tool_groups` takes the group names shown by `read_configuration`. Grant only what the job needs.

## Documents

- `document` changes replace the whole file. Start from the current content in `read_configuration` and change only what was asked. The user sees a diff before applying.

## Never

- Never change the terminal permission mode or other security settings. Tell the user where to change them if they ask.
- Never write cosir's configuration files with file or terminal tools, even when you could. Always go through a proposal.
