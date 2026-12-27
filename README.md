# Permission slip

[![Test](https://github.com/hiratinspace/permission-slip/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/hiratinspace/permission-slip/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Say what you want your AI helper to do, in any language. Get a slip that sets what it may do on its own and what it must ask you about first.

**[Write a slip on the website](https://sumshell-ask-first.vercel.app)**, or [add it to Claude Code](#quick-start).

This repository holds two things:

- **Permission slip**, a website and a skill for Claude Code. Claude drafts the permissions and explains the result.
- **Sumshell**, the checker behind it. It has no AI in it. You can also use it [by itself](#use-the-checker-by-itself), as a Claude Code plugin, a pull request check or a command line tool.

## Contents

- [Example](#example)
- [How it works](#how-it-works)
- [Quick start](#quick-start)
- [Why it matters](#why-it-matters)
- [Use the checker by itself](#use-the-checker-by-itself)
- [Limits](#limits)
- [Project layout](#project-layout)
- [Development](#development)
- [Contributing, security and license](#contributing-security-and-license)

## Example

The job, as someone might type it:

> I look after our masjid website. Every week I want my AI helper to update the prayer times page, build the site and save the change so I can look at it before it goes live.

| | Result of the check |
| --- | --- |
| Claude's first draft | It could do anything on the computer |
| With this slip | Fine while you check each file change |

| It may do this on its own | It must ask me before this |
| --- | --- |
| Build the website from its files | Change the website files |
| See which files have changed | Show what changed (`git diff`), because it can also write over any file |
| Choose changed files in the content folder to be saved | Show past saves (`git log`), because it can also write text into any file |
| Save the chosen changes with a short note | |

This is one of three examples on the website, shortened here. Claude wrote the drafts and explanations, which are saved in [contest/saved.json](contest/saved.json). In two of the three, Claude's own draft would have let the helper do anything on the computer.

## How it works

1. **Claude drafts.** It turns your words into a list of permissions.
2. **Sumshell checks.** A fixed set of rules, with no AI in it, looks for ways around you. The same list always gets the same answer.
3. **Claude explains.** It puts the result into everyday words, in your language.

The AI does not get to approve its own work. A permission that Sumshell does not know goes under "must ask me".

## Quick start

### On the website

Open [sumshell-ask-first.vercel.app](https://sumshell-ask-first.vercel.app), describe the job, and copy the message it gives you into Claude Code in your project.

What you type is sent to Claude, through the site's server and Vercel, to write the draft and the explanation. Do not paste passwords. The check itself runs in the page.

### As a skill in Claude Code

The skill drafts, checks and saves the slip inside Claude Code. It needs Node. In Claude Code, type these two lines, one at a time:

```
/plugin marketplace add hiratinspace/permission-slip
```

```
/plugin install permission-slip@sumshell
```

Then start a new session in your project and say: "Write a permission slip for this project." If you do not know what to ask for, it suggests jobs that fit the project. The skill reads your project's settings to check them, and asks you before it saves. Its instructions are in [SKILL.md](contest/skill/permission-slip/SKILL.md).

Without the plugin: download [permission-slip.zip](https://sumshell-ask-first.vercel.app/permission-slip.zip) and unzip it into the `.claude/skills` folder in your home folder.

### As a plugin that warns you

This is a second, separate plugin for people who write permission rules often. It [warns you](#claude-code-plugin) when saved permissions add up to more than they seem.

```bash
claude plugin marketplace add hiratinspace/permission-slip
```

```bash
claude plugin install sumshell@sumshell
```

## Why it matters

You let Claude Code run a few safe commands without asking. Each rule looks fine on its own. Together they can allow far more:

```
    Bash(git log:*)
  + Bash(git diff:*)
  + Bash(npm test)
  ──────────────────
  = Full shell
```

"Full shell" means that any command can run with nobody asked. Sometimes [one harmless-looking rule is enough](docs/reference.md#why-one-harmless-rule-can-be-enough). Claude Code's documentation says these rules are not a security boundary. Sumshell shows you how far from one your own list is.

### How common is it?

We checked 4,586 distinct Claude Code permission lists that people have committed to public repositories.

| Result | Share |
| --- | --- |
| Full shell | 74% |
| One yes away: the same, once file edits are accepted | 11% |
| Leaks, can publish, boxed in or check by hand | 13% |
| Holds: every rule is known and no route was found | 2% |

**This is not a random sample**, and unusual sizes are over-represented. **Most routes are predictions** from program documentation, not tried. Nothing was run, and only totals were kept.

- About four in ten have a rule that plainly runs code, such as `Bash(python3:*)`. Of the lists without one, 55% still add up to a full shell.
- 21% contain a `git log`, `git diff` or `git show` rule that is enough by itself.
- 1% turn on the sandbox.
- "Holds" is rare because it needs every rule to be known. Many lists have one internal script or MCP tool that only a person can judge.

See [how the lists were chosen](docs/reference.md#how-the-survey-was-done), [what each result means](docs/reference.md#verdicts), the [script](scripts/survey.js) and the [totals](test/survey.json).

## Use the checker by itself

### Claude Code plugin

[Install it](#as-a-plugin-that-warns-you), and it tells you at the moment it matters:

- **When you open a project** whose shared settings let the agent do more than your own do.
- **When you are about to save a rule** that would open a route. This one works in the terminal only.
- **When the total got worse** during a session.

`/sumshell:check` explains your current total and helps repair it. `/sumshell:tighten` swaps risky rules for narrow ones. The warnings never approve, deny or edit anything, and the plugin sends nothing anywhere.

More: [what the plugin records and cannot see](docs/reference.md#claude-code-plugin), and [how tighten works](docs/reference.md#tighten).

### Pull requests

The action in [action.yml](action.yml) compares committed Claude Code settings before and after a change. It fails when the change makes something newly possible, when a protection is taken away or weakened, or when it cannot tell. It needs only read access. Copy [examples/github-action.yml](examples/github-action.yml) to start.

A pull request can also edit the workflow file itself, so protect that file with a ruleset or code owners. An earlier version was tried on GitHub's servers. The current version has only been run locally.

More: [everything it checks, and what it does not](docs/reference.md#pull-request-action).

### Command line

Needs Node 20.1 or later. No dependencies, no network access. From a copy of this repository:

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

More: [options and exit codes](docs/reference.md#command-line-options-and-exit-codes).

## Limits

**A slip is a check, not a guarantee.** It covers Claude Code only, and only its permission list, not hooks or other settings. The skill checks the project's `.claude/settings.json`. It does not check your own settings in your home folder, or `.claude/settings.local.json`, which can also allow things.

What Sumshell cannot tell you:

- **"Holds" is not a proof.** It means that Sumshell knows every rule on the list and found no route. If there is a rule it cannot judge, such as an unfamiliar program or an MCP tool, the result is "Check by hand" instead.
- **Most routes are predictions** from program documentation. Each route says whether it was observed. Claude Code adds guards over time, so a predicted route may already be blocked.
- **Damage inside the project is out of scope.** Sumshell looks for ways out: a shell, a leak, a write outside the project, a release. A list that "Holds" can still let the agent delete or rewrite the project's own files.
- **It judges settings, not everything a session can load.** Skills and plugins can bring their own permissions. The pull request check points out changes to them, and the other commands do not read them.
- **Hooks, auto mode, and the Grep, Glob and NotebookEdit tools are not modelled.** With any of them in play the best result is "Check by hand".
- **MCP tools are guessed from their names.** Settings do not say what a server does.
- **Deny rules that match on flags are fragile.** Sumshell tries several spellings of each flag, not every possible one.
- **PowerShell rules are only half covered.** Sumshell finds the ones that open a route, such as `PowerShell(python *)`. A PowerShell rule with a wildcard and no known route is "Check by hand", never "Holds", because this part comes from the documentation and has not been compared with the real program.
- **Only Claude Code is supported**, and the matcher was checked on macOS only.

## Project layout

| Path | Purpose |
| --- | --- |
| `contest/` | Permission slip: the page, its prompts and the saved examples |
| `contest/web/` | The standalone website: a page, and a small server that asks Claude |
| `contest/skill/` | The skill, with the same checker as a command |
| `src/` | Sumshell, the checker ([file by file](docs/reference.md#source-files)) |
| `bin/sumshell.js` | The command line tool |
| `hooks/`, `skills/` | The Claude Code plugin: its warnings and its two commands |
| `action.yml` | The pull request action |
| `site/` | Sumshell's own web page |
| `test/` | Tests, the survey totals and the last conformance run |

## Development

```bash
npm test
```

| Command | What it does |
| --- | --- |
| `npm test` | Runs the unit tests |
| `npm run conformance` | Compares Sumshell's decisions with the Claude Code installed on your machine. It uses no tokens |
| `npm run site` | Builds `site/index.html` from `site/template.html`, with the same engine inside |
| `node contest/build.js` | Builds the permission slip pages and the skill's checker from one source |

Run the conformance check after a Claude Code update. A disagreement means the matcher needs a change. See [how the matcher is checked](docs/reference.md#how-the-matcher-is-checked).

## Contributing, security and license

- [CONTRIBUTING.md](CONTRIBUTING.md): the most useful contribution is an entry in `src/knowledge.js`, and reports of false alarms matter as much as misses.
- [SECURITY.md](SECURITY.md): what to report privately, and how.
- [MIT license](LICENSE).

This is an independent project, not made by Anthropic.
