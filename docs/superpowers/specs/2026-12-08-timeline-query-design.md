# The timeline's query: one bar, chips, no panel

## Why

The timeline header today is three rows with three meanings (nav links, text search, then a tools
row mixing a view toggle, an edit mode and a screen), plus a fourth place — a modal-feeling filter
panel with a Done button — for the filters. The panel is long (date, every person, a folder browser)
and its only way out is Done. Search and filters are the same kind of thing (both write `Filters`
into the URL) but are edited in two different ways.

## What it becomes

```
bar:      Photos                          [Select] [⋯]
search:   ⌕ search captions, tags…        [All text ▾]
chips:    [Faces]  2019 ×  👤Ada ⟨or⟩ 👤Ben ×  📁/trips ×  ＋ Filter     Newest ▾
```

- **The query is one row of chips**, wrapping, always visible, with `＋ Filter` at the end. There is
  no panel to open and close: an editor drops down under the row and closes on a pick, a tap outside
  or Esc. Date edits apply as you make them.
- **Faces** is a toggle chip at the front of the row: it is the same query asked of faces.
- **Select** is an action on the results, so it lives with the title. It disappears while selecting;
  the selection bar takes over.
- **Navigation** (People, Recently deleted, Status, Account) moves into `⋯` beside the title.
- Sorting is not a filter but still a chip at the end of the row, since it is the list's order.

## OR and AND

Same kind of chip side by side is an OR; different kinds are ANDed. The row reads left to right:
"any of {Ada, Ben}, in any of {/trips}, during 2019".

- People: `⟨or⟩`/`⟨and⟩` between two people chips toggles `mode` (server already has `all`/`any`).
- Folders: several folder chips are OR'd — `photoFilter` takes `prefixes` and ORs the ranges.
- Dates stay one range; OR of non-contiguous years is deliberately not offered.
- Text, people and folders are always ANDed. Mixed-kind OR (`Ada or /trips`) is not built.

## Constraints

- The URL stays the source of truth: `prefix` repeats for each folder (`?prefix=/a&prefix=/b`), and
  every existing parameter keeps its meaning, so old bookmarks still work.
- No new API beyond `prefix` repeating on `/api/photos`, `/api/faces`, `/api/people`.
- Works on an iPhone in Safari: chips wrap, editors are full width, no nested scrolling of a modal.

## What this touches

`cloud/src/client/{Chips,Popover}.tsx` (new), `Browser.tsx`, `PeopleScreen.tsx`, `PeoplePicker.tsx`,
`filters.ts`, `styles.css`; `FilterPanel.tsx` deleted; `cloud/src/worker/{index,library}.ts` for
`prefixes`; tests in `cloud/test/{filters,photos}.test.ts`.

## Calls made (not put to the user)

- The `in` field select stays in the search row: it is a property of the text, not a filter chip.
- "Show excluded images" moves into `＋ Filter`; when on it shows as a chip, so the state stays visible.
- `Clear filters` is gone: each chip has an `×`.
- People screen gets the same chip row (no Faces toggle, no sort), since the panel it used is gone.
