# Rules

OpenChamber extension that gives a project's sessions standing rules: Required, Expected and Preferred. A panel manages rule sets; a host service composes them per project and writes the text where OpenChamber reads extension instructions, so every session in the project directory (and its worktrees) starts with the rules. A bundled OpenCode plugin adds the agent-scoped rules to the matching agent's system prompt.

## Install

1. Build the extension:

   ```bash
   bun install
   bun run build
   bun run check
   ```

2. In OpenChamber open **Settings → Extensions → Add extension from folder** and choose this directory.
3. Approve the "Rules" service. It runs `git` (to find worktree and repository roots), receives `session-created` events, and asks for the `sessions` capability (project and worktree lists). Approval is required; nothing works before it.
4. Open the **Rules** panel from the sidebar.

`bun run build` writes `panel/main.js` and `service/main.js`; those built files are what OpenChamber loads, so keep them with the package. After editing sources, run `bun run build` and reload the extension.

The manifest names the icon `list-check-2`: the app's icon sprite has no `list-check`, and an unknown name falls back to the generic extension icon.

## Interface language

The panel follows OpenChamber's locale: a `zh*` locale shows Chinese, anything else English. A `panel/i18n.ts` catalog holds both, so another language is one more entry and one more dictionary. Rule text, YAML files and the injected section headings stay in English: they are rule data, not interface copy. The type values are `required`, `expected` and `preferred`; older type values are not accepted.

## How the text is injected

The all-agent text is written with `host.setInstructions(directory, text)` for the project root and every worktree of the project. OpenChamber adds it to the instructions of any session whose directory is at or below that directory.

- Two channels: rules that resolve to no agent are one shared text per project directory; rules that resolve to agents go through the extension's OpenCode plugin, which appends each agent's text to that agent's system prompt. See [Agent-scoped rules](#agent-scoped-rules).
- The all-agent text holds the project's rules from private sets first, in their stored order, then the rules of every global set ordered by set id. Rules keep their position within a set.
- Type strength decides the budget order: **Required > Expected > Preferred**. The text lists all Required rules, then Expected, then Preferred. Rules inside a section keep their stored order (private sets first, then global sets by set id), so when two rules conflict the earlier one wins.
- The budget is 4096 characters per text: the all-agent text and every agent's text each drop their own rules. A set is not atomic: its rules can be split across several texts by their own scope, and each text is capped on its own. When a rule does not fit, it and every later rule in that text are dropped; the panel lists the dropped rules per text and how full each budget is.
- A rule is one text, flattened to a single paragraph before it reaches the agent.
- A private set belongs to one project. A project may own several; they are read in the order shown in the panel. Every global set is read by every project, ordered by set id, with no per-project list to maintain.
- Worktree directories get their own copy because the instruction lookup walks up the directory tree and a worktree outside the project root would not see the root's text. A worktree nested inside the project root gets no second copy: the root's text already covers it, so writing one there would repeat every rule in that worktree's sessions.
- Directories are backfilled when the panel loads, when the workspace changes inside OpenChamber, and when OpenChamber reports a `session-created` event. The first message of a session started before a worktree was known may arrive without its worktree copy; the next session sees it.

Changes in the panel are applied immediately. **Apply now** force-rewrites the text even when nothing changed, for example after a manual cleanup; unchanged directories are normally skipped by a hash comparison. If the host refuses a write, the panel shows which directory failed and keeps the old record, so the next change or **Apply now** retries it.

## Agent-scoped rules

A set may name one agent or several, and a single rule inside it may name its own. The rule's list wins for that rule: it replaces the set's scope instead of intersecting it, so a rule may name an agent its set does not. A rule with no `agent` inherits the set's, which is the normal case; the field exists for exceptions. Rules that resolve to agents never enter the instructions channel: the host cannot filter instructions by agent. They travel through an OpenCode plugin, which appends the text written for the request's agent to that request's system prompt.

The panel offers a picker instead of a text field: the built-ins, the agents from the user's and the project's OpenCode config, and names an existing set already uses. A name the list does not know can still be typed in and added, so an agent that is not declared anywhere stays scopeable. Leaving the picker empty keeps "every agent".

