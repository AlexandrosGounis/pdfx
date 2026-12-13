# Extension points

The core is extended by composition. A shell registers `FeatureModule`s with `registerFeatureModules()` from `src/renderer/src/features/registry.ts` before it calls `mountPdfxApp()`. The registry is read at render time and has no subscription, so a module registered after mount is not picked up.

The types live in `src/renderer/src/features/types.ts` and `toolbar-types.ts`. This file records what each slot means, because the code carries no comments.

## Header actions

`headerActions` adds buttons to the toolbar, between Export and the AI button.

- `icon` turns the action into a square icon button; `label` is then used as its title.
- `render` receives the finished button element and may wrap it, for example in a menu trigger.

## Toolbar

`toolbar` changes the built-in toolbar chrome.

- `leadingAction` replaces the Open button on the left. A shell that has its own file browser uses it for a Back button. Files can still be added by dropping them on the canvas, by pasting, and from the empty state. The first module that sets it wins.
- `hidesStarLink` removes the "Star on GitHub" link that the web build shows. Any module may set it. With the link hidden the app makes no request to the GitHub API.

## AI provider

`aiProvider` replaces the built-in setup that reads API keys from the environment. The module decides whether the assistant is available (`resolveConfig().ready`) and builds the model that requests go through, for example a server-side proxy that meters usage. The first registered provider wins; with none, the built-in setup stays.

## Workspace

`workspace` lets a module read and drive the open collection through a `WorkspaceBridge`.

- `onReady` runs once after mount and may return a cleanup.
- `onChange` runs on every change to documents, marks, elements or form values, including the first render.

The bridge is stable for the life of the app, and its methods always act on the current state:

| Method            | What it does                                                                       |
| ----------------- | ---------------------------------------------------------------------------------- |
| `snapshotPdfx`    | Returns the whole collection as one PDFX file, exactly as "Export PDFX" writes it. |
| `addFiles`        | Opens files into the collection, as if dropped onto the canvas.                    |
| `listDocuments`   | Lists the open documents with their page counts.                                   |
| `readLayout`      | Lists the open documents with their page ids.                                      |
| `arrangePages`    | Regroups the open pages into the given documents. Pages left out are closed.       |
| `replaceFiles`    | Swaps the whole collection for the given files in one step.                        |
| `readAnnotations` | Returns the marks, elements and form values.                                       |
| `showAnnotations` | Shows the given marks, elements and form values without an undo entry.             |
| `readPageSources` | Returns the source file id behind every open page, keyed by page id.               |
| `showToast`       | Shows a short message in the app's toast, which hides itself after a few seconds.  |
