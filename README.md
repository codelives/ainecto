# ainecto — AiNecto CLI and MCP connector

Published as `ainecto`, `@ainecto/mcp` and `@ainecto/cli` — the same code. Command: `ainecto`.

**Once per machine:** `npx -y ainecto@latest setup` — signs you in through the browser (once), checks the
connection, and connects Claude Code, Cursor, Codex, and Antigravity to the AiNecto server address
(`https://ainecto.com/mcp`). Each agent then signs in to AiNecto by itself the first time it connects.

Every AI session sees the same AiNecto tools. What a tool may change is decided by your AiNecto
permissions on the workspace, project, or document it touches — the server refuses the rest. There are
no session roles (Design / Development / Test / Validation were removed in 0.8.0).

## For AI agents

**Run `npx -y ainecto@latest setup` (use a long command timeout — at least 6 minutes: sign-in waits up
to 5 minutes for the user). Then run `npx -y ainecto@latest doctor` and do what it says.**

- `setup` registers the server address, so each agent signs in on its own the first time: Claude Code —
  run `/mcp` in a session and sign in to `ainecto`; Cursor — sign in when `ainecto` asks in its MCP
  settings; Codex — signs in while `setup` connects it (a browser tab opens and the sign-in link is
  printed to stderr; if it did not finish, run `codex mcp login ainecto`); Antigravity — open
  Customizations › Installed › MCP Servers and choose Authenticate for `ainecto`.
- To add AiNecto's working rules to a repository, run `npx -y ainecto@latest init` from its root. It
  does not ask for a role or a project.
- **A server added during a session is not available in that session.** Keep working through the CLI:
  `npx -y ainecto@latest tools list` and `npx -y ainecto@latest tools call <tool> '<json>'`. A new
  session loads the MCP tools.
- If a result names a tool that is not in your tool list, the session started before that tool was
  added — start a new session or call it through the CLI as above.
- Claude Code's auto mode may block running an external package with `npx`. If it does, ask the user
  to allow the command.
- ChatGPT, Claude and other apps: see https://ainecto.com/docs/get-started/connect-your-agent/

## Set up this machine

```bash
npx -y ainecto@latest setup              # sign in, check, connect Claude Code · Cursor · Codex · Antigravity
npx -y ainecto@latest setup --dry-run    # show what it would do — no sign-in, no changes
npx -y ainecto@latest setup --local      # connect through the local relay instead (see below)
npx -y ainecto@latest setup --undo       # remove the connections setup made (sign-in stays)
npx -y ainecto@latest status             # who is signed in, your AiNecto role, what is connected
npx -y ainecto@latest doctor             # what is missing, and the one command that fixes each item
```

`setup` connects each client separately and reports `connected`, `updated`, `kept` (someone else's
`ainecto` entry, left untouched), `not installed`, or `failed`; if any client fails it says «partial» and
exits 1:

- Claude Code — `claude mcp add --transport http -s user ainecto https://ainecto.com/mcp` (user scope).
  Sign in with `/mcp` in a session.
- Cursor — merges `"ainecto": { "url": "https://ainecto.com/mcp" }` into `~/.cursor/mcp.json`, keeping
  your other servers. Cursor asks you to sign in from its MCP settings.