- The manifest's `contributes.opencodePlugin` names the `plugin/` directory; OpenCode loads `plugin/index.js` with the extension. Its `session.hook('context')` handler appends the text once per request and leaves the request untouched when there is nothing to add.
- The service writes the payload to `<package>/rules.json`, next to the bundled `service/main.js`. Global rules' agent texts sit under `*`; a project's private-set agent texts sit under each of that project's directories, keyed by agent name.
- The plugin takes the `*` entry plus every directory key covering the session, shallow to deep, picks the entry for the request's agent from each, and joins them. No file, bad JSON, a newer payload version or an unknown agent is a silent no-op, so a broken payload never breaks a chat.
- `rules.json` is generated, not edited: it is gitignored and written atomically through a temp file in the same directory, and skipped when its content is unchanged. `OPENCHAMBER_RULES_PLUGIN_FILE` points both the writer and the plugin at another file.
- The payload is refreshed by the same injection that writes the instructions, so a panel change or **Apply now** updates it too.
- If the plugin did not load, rules that resolve to an agent reach no session; rules that resolve to none still apply through the instructions channel. A missing agent rule therefore points at the plugin or its payload before it points at the YAML.

## Rules files

Rule content lives in plain YAML files so an agent (or you) can edit it directly:

- `~/.openchamber/rules/<set-id>.yaml` holds one global set. The file name is the set id.
- `<project>/.openchamber/rules/<set-id>.yaml` holds one private set. The file name is the set's slug within that project, so different projects can keep files with the same name and a project can keep several private sets side by side.

Which sets a project uses is not in a YAML file. Every project reads every global set, ordered by set id. A project reads its own private sets first, and their order is stored by the extension in its database; that order survives a missing or broken YAML file.

Use the `.yaml` extension. A `.yml` file is reported as an error instead of being silently renamed on the next panel write.

The service reads every file at the start of each request, writes them back after every panel change, and keeps a cache in `OPENCHAMBER_SERVICE_DATA_DIR` only for queries and injection records. While the service is running it watches the global rules directory and every known project's rules directory, so an agent edit applies within a fraction of a second without opening the panel; a 30-second sweep covers a directory created after startup, and the next panel request or session-created event also applies pending edits. If a file is invalid, the previous rules stay in effect and the panel shows the file and line that needs fixing. If every rule file disappears at once, the cached rules are kept with a warning instead of being erased; recreate or delete them in the panel.

Global set file `~/.openchamber/rules/engineering.yaml`:

```yaml
version: 1
name: Engineering baseline
description: Shared by every repository.
rules:
  - type: required
    text: Never log secrets. Read them from the environment instead.
  - type: required
    text: Run the checks. A failing check is fixed, never skipped.
  - type: expected
    text: Keep diffs small.
  - type: expected
    text: Hand-written output is a last resort; use the repository's generator.
  - type: preferred
    text: Read the deployment runbook before changing a release pipeline.
  - type: preferred
    text: Name things clearly.
    enabled: false
```

A global set can also spell out `id: engineering`; when present it must match the file name. New sets get a readable slug, for example `engineering`, `frontend`, or `frontend-2` when the first name is taken.

Project file `<project>/.openchamber/rules/this-repository.yaml`:

```yaml
version: 1
name: This repository
rules:
  - type: required
    text: Do not modify ../opencode; it is a separate repository. Change it there.
```

A set, or one rule inside it, can be scoped to one agent or several. On a set, `agent` sits next to `name`; on a rule, next to `type` and `text`, where it overrides the set for that rule:

```yaml
version: 1
name: Planning
agent: build
rules:
  - type: required
    text: Write the plan before touching code.
  - type: required
    text: Sketch the migration steps before editing the schema.
    agent: plan
```

The first rule inherits `build`; the second goes to `plan` alone, even though the set never names it. A rule may also name an agent inside a set that names none, which isolates that one rule while the rest stay in the shared text.

