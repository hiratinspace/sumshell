# Contributing

The most useful contribution is an entry in `src/knowledge.js`: a documented flag that lets an ordinary command start a program, send data or write anywhere.

- Link the program's own documentation in the pull request.
- Use placeholders such as `<command>` and `<file>`, never a working payload.
- Leave out `seen` unless you watched it happen, on a machine and project of your own.
- Add a test for a rule that should be flagged and a similar one that should not.

False alarms matter as much as misses. If Sumshell flags a rule that is fine, open an issue with the rule and the version of Claude Code.

```bash
npm test
```

```bash
npm run conformance
```

`conformance` needs Claude Code installed. It uses harmless commands in a temporary folder and no tokens.
