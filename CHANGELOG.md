# Changelog

## 0.1.5

### Fixed
- **Sync no longer deletes notes it could not read.** In 0.1.4, a synced note over 512 KiB, a note in a folder that could not be listed (permissions, busy or I/O errors), or a hidden/non-text file already in the vault could be treated as deleted locally; after a successful sync the cloud copy could then be removed. A deletion is now written only when the file is confirmed absent (`lstat` → `ENOENT` and its folder can be listed). Otherwise the previous synced copy is kept and a warning is printed.
- Oversized files are no longer re-written or turned into conflict copies on every sync; the disk file is left alone and the previous synced version stays in the vault.
- A missing `~/ownmem/memories` folder (unmounted drive, moved folder) is never taken as "everything was deleted".

### Added
- **Mass-delete guard:** one sync applies at most 20 local deletions (or 20% of tracked files, once at least 5 would go). Larger deletions are held back with a warning; run `ownmem sync --allow-mass-delete` if you really deleted them.

If you used auto-sync on 0.1.4: update with `npm install -g @ownmem/cli@latest` (or `ownmem update`).
