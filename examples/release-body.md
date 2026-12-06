<!--
How to write a GitHub release body so the bot renders it well.
Paste this into the release notes box; delete the comment.
Sections are matched case-insensitively on ### headings.
Keep each bullet on one line. Anything before the first heading is ignored
unless it is alone, in which case it becomes the summary line.
-->

The lighting pass is in, and a crash on quit no longer corrupts the save.

### Added
- **Photo mode** — free camera with 12 film-stock filters, bound to P by default
- Per-scene ambient sound bus, with a volume slider under Settings → Audio

### Changed
- Lighting bakes per room instead of per level; rooms load about 40% faster
- Saves move to `saves/v3/`; v2 saves are migrated on first launch

### Fixed
- Crash on quit no longer leaves a half-written save behind
- Lens flare no longer renders through walls in the east wing

### Removed
- The `--legacy-lighting` launch flag, which is now a no-op
