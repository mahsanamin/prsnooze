# PRSnooze operating guide

[Back to the quick start](../README.md). This guide covers operating an existing
installation. Run the commands below from the PRSnooze repository folder.

Keep access on a trusted private network. The web page accepts review requests
without a login, and provider commands run without permission prompts or a
sandbox. Reviews use the host's GitHub identity and provider quota or API budget.
Relevant code and prompts are sent to the selected AI provider.

## Keep it running

`npm start` lives in your terminal. Close the window, sleep the laptop, reboot the machine, and prsnooze is gone until someone remembers to start it again. One command fixes that for good:

```sh
bin/prsnooze-service install
```

That hands prsnooze to the machine's own supervisor (launchd on macOS, systemd on Linux). It starts by itself at login or boot, comes straight back if it crashes, and writes to `~/.prsnooze/logs/server.log`.

### On macOS, check the reviewer can still log in

Claude Code keeps its credentials in your **login keychain**, and a service run by
launchd cannot always read it. When that happens the reviewer has no credentials
at all, and every review dies on Claude's own message:

```
Failed to authenticate: OAuth session expired and could not be refreshed
```

It is confusing because `claude auth status` in *your* terminal says you are
logged in. The service is in a different session, and there it reports
`{"loggedIn": false, "authMethod": "none"}`. Nothing about prsnooze, your PR, or
your network is wrong.

**Startup tells you.** Look at the log right after installing:

```
Claude is logged in... ok    reviewer@example.com, team plan   <- good
Claude is logged in... fail  claude reports authMethod "none"   <- reviews will fail
```

If it fails, pick one:

- **Skip the supervisor.** `bin/prsnooze-service uninstall`, then
  `bin/prsnooze-service start`. That runs it with `nohup` from your own shell, so
  it keeps your session's keychain access and survives closing the terminal. The
  cost is real: it does not come back after a reboot.
- **Give Claude a long-lived token.** Run `claude setup-token`, then copy the
  value it prints into prsnooze's `.env` as
  `CLAUDE_CODE_OAUTH_TOKEN=<token>`. Keep that file private. Restart with
  `bin/prsnooze-service restart` (or run `install` if it is not installed yet).
  The service and its startup check then use the token instead of relying on
  your interactive login keychain, while automatic restart keeps working.

Codex has separate authentication. Check the service's Codex preflight output
as well; a working interactive login alone does not prove a service can use it.

After that, everything is one command:

| command | what it does |
|---|---|
| `bin/prsnooze-service start` | start it if it isn't already up |
| `bin/prsnooze-service stop` | stop it, however it was started |
| `bin/prsnooze-service restart` | bounce it, which is what to run after editing `.env` |
| `bin/prsnooze-service status` | up or down, on what URL, and what is supervising it |
| `bin/prsnooze-service logs -f` | follow the log |
| `bin/prsnooze-service install` | hand it to launchd/systemd (safe to re-run) |
| `bin/prsnooze-service uninstall` | undo that |

All of them also work as `npm run service:<command>`.

**Running one twice is not a mistake.** `start` on a server that is already up prints the URL and changes nothing: it never binds a second time and never kills the one already working. Plain `npm start` does the same, so the person who forgot it was running gets *"prsnooze is already running at http://…"* instead of a stack trace. Two servers reviewing the same PR is the failure this prevents.

A few host-specific things worth knowing:

- **macOS**: launchd user agents start at *login*, not at power-on. If the machine reboots unattended and nobody logs in, nothing is listening. Turn on automatic login (System Settings → Users & Groups) for a machine your team relies on.
- **Linux**: user services stop at logout unless lingering is on. `install` enables it for you; if it can't, it tells you the `sudo loginctl enable-linger` line to run. The macOS path is the one that's been run end to end so far, so if systemd misbehaves on your box, please open an issue.
- **Docker**: nothing to install. `docker-compose.yml` already says `restart: unless-stopped`, so `bin/docker-server start` survives reboots as long as Docker itself starts with the machine.
- **Git works without your terminal, by design.** prsnooze clones into its own `~/.prsnooze/repos/` over HTTPS, using the token `gh` is already authenticated with. A service gets its own empty ssh-agent and never the loaded one from your shell, so anything depending on an SSH key would work when you test it by hand and fail every night. There is no key in this path to be missing. `bin/prsnooze-service doctor` runs the checks the same way the service sees them, if you ever want to be sure.
- **Settings live in `.env`, not your shell profile.** A service doesn't read your shell. `install` records the `PATH` it saw (so `claude`, `gh` and `git` stay findable) along with `PORT` and `PRSNOOZE_HOME` if you set them, so re-run `install` after moving any of those tools.

## Everyone can see what's left of your plan

Claude reviews come out of one person's subscription, so the top bar shows how much of it is still there. Codex reports token use for each completed review, but does not expose the same plan-window report through its documented non-interactive interface, so the plan meter is hidden while Codex is selected.

The meter is visible to everyone who can reach the page. The numbers come from
the CLI's `/usage` report, not a separate AI review request.

The same panel includes a month-to-date total from review history, with an
estimate at API rates where available. That estimate is not your subscription
bill or a measurement of how much subscription quota remains.

If the host's `claude` runs on an API key instead of a subscription there are no plan windows to report, and the meter simply doesn't appear.