- Codex — `codex mcp add ainecto --url https://ainecto.com/mcp`. Codex starts its sign-in right away
  (a browser tab opens; `setup` passes Codex's output, with the sign-in link, through to stderr). If that
  did not finish within 90 seconds, Codex shows as `failed` but stays connected — run
  `codex mcp login ainecto` (re-running `setup` says the same).
- Antigravity — merges `"ainecto": { "serverUrl": "https://ainecto.com/mcp" }` into
  `~/.gemini/config/mcp_config.json` (shared by the Antigravity app, IDE and `agy` CLI), keeping your other servers.
  Sign in from Customizations › Installed › MCP Servers › Authenticate. Antigravity asks before each AiNecto tool
  call unless you allow it.

With `--env dev` (or `--endpoint`) the address is that environment's. The server address has no version
to pin: a server update reaches every agent at once. Entries an older `setup` wrote
(`npx -y @ainecto/mcp@<version>`, with or without `--role`) are rewritten to the server address when you
re-run `setup`; `setup --undo` removes either kind.

`setup --local` registers the local relay instead — `npx -y @ainecto/mcp@<version>` (stdio, pinned to
the CLI version), which uses this machine's one `ainecto` sign-in for every agent. Use it only when an
agent cannot sign in to the server address by itself; running `setup` again without `--local` moves back
to the server address.

Your AiNecto role (your job, set in AiNecto's account settings) is shown by `setup` and `status`; AI uses
it to pitch explanations — it does not change permissions.

## Set up a repository (optional)

```bash
npx -y ainecto@latest init               # .ainecto/HARNESS.md, an AGENTS.md block (and CLAUDE.md if present), .ainecto/config.json
npx -y ainecto@latest init --mcp         # also .mcp.json (Claude Code), .cursor/mcp.json (Cursor) and .agents/mcp_config.json (Antigravity), with the server address
npx -y ainecto@latest init --mcp --local # the same files with the local relay instead
npx -y ainecto@latest init --dry-run     # the same plan, nothing written
npx -y ainecto@latest init --undo        # remove what init wrote
npx -y ainecto@latest init --agent tester  # name the agent working in this folder (see below)
```

- `--agent <name>` names the agent that works in this folder. It writes the name to
  `.ainecto/agent.local` (keep it out of git) and puts it in `.mcp.json`, `.cursor/mcp.json`,
  `.agents/mcp_config.json` and `.codex/config.toml` — the server address entries get the header `X-AiNecto-Agent-Name`, the local relay
  gets `--agent <name>`. Re-running `init` keeps the name. `ainecto tools call …` run in this folder sends
  the same name. The server checks the name; a name it refuses stops `init` before any file is written.
  `.codex/config.toml` is written only when it does not exist yet (or init wrote it); Codex reads it only in
  a trusted project.

- `init` fetches the rules from the server — `--dry-run` too, so the plan is the real one. If it cannot
  (not signed in, offline), it says which files would get this package's default text instead.
- If this machine is not signed in yet, `init` opens the browser once (`--dry-run` never does). The
  sign-in URL is printed first (with `--json`, as one JSON line on stderr: `{"event":"login_url","url":…}`).
- It stops when run from a sub-folder of a git repository, and tells you the root.
- `--mcp` writes the server address, like `setup`: `.mcp.json` gets
  `"ainecto": { "type": "http", "url": "https://ainecto.com/mcp" }` (Claude Code needs the `type`) and
  `.cursor/mcp.json` gets `"ainecto": { "url": "https://ainecto.com/mcp" }` and `.agents/mcp_config.json` gets
  `"ainecto": { "serverUrl": "https://ainecto.com/mcp" }` (merged — your other servers stay). Each agent signs in by
  itself the first time. `--local` writes the pinned local relay instead (see Connector Mode).
- **Repositories set up earlier** (`.mcp.json` with `npx -y @ainecto/mcp…`, with or without `--role`):
  re-run `npx -y ainecto@latest init`. It rewrites the existing `ainecto` entry to the server address
  (or, with `--local`, to the relay pinned to this version without `--role`), and drops the old
  `project` field from `.ainecto/config.json` (unless you changed it). An `ainecto` entry pointing
  somewhere else is left alone. Until then the old entry keeps working: `--role` is accepted and
  ignored. Old flags (`--role`, `--project`, `--project-name`, `--yes`) are ignored with a one-line note.

## Commands

Prefer `npx -y ainecto@latest <command>`. To install once instead, use `npm install -g ainecto` — but
install only **one** of `ainecto`, `@ainecto/mcp` and `@ainecto/cli` globally: they are the same code
and all ship the `ainecto` command, so a second global install conflicts. (`@ainecto/mcp` also carries
`mcp`, the bridge.)

```bash
ainecto auth login          # once per machine (and per --env) — `setup` does this for you
ainecto auth status
ainecto auth logout

ainecto tools list
ainecto tools call list_projects --json
ainecto tools call erd_apply_changes -f changes.json --json
cat payload.json | ainecto tools call erd_apply_changes --json

ainecto projects list
ainecto erd apply-changes -f erd-operations.json --yes
```

Tool names are the server's own names (`list_projects`, `erd_apply_changes`, …). Your AI client
shows them with its own prefix, for example `mcp__ainecto__list_projects` in Claude Code; the CLI
does not use that prefix. A tool name that starts with
the server's older `mcp__ainecto__` prefix is still accepted.

Every command takes `--env dev` for `https://dev.ainecto.com/mcp`. Endpoint resolution priority:

1. `--endpoint <url>`
2. `AINECTO_MCP_ENDPOINT`
3. `--env dev`
4. production default, `https://ainecto.com/mcp`

Endpoint URLs must use `https:`. Plain `http:` is accepted only for localhost loopback targets such
as `127.0.0.1`. When `AINECTO_TOKEN` is set, the CLI only sends it to the default prod/dev endpoints
unless `AINECTO_ALLOW_CUSTOM_ENDPOINT_TOKEN=1` is set for an explicitly trusted custom endpoint.

The commands are `ainecto` and `mcp` (which `npx -y @ainecto/mcp` runs). The `AINECTO_*` environment
variables above are the **only** names for those settings — do not guess another prefix.

## Generated Friendly Commands

Every checked-in generated catalog tool is reachable through its deterministic command path. Scalar
schema fields are exposed as flags, with both kebab-case and schema-case accepted:

```bash
ainecto documents list --project-uuid <projectUuid>
ainecto documents list --projectUuid <projectUuid>
```

Array or object payloads use the first-party CLI JSON payload reader:

```bash
ainecto documents create -f create-documents.json
cat erd-operations.json | ainecto erd apply-changes --json
```

Destructive generated commands prompt in human mode unless `--yes` is supplied. In `--json` mode
they fail with a structured error unless `--yes` is present.

Attachment file upload is available through a bespoke command that performs the upload-token, raw
PUT, and attachment registration flow:

```bash
ainecto attachments upload --document-uuid <documentUuid> ./diagram.png ./notes.pdf
```

The generated `request_upload_token` and `upload_attachments` paths remain raw MCP argument-contract
commands and do not read local files.

Inbox polling — for a scheduler (cron, launchd) that wakes an agent only when something is new. Exit
codes: `0` new items, `3` nothing new, `1` error, `2` usage error. `notifications poll` saves the batch
to the cursor file before printing it and prints the same batch again until `notifications ack` (run
it only after the agent handled the batch). `agent-todos poll --only-new` exits 0 only for to-dos it
has not seen before (kept in the seen file). Both take `--workspace <uuid>` and `--project <uuid>`,
each repeatable: any of the given workspaces AND any of the given projects. Each filter is its
own notification stream, so use one cursor file per filter.

```bash
ainecto notifications poll --direct-only --cursor-file ~/.ainecto/inbox.cursor --json > /tmp/inbox.json \
  && claude -p "Summarize these AiNecto notifications: $(cat /tmp/inbox.json)" \
  && ainecto notifications ack --cursor-file ~/.ainecto/inbox.cursor
ainecto agent-todos poll --only-new --seen-file ~/.ainecto/todos.seen --json > /tmp/todos.json \
  && claude -p "Review these AiNecto to-dos and only summarize them: $(cat /tmp/todos.json)"
```

The server tools behind them (`list_notifications`, `list_agent_todos`, `update_agent_todos`,
`list_history`) are generated commands too (`ainecto notifications list`, `ainecto agent-todos list`,
`ainecto agent-todos update -f …`, `ainecto history list`) once the server exposes them.

## Terminal Sessions

`ainecto term` keeps terminal sessions running after you close the terminal window — no tmux or cmux
needed. A background process, started on demand, owns each session and keeps its screen, so agents and
scripts can type into a session and read its screen, and you can attach from any terminal app. It runs on
this machine only; it does not use your AiNecto sign-in. To use these sessions from AiNecto on the web, see
the last point below.

```bash
ainecto term new api --cwd ~/code/api -- claude   # start a session (without a command: your login shell)
ainecto term new api --project <project-uuid> -- claude   # file it under that AiNecto project in Terminal on the web
ainecto term ls [--json]
ainecto term send api "run the tests"             # types the text, without Enter
ainecto term key api enter                        # one key — see below
ainecto term read api [--lines N] [--scrollback] [--json]
ainecto term wait api --match 'passed' [--timeout 600]   # until a screen line matches (seconds)
ainecto term attach api                           # detach with Ctrl-\ then d
ainecto term kill api
ainecto term kill-server                          # every session and the background process
ainecto term restore                              # after a reboot: start again what was running
```

- Keys for `key`: `enter`, `tab`, `shift-tab`, `escape`, `backspace`, `delete`, `space`, `up`, `down`,
  `left`, `right`, `home`, `end`, `pageup`, `pagedown`, `ctrl-a` … `ctrl-z` (`ctrl+c`, `esc` and `return`
  are accepted too). `wheel-up` and `wheel-down` scroll one step: a mouse wheel report when the app turned on
  mouse tracking, otherwise the up/down key in a full-screen app (nothing in a plain shell).
- `send --paste` sends the text as a bracketed paste when the app asked for one. To send text that starts
  with `-`, put it after `--`.
- In `attach`, press `Ctrl-\` twice to send one `Ctrl-\` to the app.
- `--project` takes the project UUID from the project's web address (`…/projects/<uuid>`). Terminal on the web
  lists the session under that project; without it, the session shows as outside any project. The tag stays
  for the life of the session.
- Inside a session, `AINECTO_TERM_SESSION` holds its name. A name does not change; renaming on the web
  changes only the name you see (`term ls` shows it as the label).
- Coordinator: `-- claude` or `-- agy` alone, in your own terminal or inside a session, starts a coordinator that
  can start worker sessions (see `ainecto term rules show --role main`). `-- claude --resume <conversation-uuid>`
  (the full lowercase UUID of a Claude conversation you already closed) reopens it as a coordinator; Claude then
  rebuilds its system prompt on every request, so text only an earlier run added may not stay. `--no-rules`, any
  other arguments, or starting it inside a worker add no coordinator rules. To turn a running session into a
  coordinator, `term kill` it and start it again with the same name, `--cwd` and `--project` from another session or
  terminal. A session cannot do this to itself: ending it also ends the command that would start it again. On the
  web, a new Claude Code or Antigravity session starts as a coordinator when this PC supports it and the coordinator
  rules option stays on.
- Mail between a coordinator and its workers (`ainecto term mail`): a worker's question, result, exit or stop wakes the
  coordinator, and the coordinator's answer or next instruction wakes the worker. When the input box is empty and
  nothing blocks it, one line saying how many messages wait is typed and submitted; progress alone wakes nobody. What
  you are typing is never replaced. A result closes that task without a review step (`mail review` is gone), and
  only a question marked `--needs-user` waits for you — tell the coordinator your answer and it passes on your exact words
  (the worker sees that they came through the coordinator), or answer it yourself with `ainecto term mail decide` in your
  own terminal. `ainecto term mail status --decisions` shows which way each question was closed. The coordinator's mail can
  change a worker's task, but never its permissions or what the task forbids.
  Sign-in, trust and permission prompts are left to you. Works with Claude Code, with Codex versions that have
  `--no-daemon` and with Antigravity versions that have `--no-server` (1.6.0 or later; it is woken only between turns
  and reads its mail with `ainecto term mail check`; a news card that covers its empty input box is closed with Esc first). Sessions started before this version keep running, but
  new workers cannot be started until you restart them (see "Restart all sessions" below).
- Connect two sessions so they ask and answer each other while they work: `ainecto term mail pair <session> <session>` in
  your own terminal, or on the web from the screen of a session. Then just say it in a normal message, such as "fix this
  and have TESTER check it". Each session is told once about the other. A question wakes the other session when nothing
  blocks its input box, storing the answer closes the question, and the answer wakes the session that asked. There is no
  limit on how often they ask; `ainecto term mail unpair <session> <session>` stops it, and `ainecto term mail pairs` lists
  the connections with unread mail and what needs you. Once you disconnect them, an answer still being written is refused,
  also after you connect the same two again, and a notice that waits in an input box is not submitted: clear that line so
  that the next notice can go in. Mail that is not read is announced once more after 2 minutes, between
  turns, and only shown to you after 10 minutes. Mail is data, never permission: each session does only what you allowed it,
  and asks you before it merges, deploys, pays or deletes. Both sessions must run in the same terminal service, belong to
  the same project (or to none) and be opened the same way (both from the web by one account, or both on this PC). Workers
  only mail their coordinator. A connection ends when either session ends. Mail is attached to `claude`, `codex` and `agy`
  sessions started with their permission, model and resume options only (for example `-- claude --continue`,
  `-- codex resume <id>` or `-- agy --dangerously-skip-permissions --conversation <id>`); a session started any other way
  cannot be connected. Antigravity has no mail tool, so it reads with `ainecto term mail check` and sends with
  `ainecto term mail send --peer`. It can be connected only when it is started with `--dangerously-skip-permissions`: in its
  other modes it asks you before each of these commands or runs them in a sandbox that cannot reach the mailbox. Not
  available on Windows yet.
- An Antigravity session that uses mail (also a coordinator or a worker) has a small `ainecto` first on its PATH. It runs
  `ainecto term mail` with the version of the running terminal service, even when your own `ainecto` is older or missing,
  and passes every other command to your own. It is skipped when `ainecto` is called by its full path or through `npx`,
  or when the shell puts another one first (an alias, a function, a startup file that rebuilds the PATH). The terminal
  service writes this file, `~/.ainecto/term/bin/ainecto`, each time it starts. If it cannot, your own `ainecto` reads the
  mail; without one, the session gets no mail notices and cannot be connected.
- To change a busy worker's direction at once, the coordinator adds `--interrupt` to `ainecto term mail send … --type report
  --attempt <id>` (or `interrupt` in the mail tool). It presses Esc once, waits for the turn to end and submits the mail
  notice. Nothing is pressed while a prompt is open, text is in the input box, or the state is unknown; the mail then
  arrives as usual. The receipt says `stopped`, `normal-mail` or `unknown`. Claude Code stops the command it was waiting
  for and keeps background ones; Codex keeps every command it has started running. The task stays open either way.
- When a worker stops without a result, its coordinator gets one mail from the terminal (`source: holder`, `stop`): the turn
  ended without a result or an open question (1.5 seconds later), the tool reported an error, its screen shows a usage limit,
  it waits on a permission, question or sign-in prompt, or the task was typed in but no turn started within 30 seconds.
  When that prompt closes, another mail follows if the coordinator has read the first; otherwise the first is taken back.
  Nothing is sent while the worker waits for an answer or for mail that is about to wake it, or while a command it started
  still runs. The mail never contains what is on the worker's screen, and prompts are still answered only by you. Sessions
  you start yourself are not watched. If sessions started before this version are still open, restart them
  (see "Restart all sessions" below) to get these mails.
- Finished workers close on their own: after a worker reports its result, the coordinator has handled it and finished
  its turn, and the worker is idle. Its result stays in `ainecto term mail status`. A worker stays open while it is still
  working, someone is watching it or has typed into it since the report, or mail is unread. To keep one open, start it
  with `--keep-open` or run `ainecto term keep-open <name>`. An Antigravity worker also stays open while any other
  process runs in its session. Follow-up work for a closed Claude Code or Antigravity worker reopens the same
  conversation; for Codex, or when the Antigravity conversation could not be identified, the coordinator starts a new
  worker.
- A separate folder for a worker: add `--worktree` to `ainecto term new … --parent … --task …`. It makes a new git worktree
  and a branch named after the session, starting from the current commit of the coordinator's folder (or of `--cwd`, or from
  `--base-branch <ref>`). Your own checkout is only read: uncommitted changes stay there and are not in the new folder.
  Gitignored files are not copied unless a `.worktreeinclude` file at the top of the checkout lists them, one path per line.
  If the folder or branch already exists, or something fails on the way, no worker starts and what was made is undone. If
  the folder already holds changes or files that ainecto did not put there (a git hook may have), is locked or is in use by
  then, it is kept and the message says where it is and how to remove it.
  So that the tool does not stop to ask whether you trust the new folder, the folder is marked as trusted in that tool's own
  settings before it starts: `.claude.json` for Claude Code (the folder and its repository, so later Claude Code sessions in
  that repository do not ask either), `config.toml` for Codex, `~/.gemini/antigravity-cli/settings.json` for Antigravity.
  The result names the file. Nothing else in it changes, and if it is missing, busy or has an unexpected shape it is left
  alone; the tool then asks on its screen, and the task is typed in only after you answer there and the coordinator sends it
  again. Folders you choose yourself with `--cwd` are never marked. Such a worker stays open after it reports, and the folder is never removed on its own.
  `ainecto term worktree rm <folder>` removes the folder and its branch, and refuses, saying what is left, while there are
  uncommitted changes, copied files that differ from the originals, commits that are in no other branch, tag or remote (the
  branches of other `--worktree` folders do not count), or an open session or running program. Other gitignored files go with
  the folder. The branch goes only if the folder is still on it, it was never renamed or copied, and its last commit is also
  somewhere else; otherwise it is kept, and you are told why and how to delete it. It also takes back the trust written for
  Codex and Antigravity; what was written for Claude Code stays.
- A worker's AI model: `ainecto term new … --parent … --task … --model <id> [--effort <level>] -- codex`. Without them the
  tool uses its own settings. For Codex and Antigravity a value this PC does not offer is refused before anything starts,
  with the list to choose from; Claude Code has no such list, so only the spelling and the level are checked.
- What a worker may do without asking: a worker starts with full access. The tool does not ask before it runs commands,
  changes files or uses the network, and Codex runs without its sandbox, so the tool's own prompts no longer stop anything.
  To use the tool's own settings instead, add `--permission mine`; the other modes have the same names as on the web
  (`ainecto --help` lists them). A worker that is opened again keeps the mode it started with. An Antigravity that does not
  know `--dangerously-skip-permissions`, or an older term service that is still running, starts the worker with the tool's
  own settings and the result says so. The first time, a tool may ask on its screen whether to run this way; nothing is
  pressed for you, and the task is typed in only after you answer there and the coordinator sends it again.
- AiNecto notifications in a session: `ainecto term notify on <name> --project <project UUID>` delivers new notifications
  of that project to the session's mailbox as they happen, and wakes a coordinator or worker when its input box is empty.
  Choose what it hears with the same filters as the web inbox: `--project` and `--workspace` (several UUIDs with commas) or
  `--all`, `--agent me|person|all|<agent UUID>`, `--kinds`, `--direct-only`, `--include-backlog`. All of them must match.
  Run the command again to change the filters; it continues where it was.
  The mail carries only the kind, ids, count and link; the agent reads the rest with the AiNecto tools, and nothing is
  marked read on the web. It is off until you turn it on, needs this PC to be connected (`ainecto`), and ends with the
  session. `ainecto term notify ls` shows who listens to what, `ainecto term notify off <name>` stops it and discards the
  ones not read yet (they stay in your web inbox). While this PC is connected as another account or agent, the session cannot
  read what came for the earlier one.
- Advanced settings for a new session on the web: for Codex and Antigravity you can choose the AI model, the reasoning
  level and the run permission. The choices come from the program installed on this PC. Before the session opens,
  the PC compares what the program shows on its own screen with what you chose; if it differs or can't be read, no
  session is left behind and the web lets you choose again or start with the default settings. Antigravity does not show
  full access on its screen, so there only the model and the reasoning level are compared. Your settings files
  are not changed. Claude Code starts with its own settings — change the model inside it with `/model`. If sessions
  started before this version are still open, restart them (see "Restart all sessions" below) to get these choices.
- `restore` starts again each session that was running (name, folder, command) with the environment of the
  shell you run it from. It does not bring back what the programs had in memory, and nothing restarts on its
  own after a reboot. A session that exits by itself is forgotten; `kill` and `kill-server` forget theirs.
- Restart all sessions: an update replaces the PC connection right away, but open sessions keep the version they started
  with. When that matters, the terminal list on the web shows **Restart all sessions**. After you confirm, this PC closes
  every session and reopens it on the new version with its name, folder, project and options: Claude Code, Codex and
  Antigravity continue the conversation they had open. If it can't be told for sure which conversation that was, the
  tool's own list of conversations opens instead (always so for a Codex that shares Codex's background server, such as one
  you started yourself in a shell, and on Windows for every tool except Claude Code installed as `claude.exe`). On Windows, a
  tool you started yourself inside a Command Prompt session comes back as a plain Command Prompt. Permissions go back to
  the ones the session was started with: a change you made inside Claude Code or Antigravity is not kept. Codex started with full access keeps such a change, because it restores the
  permissions saved in the conversation. If a tool was started with an option AiNecto doesn't know, or its account can't be
  read (on Windows, sessions opened from the PC with 0.27.0 or earlier), a plain shell opens in its folder and the web
  names it. What is lost is text you had not sent, unread mail, the links between sessions, an API key or token given only
  as an environment variable, and any other command: its folder reopens with a plain shell. If the restart is cut short,
  the sessions it had closed reopen the next time the terminal service starts (run `npx -y ainecto@latest` on the PC), and
  the web offers to continue or to reopen the rest.
  When no session is open, the switch happens by itself.
- From AiNecto on the web: `ainecto` (the PC connection) lists every term session of this PC in Terminal
  on the web — see a session as plain text (no colors yet), type into it, and start, rename or end
  sessions there. Allow it once with `ainecto remote on` (`ainecto remote off` blocks it). «Disconnect»
  on the web turns it off until you run `ainecto` again. If AiNecto restarts, it reconnects on its own.
  Without Claude Code, Codex or Antigravity (`agy`) on this PC, `ainecto` still connects the terminals (when
  allowed); your PC agent starts once you install one and run `ainecto` again. Its log is `~/.ainecto/term/remote.log`.
  As the PC agent, Antigravity is refused commands, file reads and writes, and opening web addresses, but it
  can still search the web (Google): that tool cannot be turned off from outside, so a search may carry words
  from the chat.
- Files are in `~/.ainecto/term/` (folder only you can read): the control socket, `sessions.json` (what
  `restore` starts), `ended.json` (sessions that ended, kept until AiNecto on the web confirms it got them,
  at most one per name; if `ended.json` can't be read, new ones wait in `ended.pending.json` until it can) and `daemon.log` (one line per request and one per answer; kept to 10 MB plus one older
  file, `daemon.log.1`). Typed text, screens and environment values are not logged.
- How long a command waits, three separate limits:
  - Each request to the running background process waits up to 10 seconds for its answer; then the
    command stops with an error and removes nothing.
  - Starting the background process waits up to 10 seconds per try for it to report ready, at most 3 tries.
  - `wait` itself waits until `--timeout` (without it, until the pattern appears or the session ends).
- Platforms: macOS; Linux with glibc on Node.js 20.8.0 or newer; Windows 11 on x64
  and arm64 (the rest of the CLI runs on Node 18). It uses the optional dependency `node-pty`, which ships
  prebuilt binaries — no compiler needed. If it could not be installed, `ainecto term` says so and the other
  commands keep working.

## Connector Mode

```bash
ainecto mcp [--env dev]
```

The package doubles as a stdio-to-HTTP proxy for the resolved `/mcp` endpoint. It proxies
`initialize`, `tools/list`, and `tools/call`, does not rewrite remote schemas, and does not interpret
local file references. It uses this machine's one sign-in (`ainecto setup`, `ainecto auth login`, or
the sign-in `ainecto init` performs) and never opens a browser on its own.

This is the entry `setup --local` and `init --mcp --local` write — you normally do not add it by hand
(without `--local` they write the server address instead, as above):

```json
{
  "mcpServers": {
    "ainecto": {
      "command": "npx",
      "args": ["-y", "@ainecto/mcp@0.28.0"]
    }
  }
}
```

An older entry with `--role <name>` (or `AINECTO_ROLE`) still starts: the value is ignored, a one-line
note goes to stderr, and the server only records that an old setting is still in use. If a session
does not see the AiNecto tools, another `ainecto` entry (for example Claude Code's local scope) may be
hiding it — `ainecto doctor` checks this.

### MCP Registry

`server.json` is the Registry entry `com.ainecto/mcp` (same as `package.json#mcpName`). It
lists the server address `https://ainecto.com/mcp` (remote, streamable HTTP — what `setup` registers) and
the npm package `@ainecto/mcp` (the bridge `setup --local` and `init --mcp --local` write). Registry
publication requires the npm version it references to carry that `mcpName`, so publish npm first.
Registration is done by a person:

1. Publish npm with the GitHub Actions workflow (below, «Releasing») so that `@ainecto/mcp@<version>` is on npm.
2. Domain login for `ainecto.com` (HTTP: `https://ainecto.com/.well-known/mcp-registry-auth` must
   serve the public key; the private key is in the macOS keychain):
   `mcp-publisher login http --domain ainecto.com --private-key "$(security find-generic-password -s codelive-mcp-registry -a ainecto.com -w)"`.
3. `mcp-publisher publish` from this folder.

Up to 0.8.1 the entry was `io.github.codelives/ainecto` (package only); it is marked deprecated after
the first `com.ainecto/mcp` publish. Details in `docs/mcp-registry-registration.md`.

## Development

```bash
npm install
npm run typecheck
npm test
npm run build
npm link            # puts `ainecto` on your PATH
```

### Catalog Sync

`sync:tools --check` is intended for publish-time live drift checks. It fails fast when
`AINECTO_CATALOG_SYNC_TOKEN` is missing, so automatic publish cannot silently fall back to fixtures.
For local development, `sync:tools` can also use credentials from `ainecto auth login --env <env>`.

```bash
AINECTO_CATALOG_SYNC_TOKEN=... npm run sync:tools -- --env prod --check
AINECTO_CATALOG_SYNC_TOKEN=... npm run sync:tools -- --env dev --check
```

The checked-in generated catalogs are deterministic output from `tools/list`, live-synced from
`https://ainecto.com/mcp` and `https://dev.ainecto.com/mcp`. Presentation metadata lives separately in
`src/core/catalog/enrichments.ts`. `ainecto tools catalog` prints the local generated catalog.

### Local Tarball Smoke

```bash
npm pack
npm exec --package ./ainecto-mcp-<version>.tgz -- ainecto --help
```

### Live Dev MCP Smoke

This requires an authenticated dev token from `ainecto auth login --env dev` or a local developer
`AINECTO_TOKEN`.

```bash
npm run smoke:mcp -- --env dev
```

The smoke initializes MCP, reads `tools/list`, calls `list_projects`, and prints only aggregate
metadata such as tool count and Task tool exposure.

### Local Attachment Upload Smoke

This exercises the full `attachments upload` flow against a local API dev server: OAuth MCP token
issue, REST fixture document creation, CLI upload, `list_attachments`, and server filesystem byte
verification.

```bash
npm run smoke:attachments -- --base-url http://localhost:8080 --endpoint http://localhost:8080/mcp --api-root <path-to-api-repo>
```

The smoke creates a temporary user/workspace/project/document and removes the fixture account, local
temp file, and stored upload file unless `--keep` is supplied.

### Releasing

Releases go out through GitHub Actions (`.github/workflows/publish.yml`): Actions → **publish** → Run
workflow → pick the branch (the commit to publish) and the npm tag (`next` for versions with a `-`,
`latest` otherwise), then an approver of the `npm-publish` environment approves the run. It uses npm
trusted publishing (OIDC — no npm token is stored) and attaches provenance. From a terminal:
`gh workflow run publish.yml --repo codelives/ainecto --ref <branch> -f tag=next`.

The workflow runs `scripts/publish.mjs`: typecheck, test and build once, then that build under three
names — `@ainecto/mcp` (primary), `ainecto`, and `@ainecto/cli` (only the `ainecto` command). An
already-published name is skipped, so a re-run is safe. Do not unpublish any name.

Fallback only (when Actions cannot run): `npm run release -- --otp=<code>` publishes the same way from
your machine (`--dry-run` shows what would go out; the npm account needs write access to `@ainecto`).

## Known Limitations

- The MCP connector implements newline-delimited stdio JSON-RPC to HTTP JSON-RPC. Streamable HTTP SSE
  responses and `MCP-Session-Id` session handling are not implemented.
- Web submit (remote terminal): if an app that reports its state redraws the screen right after the typed text
  arrives and moves the cursor to a different input box that still reads as a valid prompt (same state, same size),
  the automatic Enter is still sent to that box.
