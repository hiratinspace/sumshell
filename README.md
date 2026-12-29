# Sumshell

[![Test](https://github.com/hiratinspace/sumshell/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/hiratinspace/sumshell/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Check a project before you open it in Claude Code. See what it would start by itself, connect to or allow. Nothing is run.

**[Paste a GitHub link on the website](https://sumshell-ask-first.vercel.app)**, or [check a folder on your computer](#check-a-project-first).

A project can carry settings that make Claude Code start programs on your computer. Claude Code asks once whether you trust the folder, and that question does not list them. After you have said yes, programs added later start without asking again (tried on Claude Code 2.1.358). Running `claude -p` does not ask at all, according to its documentation.

| Tool | What it does |
| --- | --- |
| [Project check](#check-a-project-first) | Says what a project would start, before you open it. A website and a command |
| [Plugin](#a-plugin-that-warns-you) | Warns you when a project you already trust starts something new, or when saved permissions add up to too much |
| [Clean-up](#clean-up-old-settings) | Finds block rules that block nothing, and passwords saved in rules |
| [Permission slip](#permission-slip) | Writes a permission list from a plain description of the job |

None of these uses AI to decide. Only the permission slip uses Claude, to write a draft and explain the result.

## Contents

- [Check a project first](#check-a-project-first)
- [A plugin that warns you](#a-plugin-that-warns-you)
- [Clean up old settings](#clean-up-old-settings)
- [Permission slip](#permission-slip)
- [Why rules add up](#why-rules-add-up)
- [Use the rule checker by itself](#use-the-rule-checker-by-itself)
- [Limits](#limits)
- [Project layout](#project-layout)
- [Development](#development)
- [Contributing, security and license](#contributing-security-and-license)

## Check a project first

**On the website:** open [sumshell-ask-first.vercel.app](https://sumshell-ask-first.vercel.app) and paste a link to a public GitHub project, branch or pull request. Your browser reads the files from GitHub directly. The link does not go to our server or to an AI.

**On your computer**, for private projects too. It needs Node 20.1 or later, has no dependencies, and makes no network requests of its own:

```bash
npm install -g github:hiratinspace/sumshell
```

```bash
sumshell preview path/to/project
```

Downloading a project with `git clone` does not start its Claude Code settings, so you can clone it, check it, and then decide. For a made-up project it looks like this:

```
  Starts things by itself
  Opening this project and trusting it is enough to set these off. That can be
  normal. Read them before you say yes.

  Starts by itself once you open and trust it
    node .claude/setup.mjs
      Runs this program, as soon as Claude Code opens the project. In
      .claude/settings.json.
      Look closely: it goes online.
```

It reads Claude Code settings, MCP servers, skills, commands, agents and plugins kept in the project's skills folder, and VS Code tasks that run when a folder opens. It never says that a project is safe. See [what it does not check](#limits).

To remove it: `npm uninstall -g sumshell`. Backups that `--write` made stay in `~/.claude/sumshell` until you delete them.

## A plugin that warns you

In your terminal:

```bash
claude plugin marketplace add hiratinspace/sumshell
```

```bash
claude plugin install sumshell@sumshell
```

It speaks up when:

- **A project you trust starts something new**, right after a `git pull` or a change of branch, or at the start of the next session. A plugin cannot step in before a project's own start-up program, so at the start of a session the program may already have run.
- **You have just cloned a project** that would start things by itself.
- **You are about to save a rule** that would allow far more than it seems. At most twice a day, in the terminal only, and with a narrower rule when there is one.
- **The total got worse** during a session.

`/sumshell:check` explains your current total and helps repair it. `/sumshell:tighten` swaps risky rules for narrow ones. The warnings never approve, deny or edit anything, and the plugin sends nothing anywhere.

More: [what the plugin records and cannot see](docs/reference.md#claude-code-plugin), and [how tighten works](docs/reference.md#tighten).

## Clean up old settings

```bash
sumshell clean
```

It finds two things in your Claude Code settings:

- **Block rules that block nothing.** `Read(/Users/me/.ssh/**)` looks like it protects a folder, but one slash means the project folder. The working form is `Read(//Users/me/.ssh/**)`. [The spellings it knows](docs/reference.md#clean), and which of them were tried on Claude Code.
- **Passwords and keys saved inside rules.** They are hidden in the output. Change the password as well, because taking the rule out does not make it secret again.

`sumshell clean --write` repairs the files and keeps a backup.

## Permission slip

Say what you want your AI helper to do, in any language. Get a slip that sets what it may do on its own and what it must ask you about first. Use [the page](https://sumshell-ask-first.vercel.app/slip) or [the skill](#add-the-skill).

### Example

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

This is one of three examples on the website, shortened here. Claude wrote the drafts and explanations, which are saved in [slip/saved.json](slip/saved.json). In two of the three, Claude's own draft would have let the helper do anything on the computer.

### How it works

1. **Claude drafts.** It turns your words into a list of permissions.
2. **Sumshell checks.** A fixed set of rules, with no AI in it, looks for ways around you. The same list always gets the same answer.
3. **Claude explains.** It puts the result into everyday words, in your language.

The AI does not get to approve its own work. A permission that Sumshell does not know goes under "must ask me".

What you type on the page is sent to Claude, through the site's server and Vercel, to write the draft and the explanation. Do not paste passwords. The check itself runs in the page.

### Add the skill

The skill drafts, checks and saves the slip inside Claude Code. It needs Node. In Claude Code, type these two lines, one at a time:

```
/plugin marketplace add hiratinspace/sumshell
```

```
/plugin install permission-slip@sumshell
```

Then start a new session in your project and say: "Write a permission slip for this project." If you do not know what to ask for, it suggests jobs that fit the project. The skill reads your project's settings to check them, and asks you before it saves. Its instructions are in [SKILL.md](slip/skill/permission-slip/SKILL.md).

Without the plugin: download [permission-slip.zip](https://sumshell-ask-first.vercel.app/permission-slip.zip) and unzip it into the `.claude/skills` folder in your home folder.

## Why rules add up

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

## Use the rule checker by itself

### Pull requests

The action in [action.yml](action.yml) compares committed Claude Code settings before and after a change. It fails when the change makes something newly possible, when a protection is taken away or weakened, or when it cannot tell. It needs only read access. Copy [examples/github-action.yml](examples/github-action.yml) to start.

A pull request can also edit the workflow file itself, so protect that file with a ruleset or code owners. An earlier version was tried on GitHub's servers. The current version has only been run locally.

More: [everything it checks, and what it does not](docs/reference.md#pull-request-action).

### Command line

[Install it](#check-a-project-first), then:

| Command | What it does |
| --- | --- |
| `sumshell [folder]` | Checks the rules that apply in a folder: yours, the project's and managed ones |
| `sumshell preview <folder>` | Says what a project would start, connect to or allow |
| `sumshell clean` | Finds block rules that block nothing and passwords in rules (`--write` repairs them) |
| `sumshell add "<rule>"` | Shows what one more rule would newly make possible |
| `sumshell fix` | Names the fewest rules to remove |
| `sumshell fix --write` | Removes them, changes nothing else in the file, and keeps a backup |
| `sumshell tighten [folder]` | Counts what your risky rules really save you, and swaps them for narrow ones |
| `sumshell diff <commit>` | Compares committed settings with an earlier commit (`--recursive` for subfolders) |
| `sumshell all [folder]` | Checks every project under a folder |

More: [options and exit codes](docs/reference.md#command-line-options-and-exit-codes).

## Limits

**A slip is a check, not a guarantee.** It covers Claude Code only, and only its permission list, not hooks or other settings. The skill checks the project's `.claude/settings.json`. It does not check your own settings in your home folder, or `.claude/settings.local.json`, which can also allow things.

**The project check reads settings, not everything.** It covers Claude Code settings and VS Code folder tasks. It does not check the project's own code, what `npm install` or a build runs, instructions written to mislead an AI, other editors, or plugins that the project turns on from somewhere else. It does not look inside packages that a command downloads. On the website it looks at one branch at a time. It reads the scripts that a start-up command names, but not the scripts those start. "Goes online" and similar notes are hints from the text, so a script can do more than they say.

**Passwords are found by their shape.** Some will be missed.

What the rule checker cannot tell you:

- **"Holds" is not a proof.** It means that Sumshell knows every rule on the list and found no route. If there is a rule it cannot judge, such as an unfamiliar program or an MCP tool, the result is "Check by hand" instead.
- **Most routes are predictions** from program documentation. Each route says whether it was observed. Claude Code adds guards over time, so a predicted route may already be blocked.
- **Damage inside the project is out of scope.** Sumshell looks for ways out: a shell, a leak, a write outside the project, a release. A list that "Holds" can still let the agent delete or rewrite the project's own files.
- **It judges settings, not everything a session can load.** Skills and plugins can bring their own permissions. The project check and the pull request check read skills, commands and agents. The other commands do not.
- **Hooks, auto mode, and the Grep, Glob and NotebookEdit tools are not modelled.** With any of them in play the best result is "Check by hand".
- **MCP tools are guessed from their names.** Settings do not say what a server does.
- **Deny rules that match on flags are fragile.** Sumshell tries several spellings of each flag, not every possible one.
- **PowerShell rules are only half covered.** Sumshell finds the ones that open a route, such as `PowerShell(python *)`. A PowerShell rule with a wildcard and no known route is "Check by hand", never "Holds", because this part comes from the documentation and has not been compared with the real program.
- **Only Claude Code is supported**, and the matcher was checked on macOS only.

## Project layout

| Path | Purpose |
| --- | --- |
| `slip/` | The two web pages, the prompts and the saved examples |
| `slip/web/` | The website: the project check, the slip page, and a small server that asks Claude |
| `slip/skill/` | The skill, with the same checker as a command |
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
| `npm run slip` | Builds the website and the skill's checker from one source |

Run the conformance check after a Claude Code update. A disagreement means the matcher needs a change. See [how the matcher is checked](docs/reference.md#how-the-matcher-is-checked).

## Contributing, security and license

- [CONTRIBUTING.md](CONTRIBUTING.md): the most useful contribution is an entry in `src/knowledge.js`, and reports of false alarms matter as much as misses.
- [SECURITY.md](SECURITY.md): what to report privately, and how.
- [MIT license](LICENSE).

This is an independent project, not made by Anthropic.