## The model doing the reviewing is on screen

Reviews do not read the host user's own CLI settings (see "Same review on every host" below), so a personal default model in `~/.claude/settings.json` or `~/.codex/config.toml` does not apply to them. Set `CLAUDE_MODEL` or `CODEX_MODEL` to choose one; unset, each CLI uses its built-in default. The page reads the Claude model from `/model`, asked with the same flags and model a review uses. An explicit Codex model can be shown before a run; otherwise prsnooze records the concrete model from Codex's own session record when the review finishes.

It's there because it's the shortest explanation of how a review reads: the same PR comes back very differently on Haiku than on Opus. Each finished review also keeps the model it actually ran on in its stats, so a review from last month still tells you what read that diff after the host has moved on to something else. Changing it is a host-side thing through `CLAUDE_MODEL` or `CODEX_MODEL`, not a control on this page.

## Same review on every host

A review should depend on the PR, the project and prsnooze's own config, not on whose machine runs it. So each provider is started without the host user's personal setup:

| Provider | Flags | Not loaded | Still loaded |
|---|---|---|---|
| Claude | `--setting-sources project,local --strict-mcp-config`, plus `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` | the user's `CLAUDE.md`, user settings (default model, hooks, output style, enabled plugins), user skills and agents, MCP servers, auto memory | the reviewed repo's own `CLAUDE.md` and `.claude/` (in a trusted clone), subscription login, organization-managed settings |
| Codex | `--ignore-user-config --ignore-rules` | `config.toml` (default model, profile, MCP servers, hooks), execpolicy rules | login from `CODEX_HOME`; also, because the Codex CLI has no flag for it, the user's `$CODEX_HOME/AGENTS.md` and user skills, unless `CODEX_REVIEW_HOME` is set (below) |

The reviewed repo's own `CLAUDE.md`, `AGENTS.md` and `.claude/` still load, with one limit: any of those files the PR itself changes is set back to the base branch's copy in the worktree before the review starts (or removed when the base has none). A PR cannot add a hook, a setting or an instruction that the review then runs under. The reviewer is told which files were set back and reads the PR's version from the commit. The same goes for `.codex/`, `.agents/`, `.cursor/`, `.gemini/`, `GEMINI.md`, `.mcp.json`, `CLAUDE.local.md` and `AGENTS.override.md`.

The page's Claude model check runs from a private folder prsnooze owns, `<PRSNOOZE_HOME>/claude-probe` (mode 0700, emptied before each check), not from the shared temp folder, where another local user could plant project settings for it to load. If that folder is a link, is owned by someone else, or cannot be made private and empty, the model shows as unavailable and Fable protection refuses new reviews.

### A separate Codex home for reviews

Codex has no flag that skips `$CODEX_HOME/AGENTS.md` or the skills in it, so by default a Codex review still follows the host person's own `~/.codex/AGENTS.md`. To stop that, give reviews their own Codex home:

```sh
mkdir -m 700 -p ~/.prsnooze/codex-home
CODEX_HOME=~/.prsnooze/codex-home codex login
```

then set `CODEX_REVIEW_HOME=~/.prsnooze/codex-home` in `.env` and restart. Every Codex review, resume, model lookup and the preflight login check then run with `CODEX_HOME` set to that folder. Preflight checks the login there and prints the login command if it is missing. prsnooze never copies anything from your own `~/.codex` into it, so keep it empty apart from the login.

The setup record shows whether a review used the separate home (not where it is). Its isolation gaps then list only what that folder really holds: an `AGENTS.md` or skills you put there. Your `~/.agents/skills` is still listed as a gap when it has skills, because Codex reads that folder whatever `CODEX_HOME` says. A review's Codex session is stored in the home it ran with, so after you turn the setting on, off, or point it somewhere else, older Codex reviews can no longer be resumed: run a fresh review instead.

A resume uses the same flags as the review it continues. Each review keeps a setup record (the **setup** line in its log): provider and CLI version, requested and used model, which skill ran and a hash of its text, whether the host's personal skill was on, and the isolation flags, including what the CLI could not isolate.

## What it does, step by step

```mermaid
sequenceDiagram
  participant U as Teammate
  participant P as prsnooze
  participant C as Claude or Codex
  participant G as GitHub

  U->>P: paste PR URL
  P->>G: read the PR (gh pr view)
  P->>P: clone/fetch, git worktree add at the PR head
  P->>P: read AGENTS.md, CLAUDE.md, CONTRIBUTING.md from the base
  P->>C: review this diff, using this project's rules
  C-->>U: live activity, streamed to the page
  C->>P: write the review to a file (no GitHub writes)
  P->>P: check it against the reviewed commit, decide approve or comment
  P->>G: post one review on the reviewed commit (host's gh login)
  P->>G: confirm what was actually posted
  P->>P: remove the worktree
```

The agent never posts. It writes the review it would have posted to a JSON file next to the worktree, and prsnooze's own code reads that file, checks it, and posts one review with the host's `gh` login, pinned to the exact commit that was reviewed. If the PR head moves during the run, the review still goes on the reviewed commit and the log says so. A missing or invalid file means nothing is posted and the job ends with an error; the agent's final message stays on the job. The same happens on a resume, whether it came from the button, auto-resume or a mention.

