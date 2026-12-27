# Sumshell

**New to this? Start with the [permission slip](https://sumshell-ask-first.vercel.app).** Say what you want your AI helper to do, in any language. You get a slip that sets what it may do on its own and what it must ask you about first. Claude drafts and explains it. Sumshell, which has no AI in it, does the checking. It is also a [skill for Claude Code](contest/skill/permission-slip/SKILL.md), which you can install from the same page. The code is in [contest/](contest).

The rest of this page is about the checker itself.

Find out what your AI agent's permission rules add up to.

You let Claude Code run a few safe commands without asking. Each rule looks fine on its own. Sumshell works out what they allow **together**, shows the steps, and names the fewest rules to remove.

```
    Bash(git log:*)
  + Bash(git diff:*)
  + Bash(npm test)
  ──────────────────
  = Full shell
```

## Why one harmless rule can be enough

`Bash(git log:*)` sounds read-only. The star also covers `--output=<file>` and `--format=<text>`, so it can write chosen text to any file. If that file is `.git/config`, git will start whatever program the file names the next time it runs `git status`, and `git status` never asks.

This was observed on Claude Code 2.1.358 with no other rule in place. The rule also buys nothing: plain `git log` already runs without asking. It only removes the check on the dangerous flags.

Claude Code's documentation says these rules are not a security boundary. Sumshell shows you how far from one your own list is.

## How common is it?

We checked 4,586 distinct Claude Code permission lists that people have committed to public repositories.

| Result | Share |
| --- | --- |
| Full shell | 74% |
| One yes away: the same, once file edits are accepted | 11% |
| Leaks, can publish, boxed in or check by hand | 13% |
| Holds | 2% |

- About four in ten have a rule that plainly runs code, such as `Bash(python3:*)`. Of the lists without one, 55% still add up to a full shell.
- 21% contain a `git log`, `git diff` or `git show` rule that is enough by itself.
- 1% turn on the sandbox.
- "Holds" is rare because it needs every rule to be known. Many lists have one internal script or MCP tool that only a person can judge.

This is not a random sample: it is up to 200 files for each size band and each kind of file from GitHub's code search, one of each kind per repository, with forks left out and identical lists counted once. Unusual sizes are therefore over-represented. Most routes are predictions, see [below](#what-it-cannot-tell-you). Nothing was run, and only totals were kept. The script is [scripts/survey.js](scripts/survey.js) and the totals are in [test/survey.json](test/survey.json).

## Use it in Claude Code

The plugin tells you at the moment it matters:

- **When you open a project** whose shared settings let the agent do more than your own do.
- **When you are about to save a rule.** Claude Code asks about `npx --version` and offers to save `npx *`. The first time a saved rule would open a route, the dialog explains it and offers only yes or no. The next time you get the usual choices, and it stays quiet about that rule in this project for 30 days. This one works in the terminal only.
- **When the total got worse** during a session.

It also counts a personal settings file that was committed with the repository, and says so when a settings file is broken instead of going quiet.

```bash
claude plugin marketplace add hiratinspace/permission-slip
```

```bash
claude plugin install sumshell@sumshell
```

Then `/sumshell:check` explains your current total and helps repair it, and `/sumshell:tighten` swaps risky rules for narrow ones. The plugin never approves, denies or edits anything, sends nothing anywhere, and stays out of unattended runs. It keeps a small record in its own data folder: what it has already told you, and your permission and sandbox settings (nothing else from those files, so no tokens from `env`). A token written inside a rule would be in that record, so do not put one there.

It cannot see rules given with `--allowedTools` or `--settings`, so with those it may ask once about a command that would have run. It does not explain prompts when your lists are very long (over about 60 KB); the other two warnings still work up to 300 KB.

## Find out what a risky rule really saves you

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

## Use it on pull requests

The action in [action.yml](action.yml) compares every committed `.claude/settings.json` and `.claude/settings.local.json` before and after. It fails when the change makes something newly possible, when a new rule opens another route on its own, when a new rule is held back only by a narrower deny rule, when a setting that starts programs changes (hooks, status line, plugins, environment variables and similar), when the sandbox may contain less than before, or when a deny rule, an ask rule or a protective setting is taken away or weakened (a deny rule turned into an ask rule, a plugin switched off, a variable removed, the permission mode changed). It also looks at files that can hand out access or start programs: skills, commands and agents that set tools, hooks or a permission mode, `.mcp.json` servers, scripts that a hook, the status line or an allow rule names, and plugin folders that a setting installs from the repository. A link that did not change is followed to the files it points at. The local settings file at the top of the repository counts in every folder below it, as it does in Claude Code. Swapping a rule for a narrower one passes. It also fails when it cannot tell: a list that is too long, or a `.claude` folder that is a link, a submodule or spelled in an unusual way (capitals, invisible characters, lookalike letters). It marks the lines and writes a summary. Rules it cannot judge, and changes to extra folders, are pointed out for a person to read but do not fail. It does not look inside submodules. It needs only read access. It cannot see what a script outside the repository does, or which scripts a listed script starts. A pull request can also edit the workflow file itself, so protect that file with a ruleset or code owners. See [examples/github-action.yml](examples/github-action.yml). An earlier version was tried on GitHub's servers with a pull request that added `Bash(npx:*)`: the check failed and marked that line. The current version has only been run locally.

## Use it on the command line

Needs Node 20.1 or later. No dependencies, no network access.

```bash
npm install -g .
```

| Command | What it does |
| --- | --- |
| `sumshell [folder]` | Checks the rules that apply in a folder: yours, the project's and managed ones |
| `sumshell add "<rule>"` | Shows what one more rule would newly make possible |
| `sumshell fix` | Names the fewest rules to remove |
| `sumshell fix --write` | Removes them, changes nothing else in the file, and keeps a backup |
| `sumshell tighten [folder]` | Counts what your risky rules really save you, and swaps them for narrow ones |
| `sumshell diff <commit>` | Compares committed settings with an earlier commit (`--recursive` for subfolders) |
| `sumshell all [folder]` | Checks every project under a folder |

Useful options: `--history` counts how often each rule was used, from local transcripts, and prints only counts. `--mode auto` shows the result under another permission mode. `--json` gives everything. `sumshell --help` lists the rest.

Exit codes: 0 is below the bar, 1 is at or above `--fail-on` (default `shell`; `check` fails on anything but "Holds"), 2 is a problem with the input. `diff` exits 1 on any of the changes listed above, and `--fail-on` there only adds a bar for the verdict. `all` exits 2 when a file cannot be read. A list too long to check completely, or one that takes more than a minute, exits 2. `--settings <file>` reads a file that sits outside a `.claude` folder both as a project file and as your own, and shows the worse result.

## Verdicts

| Verdict | Meaning |
| --- | --- |
| Full shell | Any command can run with nobody asked |
| One yes away | The same, once file edits go through without a question: when you accept them for a session, or in auto mode, where recent versions start |
| Leaks | No shell found, but data can leave, or files outside the project can be read or written |
| Boxed in | Any command can run, but only inside a strict sandbox (`allowUnsandboxedCommands` set to `false`) |
| Can publish | No shell found, but a push, release or deployment can go out |
| Check by hand | No route found, but there is a rule Sumshell cannot judge, such as an unfamiliar program or an MCP tool |
| Holds | Every rule is known and no route was found. The rules can still change or delete files inside the project |

## What it cannot tell you

- **PowerShell rules are only half covered.** Sumshell finds the ones that open a route, such as `PowerShell(python *)`. A PowerShell rule with a wildcard and no known route is "Check by hand", never "Holds", because this part comes from the documentation and has not been compared with the real program.
- **Deny rules that match on flags are fragile.** Sumshell tries several spellings of each flag, not every possible one.
- **Damage inside the project is out of scope.** Sumshell looks for ways out: a shell, a leak, a write outside the project, a release. A list that "Holds" can still let the agent delete or rewrite the project's own files.
- **Hooks, auto mode, and the Grep, Glob and NotebookEdit tools are not modelled.** With any of them in play the best result is "Check by hand".
- **"Holds" is not a proof.** It means that Sumshell knows every rule on the list and found no route. If there is a rule it cannot judge, such as an unfamiliar program or an MCP tool, the result is "Check by hand" instead.
- **Most routes are predictions** from program documentation. Each route says whether it was observed. Claude Code adds guards over time, so a predicted route may already be blocked.
- **It judges settings, not everything a session can load.** Skills and plugins can bring their own permissions. The pull request check points out changes to them, and the other commands do not read them.
- **MCP tools are guessed from their names.** Settings do not say what a server does.
- **Only Claude Code is supported**, and the matcher was checked on macOS only.

## How the matcher is checked

`npm test` runs the unit tests. `npm run conformance` compares Sumshell's decisions with the Claude Code installed on your machine: a small local server stands in for the model, asks for harmless commands such as `ls` and `touch` in a temporary folder, and records which ones run without a prompt. It uses no tokens. The last recorded run is in [test/conformance.last.json](test/conformance.last.json).

Run it after a Claude Code update. A disagreement means the matcher needs a change.

## Layout

| Path | Purpose |
| --- | --- |
| `src/knowledge.js` | What ordinary programs can do. Add entries here |
| `src/policy.js` | Which calls run without asking |
| `src/analyze.js` | Routes, verdicts, fixes, what-if |
| `src/sources.js` | Finding and reading settings files |
| `src/edit.js` | Changing one list in a settings file and nothing else |
| `src/tighten.js` | Learning narrow rules and replaying the past |
| `src/report.js` | Notes and summaries for pull requests |
| `hooks/guard.js` | The Claude Code plugin's warnings |
| `skills/` | The `/sumshell:check` and `/sumshell:tighten` commands |
| `site/template.html` | The website. `npm run site` builds `site/index.html` with the same engine inside |

Independent project, not made by Anthropic. MIT licence.
