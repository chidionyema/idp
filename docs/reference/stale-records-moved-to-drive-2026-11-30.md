# Stale records moved to Drive (2026-11-30)

Founder order, 2026-11-30: infra and records the estate does not use are erased at source, kept
off the repo, and backed up to Google Drive. Claim: chidionyema/idp#8910.

Removed from `main` at 064bf0a04e27f9d1c1e58f43333bd7883dd21016 (696 paths):

- `rescued_patches2/`
- `archive/` (including `archive/oke-retired-2026-11-15/`)
- `docs/reference/requirements/founder-requirements-2026-08-24.md`

Backups, in `My Drive/Meridian-Stale-Records/`, each verified by sha256 against the local copy
before the local copy was dropped:

| File | sha256 |
|------|--------|
| `idp-stale-records-2026-11-30-064bf0a04e.tar.gz` | `948e8ab1ebbc4bae99bab048736d425fc22cbbe0295b8847c51439fecf9c32e8` |
| the 39-entry sweep tarball of retired-host references, same folder, identified by this hash | `7d8bc85af9737d69462e020222d9d3283b804d676944ef1be180ab731f93b5f3` |

To read an original, fetch the tarball from Drive and compare its sha256 with the table before
extracting it into its own empty directory. History before this change stays in git
(`git show 064bf0a04e:<path>`); nothing here is current authority.