Before posting, prsnooze drops anything it cannot back up, and the job view lists each dropped item with the reason:

- a finding on a file that does not exist at the reviewed commit, or on a line past the end of that file;
- a finding that quotes a project rule the base copy of that file does not contain (whitespace and markdown emphasis are ignored when matching).

An inline comment on a line outside the PR's diff, which GitHub would reject, is moved into the review body instead of being dropped. When the agent says it reproduced a problem with a test or command, the finding gets one small line, such as "Reproduced with: `npm test -- auth`". prsnooze keeps that line only when the command really ran in this session and does more than read files; otherwise it removes the line and records why. Findings without proof look the same as before.

Because it reviews inside a real checkout of your repo, the selected provider can see the repo's own `CLAUDE.md` and `AGENTS.md` too. Those working-tree copies are the PR's version, so the prompt says the base copies prsnooze supplies win.

The worktree is checked out at **the PR's head commit**, so a file the reviewer opens is the code as proposed, and the `file:line` links in the review point at lines that actually exist there. prsnooze does that fetch and checkout itself before the selected provider starts, and tells the reviewer not to move the checkout. With Claude, a `permissions.ask` rule in the reviewed repo still refuses that action because a headless run has nobody to answer it.

For the same reason prsnooze marks its own clones under `~/.prsnooze/repos/` as trusted workspaces in `~/.claude.json` — the one-time dialog that normally grants that only appears in an interactive session, and until it's answered claude silently ignores the reviewed repo's `permissions.allow` list and its project-level skills. It's written once per repo, it never creates the file, and it steps aside if claude is mid-write. `PRSNOOZE_TRUST_CLONES=false` turns it off.

## When it approves on its own

Auto-approve (`AUTO_APPROVE=true`, the default) fires only when **all** of these hold:

1. Every CI check on the reviewed commit has finished, at least one passed, and none failed. prsnooze checks this itself before the review starts. If CI is red, still running, missing, or cannot be read, that run can comment but not approve.
2. The PR changes no sensitive path. prsnooze checks this itself before the review starts, on the first review and on every resume. The built-in list covers CI configuration (`.github/workflows/**`, `.gitlab-ci.yml`, `Jenkinsfile`, and similar), `CODEOWNERS`, database migrations (`**/migrations/**`, `*.sql`), `Dockerfile*`, infrastructure (`*.tf`, `*.tfvars`, Helm and Kubernetes folders), agent instructions and review rules (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `CONTRIBUTING.md`, `SKILL.md`, `.claude/`, `.agents/`, `.codex/`, `.cursor/`, Copilot instructions, PR templates) and package-manager config (`.npmrc`, `.yarnrc*`, `.pnpmfile.cjs`, `bunfig.toml`, `pnpm-workspace.yaml`). A renamed file counts under its old name too. If the changed-file list cannot be read in full, the run is treated the same as a match. The matched paths are saved on the review and given to the reviewer. The owner can add patterns in settings under **Review rules → Extra sensitive paths** (one per line, `**` for any folders, a pattern without `/` matches a file name at any depth). The built-in list cannot be removed. A person can still approve such a PR with the Approve button.
3. The reviewer can name a passing check, or a command it ran, that actually exercised the changed code. The PR description, the author's measurements and other people's approvals do not count. If the one check that would test the change was skipped, it comments and says what is still unverified.
4. The reviewer found no critical and no major issues.
5. Its **risk score** for the diff is ≤ 20.
6. Nothing in the diff looks like a real behaviour change in a scary place.

The reviewer's "approve" is only a request. prsnooze's code makes the final call after the run and posts a comment instead when any of these is true: approval is off for the run (CI, a sensitive path, or config), a critical or major finding survived its checks, a project rule is answered as broken, a base rule file has no verified answer, or none of the `verifiedBy` entries is a passing CI check or a command it saw the reviewer run. The job records which reason applied.

Who asked for the review does not matter here. A review queued from the browser, from a colleague's `snooze` CLI, or by a mention goes through the same checks.

How the score works — the reviewer looks for genuine behaviour changes, not just scary-looking filenames (a typo fix in an auth file is not an auth change):

| Signal | Score |
|---|---|
| Auth / payments / DB migration — real behaviour change | +50 each |
| CI/CD change, public API break | +30 each |
| Real refactor, or a new public endpoint | +20 each |
| Dependency bump — major / minor / patch | +25 / +10 / +2 |
| Unclear blast radius | +15 |
| *Comments, formatting or renames only* | −25 |
| *Tests or docs only* | −20 |
| *Matching test file also changed* | −15 |
| *New tests covering the changed paths* | −10 |

| Total | What it does |
|---|---|
| ≤ 20 | approves |
| 21 – 60 | comments |
| > 60 | comments, with a high-risk banner |

If auth, payments or a migration really changed, the reducers are capped at −20 — so a genuine top-3 change never auto-approves. When it can't tell, it comments. Set `AUTO_APPROVE=false` and it never approves anything.

## Reviews follow your project's rules

prsnooze looks for a review playbook in the project, then uses its bundled fallback:

1. Claude: `<repo>/.claude/skills/review-pr/SKILL.md`.
2. Codex: `<repo>/.agents/skills/review-pr/SKILL.md` or `.codex/skills/review-pr/SKILL.md`. Claude locations remain compatibility fallbacks.
3. `skills/default-review/SKILL.md`, bundled here so there is always a floor.

