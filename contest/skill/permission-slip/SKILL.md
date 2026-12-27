---
name: permission-slip
description: Writes a permission slip for Claude Code. Use when someone wants to set, check or tighten what Claude may do on its own in a project and what it must ask about first, or says "permission slip".
argument-hint: "[what you want done]"
---

# Permission slip

Turn a plain description of a job into Claude Code permissions. You draft and explain. The bundled checker, which has no AI in it, decides what may run without asking. Never move a rule out of "asks" yourself, and never call a list safe without running the checker.

## Steps

1. **Know the job.** Reply in the person's language throughout, in short everyday words: they may not be a programmer. If they have not said what they want done, look at the project, suggest two or three likely jobs as a numbered list, and let them pick a number or type their own. Ask only this one question. Skip it if they only want their current settings checked.
2. **Draft** the fewest rules the job needs, at most 12, in Claude Code's form: `Read(src/**)`, `Edit(content/**)`, `Bash(npm run build)`, `Bash(git status)`. Look at the project (for example its package.json) so the names are real. Skip this step if they only want their current settings checked: use an empty list.
3. **Check.** Run the checker from the project folder, with your rules as a JSON list. It reads `.claude/settings.json` itself when there is one, and changes nothing. Before you run it, say in one sentence that Claude Code may ask to run the checker, and that it only reads.

   ```bash
   node "${CLAUDE_SKILL_DIR}/scripts/check.mjs" <<'RULES'
   ["Read(src/**)", "Bash(npm run build)"]
   RULES
   ```

   If the folder name above was not filled in, use the folder that holds this file. If Node is missing, say that the checker needs it, that it is free at nodejs.org, and stop. If the checker fails for another reason, say that the list could not be checked and stop. Do not judge the list yourself.
4. **Show the slip** in this layout, translated, without code unless they ask:

   > **Permission slip:** the job in one line
   >
   > **First draft:** `before`. **With this slip:** `after`.
   >
   > **It may do this on its own**
   > - one line for each rule in `alone`
   >
   > **It must ask me before this**
   > - one line for each rule in `asks`, using its `why`
   >
   > **Before you say yes:** one thing to look at

   If `notChecked` is not empty, add it in plain words: it stays in the file and could still allow more.
5. **Ask for a yes** before saving anything, as one short question: "Save this slip?" If they want a change, go back to step 3 with the new list.
6. **Save** to `.claude/settings.json` in the project. With no file there, write `settings` as given. With a file there, set every key listed in `change` to the value given, all of them or none, and leave everything else as it was, above all `deny`. If `change` has `sandbox` keys, tell the person: commands in the sandbox could run without asking, and now they will ask. Never change settings in the person's home folder.
7. **Check what was saved.** Run the checker again with an empty list, `[]`. Its `after` must match the slip, or it must say that there are no rules to check when nothing may run alone. If neither is true, say so. Then say that the slip works from the next session, and that they can change it by asking for a new slip.

Until the slip is saved, your last reply must always hold the whole slip from step 4, also when saving was refused or blocked. In that case add the text to save and the file name, so they can do it themselves.

## Say this when it matters

It is a check, not a guarantee. It covers the project's permission list only: not hooks, not the person's own settings in their home folder (a sandbox switched on there may let commands run without asking), and not `.claude/settings.local.json`, which can also allow things.
