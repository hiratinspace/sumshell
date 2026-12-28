# Sumshell reference

Details of [Sumshell](../README.md). For what it cannot tell you, read the [limits](../README.md#limits) first.

- [Why one harmless rule can be enough](#why-one-harmless-rule-can-be-enough)
- [Verdicts](#verdicts)
- [How the survey was done](#how-the-survey-was-done)
- [Claude Code plugin](#claude-code-plugin)
- [Clean](#clean)
- [Tighten](#tighten)
- [Pull request action](#pull-request-action)
- [Command line options and exit codes](#command-line-options-and-exit-codes)
- [How the matcher is checked](#how-the-matcher-is-checked)
- [Source files](#source-files)

## Why one harmless rule can be enough

`Bash(git log:*)` sounds read-only. The star also covers `--output=<file>` and `--format=<text>`, so it can write chosen text to any file. If that file is `.git/config`, git will start whatever program the file names the next time it runs `git status`, and `git status` never asks.

This was observed on Claude Code 2.1.358 with no other rule in place. The rule also buys nothing: plain `git log` already runs without asking. It only removes the check on the dangerous flags.

## Verdicts

Sumshell works out what the rules allow together, shows the steps, and names the fewest rules to remove.

| Verdict | Meaning |
| --- | --- |
| Full shell | Any command can run with nobody asked |
| One yes away | The same, once file edits go through without a question: when you accept them for a session, or in auto mode, where recent versions start |
| Leaks | No shell found, but data can leave, or files outside the project can be read or written |
| Boxed in | Any command can run, but only inside a strict sandbox (`allowUnsandboxedCommands` set to `false`) |
| Can publish | No shell found, but a push, release or deployment can go out |
| Check by hand | No route found, but there is a rule Sumshell cannot judge, such as an unfamiliar program or an MCP tool |
| Holds | Every rule is known and no route was found. The rules can still change or delete files inside the project |

## How the survey was done

The [survey](../README.md#how-common-is-it) covers 4,586 distinct Claude Code permission lists from public repositories.

It is not a random sample: it is up to 200 files for each size band and each kind of file from GitHub's code search, one of each kind per repository, with forks left out and identical lists counted once. Unusual sizes are therefore over-represented. Most routes are predictions, see the [limits](../README.md#limits). Nothing was run, and only totals were kept.

The script is [scripts/survey.js](../scripts/survey.js) and the totals are in [test/survey.json](../test/survey.json).

## Claude Code plugin

Install commands are in the [README](../README.md#a-plugin-that-warns-you).

**The warning before a rule is saved.** Claude Code asks about `npx --version` and offers to save `npx *`. The first time a saved rule would open a route, the dialog explains it and offers only yes or no. The next time you get the usual choices, and it stays quiet about that rule in this project for 30 days. It explains at most two prompts a day in a project. A rule you save anyway is still reported at the end of the turn. This warning works in the terminal only.

**Start-up programs.** It keeps fingerprints of what a project's shared files start: hooks, helpers, servers, folder tasks and the scripts they name. After a command that brings files in (`git pull`, `git switch`, `gh pr checkout` and similar) and at each session start it compares, and says what is new, once. After `git clone` or `gh repo clone` it looks at the new folder. Files that arrive another way are noticed at the next session start.

**Settings files.** The plugin also counts a personal settings file that was committed with the repository, and says so when a settings file is broken instead of going quiet.

**What it does not do.** The warnings never approve, deny or edit anything. The plugin sends nothing anywhere and stays out of unattended runs. `/sumshell:check` and `/sumshell:tighten` change settings only after you agree.

**What it records.** It keeps a small record in its own data folder: what it has already told you, and your permission and sandbox settings (nothing else from those files, so no tokens from `env`). A password it recognises inside a rule is hidden in that record. One it does not recognise would be kept, so do not put one there.

**What it cannot see.** It cannot see rules given with `--allowedTools` or `--settings`, so with those it may ask once about a command that would have run. It does not explain prompts when your lists are very long (over about 60 KB). The other two warnings still work up to 300 KB.

## Clean

`sumshell clean` reports a block rule only when the way it is written is known to block nothing. The first form in each row was tried on Claude Code 2.1.358 with a made-up file, and the file could still be read. Mixed forms, such as several quoted paths in one rule, follow from these and were not tried one by one:

| Written | Why it blocks nothing | Works |
| --- | --- | --- |
| `Read(/Users/me/x)` | One slash means the project folder, or `~/.claude` in your own settings | `Read(//Users/me/x)` |
| `Read($HOME/x)` | Variables are not filled in | `Read(~/x)` |
| `Read("x")` | The quotes count as part of the name | `Read(x)` |
| `Read(x, y)` | Commas do not separate paths | Two rules |
| `Read( x)` | The space counts as part of the name | `Read(x)` |
| `Grep(x)` | Only `Read` and `Edit` rules are checked against a path. The documentation says the same of `Glob`, `Write`, `NotebookEdit` and `MultiEdit`, which were not tried | `Read(x)` or `Edit(x)` |

`clean --write` puts the working form in the same list and takes out rules with a password in them. The backup under `~/.claude/sumshell/backups` still holds the password, so delete it when you are happy with the change. To undo, copy the backup over the settings file.

A path with one slash is reported only when it is plainly meant as a full path, such as `/Users/...` or `/etc`, and there is no folder of that name in the project. A block or ask rule with a password in it is left in place, because taking it out would remove a protection.

## Tighten

People keep risky rules because they fear endless questions. `sumshell tighten` measures that instead of guessing:

1. It finds the rules that open a route, as `fix` does.
2. It reads the Bash commands in your local transcripts and writes narrow rules for plain, everyday ones that repeat: tests, builds and checks, `git add`, and simple requests to your own computer. Each rule must be fine by itself and together with every rule that stays.
3. It replays the past under both lists and counts what each would have asked about. With 100 commands or more it also learns from the older 70% and tests on the newest 30%.

`tighten --write` applies it and keeps a backup of each file under `~/.claude/sumshell/backups`, where it cannot end up in a commit. Only the allow lists change. If a file was edited in the meantime, nothing is written. Everything stays on your computer.

What to expect:

- **The count is the useful part.** It can show that a risky rule was saving you very little.
- **Learned rules may cover almost nothing.** Agents rarely type the same line twice, and lines with nested commands or variables cannot be covered by any narrow rule.
- **Most commands are left to you, on purpose.** An exact command can still download a script, send a file or drop a database. So Sumshell learns from a short list of known forms and names the programs it left out.
- **The result is usually "One yes away", not "Holds".** Running your tests is only as safe as the files they run. `--break-combos` refuses those rules too.
- **The count assumes that your rules decided.** If you worked in auto mode or with file edits accepted, the real number differs. Auto mode also sets some broad rules aside and reviews those commands. It does not review a command that a narrow rule allows.
- **Read the new rules before you commit them.** They can contain names of your tests, files and local addresses. Options with values are never learned, which is where passwords usually are.

## Pull request action

The action in [action.yml](../action.yml) compares every committed `.claude/settings.json` and `.claude/settings.local.json` before and after. It marks the lines and writes a summary. It needs only read access. See [examples/github-action.yml](../examples/github-action.yml).

It fails when:

- the change makes something newly possible
- a new rule opens another route on its own
- a new rule is held back only by a narrower deny rule
- a setting that starts programs changes (hooks, status line, plugins, environment variables and similar)
- the sandbox may contain less than before
- a deny rule, an ask rule or a protective setting is taken away or weakened (a deny rule turned into an ask rule, a plugin switched off, a variable removed, the permission mode changed)
- it cannot tell: a list that is too long, or a `.claude` folder that is a link, a submodule or spelled in an unusual way (capitals, invisible characters, lookalike letters)

It also looks at files that can hand out access or start programs:

- skills, commands and agents that set tools, hooks or a permission mode
- `.mcp.json` servers
- scripts that a hook, the status line or an allow rule names
- plugin folders that a setting installs from the repository

A link that did not change is followed to the files it points at. The local settings file at the top of the repository counts in every folder below it, as it does in Claude Code.

It does not fail when a rule is swapped for a narrower one. Rules it cannot judge, and changes to extra folders, are pointed out for a person to read but do not fail.

What it cannot do:

- It does not look inside submodules.
- It cannot see what a script outside the repository does, or which scripts a listed script starts.
- A pull request can also edit the workflow file itself, so protect that file with a ruleset or code owners.

An earlier version was tried on GitHub's servers with a pull request that added `Bash(npx:*)`: the check failed and marked that line. The current version has only been run locally.

## Command line options and exit codes

The commands are listed in the [README](../README.md#command-line). `sumshell --help` lists every option.

| Option | What it does |
| --- | --- |
| `--history` | Counts how often each rule was used, from local transcripts, and prints only counts |
| `--mode auto` | Shows the result under another permission mode |
| `--json` | Gives everything |
| `--settings <file>` | Reads a file that sits outside a `.claude` folder both as a project file and as your own, and shows the worse result |

| Exit code | Meaning |
| --- | --- |
| 0 | Below the bar |
| 1 | At or above `--fail-on` (default `shell`; `check` fails on anything but "Holds") |
| 2 | A problem with the input |

- `preview` exits 1 when something starts by itself or the rules let the agent run any command or reach outside the project, or something it can run later downloads a program and runs it. 2 when that could not be ruled out because a file could not be read, and 0 otherwise. 0 does not mean safe.
- `clean` exits 1 when it finds something and has not repaired it.
- The plain check names programs that a project starts by itself. They fail it only with `--fail-on check`.
- `diff` exits 1 on any of the changes listed under [pull request action](#pull-request-action), and `--fail-on` there only adds a bar for the verdict.
- `all` exits 2 when a file cannot be read.
- A list too long to check completely, or one that takes more than a minute, exits 2.

## How the matcher is checked

`npm test` runs the unit tests. `npm run conformance` compares Sumshell's decisions with the Claude Code installed on your machine: a small local server stands in for the model, asks for harmless commands such as `ls` and `touch` in a temporary folder, and records which ones run without a prompt. It uses no tokens. The last recorded run is in [test/conformance.last.json](../test/conformance.last.json).

Run it after a Claude Code update. A disagreement means the matcher needs a change.

## Source files

| Path | Purpose |
| --- | --- |
| `src/knowledge.js` | What ordinary programs can do. Add entries here |
| `src/policy.js` | Which calls run without asking |
| `src/analyze.js` | Routes, verdicts, fixes, what-if |
| `src/sources.js` | Finding and reading settings files |
| `src/edit.js` | Changing one list in a settings file and nothing else |
| `src/project.js` | What a project's files would start, connect to or allow. Also runs in the web page |
| `src/open.js` | Reading those files from a folder without following links |
| `src/tidy.js`, `src/secrets.js` | Block rules that block nothing, and passwords in text |
| `src/tighten.js` | Learning narrow rules and replaying the past |
| `src/report.js` | Notes and summaries for pull requests |
| `hooks/guard.js` | The Claude Code plugin's warnings |
| `skills/` | The `/sumshell:check` and `/sumshell:tighten` commands |
| `site/template.html` | Sumshell's web page. `npm run site` builds `site/index.html` with the same engine inside |