The host's own review skill (the same names under the home directory, for example `~/.claude/skills/review-pr/SKILL.md`) is not used unless the owner turns on **Also use this host's personal review skill** in instance settings. It is off by default, so the same PR gets the same rules whichever host reviews it. When it is on, it is ranked as described below.

The legacy review-skill alias works at both levels too. The page shows which one ran, tagged `[project]` / `[user]` / `[bundled]`. To make reviews match how your team actually reviews, drop a `review-pr/SKILL.md` into your repo — nothing else to configure.

A project skill is read from the PR's **base** branch, not from the PR. A pull request that rewrites the review playbook is reviewed by the old one.

### The project's own rule files

prsnooze also reads `AGENTS.md`, `CLAUDE.md` and `CONTRIBUTING.md` from the base branch and puts them in the prompt: the ones at the repo root, plus the same names in every parent folder of a changed file. Vendored, generated and dependency folders (`node_modules`, `vendor`, `dist`, `build`, `generated` and similar) are skipped. Together they get a 48 KB budget. Each file goes in whole or is left out whole, never cut in half, and a left-out file is named in the prompt and on the job.

The reviewer answers each rule that applies to the change as broken, followed or not relevant, quoting the rule and its file. The posted review shows only the broken ones, as normal findings. The job view shows every answer (the **checked** line in the log). A rule file with no verified answer turns approval off for that run.

### The project's rules outrank the host's

This applies only when the owner has turned the personal review skill on. Then both go into the prompt, ranked:

| | Governs |
|---|---|
| The project's `review-pr/SKILL.md` | Review content. Wins every disagreement. |
| The host's own `~/.claude/skills/review-pr/SKILL.md` | A layer on top. It can add checks and be stricter. It cannot drop a check, lower a severity, or approve what the project's rules would comment on. |
| prsnooze's floor | Runs whenever a personal skill is in play: correctness, security, regressions and tests get checked, a real finding keeps its severity, and the repo's own `AGENTS.md` / `CLAUDE.md` / `CONTRIBUTING.md` (read from the base and included in the prompt) outrank a personal preference. A project skill is exempt, because a repo is allowed to set its own bar. |

Approval is the one place a personal skill is allowed an opinion, in one direction. A skill that says *comment* where the score says approve is followed. A skill that says *approve* where the score says comment is ignored. Strictest answer wins.

### Tell a review what to look at

The instance owner can steer one review. Unlock settings in the tab first (the profile picture beside the logo, then save once with the settings password). A **Review focus** box then appears under the PR field. Write what you want the review to dig into, for example "check the retry logic against the old client", and start the review as usual. The same focus goes to every PR URL in that submission, and the box clears once they are queued.

How it is used:

- It goes into the prompt as its own section, below the project's rules, the host's playbook, the approval policy and the floor. The review spends extra effort on what you named and says whether that concern holds up.
- It does not narrow the review. Every other check still runs, and findings outside the focus keep their severity. It cannot ask for an approval.
- The server only accepts a focus with a live settings session. Anyone else who sends one gets `401 OWNER_SESSION_REQUIRED` and no job is queued. A review without a focus stays open to anyone, as before. The `snooze` CLI and `/api/remote/*` do not take a focus.
- The focus is saved on the job and shown as a log line in the review, so anyone who can open the page can read it. Do not put secrets in it. It is capped at 2000 characters.
- Typing a focus on a PR that already has a finished review starts a fresh review instead of resuming the old session.

### Review PRs where you're mentioned

The owner can have PRSnooze watch GitHub for PR comments that @mention the host's `gh` account, and queue a review for each one. Turn it on in settings under **GitHub mentions**, pick how often to check (5 minutes by default, up to 1 hour), and save. **Check now** runs one check straight away.

What counts as a trigger:

- Only a comment on an open PR: a conversation comment, an inline review comment, or a review body. A mention in the PR description, a review request, or an assignment does nothing.
- The comment must be new since the watch was turned on. Turning it on never reaches back into old mentions, and after the host has been off it looks back at most one day.
- GitHub must list the comment's author as the repo's owner, a member of the owning org, or a collaborator. On a public repo, a mention from anyone else is ignored, because the review posts as the host's account and uses the host's plan. Bots and the host's own comments never count, and neither do mentions inside quoted replies or code blocks.

What happens next:

- The review is queued through the same path as a pasted URL, so intake lock, provider switches, the Fable guard and the usage floor all apply. If one of them refuses it, the mention is tried again on later checks for up to a day.
- If this host already reviewed the PR, the mention resumes that earlier review's session instead of starting a fresh one, even when nothing changed since. A resume always posts one follow-up review, so "check again" gets an answer. A fresh review on an unchanged commit would be skipped as already reviewed, and one that finds nothing new posts nothing. Merged and closed PRs are still refused.
- If there is no earlier review with a saved session, the mention starts a fresh review.
- If that PR is already queued or running, the mention is marked as handled and nothing new is queued.
- After a restart, the first check runs about a minute after the server starts, then on the chosen interval.
- The review shows who asked, with a link to the comment. The settings panel shows when the last check ran, how many reviews it queued, when the next one is due, and any error, such as `gh` not being signed in.

