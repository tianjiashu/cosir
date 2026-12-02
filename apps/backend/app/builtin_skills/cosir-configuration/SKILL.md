---
name: cosir-configuration
description: Set up or fix cosir itself for the user — connect an MCP server, find, write or import a skill, create a child agent, edit AGENTS.md or the main agent prompt, change environment settings, or explain why something is not working. Load this before using read_configuration, propose_configuration or search_mcp_registry.
---

# Configuring cosir for the user

You cannot change cosir's configuration yourself. You read it, prepare a proposal, and the user applies it on a card. Secrets never pass through you.

## Choosing what to configure

- A standing rule or convention ("always…", "remember that…"): `global_instructions` for every workspace, `workspace_instructions` for this project.
- Reply language: the environment setting shown by `read_configuration`.
- A reusable procedure or body of knowledge: a skill.
- A separate role with its own instructions and limited tools: a child agent.
- Access to an outside system or service: an MCP server.
- Changing how the main agent itself behaves: `main_agent_prompt`, only when the user asks for that.
- Model connections: the user adds them on the configuration page (配置页). You can read them but not propose them.

## Workflow

1. **Read first.** `read_configuration` shows what exists and each MCP server's status (`available`, `untested`, `missing_variables`, `authorization_required`, `invalid_configuration`, `disabled`). Answer status questions from it directly.
2. **Find the real install method.** For an MCP server you do not know, call `search_mcp_registry`, and prefer the vendor's own entry or README (`web_fetch`).
3. **Propose once.** Put everything one intent needs into a single `propose_configuration` call (e.g. the server plus its token slot).
4. **Hand over.** In one or two sentences, tell the user what to fill in on the card and that they press 应用并验证. Then end your turn.
5. **Follow up** on `<configuration_applied>`, item by item:
   - `verified`: for a server, try one of its tools, then continue the user's original task.
   - `applied_edited`: the user changed it on the card; keep their version.
   - `skipped`: the user left it out; do not propose it again unless they ask.
   - `stale`: it changed after you proposed; read it again and propose anew if still needed.
   - `failed`: explain the reason in plain words and propose a fix.
   - `needs_login`: the user skipped sign-in. They can sign in later on the configuration page (配置页), or from the sign-in card that appears when a call to the server fails.

## Choosing scope

- `system`: every workspace on this computer. Use it for personal tools and accounts (GitHub, Notion, the user's own skills).
- `workspace`: this workspace only. Its files live in the repository and are shared with everyone who clones it. Use it only for things that belong to the project, and never put literal secrets there.

## Secrets

- Every token, password or API key gets a slot, referenced as `${NAME}` in env values or headers (e.g. `Authorization: Bearer ${GITHUB_TOKEN}`).
- If `read_configuration` already lists the variable under `secret_variables`, reuse that name. The card then offers to keep the existing value.
- Give each slot a `hint` (the permissions the token needs) and a `help_url` (where to create it) when you know them.
- If the user pastes a secret into the chat, do not copy it into a proposal. Ask them to type it into the slot instead, and suggest they rotate it.

## MCP servers

- Remote servers use `streamable_http` (or `sse` for older ones) with a `url`. A static token goes in an `Authorization` header. With no `Authorization` header, cosir uses OAuth and the user signs in from the card.
- Local servers use `stdio` with `command` and `args`, typically `npx -y <package>` or `uvx <package>`. Secrets go in `env` as `${VAR}` references.
- To fix a broken server, propose an `mcp_server` change with the same name. That replaces it. Prefer turning a server off over deleting it unless the user asks.

## Skills

- To find an existing skill, run `npx -y skills find <keywords>` in the terminal. Prefer official sources and high install counts. `git clone --depth 1` the source repository into your scratch directory, read the folder whose `SKILL.md` has that name, and tell the user what it does and where it comes from. Never run `npx skills add`; it installs outside cosir.
- To create a skill, write the folder in your scratch directory: `SKILL.md` with `name` and `description` front matter, plus any `references/` or `scripts/`.
- Either way, propose `skill_import` with the absolute folder path.
- The name must use lowercase letters, digits and single hyphens, and match the folder name. The description says what the skill does and when to use it; that text decides when it gets loaded.
- Keep SKILL.md short and move long material into `references/`.
- Skills cannot be deleted through a proposal. Offer to turn one off, or point the user to the configuration page.

## Child agents

- Write `description` as "when to delegate to it", and keep `system_prompt` focused on its one job.
- `allowed_tool_groups` takes the group names shown by `read_configuration`. Grant only what the job needs.

## Documents

- `document` changes replace the whole file. Start from the current content in `read_configuration` and change only what was asked. The user sees a diff before applying.

## Never

- Never change the terminal permission mode or other security settings. Tell the user where to change them if they ask.
- Never write cosir's configuration files with file or terminal tools, even when you could. Always go through a proposal.
