---
name: permission-slip
description: Writes a permission slip for Claude Code. Use when someone wants to set, check or tighten what Claude may do on its own in a project and what it must ask about first.
---

# Permission slip

Turn a plain description of a job into Claude Code permissions. You draft and explain. The bundled checker, which has no AI in it, decides what may run without asking. Never move a rule out of "asks" yourself, and never call a list safe without running the checker.

## Steps

1. **Know the job.** If the person has not said what they want done, ask in one short question. Reply in their language throughout.
2. **Draft** the fewest rules the job needs, at most 12, in Claude Code's form: `Read(src/**)`, `Edit(content/**)`, `Bash(npm run build)`, `Bash(git status)`. Look at the project (for example its package.json) so the names are real. Skip this step if they only want their current settings checked: use an empty list.
3. **Check.** Run the checker from the project folder, with your rules as a JSON list. It reads `.claude/settings.json` itself when there is one, and changes nothing.

   ```bash
   node "<this skill's folder>/scripts/check.mjs" <<'RULES'
   ["Read(src/**)", "Bash(npm run build)"]
   RULES
   ```

   If it fails or Node is missing, say that the list could not be checked and stop. Do not judge the list yourself.
4. **Show the slip** in everyday words, without code unless they ask:
   - what the first draft could have done (`before`) and what the slip allows (`after`)
   - **It may do this on its own**: each rule in `alone`
   - **It must ask me before this**: each rule in `asks`, using its `why`
   - anything in `notChecked`, said plainly: it stays in the file and could still allow more
   - one tip: what to look at before saying yes
5. **Ask for a yes** before saving anything.
6. **Save** to `.claude/settings.json` in the project. With no file there, write `settings` as given. With a file there, set every key listed in `change` to the value given, all of them or none, and leave everything else as it was, above all `deny`. If `change` has `sandbox` keys, tell the person: commands in the sandbox could run without asking, and now they will ask. Never change settings in the person's home folder.
7. Say that a new session picks it up.

Your last reply must always hold the whole slip from step 4, also when saving was refused or blocked. In that case add the settings text, so they can save it themselves.

## Say this when it matters

It is a check, not a guarantee. It covers the project's permission list only: not hooks, not the person's own settings in their home folder (a sandbox switched on there may let commands run without asking), and not `.claude/settings.local.json`, which can also allow things.