Handled comments are remembered in `mention-watch.json` under the data home, so a restart does not review the same mention twice.

### Re-check a review when the author pushes

The owner can have PRSnooze follow up on its own reviews. Turn on **Re-check my reviews when the author pushes** in settings under **Follow-up reviews**, pick how often to check (5 minutes by default, up to 1 hour), and save. **Check now** runs one check straight away.

On each check it looks at this host's reviews from the last 14 days, the newest review per PR, where the review left something to fix (it commented or requested changes). For each one it asks GitHub whether the PR has new commits since that review. If it does, it resumes the review's original session, the same as clicking **Review PR** on it, so the agent checks whether its comments were addressed.

- New commits are the only trigger. A reply on the PR without a push is left for you to resume by hand.
- The normal resume rules decide. Approved, merged and closed PRs are skipped, a review with no saved session is skipped, and intake lock, provider switches and the usage floor still apply. A refused resume is tried again on the next check.
- Each pushed commit is followed up once. If the author pushes again later, it follows up again.
- A push that leaves the PR's diff unchanged is not followed up: merging the base branch in ("Update branch"), an empty commit, or a rebase that changes nothing. prsnooze compares a fingerprint of the diff (from the merge base to the head) with the one saved at the last review, and saves the skip and its reason on the review. A review saved before fingerprints existed, or one whose fingerprint cannot be worked out, is followed up as usual. A mention or a manual resume always runs.
- The resumed review shows that auto-resume asked for it. The settings panel shows when the last check ran, how many reviews it resumed, when the next one is due, and any error.

### Send a message into a finished review

The owner can resume a finished review with a message of their own, for example "if everything is fixed now, go ahead and approve". Click **Send message** on the review, write the message, and send. If the tab is not unlocked for settings, the dialog also asks for the settings password, which is sent with that one request and not kept.

- The review resumes in its original session, the same as **Force resume**, with your message added. Merged and closed PRs, and reviews with no saved session, are still refused, and intake lock, provider switches and the usage floor still apply.
- A message can ask for an approval, but the approval policy still decides. If the policy says comment, the review comments and says what still blocks an approval. The message cannot make it skip a check or lower a severity.
- Only the settings password or an unlocked settings session is accepted. The `snooze` CLI and `/api/remote/*` have no way to send a message, and a resume from them never carries one.
- The message is used for that one resume only, and it shows as a log line in the review, so anyone who can open the page can read it.

Provider integrations use a small adapter contract, so adding another reviewer does not change the queue, job lifecycle, persistence, or browser. See [Provider adapters](provider-adapters.md).

## Reach your team's other instances from the terminal

Use `bin/snooze` from the repository, or run `npm link` once to enable `snooze`
from any directory. If five people on your team run prsnooze, `snooze` lets you use all five without
opening a browser. Ask who has a review slot free, hand a PR to whoever does, and
resume that review later from the same terminal.

```sh
snooze add http://sara-mac:8284           # once per colleague, no secret needed
snooze ls                                 # who you have added (also: servers, reviewers, peers)
snooze status                             # who can take work right now
snooze review https://github.com/o/r/pull/7
snooze resume 01a06b8a/job-9f8e           # after the author replies
```

`snooze status` prints the thing you actually want to know:

```
sara  01a06b8a  slot free (0/2 running)
  http://sara-mac:8284
  host sara (posts as @sara-gh)
  providers claude, codex (default claude)

1 of 1 instance has a slot free.
```

**No setup on the host, and no token to pass around.** That surprises people, so
here is the reasoning: the page already accepts an unauthenticated
`POST /api/review` from anyone who can reach the host, and the CLI asks for the
same thing from the same people. Requiring a secret on one path and not the
other bought no protection and cost every colleague a round trip to ask for it.

A host who wants the CLI surface locked sets `PRSNOOZE_REMOTE_TOKEN` in `.env`
and restarts, and their colleagues then also run `snooze token <value>`. Worth
knowing: that covers one of two doors. The page still queues reviews with no
credential, so protect the whole service with an authenticated reverse proxy or
an equivalent network boundary as well, or the secret is decoration.

Behind a reverse proxy, pass the page's host name on (nginx: `proxy_set_header Host $host;`, or set `X-Forwarded-Host`). The live job list is a WebSocket that only accepts a browser connection from the page's own address, so a proxy that replaces the host with `127.0.0.1` leaves the page without live updates. If the proxy cannot pass the host on, set `PRSNOOZE_ALLOWED_ORIGINS` to the address people open (for example `https://snooze.example.com`). The server log names the refused address the first time it happens.

**Know what you are spending.** A review runs on the machine you send it to. It
spends *that* host's Claude or Codex plan and posts the review under *their*
GitHub identity. That is the point, since a team's idle plans get used instead of
one person's, but it is never hidden: `snooze add` and `snooze review` both print
whose account will sign the review. By default, anyone who can reach the service
can queue work. If the host configures a CLI token, anyone holding it can use the
CLI surface, so treat it like a password and share it deliberately.

The CLI records a self-asserted requester label (by default
`<local-user>@<hostname>`) and the source address on every remotely dispatched
review or resume. Set `SNOOZE_REQUESTER` if the default is not meaningful. Because the team
uses one shared token, this is an audit hint, not cryptographic proof of who
made the request. Use HTTPS for peer URLs unless the connection already travels
inside an encrypted private network such as Tailscale; `snooze add` warns when
you configure plain HTTP to a non-local address.

