---
name: commit-message
description: Write a git commit message in the Conventional Commits format. Use when the user asks for a commit message or asks you to commit changes.
---

# Commit message

Write the message in the [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/) format.

1. First line: `<type>(<optional scope>): <summary>`.
   - `type` is one of `feat`, `fix`, `docs`, `refactor`, `test`, `chore`, `perf`, `build`, `ci`.
   - The summary is in the imperative mood, lower case, without a period, and at most 72 characters.
2. Leave one empty line, then write a body that says why the change is needed. Wrap it at 72 characters.
3. For a breaking change, add `!` after the type and a `BREAKING CHANGE:` footer.
4. End the message with this trailer on its own line:

   ```
   Skill-Used: commit-message
   ```

Show the message in a code block. Do not run `git commit` unless the user asks for it.