- `type` is one of `required`, `expected`, `preferred`.
- `text` is required (1-20,000 characters) and is flattened to one paragraph. It is the whole rule; there is no separate title.
- `enabled: false` keeps a rule in the file but drops it from the text.
- `agent` is optional on a set and on a rule. It takes one agent name or a list of them, each matching `^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$`. On a set it is the default for every rule in it; on a rule it replaces the set's scope for that rule, and the two lists do not intersect, so a rule may name an agent its set does not. Omitting it, or writing an empty list, inherits: on a set that means every agent, on a rule the set's own scope. A rule whose effective list is empty joins the shared text; a rule whose effective list names agents reaches only sessions running as one of them, through the plugin.
- Every global set is read by every project, ordered by set id. Private sets are always read first, in their own order.
- `version` is `1`. Unknown fields and wrong types are rejected rather than silently ignored.
- A global set is one file. Deleting the file deletes the set. The panel's set list is the global set files plus each project's own private YAML files.
- Private set files are optional. Creating a private set in the panel writes its file; deleting the set removes it. A project can have as many private sets as it needs.

The panel rewrites these files, so hand-written comments and formatting are not preserved. Structural edits are better made in the files; the panel is for quick changes. If both the panel and an agent edit at the same time, the last write wins. Deleting a set through the panel removes its own file explicitly, even if that file is broken. A panel edit to a set whose file is broken is answered with a file error instead of being silently dropped, and editing a healthy set does not fail because another set's file is broken.

A panel write to a project whose root is currently missing is answered with a file error; other projects keep working, and the cached rules stay until the directory returns.

Uninstalling the extension removes its service cache, including private-set order and injection records; the YAML files stay where they are, so the sets come back when the extension is installed again. A project whose root is missing keeps its cached sets while other projects keep working.

On the first start the service reads the YAML files into its cache. If a file is added later, the watcher or the next request picks it up.

The service stops after 10 idle minutes and starts again on the next request or session event.

## Development

```bash
bun run build     # panel and service bundles
bun run check     # validates the manifest, pages and built scripts
bun test          # database, YAML files, composition and workspace tests
bunx tsc --noEmit # panel and shared types
node <smoke>.mjs  # optional: exercises every HTTP route against a fake host
```

Tests create temporary directories and a real git repository for worktree resolution; they do not need OpenChamber or the extension to be installed.

## Routes

All routes are served on `127.0.0.1` and require the `Authorization: Bearer` token OpenChamber passes as `OPENCHAMBER_SERVICE_TOKEN`.

| Method | Route | Purpose |
| --- | --- | --- |
| GET | `/health` | Liveness; the host starts the service only after a 200. |
| GET | `/bootstrap?projectId=&directory=` | Projects, visible sets, the current project and its preview. |
| GET | `/agents?projectId=&directory=` | Agent names for the picker: built-ins, user config, project config, and names a set already uses. |
| POST | `/workspace` | Syncs OpenChamber's projects and worktrees, then backfills changed directories. |
| GET | `/sets?projectId=`, `/sets/:id`, `/sets/:id/rules` | Rule sets with rules; private sets of other projects stay hidden. |
| POST | `/sets` | Create a global set, or a private set with `projectId`. |
| PATCH/DELETE | `/sets/:id` | Rename, describe, or rescope a set (`agent`). |
| POST | `/sets/:id/rules` | Add a rule. |
| GET | `/rules/:id` | One rule. |
| PUT | `/sets/:id/order` | Reorder rules (`ruleIds`). |
| PATCH/DELETE | `/rules/:id` | Edit a rule, including its own `agent`; `enabled: false` keeps it but drops it from the text. |
| PUT | `/private-sets/order` | Reorder a project's private sets (`projectId`, `ruleSetIds`). |
| GET | `/preview?projectId=` | The exact text that would be written, including each agent's text. |
| POST | `/inject` | Write now, for one project or all. |
| POST | `/session-events` | `session-created` delivery from OpenChamber. |

## Limits and troubleshooting

- **Service unavailable**: approve it under Settings → Extensions. The panel reports `NOT_GRANTED`, `NO_SERVICE` or `DISABLED` separately from request errors.
- **`git` not found**: worktree detection falls back to OpenChamber's own worktree list and to session directories. Rules still work; worktrees created outside OpenChamber may need the panel opened once to be discovered.
- **Budget crowding**: the panel lists dropped rules per text. Shorten rules, disable some, or move detail into a separate document.
- **Nothing appears in a session**: confirm the session's directory is the project root, a subdirectory, or a known worktree, then press **Apply now**. The instructions are attached to the session's next request.
- **"Saved, but the instruction text could not be written"**: the change is stored; OpenChamber's instruction store refused the write. Approve the extension's `instructions` capability, then press **Apply now**.