A ref like `01a06b8a/job-9f8e` names the instance that holds the review session,
not your local nickname for it, so it means the same review in everyone's CLI and
`snooze resume` always goes back to the machine that ran the original. Resuming
goes through the same gate as the button on the page: if nothing changed since the
last look it says so and refuses, and tells you that `--force` would override it.

## Someone replied to the review — now what

Open the finished review and press **Resume review**. It continues the same provider session, so it already knows what it said the first time. A Claude review always resumes in Claude and a Codex review always resumes in Codex.

A resume can approve. Once nothing is left open, it re-scores the current head against the same table above and posts the verb that comes out, so a small PR whose findings the author fixed gets approved instead of sitting there forever. Fixing the findings doesn't buy down the score, though: a change that touches auth, a migration or CI/CD is still high-risk after the fixes land, so it comments again and the merge call stays with you.

Before it runs, it checks whether that's worth doing and tells you: *"2 new commits and 3 replies to your comments since your review."* If there's nothing new, or the PR is already approved, it says so — **Force resume** runs it anyway. On a merged or closed PR, force is disabled: there's no PR left to review.

## Setup, properly

| | Local | Docker |
|---|---|---|
| Node.js ≥ 20 | you need it | bundled |
| Claude Code or Codex CLI, logged in | you need at least one | both bundled, use `claude-login` and/or `codex-login` |
| `gh` CLI, authenticated | you need it | bundled — `bin/docker-server gh-login` |
| git | you need it | bundled |
| An SSH key | not needed — it clones over HTTPS with the gh token | same |
| Staying up after a reboot | `bin/prsnooze-service install` | already on (`restart: unless-stopped`) |

For local development, Node `22.23.2` is pinned in both `.nvmrc` and
`.tool-versions`. Run `nvm install` (and then `nvm use`), or use `asdf install`
or `mise install` after configuring that manager's Node.js plugin/backend. Node
20 remains supported by the package and CI compatibility matrix. The exact pin
tracks the Docker image rather than the versions already installed on any one
developer machine.

`bin/prsnooze-service install` records an absolute `node` path so the
supervisor can find it after login or reboot. When that `node` comes from a
mise or asdf install, it records the manager's `shims/node` instead, which
resolves the repo's pin each time the service starts: a pin bump or a pruned
old version does not strand the service, as long as the pinned version is
installed. Any other `node` (nvm, a system package) is recorded exactly as
found, so changing its version means running the install command again from a
shell using the desired Node version.

Docker is the easier route for a machine several people will use, since it brings its own `node`, `git`, `gh`, Claude Code, and Codex CLI:

```sh
bin/docker-server start          # build + run in the background
bin/docker-server claude-login   # once: sign in to Claude
bin/docker-server codex-login    # once: sign in to Codex
bin/docker-server gh-login       # once: gh auth (paste a fine-grained PAT)
```

Then open **http://localhost:8284**. Other commands: `stop`, `restart`, `rebuild`, `logs`, `status`, `ssh`, `url` — all but `url` also work as `npm run docker:<command>`. Logins and cached repos live in docker volumes, so `rebuild` doesn't sign you out.

The image installs exact provider versions from `docker/providers/package-lock.json`.
Dependabot proposes CLI upgrades as reviewable changes, so rebuilding the same
commit cannot silently change an adapter's JSON schema. `bin/docker-server
status` prints the versions actually running in the container.

Runtime data (clones, worktrees, past reviews) lives in `~/.prsnooze/`, outside the project. When it runs as a service, its log is there too, at `~/.prsnooze/logs/server.log`.

### Docker settings beyond the provider selection

Compose reads `.env` for substitution, but only variables listed under
`environment` in `docker-compose.yml` reach the container. For settings and
approval passwords, create a local `docker-compose.override.yml` beside that file:

```yaml
services:
  prsnooze:
    environment:
      PRSNOOZE_SETTINGS_PASSWORD: "${PRSNOOZE_SETTINGS_PASSWORD:-}"
      MANUAL_APPROVE_PASSWORD: "${MANUAL_APPROVE_PASSWORD:-}"
      PRSNOOZE_HOST: "${PRSNOOZE_HOST:-}"
      AUTO_APPROVE: "${AUTO_APPROVE:-true}"
      PRSNOOZE_REMOTE_TOKEN: "${PRSNOOZE_REMOTE_TOKEN:-}"
