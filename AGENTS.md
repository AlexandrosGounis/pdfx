## Project rules

These apply to every change in this repo.

### What this repo is

- `pdfx` is the free, open-source core: the PDFX format, the canvas and every local tool, for desktop (Electron) and the web.
- A separate cloud product builds on this core by composition. It registers feature modules through the extension points in `src/renderer/src/features`, so anything it needs is added here as a public, documented seam, never as a private fork.
- Everything in this repo must keep working on its own, offline, with no account.

### Standards

- Aim for code that people can read and maintain: clear, minimal and consistent.
- Keep files small: **120 lines at most**. Split before you reach the limit.
- Use many small folders, one per concern, the way a large codebase is laid out.
- One concern per file. If a file grows a second responsibility, split it.
- No duplicates. Move shared logic into one module and import it.

### Types and naming

- Write proper types. No `any`. Avoid casts; when one is needed at an I/O boundary, keep it in that one place.
- Prefer named `interface`s for object shapes and string-literal unions for states.
- Use full, explicit names. No short or abbreviated names such as `cfg`, `doc`, `btn`, `res`, or one-letter names.
- Name event handlers by what they do and booleans as questions (`isDragging`, `hasSelection`).

### Constants

- Define constants at the top of the file, below the imports, named `CONSTANT_NAME`.
- No magic numbers or strings in the body of a function. Name them (`BACKSLASH`, not `92`).

### Comments

- **No comments in the code.** Explain intent through names and small functions.
- Record decisions and their reasons in `docs/*.md` or `SPEC.md` instead.

### Tooling

- Yarn. Pin every dependency to an exact version, never `^` or `~`.
- Existing files written before these rules are brought in line when they are next touched, not in one sweep.