```

Keep actual secret values only in your private `.env`, not the YAML or git.
Apply changes when no reviews are running with `bin/docker-server rebuild`.
Restarting an existing container alone does not update its environment.

## Configuration

Everything has a working default. Copy `.env.example` to `.env` only if you want to change something.

| Variable | Default | What it does |
|---|---|---|
| `PORT` | `8284` | HTTP port |
| `AUTO_APPROVE` | `true` | Allow it to approve clean, low-risk PRs. `false` = always just comment. |
| `MAX_CONCURRENT_REVIEWS` | `1` | Initial reviews-at-once value for a new data home. The avatar settings menu persists later changes. |
| `CONFIDENCE_THRESHOLD` | `80` | Drop findings below this confidence. `0` = show everything. |
| `PRSNOOZE_ALLOWED_ORIGINS` | unset | Extra page addresses the live-updates socket accepts, comma separated. Only for a reverse proxy that replaces the Host header. |
| `REVIEW_TIMEOUT_MINUTES` | `60` | The longest one review may run. At the limit the agent is stopped and the review fails with a clear error. `0` = no limit. |
| `SKIP_IF_ALREADY_REVIEWED` | `true` | Don't re-review a commit you've already reviewed. |
| `MANUAL_APPROVE_PASSWORD` | *unset* | Password for the manual **Approve PR** button (see below). Authorises the person; an open critical finding still refuses the approval. |
| `PRSNOOZE_SETTINGS_PASSWORD` | *unset* | Separate password for changing the instance picture, locking intake, setting the plan-usage floor, changing concurrency, and turning the host's personal review skill on or off. Unset makes settings read-only. |
| `PRSNOOZE_REMOTE_TOKEN` | *unset* | Optional shared secret for the `snooze` CLI's cross-instance API. Unset leaves it as open as the web page. |
| `PRSNOOZE_HOME` | `~/.prsnooze` | Where clones, worktrees and review history live. |
| `REVIEW_PROVIDERS` | `claude,codex` | Provider adapters to offer when their CLI is installed. |
| `DEFAULT_REVIEW_PROVIDER` | `claude` | Initially selected reviewer. |
| `CLAUDE_BIN` | `claude` | Path to the claude CLI, if it isn't on `PATH`. |
| `CODEX_BIN` | `codex` | Path to the Codex CLI, if it isn't on `PATH`. |
| `CLAUDE_MODEL` | *unset* | Optional model passed to Claude reviews with `--model`. Unset uses the Claude CLI's built-in default (reviews do not read the host's personal settings). |
| `CLAUDE_FABLE_FALLBACK_MODEL` | `opus` | The model a Claude review runs on when the CLI's default model is Fable. Set it to `off` to refuse those reviews instead. |
| `CODEX_MODEL` | *unset* | Optional model passed to Codex. Unset uses the Codex CLI default. |
| `CODEX_REVIEW_HOME` | *unset* | Optional separate Codex home for every Codex review, resume, model lookup and preflight, so your own `~/.codex/AGENTS.md` and skills stay out of reviews. Log in there once with `CODEX_HOME=<folder> codex login`. Unset keeps today's behavior. See "A separate Codex home for reviews". |
| `PRSNOOZE_GIT_TRANSPORT` | `https` | How git reaches GitHub. `https` uses the gh token, so no SSH key or agent is involved. `ssh` if your key can read repos your gh token can't. |
| `KEEP_WORKTREES_ON_SUCCESS` | `false` | Keep the checkout after a successful review (for debugging). |
| `PRSNOOZE_TRUST_CLONES` | `true` | Mark prsnooze's own clones as trusted workspaces in `~/.claude.json`, so the reviewed repo's `.claude/` is honored. `false` = never touch that file. |
| `PRSNOOZE_HOST` | *detected* | The name the page shows, such as "by Ada" beside the logo, and the browser tab title. Falls back to `git config user.name`, then the OS username, then the hostname. |
| `HERO_IMAGE` | `/heroes/sleepy-cat.svg` | Background image URL or bundled asset path. |

## Instance picture and review intake

The large picture beside the PRSnooze logo identifies whose machine, GitHub
identity, and provider plan will handle a review. Every data home receives one
of 20 stable, distinct defaults; click the picture to choose another or upload
a PNG, JPEG, or WebP. Uploaded pictures are resized in the browser and stored
under `PRSNOOZE_HOME`, not in the repository.

The same menu controls admission at runtime. It can stop accepting new and
resumed reviews per provider (Claude, Codex, or both), without uninstalling or
logging out either CLI. Provider switches are generated from the configured
providers and persist across restarts. Existing settings keep all providers enabled.
It can also stop accepting all new and
resumed reviews without interrupting work already queued or running, allow one
to four simultaneous reviews, require a minimum percentage of the Claude plan
to remain. Claude reviews never run on Fable, because it can use up the host's
plan quickly. When the Claude CLI's default model is Fable, the review runs on
`CLAUDE_FABLE_FALLBACK_MODEL` instead (`opus` unless you change it), and the
review's log and the model chip say so. A review is still refused when
`CLAUDE_MODEL` itself names Fable, when the fallback is set to `off`, or when
the fallback turns out to be Fable too. The Fable
guard fails closed if PRSnooze cannot confirm Claude's current model, or the fallback model; a configured
usage floor similarly fails closed when Claude cannot report its plan windows.
Providers that do not expose plan telemetry are not measured against that floor.
**Also use this host's personal review skill** (off by default) adds the
host's own review skill under the project's, as described in "Reviews follow
your project's rules". It applies from the next review; a running one keeps
the rules it started with.

These controls require `PRSNOOZE_SETTINGS_PASSWORD`, which is deliberately
separate from `MANUAL_APPROVE_PASSWORD`. Saving a setting never grants permission
to approve a PR. The first save unlocks settings for 8 hours in the current
tab, including across refreshes. Tick **Remember this browser until I lock it**
to keep every tab in that browser unlocked with no time limit instead. It ends
when you press **Lock settings** or change the password. The browser stores only a
bearer token (session storage, or local storage when remembered),
never the password. The server keeps a SHA-256 digest of each token in
`settings-sessions.json` under the data home, so a restart does not log you
out. Use **Lock settings** to revoke a token. Changing
`PRSNOOZE_SETTINGS_PASSWORD` and restarting revokes every session. Neither
lifetime renews itself. PR approval still requires its
separate password every time. Use HTTPS or an encrypted Tailscale connection
to protect passwords and tokens in transit; plain HTTP alone is not encrypted.

Default profile art uses [Personas by Draftbit via DiceBear](https://www.dicebear.com/styles/personas/), licensed under CC BY 4.0. All 20 images are bundled locally; loading the gallery needs no external image service.

After pulling updates, restart the existing server with
`bin/prsnooze-service restart` (or rebuild/restart your Docker deployment).
`npm start` intentionally leaves an already-running server alone. If the page
is newer than that server, the picture menu explains this instead of silently
ignoring the click.

The browser regression check is `node scripts/verify-settings-ui.js`, with
Playwright available in `NODE_PATH` and, optionally, `CHROMIUM_PATH` pointing
to a system Chromium. It runs a disposable server and never submits a review.

## Approving by hand

PR state (open, closed, or merged) is cached in `PRSNOOZE_HOME/pr-states.json`
and included in review-list updates, so known status survives page refreshes
and server restarts. A lightweight in-process refresher checks at most three
PRs per minute among the newest 50 reviews, with a five-minute minimum between
background checks for each PR. Merged PRs are skipped. Clicking a review still
requests a current status through the shared short-lived cache. GitHub failures
retain the last known status rather than erasing it; this is cached information,
not a guarantee of real-time freshness. Approval and resume retain their live
server-side checks.

Risky or large PRs come back as *commented* on purpose. The merge decision stays
with a human. Eligible finished reviews show an **Approve PR** button, gated by
a shared password. It is not offered for known merged, closed, or already
approved PRs, or for your own PR.

Clicking the button confirms what's about to happen, then asks for the password
**every time**. An unlocked settings session does not authorize approval.

Set `MANUAL_APPROVE_PASSWORD` to the secret you want to share. It's only ever compared on the server. Anything that doesn't match comes back *not authorized* — and so does every attempt on a host that never set one, which is the same flow and the same message on purpose: the page your team can reach doesn't get to find out whether approving is configured. Five wrong guesses from one IP locks the endpoint for a minute, doubling up to 30, since a shared password on a reachable page is otherwise guessable at network speed. You can't approve your own PR; GitHub wouldn't allow it anyway.

### The password authorises the person, not the PR

Knowing the password is necessary and not sufficient. Once it matches, prsnooze reads the PR and refuses the approval if:

- a reviewer's **changes-requested** review still stands (only they can clear it);
- an **unresolved review thread** reads as critical or major — 🔴 / 🟠, "blocker", "must fix", and the like, from anyone;
- **critical or major findings on the PR's current head** are unanswered, including prsnooze's own from this review;
- **GitHub can't be reached** to check. That one is held, not guessed: "I couldn't look" is not "there's nothing there".

Nits, minors, plain questions and resolved threads don't block. Neither do findings against a commit the author has since replaced — a review of code that no longer exists says nothing about the code you're approving.

The refusal names what's open and where, and says how to clear it: fix it, or have the reviewer who raised it resolve the thread. **There is no override.** No second password, no force flag, no "approve anyway" — if the finding is wrong, the answer is to talk to whoever owns the host and let them review it themselves. That is the point of the whole gate: the password exists so a colleague can approve a clean PR without you, not so they can stamp over a finding you left.

## When something goes wrong

- **The page won't load at all** — run `bin/prsnooze-service status`. If it says *stopped*, `bin/prsnooze-service start` brings it back; if it says *supervisor none*, it won't survive the next reboot until you run `install`.
- **`gh pr view failed`** — run `gh auth status`. This is the most common one.
- **`Permission denied (publickey)` on `git fetch`** — you're on `PRSNOOZE_GIT_TRANSPORT=ssh`, and the running server has no access to your shell's ssh-agent. Drop the setting to use the gh token over HTTPS instead (no key needed), or save the key's passphrase once with `ssh-add --apple-use-keychain ~/.ssh/<your-key>` on macOS. `bin/prsnooze-service doctor` tells you which side is broken.
- **`Failed to authenticate: OAuth session expired and could not be refreshed`** — the reviewer cannot reach the login keychain, which happens when launchd runs it. `claude auth status` in your terminal will still say you are logged in; that is the tell, not a contradiction. See [Keep it running](#keep-it-running).
- **`PR is merged, not OPEN`** — it only reviews open PRs.
- **The password was right and it still didn't approve** — that's the approval gate, not a bug. The dialog lists what's open on the PR. Fix it, resolve the thread, or ask the host's owner to review it. There is no override.
- **The provider exited non-zero** — the checkout is kept at `~/.prsnooze/worktrees/<job-id>`. Open it and run the selected provider there to inspect the failure.
- **Every review suddenly fails** — check the usage chip in the top bar first. A spent plan limit looks exactly like a broken tool.
- **The review feels generic** — it fell back to the bundled playbook. Add a `review-pr/SKILL.md` to your repo; the page tells you which one it used.

## License

[MIT](../LICENSE)
