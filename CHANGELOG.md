# Changelog

## Unreleased

### Security

- Fix several security issues.

### Changes

- SQL has the same functions on both engines, and `median` and `stdev` besides on the WebAssembly engine and in the web demo. Nineteen others that came with the WebAssembly build, and that the native engine never had, are gone: `atn2`, `charindex`, `cot`, `coth`, `difference`, `leftstr`, `lower_quartile`, `mode`, `padc`, `padl`, `padr`, `proper`, `replicate`, `reverse`, `rightstr`, `square`, `strfilter`, `upper_quartile` and `variance`. A query or a view that calls one of them now fails on both engines.
- An export over an existing file keeps who may use that file. Where a new file could not keep that, the export is written into the existing one; if that fails half way, a complete copy is kept and the message says where. On Windows, a file with permissions of its own that your account may not write is no longer replaced.
- A table export shows how many rows and how much it has written. An export to this computer stops with an error before it takes the last free space of the drive: 64 MiB, or a tenth of what was free when that is less.
- Save As to a new name is refused where a `-journal` or `-wal` file of that name is already there.
- A database on a file system that takes no writes, and one on a remote or virtual file system beside a journal of an unfinished transaction, open read-only. Save As writes a copy that opens for edits.

### Fixes

- An earlier version of a database opened from Git shows that version, read-only.
- On the native engine on macOS, Save As to a new file on an exFAT or FAT32 drive works. It always failed there.
- An edit of a JSON cell in which an object names a key twice keeps the whole text that was typed.
- In a table with a generated column named `rowid`, an edit changes only the row it was made in.
- Unsaved edits are restored after a restart whatever the names of the table's columns are. Where a backup of unsaved edits cannot be read, the saved database opens read-only with a message, and the backup is kept.
- With `sqliteExplorer.fileOperations` set to `web`, saving a cell to a file works in VS Code on the desktop, through its own dialog.

## 1.9.2

### Security

- Fix several security issues.

### Features

- The Export dialog has a **Copy for Spreadsheet** button. It copies the selected cells, or the selected rows with their column names, as tab-separated text for pasting into a spreadsheet. Tabs and line breaks in text become spaces, so that each value pastes into one cell, and text that a spreadsheet would read as a formula gets an apostrophe in front, so that it pastes as text. A BLOB is copied as `[BLOB]` and NULL as an empty cell.
- An edit, undo or redo stopped at the time limit for edits can be run again without one. That limit is 30 seconds, or `sqliteExplorer.queryTimeout` where it is longer, and such an edit was rolled back. A dialog now asks whether to run it again without a limit. The edit then runs under a notification whose Cancel stops it and leaves the database as it was before the edit. An undo or redo run again this way keeps VS Code's undo history in step with the database. VS Code for the Web does not offer it.
- In the web demo, the SQL editor has a Cancel query button while a query runs, and closing the editor stops the query. A table export runs without the query time limit and, where the browser lets the demo stop it, shows Cancel beside its status once it has run for a moment.

### Changes

- The WebAssembly engine enforces foreign keys from the open, as the native engine does, so an edit that breaks a foreign key fails on both engines and changes nothing. Settings can turn foreign keys off for the session, and a save keeps that setting.
- A delete from a table that an ON DELETE CASCADE, SET NULL or SET DEFAULT action reaches goes through, with undo, where it changes no rows but the ones it deletes, on both engines and in the web demo. Where it would change another row, it is refused as a whole with a message, and nothing changes. A key edit that an ON UPDATE SET NULL or SET DEFAULT action reaches follows the same rule. Before, the native engine refused every such delete and key edit.
- The tables SQLite keeps for a virtual table, such as the shadow tables of an FTS5 index, are read-only in the grid, which says why: a change made to them directly leaves the virtual table out of step with them. Import does not offer them, and the SQL editor changes them as before.
- Some databases that could not be opened for editing now open read-only, with a notification that says why. Save As writes a copy that opens for edits, and Save As over the database itself is refused with the reason:
  - On the desktop, a database whose rollback journal holds a transaction that was not finished now opens with the WebAssembly engine, as it was before that transaction. SQLite Explorer copies the file and its journal into a folder of your own and rolls the copy back, as SQLite would roll back the file. Before, the WebAssembly engine refused such a database. A journal that ends in a record of a transaction across several databases is handled the same way.
  - In VS Code for the Web, a database whose rollback journal holds a transaction, or whose journal the web cannot read, opens read-only from its main file, with a notice that it may be part way through a transaction.
  - In a remote or virtual workspace, a database whose file system marks it as a link opens read-only. A file system that follows the link without marking it opens the database for edits as before.
- On Linux, a large file opened page by page through a link whose target's `-wal` holds changes opens as a read-only snapshot of its main file, with the notification that the WAL changes are not shown, as a smaller file does.
- When the native engine does not use a file beside a database and the database opens read-only without the changes in its write-ahead log, the notice now says how to open it for editing instead of advising a checkpoint. A table export of a database opened without those changes, and Save As where it is offered, now ask before they write a copy that leaves those changes out.

### Fixes

- On Linux, a save onto a database on an SMB (CIFS) share no longer risks leaving no file under the database's name. Tested with kernel 6.8 (Ubuntu 24.04) against Samba 4.19.5, a save that renamed its copy onto the open database left no file there once it closed. In 1.9.1 that happened to saves on the WebAssembly engine and to Save As on both engines. With kernel 7.2 against Samba 4.17, the file was kept. Such a save now writes the database in place, so the file keeps its identity and its permissions, and then waits about 2 seconds for the server to settle the file's times, so each save there takes about 2 seconds longer. Where it cannot write in place (the share shows the file read-only to your account, or the system does not show file locks), the save is refused before anything is written, and the message says to use Save As to a new file. NFS v3 and v4.2, sshfs and rclone mounts replaced the file safely in the same tests and are unchanged.
- On Windows, saving a database on a FAT or exFAT drive works after the first save. Windows gives a file there a new number when a rename moves it, so the second save of a WebAssembly document failed as changed on disk, a large file opened page by page became read-only after its save, and so did a Save As onto an open document.
- After Save, Undo and a new edit, the tab shows unsaved changes. Before, it showed none, so closing it asked nothing, the edit of a WebAssembly document was lost, and File: Revert did nothing.
- An Undo or Redo that fails shows its error and keeps VS Code's undo history. Before, VS Code dropped the document's whole undo history and showed the tab without unsaved changes, so closing it asked nothing.
- Undoing a column drop puts back each column's declared type and stored name as they were, and the table's `sqlite_stat1` rows. Where those rows do not fit the undo memory, ANALYZE computes them again. Undo also works beside rows that the table's CHECK constraints refuse, where a definition is stored with a final semicolon, and where the table's schema text is not UTF-8. After a column-drop undo or a history replay is stopped, the connection's foreign-key and ALTER TABLE settings are restored. A column drop is refused before anything changes in two cases: a NOT NULL column holds NULL, which only an edited schema can leave, or a key column of a WITHOUT ROWID table has a name that is not UTF-8.
- On the native engine, a view preview is read within the same limits as on WebAssembly. A preview of values too large for one response is refused with the same message. An ordinary preview runs its view once.
- A save that starts a helper process waits for it without blocking the extension host, so VS Code stays responsive while the save runs. A helper that has not finished in 20 seconds is ended, and the save fails.
- Ctrl/Cmd+C of several cells or of rows keeps each value in one cell when pasted into a spreadsheet: a value that holds a tab or a line break, or starts with a double quote, is copied in double quotes. A copy of a range turned tabs and line breaks into spaces, and a copy of rows wrote them as they were.
- A SQL export writes a REAL negative zero as `-0.0`, so that it keeps its sign when the export is run, also in the web demo. SQLite writes it as `0.0`, which the export copied.
- On the native engine, after a File Revert that the engine did not answer in time, an edit made right away no longer fails with "database is locked", and closing the file no longer leaves behind the empty `-wal` and `-shm` files that opening it created.

### Runtime

- Update SQLite to 3.55.0 on both engines. The native runtime is now the txiki.js fork's commit `39192544`, and the WebAssembly runtime is built from the SQLite 3.55.0 amalgamation.
- A package for Windows on Arm (`win32-arm64`) carries the x86_64 runtime, which Windows 11 on Arm runs under its x64 emulation, and uses it only to save. The native engine is not used there. Where the runtime cannot be started, as on Windows 10 on Arm, saves work as in the universal package.

## 1.9.1

### Performance

- Editing many cells at once in a WITHOUT ROWID table is several times faster on both engines. In a local test against 1.9.0, a batch edit of 5,000 cells in one column took about 0.1 seconds instead of 0.6 to 0.7 on WebAssembly, and about 0.15 seconds instead of 1.9 on the native engine. Undo and redo took as long as before, and tables with a rowid are unchanged.

### Fixes

- Undoing an import or an added row, and redoing a row deletion, no longer removes a row whose REAL zero changed sign outside SQLite Explorer. SQL compares 0.0 and -0.0 as equal, so in a column without a declared type, which keeps the sign, such a row was removed as if it had not changed. These now fail with "Row changed outside SQLite Explorer history", as an undo or redo of a cell edit already did.
- An import of 100,000 rows now fits the default undo memory limit (`sqliteExplorer.maxUndoMemory`, 50 MiB) unless its rows are wide. Every row's undo record held its own copy of the table's column list with each value's storage class, so a five-column import counted 53.6 MB and was refused. The rows now share one copy: the same import counts 21.4 MB and holds about 30 MB of memory instead of 72 MB or more. An import that still does not fit says how many of its rows did and names the setting.
- Deleting rows shares the same lists, and each row is now counted against the undo memory limit as it is read, where an estimate made before reading decided alone: 100,000 rows of ten columns can be deleted at the default limit instead of being refused, and a delete can no longer take a little more than the limit. Rows with much text outside ASCII can still be refused before they reach it, because that estimate counts such text at more than its size.
- Hot-exit backups write each of those lists once: the backup of an unsaved 100,000-row import of ten columns is 26 MB instead of 68 MB. A backup written by this version cannot be restored by 1.9.0 or earlier, so do not downgrade with unsaved changes in a window you mean to restore.

### Runtime

- Update the native runtime to the txiki.js fork's commit `bb489f88`, which checks more of the SQL it is asked to run and has every upstream txiki.js change through `c13adc66`.
- Build the WebAssembly runtime from sql.js 1.17.0 (fork commit `d3a01b8`). The engine passes every integer to it in a form it already bound exactly, so stored values do not change. The browser extension is 16 KB larger, for the table of SQLite's constants that sql.js now carries.

## 1.9.0

### Security

- Fix security issues that affect some saves. Details will follow in a security advisory.

### Features

- The WebAssembly engine opens R*Tree tables and has SQLite's math functions `ceiling`, `ln`, `log(B,X)`, `log2`, `mod`, `pow` and `trunc`, as the native engine does. Its runtime is now built from sql.js 1.16.0, and `sqlite3.wasm` is 25 KB larger, 11 KB compressed.
- On Linux, the native engine runs on glibc 2.28 and later. The bundled binaries needed glibc 2.38, so on Debian 12, Ubuntu 22.04, AlmaLinux 8 and many dev containers the extension used WebAssembly, with its 200 MB file limit. The new binaries were started on those three systems.
- A database with FTS3 or FTS4 tables opens with the WebAssembly engine on desktop, where those tables work. The native engine leaves both modules out, and such a database did not list its tables there. The file stays on the native engine when it is larger than `sqliteExplorer.maxFileSize`, when its `-wal` file holds changes, or when the WebAssembly engine cannot load its schema. Its other tables open there, and the SQLite Explorer output channel says which tables cannot be read and why. A backup of unsaved edits reopens on the engine that wrote it.
- The native engine reports SQLite's own error messages, such as "no such table: orders" or "UNIQUE constraint failed: users.email", as the WebAssembly engine does. It reported only the generic text of each error's code, such as "SQL logic error" or "constraint failed".
- The web demo filters across all columns and sorts tables the same way as the extension.

### Changes

- Math functions on the WebAssembly engine give SQLite's own results, as on the native engine and in the sqlite3 shell. `log(X)` is the base-10 logarithm, where it was the natural one. `ceil` and `floor` return REAL for a REAL argument and `sign` returns INTEGER. A text or BLOB argument that is not a number gives NULL, where it was read as 0. The functions only sql.js has, such as `median` and `stdev`, are unchanged. Compared with the native engine on macOS arm64 over 1,081 calls, 38 results still differ, each within 2 units in the last place of a trigonometric, exponential or logarithmic value.
- A database that uses a math function in an index or a generated column opens on the WebAssembly engine, and every table reads. Before, such a database did not open there, or opened and failed changes with "unknown function". Functions whose result cannot differ between math libraries (`floor`, `ceil`, `ceiling`, `trunc`, `mod`, `sqrt`, `sign`, `pi`, `radians` and `degrees`) work there as on the native engine, indexes included. For the others (`exp`, `pow`, the logarithms, the trigonometric and hyperbolic functions) the WebAssembly math library can differ from a native one in the last digit. That engine therefore does not use an index that depends on one of them (a query scans the table instead), refuses a change that would have to write such an index, and does not modify a table that stores a generated column depending on one. The message names the index or the table, and `PRAGMA integrity_check` cannot run on such a database there. Deleting a row from a table with a stored `ln`, `log2` or `pow` column worked before and is now refused, because the deletion could not be undone. The native engine reads and writes these databases as before.
- On the native engine, views and triggers that write a string in double quotes, such as `WHERE status = "open"`, work as they do on WebAssembly and in the sqlite3 shell. In 1.8.3 a view written that way stopped the native engine from listing the database's tables, and an edit that fired such a trigger failed. The cost is SQLite's usual one: a misspelled column name in double quotes is read as text instead of failing with "no such column", in the query console as well.
- Edits no longer silently delete rows in tables whose schema declares `ON CONFLICT REPLACE`. An import, added row, cell edit, undo or redo that collided with another row's unique key deleted that row, and undo could not bring it back. These edits now fail with the constraint error and change nothing. A write that `ON CONFLICT IGNORE` used to skip without notice now fails as well, and a NULL written to a `NOT NULL ON CONFLICT REPLACE` column fails instead of taking the column's default. The web demo follows the same rule.
- Wide tables show fewer rows per page, so their values arrive whole up to about 67 bytes, enough for a UUID. A page now holds at most 250,000 values, counting each table row's rowid. The chosen size still applies up to 49 columns at the default 5,000 rows; a 100-column table shows 2,400 rows per page, a 200-column table 1,200 and a 500-column table 400. In 1.8.3 at the default size, a page of 200 columns of 20-byte values failed with "Cell containment cannot fit this page". The Rows selector keeps the chosen size and shows a lowered one beside it.
- Query console parameters bind as SQLite reads the same number in SQL. Digits alone are an INTEGER across the 64-bit range, and a fraction or exponent makes a REAL. Before, a whole number past 2,147,483,647 was bound as REAL, `1.0` and `1e3` were bound as INTEGER, so `? / 2` divided as integers, and an integer past 2^53 was refused.
- A save tries again for up to 0.6 seconds when another program reads the database at the same instant. That is a save on the WebAssembly engine, of a database opened page by page, or a Save As over an existing file. On the native engine, an edit waits as long for another program that is reading, and a page read for one that is committing a write. These failed at once with "Cannot acquire the exclusive SQLite lock" or "database is locked", although the other program was done a few milliseconds later. A program that keeps the database locked still stops them, and the error then comes 0.6 seconds later. A native edit made while another program has a write transaction open still fails at once.
- An import writes one line per batch to the SQLite Explorer output channel. It wrote one line per row, with the row's values.

### Performance

- Fetching a table page takes a tenth to a third as long on both engines. In a local test against 1.8.3, fetching a 5,000-row page took 15 to 21 ms instead of 60 to 67 at 11 columns and 41 to 51 ms instead of 339 to 359 at 51 columns on WebAssembly, and 19 to 23 ms instead of 97 to 111 and 48 to 55 ms instead of 447 to 473 on the native engine. These times end when the extension host has the page, before it reaches the grid. Later changes in this release made pages faster again: pages that hold REAL values by 1.6 to 2.7 times on both engines, and every page on the WebAssembly engine in desktop VS Code by a quarter to a third. On the native engine, a page holding TEXT that is not plain UTF-8, or one that would pack to more than 32 MB, is read a second time and takes about a fifth longer than it would without packing. Databases stored as UTF-16 keep the previous SQL.
- Query console results come back about 40% faster on both engines. In a local test against 1.8.3, a 1,000-row result with 50 columns took 14 ms instead of 23 on WebAssembly and 17 ms instead of 30 on the native engine.
- Sorting a table on a column without an index is faster on both engines. A sorted page sorts only that column and the rowid, then reads its own rows. In a local test on a million-row table with 51 columns, the first sorted page took 174 to 205 ms instead of 345 to 381 on WebAssembly and 215 to 232 ms instead of 298 to 305 on the native engine, and jumping to a page 50,000 rows in took 0.4 to 0.5 seconds instead of 1.6 to 1.7 and 0.4 seconds instead of 1.0 to 1.1. Pages sorted on an indexed column took the same time as before. Views, WITHOUT ROWID tables and virtual tables keep the previous SQL.
- Filtering a table across all its columns is faster on both engines. In a local test on a million-row table of 10 columns, one table page for text that no row contained took 183 ms instead of 414 on WebAssembly and 230 ms instead of 325 on the native engine. Matches are the same as before. Databases stored as UTF-16 keep one LIKE per column.
- On Linux, the native engine reads a database on a local disk through a memory map, up to its first 256 MB. In a local test in a Linux arm64 virtual machine, on a 99 MB table of a million rows, counting the rows took 2 ms instead of 17, and showing the first page of a freshly opened database and counting it took 26 ms instead of 45. A 1 MB database was no faster. Tools that show a process's resident memory count the mapped pages for the worker. Databases on network shares, FUSE mounts, 9p mounts and removable FAT, exFAT or NTFS drives are read as before. macOS and Windows are unchanged.
- The grid counts rows less often. It no longer counts separately when the first page holds every row, as for a table smaller than a page or a filter that matches fewer rows. After a cell edit, or its undo or redo, it keeps each table's row count when the database has no triggers and no virtual tables. After a Tab-committed edit, an inserted row, deleted rows or cleared cells it requests its page once instead of twice.
- CSV and JSON imports insert up to 500 rows per engine call instead of one. In a local test a 100,000-row import took 2.5 seconds instead of 89 on the native engine and 1.4 seconds instead of 21 on WebAssembly. Undoing and redoing imported or deleted rows is faster too.
- Undoing and redoing a multi-cell edit is about four times as fast on WebAssembly and about three times as fast on the native engine. In a local test on 5,000 cells in one column, undo took 33 to 34 ms instead of 144 on WebAssembly and 45 to 47 ms instead of 150 to 154 on the native engine.
- Table exports to CSV, JSON and SQL run about twice as fast on both engines. In a local test against 1.8.3, exporting 100,000 rows of 11 columns took 0.5 seconds instead of 1.0 to 1.1 on WebAssembly and 0.6 to 0.7 seconds instead of 1.2 to 1.3 on the native engine. The files are byte-for-byte the same.
- Exporting a table that has a BLOB column as SQL or JSON no longer reads each BLOB with its own requests. In a local test, exporting 20,000 rows with a 16-byte BLOB column as SQL took 67 ms instead of 10.1 seconds on the native engine and 53 ms instead of 1.2 seconds on WebAssembly.
- Exporting a view reads its rows in batches instead of one row per request. In a local test, exporting a 100,000-row view as SQL took 0.7 seconds on the native engine, where 20,000 rows took 4.1 seconds before, and 0.13 seconds instead of 1.2 on WebAssembly.
- Scrolling and loading tables with 100 or more columns is faster. The grid builds only the columns near the viewport, plus pinned columns. In headless Chromium with 1,000-row pages, moving the rendered window while scrolling took about 3 ms instead of 22 at 200 columns, 59 at 500 and 113 at 1,000. Tables with fewer than 100 unpinned columns render as before. VS Code's webview was not measured.
- Scrolling with many cells selected is faster. In headless Chrome, with 100,000 cells selected in a 200-column table, a vertical step took 1.6 ms instead of 32.5 and a horizontal step 5.7 ms instead of 34.3.
- The web demo's worker reads a table page about 40% faster, measured under Node; a browser was not measured. In headless Chrome, the demo's size check on a received 5,000-row, 51-column page took 4 ms instead of 18.

### Fixes

- Harden the read-only boundary of the SQL query console and of the extension's own reads, on both engines and in the web demo. Details will follow after release.
- Harden how a save writes its temporary copy of the database. Details will follow after release.
- Harden how edits, deletes and exports find their row in files with an inconsistent schema. Details will follow after release.
- The native engine works on VS Code 1.139 and later. There every database waited 30 seconds to open and was then opened with WebAssembly, with its 200 MB file limit, because those versions write their requests to the engine in a newer format than the bundled engine reads. The extension now writes these requests itself, in the format the engine reads, so a later VS Code cannot change them. A request the engine cannot read fails at once, and the SQLite Explorer output channel says why. In 1.8.3 too.
- In VS Code for the Web, and in other workspaces that are not local folders, saving a database clears the unsaved mark, and the file is no longer removed for a moment during the save. Since 1.7.2 such a save renamed a temporary copy over the database, which VS Code carries out by deleting the destination first. The database is now written in place once a complete copy exists beside it. If the write fails, the error names the copy.
- On Windows, a save that fails because another program has the database open says why, and what to do. It showed "EPERM: operation not permitted, rename" with the path of a temporary copy. The file is left unchanged, the edits stay in the editor, and saving again works once the other program closes the file.
- On Windows, a database on a path longer than 260 characters can be saved by the WebAssembly engine and by Save As over an existing database. The save failed with "Cannot acquire the exclusive SQLite lock".
- On Windows, a database that the WebAssembly engine opens page by page (200 MB or more) can be saved when its file ID has the top bit set. The save refused such a file with "Malformed paged writable snapshot". On the test machine 8 of 2,223 files in the temp folder had such an ID.
- On Windows, a save no longer writes "parent-directory durability could not be confirmed" to the SQLite Explorer output channel. Windows cannot flush a folder, so the line appeared although nothing had gone wrong.
- Viewing a WAL-mode database with the native engine leaves its folder as it was found. The engine was killed when an editor closed, which left the `-wal` and `-shm` files its own open had created. A database that arrived with a `-wal` file, or that was edited, keeps its files exactly as they are.
- On the native engine, a table page, row count or query that runs past the time limit fails with a timeout and the database stays open. The limit is `sqliteExplorer.queryTimeout`, as on WebAssembly. For table pages, row counts and the extension's own queries it was a fixed 30 seconds, and reaching it stopped the engine's process: every later action failed with "Native worker not running" until the file was reloaded. A hand-edited setting above its maximum of 600,000 is read as 600,000. Edits, undo, redo and imports keep their fixed 30 seconds per step. In 1.8.3 too.
- On WebAssembly, a read that `sqliteExplorer.queryTimeout` allows to run longer than about 58 seconds no longer fails with "Invocation timeout". The extension host waited a fixed 60 seconds for its worker whatever the setting said.
- When the native engine cannot start, the SQLite Explorer output channel says why, with what the process printed, before falling back to WebAssembly. A start that received malformed output from the engine no longer waits forever.
- When the native worker sends a response that cannot be decoded, the pending operation fails at once and the worker stops. The operation used to wait for the query timeout.
- On the native engine, editing several cells at once, or deleting several rows, no longer stops the engine when the rows hold large values. A reply over 64 MB stopped the engine's process, and a 70 MB value in a row of the batch was enough at the default limits. Large values are now read separately. A single value over 63 MB cannot be part of such an edit or delete and is refused by name before anything is written.
- A database with a virtual table whose module the engine does not have lists its tables, and its other tables open. One such table made the table list fail, so no table of the database opened. That table itself still cannot be opened.
- Typing in a filter and then double-clicking a cell no longer saves a half-typed value. The filter's reload took keyboard focus back when it finished, which closed the cell's editor and saved whatever it held. In 1.8.3 too.
- The grid shows the rows it has loaded after an edit ends. Rows that arrived while a cell editor was open were kept back, and a small page was then never redrawn, so the next editor, copy or selection could read another row than the one on screen. An editor also no longer opens when the row under the click has changed since it was drawn. In 1.8.3 too.
- Editing a cell that holds a JSON object keeps its numbers exact. Saving a change to one member rounded integers past 2^53 elsewhere in the value, such as IDs in an array nobody touched. On both engines and in the web demo; in 1.8.3 too.
- On WebAssembly, closing VS Code with more than 100 unsaved edits no longer loses them. The edit history dropped its oldest entries even when they had not been saved, so restoring the backup failed and the database reopened read-only without any of the edits. The history now keeps every unsaved edit. Once unsaved edits fill `sqliteExplorer.maxUndoMemory`, further edits wait for a save and a warning says so. In 1.8.3 too.
- With `sqliteExplorer.instantCommit` on, reopening VS Code restores the unsaved edits its backup holds. The restore skipped the backup whenever instant commit was on.
- On the native engine, File: Revert says so when it cannot restore the saved database, and changes nothing. After more unsaved edits than the undo history keeps, Revert undid only the edits still in the history, without a message. Undo of an edit that has left the history now says so as well.
- The tab stays marked as unsaved when Undo stops at a change it cannot undo, such as a persistent PRAGMA.
- Undo and redo of added and deleted rows work in full-text search tables. Undoing an added row in an FTS5 table failed with a conflict, and putting a row back failed with "SQL logic error" in FTS3, FTS4 and FTS5 tables. Contentless and external-content FTS5 tables still refuse these operations with an error.
- Rows can be added to and deleted from tables with 996 or more columns. Both failed before anything was written, because row history joined every column into one expression, which SQLite refuses past a depth of 1,000.
- Undoing a column drop puts each value back exactly, into its own row. In a column without a declared type, a REAL such as 5.0 came back as INTEGER, an integer past 2,147,483,647 as REAL, and TEXT that was not valid UTF-8 got replacement characters. In a WITHOUT ROWID table on WebAssembly, a key past 2^53 or a TEXT key with a leading byte order mark sent its value to another row or left it NULL. A table with a key that no string reproduces now refuses the drop. In 1.8.3 too.
- In VS Code, pinned rows stay pinned after an edit, an undo or redo, an added row or a deleted row. Each of these reloads the grid, and the reload cleared every pin. Reloading the database or switching tables still clears pins.
- In the web demo, a row whose id was just edited can be edited, pinned and selected straight away.
- A file dropped on a cell while the table is reloading, as it does for a moment after every edit, now says in the status bar that it was not uploaded and to drop it again. The drop was ignored without a word.
- Undo pressed again right after it cancelled a file drop now undoes the edit made before the drop.
- Closing a database editor while it is still loading or saving something no longer shows "An unknown error occurred".
- A whole number past 2,147,483,647, such as a millisecond timestamp, is stored as INTEGER when it is typed into a cell, entered in a new row or imported from JSON. Both engines stored it as REAL in an untyped or BLOB column, and a JSON import into a TEXT column stored `'1730000000000.0'` instead of `'1730000000000'`. `3000000000.0` or `1e10` typed into an untyped column is now INTEGER too, as `5.0` already was. In the web demo as well.
- Undo and redo keep such a number as INTEGER in a column without INTEGER affinity. Both engines wrote it back as REAL, so undoing the delete or edit of such a row failed with "Row changed outside SQLite Explorer history" and changed nothing. In 1.8.3 too.
- The native engine stores whole numbers as INTEGER when other values in the same write are fractional or past the 32-bit range. A whole number such as 28 could reach SQLite as 28.0, so a column without a declared type held a REAL and a TEXT column held `'28.0'`. Imports, added rows, multi-cell edits, query console parameters and cell undo and redo were affected. Values already stored are not changed.
- The native engine can undo and redo edits whose history was recorded with WebAssembly, as after a restored backup. It refused such an INTEGER value with "Invalid bound parameter type".
- REAL -0.0 keeps its sign. On WebAssembly, undoing an edit of a cell that held it failed with "Cell changed outside SQLite Explorer history", and the backup VS Code keeps for an unsaved database wrote it as 0.
- Paging through a column without a declared type shows every row once when the column holds both integers and text that looks like a number. Rows were skipped or shown twice, and a row with such a key could not always be edited. Columns declared `BLOB` and `ANY` columns of STRICT tables were affected too, as were WITHOUT ROWID tables with such a key. In 1.8.3 too.
- A WITHOUT ROWID table whose primary key is declared with a different collation from its column can be edited and paged. With a `NOCASE` column under a `BINARY` key, `'a'` and `'A'` are different rows, but the grid looked rows up under the column's collation, so edits of either row were refused. A sort on such a column can order rows differently from before.
- On the native engine, rows can be added to and imported into a WITHOUT ROWID table whose primary key has a column named like a whole number, such as `"1"`. The row was refused with an error about text that is not valid UTF-8. In 1.8.3 too.
- Wide pages of views and WITHOUT ROWID tables show SQLite's exact text for REAL values, as narrower pages already did. In 1.8.3 they had it at 450 columns and no longer at 500.
- Going back one page from the last page of a large table is as fast as any other page turn. It fell back to counting rows from the start of the table, which took longer the larger the table. In 1.8.3 too.
- A SQL export of a table with generated columns loads back. Every INSERT named the generated columns, which SQLite refuses. SQL exports now leave them out, as SQLite's own dump does. CSV and JSON exports still carry them.
- A SQL export loads back to the same values. A REAL infinity was written as `Infinity`, which is not SQL, a whole REAL such as 5.0 was written as `5` and loaded back as INTEGER, and TEXT containing a NUL was cut off when a UTF-16 database read it back.
- A one-column CSV export keeps a row whose value is empty or NULL. That row was written as an empty line, which a CSV reader skips. It is now written as `""`.
- Exporting a table refuses a destination that is a database open in SQLite Explorer, or its `-wal`, `-shm` or `-journal` file. A table export could replace the open file with the exported text.
- On the native engine, the `sqlite-explorer.exportTable` command exports every column when it is called without a column list, as on WebAssembly. Such an export failed.
- The query console runs a statement whose parameter is followed directly by a word, such as `1=?AND 1`.
- New Query and Refresh Query Completions work on a database in which one table or view cannot list its columns, such as a view over a dropped table or a virtual table whose module is missing. The SQL editor offered no completions there.
- On the native engine, the SQL editor runs queries on a database that has a table named `pragma_table_info`. Every query there failed with "'pragma_table_info' is not a function".
- Selecting a cell that holds megabytes of text no longer stalls the viewer. The Batch Update field in the sidebar showed the whole value as its placeholder, and the browser laid all of it out. The field now shows the first 100 characters, as the grid cell does. The Add Row dialog shortens a long column default the same way.

### Accessibility

- Keyboard focus stays in the grid when scrolling takes the focused cell out of the rows or columns the grid has built. Focus used to fall to the page, so arrow keys, Enter and Space did nothing until the next click. Tab returns to the last focused cell and scrolls it back into view.
- Keyboard focus returns to the cell when an inline edit ends with Enter or Escape.
- The grid shows a focus ring while keyboard focus rests on the grid itself, as after Page Down scrolls the focused cell out of the rows the grid has built. A mouse click shows no ring.
- Each built row states its position on the page and each built cell its column number, and the table states its row count. The rows and columns the grid leaves out are hidden from screen readers. No screen reader was tested.

### Maintenance

- Update the native engine's runtime to txiki.js 26.11.0, with QuickJS 0.17 and libuv 1.53, and keep SQLite 3.54.1. With that QuickJS, running out of memory ends the engine's process where it used to fail one statement. The Linux binaries are built in manylinux_2_28 containers, and their build fails if a binary needs a newer glibc.
- Rebuild the WebAssembly runtime and the five native query-plan libraries from `src/runtime/query-plan.c` with the functions that table pages and filters use. Schema code such as views and triggers cannot call them.
- Compile those functions with AddressSanitizer and UndefinedBehaviorSanitizer and run them over generated values (`npm run test:runtime-sanitizers`, and on Linux in CI). A second mode injects defects and requires the run to fail on each. A local run of 2.3 million calls found nothing.
- Run the same inserts, edits, deletes, imports, undos and redos on WebAssembly and the native engine side by side on every bundled target (`npm run test:history-fuzz`), and fail if any step's outcome, storage class or stored bytes differ. It found both native number fixes above.
- Stop building and packaging the browser worker bundle, which nothing loaded, and ship the extension icon at 256 by 256 pixels instead of 500 by 500. Each VSIX is 210 KB smaller.
- Ship only the 25 codicons the viewer uses, which makes each VSIX 63 KB smaller. The web demo serves the same icons from its own origin instead of loading the full font from unpkg.com.
- Fail the build when the web demo viewer cannot be bundled. The build used to report success and keep the previous viewer.

## 1.8.3

### Security

- Fix a security issue: a crafted database file could influence the notifications SQLite Explorer shows in VS Code. Update to this version. Details will follow in a security advisory.
- Narrow the native runtime's exception for export snapshots to the one statement that writes the snapshot, on the thread running it. In 1.8.2 the exception covered the connection while an export ran; the worker's statement check and its one-request-at-a-time order kept other SQL from using it.

### Fixes

- Keep TEXT values that contain a NUL character intact. The WebAssembly engine cut such a value short at the first NUL when writing it, for example from an import, and when reading it in the query console; the native engine did the same on some reads. Both engines now read and write the whole value. The grid still shows these cells as bytes on both engines; in tables with more than 999 columns it checks only the key columns, so other columns show such a value as text. A row whose WITHOUT ROWID primary key contains NUL stays read-only, and the reason now says so.
- Store TEXT that contains an unpaired surrogate, such as half of an emoji left by a truncated string, whole in the WebAssembly engine. When a multibyte character followed it, the end of the value was cut off. The stored bytes now match the native engine's.
- When the native engine fails to write a copy of the database, for Save As or an export, the error now gives SQLite's message instead of the generic text for its error code, such as "SQL logic error".

### Maintenance

- Update the native runtime and the WebAssembly build to the fork commits with these fixes (txiki.js `b45ac83`, sql.js `35ac205`). The runtime also resets a statement whose rows fail to convert, instead of leaving it running, and checks every step of that conversion; SQLite Explorer's worker finalizes its statements, so it was not affected.
- Run the native ATTACH, DETACH and VACUUM INTO fuzz on all five native targets in CI (`native-fuzz.yml`). Its run against this release's runtime generated 40,000 statements, 39,990 of them distinct, and found no attached database or file write on any target.

## 1.8.2

### Security

- Update both bundled SQLite engines to 3.54.1, from 3.49.1 (WebAssembly) and 3.51.2 (native). This fixes an FTS5 out-of-bounds access that a crafted database can trigger (CVE-2025-7709, WebAssembly engine), FTS5 heap overflows reachable through SQL while defensive mode is off, which both engines leave off (CVE-2026-11822 and CVE-2026-11824, both engines), and an integer overflow reachable through SQL (CVE-2025-6965, WebAssembly engine). 3.54.1 rather than 3.54.0 because 3.54.0 has a heap overflow on 32-bit builds, which includes WebAssembly.
- Refuse SQL-level `ATTACH` and `DETACH` on the native engine, so SQL sent to the native worker cannot open, read or write another database file. The bundled runtime enforces the same rule in C, independent of the worker's statement check, and allows only the snapshot file of a running export.
- Refuse SQL-level `VACUUM INTO` on the native engine, which could create a copy of the open database at any path, even from a read-only connection. Exports keep using it for their own snapshot file.

### Changes

- SQLite 3.54 writes some REAL values as text with up to 17 significant digits, for example `9.6529377952984946e+282` instead of `9.6529377952985e+282`. The grid and exports show SQLite's text where JavaScript would render a REAL differently.
- The WebAssembly engine includes upstream sql.js fixes for SQL larger than the WebAssembly stack, statement iterator cleanup, error messages thrown by user-defined functions, aggregate initialization over zero rows, and isolated SQL names and function registrations.

### Maintenance

- Resolve all open Dependabot alerts in build tooling and website dependencies. None of the affected packages ship in the extension.
- Package with `@vscode/vsce` 4.0.0, from 3.9.2. The six VSIX packages contain the same files as before.
- Make the WebAssembly and query-plan runtime build reproducible with the pinned toolchain (Emscripten 5.0.0 and the official Zig 0.16.0 release): a rebuild from any directory produces identical bytes, and the builder refuses other Zig distributions, whose Linux libraries differ.
- Link the SQLite Explorer desktop app from the README.

## 1.8.1

### Fixes

- Open FTS5 index and configuration shadow tables using their declared primary keys when they have no rowid. Apply the same storage check to pagination and row counts.
- Make the web demo's SQL Query button open a browser SQL editor with bounded read queries, positional parameters, and exact integer results. Support read-only databases and clear results when the database reloads.
- Version the web demo's viewer, worker, and SQLite runtime together so cached assets from an older deployment cannot break database opens. Apply immutable caching only to matching asset revisions.

### Maintenance

- Add FTS5 shadow-table identity, pagination, and row-count regressions. Update the demo-refresh test's DOM stub so viewer initialization completes.
- Refresh extension tooling and website dependencies, including React 19.3. Use the Node.js version in `.nvmrc` for CI and release packaging to meet the updated publishing tools' requirements.

## 1.8.0

### Features

- Add a SQL workspace for read queries, saved `.sql` files, schema completions, positional parameters, and session history. Results open in bounded documents with atomic CSV export; a database-specific SQL Query button reuses the result editor group.
- Add Explain Query Plan for native and WASM databases. Plans use the original SQL and parameters, include TEMP objects and pending schema changes, and enforce compilation and output limits inside SQLite.
- Add CSV/JSON import with preview, column mapping, cancellation, transaction rollback, and guarded Undo/Redo. Desktop and remote imports support up to 64 MiB, 100,000 rows, 256 columns, and 2,000,000 fields, within the existing cell-edit and undo-memory budgets.
- Add literal defaults and WITHOUT ROWID to Create Table, with Undo/Redo. Import previews show destination defaults; batch edits, clears, and deletes affecting more than 1,000 cells or rows require confirmation.
- Add a read-only paginated viewer for oversized raw cell content: 64 KiB text pages, 16 KiB Hex pages, and complete stored-byte downloads. TEXT downloads and BLOB Load more preserve exact bytes, including UTF-16 databases.
- Open complete values in the selected format, including read-only Hex dumps and signature-verified MP4/WebM snapshots in VS Code's video viewer. Provide complete PDF downloads, explicit decoding fallbacks, and audio seek controls.

### Fixes

- Keep native Run Query cancellable with TEMP objects or pending transactions, and bind query headers and results to one SQLite snapshot across external schema changes.
- Refuse query and cell exports to missing SQLite sidecars through directory or database-file aliases. Pin new export destinations to the resolved parent directory.
- Refresh stale exact page counts after external row deletions and before Last navigation. Download generated TEXT cells through the stored-byte path while keeping them read-only.
- Allow native database opens above the default 200 MB file-size limit without a configuration change. Keep the limit for WASM fallback and buffered database copies.
- Batch native Undo/Redo reads and guarded writes while preserving conflict detection and rollback. Avoid repeated grid scans and duplicate in-flight table refreshes after batch updates, and retain refresh errors instead of reporting false completion.
- Cancel an in-progress native Explain without closing its primary connection or losing TEMP objects and pending transactions. Expected Run/Explain cancellation no longer displays an error notification; SQL failures and deadlines remain visible.
- Reject CSV/JSON sources changed during reading and destination schemas changed after preview. Schema validation and import commit share one snapshot, including changes made by another SQLite connection.
- Refresh already-open Save As destinations, including file and directory symlinks. Close all destination handles before replacement, refuse dirty WASM aliases, and reopen each document with the replacement bytes and fresh history.
- Restore applied unsaved Undo after hot exit and save the correct inactive WASM document during auto-save. Surface auto-save failures without losing dirty edits or newer retry requests; superseded saves count as cancellation.
- Clear the dirty marker after Reload without writing the database or saving unrelated documents. Discarded Undo/Redo callbacks cannot replay old data or dirty the new checkpoint.
- Detect externally replaced native databases before edits fail with misleading read-only errors, and offer Reload Database recovery. WASM saves reject conflicting file generations while keeping unsaved edits available through Save As. Ordinary SQLite writes and verified metadata-only changes remain usable.
- Fix Windows paged saves blocked by the extension's own file handles. Preserve atomic replacement, retryable unsaved edits, OS read-only permissions, and configured file-size limits; retry size-limit refusals in the same editor after the setting changes.
- Recover native transactions when an external reader blocks commit. Nested operations preserve the caller's transaction; failed recovery invalidates the connection and history until Reload. Release idle auxiliary readers when changing journal mode without weakening active snapshot or external-reader locks.
- Preserve WASM connection PRAGMAs across saves. If policy restoration fails, retain unsaved data and refuse further SQL until restoration succeeds.
- Preserve exact INTEGER values through Undo/Redo and keep batch history in the host so JSON transport cannot strand a committed edit. Native parameter binding retains single NULL, BLOB, and empty-BLOB values, including prepared-statement reuse.
- Restore original JSON TEXT bytes during patch Undo/Redo while preserving unrelated concurrent edits. Reject stale WASM view drafts before modifying their in-memory definitions.
- Pair saves started during import with the completed import checkpoint, and undo imported foreign-key children before their parents. Disposed WASM workers reject new calls immediately so import cleanup does not wait through RPC timeouts.
- Confirm replacement consistently for Save As, table/query exports, and cell downloads. Export and download writers recheck the destination before atomic replacement.
- Refresh visible editors independently of suspended siblings and propagate asynchronous reply-delivery errors. Clear obsolete schema messages after Undo without replacing in-flight operations, newer feedback, or reopened drafts.
- Preserve grid focus, saved pages, pins, scroll position, collapsed groups, and sidebar width across webview recreation. Fix Tab navigation during refreshes, empty global-filter results, narrow-window controls, and bounded-count row labels; keep focused cells clear of sticky headers and native scrollbars.
- Keep keyboard focus in Create Table and the cell inspector, visibly disable read-only batch controls, show checkbox focus, and allow Escape then Shift+Tab to leave textareas. Restore the cell-editing preference in recreated webviews and preserve SQL-editor focus when opening a view definition.
- Preserve exact Unicode and line endings in selectable TEXT/JSON pages. Keep Hex pages keyboard-accessible with page-local Select All and exact copy; reselecting the active inspector tab no longer reloads it.
- Report actual virtual-file byte lengths for video loading and seeking, preserve the database viewer when opening media, and count expanded Hex dumps against temporary-file quotas. Fileless tabs such as Settings no longer interrupt temporary-file cleanup.
- Keep dropped BLOB labels accurate and make Ctrl/Cmd+Z cancel file preparation without undoing an earlier edit during upload commit. Accept Windows file drops whose URI differs only in drive-letter case.

### Performance

- Display first-page rows before an uncached count finishes. Show unknown totals while counting and retain successful rows if counting fails.
- Avoid Windows WASM wide-grid timeouts by decoding raw-TEXT byte companions into bounded slabs, without changing query deadlines or native transport.
- Keep large cell previews responsive through bounded text pages and static Hex text nodes instead of large accessibility-tree textareas.
- Reduce import copies by reusing matching column mappings and parsed rows, avoiding a second CSV row matrix and a full encoded source copy.
- Use native browser Base64 encoding where available and avoid background timer throttling in the fallback.

### Security and Maintenance

- Sync the patched sql.js and txiki.js forks with upstream and rebuild pinned runtime artifacts. Restore the WASM stack after successful, failed, and cancelled queries; verify primary-connection native cancellation on all five packaged targets.
- Update esbuild, stock sql.js, and website dependencies. Require Sharp 0.35.4 or newer with matching native decoders; update packaging dependencies qs and js-yaml without downgrading Mocha's separate YAML dependency. Add patched-version regressions and retain pinned extension SQL.js/native runtimes.
- Remove the disabled telemetry runtime from extension entry bundles and redundant viewer sources from VSIX packages. Enforce production bundle size and package-content limits.
- Retry inconclusive native cancellation probes within the existing finite budget. Enable interruptible snapshots only after an actual cancellation and a successful connection-health check.
- Add installed-VSIX mouse/keyboard suites for workflows, lifecycle, grid/query actions, cell content, and file/settings cases, using isolated profiles and independent SQLite checks. Add production-adapter large-database characterization and verify the actual VS Code version in desktop tests.
- Exclude archived QA evidence from the extension TypeScript project while continuing to typecheck source and tests.

### Known Limitations

- VS Code can lose hot-exit recovery after a forced extension-host restart during Save Workspace As. Save and close database editors before forcing that restart; see the [upstream investigation](https://github.com/microsoft/vscode/issues/184142#issuecomment-5645116416).

## 1.7.2

### Security

- **Table-browser operations are now pinned to the persistent `main` schema.** A malicious database can no longer use a same-named TEMP table to redirect reads, counts, edits, inserts, deletes, oversized-cell replacement, or history replay away from the table shown in the UI. Raw SQL keeps SQLite's normal schema-resolution rules.
- **Undo and redo fail closed when the database has changed behind SQLite Explorer.** Cell, row, table, column, and view history now records and verifies the relevant storage state before replay. Trigger side effects, unsafe foreign-key actions, substituted row identities, stale schema objects, and concurrent external writes are rejected or rolled back instead of producing partial or misleading history.
- **Native worker and webview boundaries reject malformed or oversized protocol data.** Requests, identities, page bounds, byte containers, error messages, and native response frames are validated and bounded before allocation or display. Worker I/O failures retire the affected connection explicitly instead of leaving requests pending.
- **Hostile identifiers and UI state remain data, not object structure.** Legal SQLite identifiers are preserved exactly, unusable NUL/empty schema names are rejected, and prototype-spelled column names can no longer alter inherited filter or layout state.

### Fixes

- **Ordinary text cells no longer appear falsely truncated.** When the row-count cache is cold and the final page contains fewer rows than the configured page size, SQLite Explorer now refetches against the exact row bound instead of spending the page transport budget on rows that do not exist. Short values render inline rather than as incorrect “too large” placeholders.
- **The full-value flow now returns the full byte-exact value.** Bounded previews, “load more,” and full-content access are separate paths; the full-content action uses a stable cell snapshot or desktop temporary-file flow rather than inheriting the modal preview cap. Split UTF-8 characters, malformed SQLite TEXT, BLOBs, empty quoted identifiers, rowid zero, cancellation, and stale dialogs are handled without truncation or retargeting another cell.
- **Saving is atomic across local files and workspace providers.** WASM and native saves stage a complete SQLite image and replace the destination only after validation. Cancellation, export/write failures, symlinks, WAL activity, destination-generation races, partial provider writes, Save As, instant commit, reload, revert, and hot-exit backup paths preserve the existing database or fail explicitly.
- **Edits stay attached to the row and table the user acted on.** Single, batch, oversized, drag-and-drop, modal, Add Row, delete, reload, and schema operations snapshot their target and reject stale completion. Exact 64-bit identities, INTEGER PRIMARY KEY aliases, composite primary keys, WITHOUT ROWID tables, generated columns, and shadowed `rowid` names are handled consistently by native and WASM engines.
- **Schema changes preserve dependencies and constraints or refuse safely.** Table/column/view history validates current schema state, index references, generated columns, triggers, reverse view dependencies, foreign-key settings, column order, defaults, nullability, and composite primary keys before commit or replay.
- **Exports and downloads report their real outcome.** Cancelled save dialogs no longer claim that an export started, selected rows are emitted in the visual order shown by the grid, oversized cells stay byte-exact, and failed browser downloads revoke temporary object URLs.
- **Grid state survives real-world interaction races.** Overlapping table loads, schema refreshes, reloads, filters, pins, selections, column deletion, batch actions, and drag-and-drop can no longer let an older completion mutate a newer grid. Large selections require bounded confirmation before allocation, and cancelled selections leave the current state intact.
- **Editing semantics are explicit.** Add Row and batch forms distinguish database defaults, empty strings, SQL NULL, JSON patches, and unchanged values; clearing nullable TEXT produces an empty string unless NULL is selected explicitly. Generated columns remain read-only.
- **Column sizing and sidebar state persist correctly.** Final column widths are saved, overflow measurements are invalidated after resizing, and sidebar filtering restores even when no table is selected.
- **Reload and demo lifecycle cleanup is complete.** Reload replaces the active database connection rather than only recreating the webview, waits for admitted saves/mutations, and clears stale history. The web demo rejects pending RPC calls when a worker is retired, propagates initialization failures, and keeps its supported settings aligned with the extension.
- **Date and error rendering cover edge cases.** Unix epoch zero is formatted instead of treated as missing, future timestamps use future-relative wording, and non-`Error` or unstringifiable rejection values produce bounded fallback messages.

### Accessibility

- **Grid, sidebar, modal, CRUD, and batch controls are keyboard and screen-reader operable.** Generated inputs have programmatic labels, table/view rows use native controls, the grid has one roving keyboard entry point, resize handles work from the keyboard, dialogs trap and restore focus, and repeated submissions are ignored while an action is pending.

### Maintenance

- **Adversarial regression coverage now spans the complete native/WASM/UI paths.** The suite exercises atomic persistence, history conflicts, trigger and foreign-key side effects, schema shadowing, exact cell materialization, protocol limits, stale UI operations, accessibility, and web-demo lifecycle behavior against both mocked boundaries and the bundled native runtime.

## 1.7.1

### Security

- **Paged databases can no longer attach another live SQLite Explorer connection.** Host-backed `sql.js` connections now reject named and non-literal `ATTACH` statements before their synthetic VFS filenames can resolve, preventing cross-database reads or writable-overlay changes. Anonymous in-memory scratch databases and normal `VACUUM` operations continue to work.
- **CSV and Excel-compatible exports neutralize spreadsheet formulas.** Attacker-controlled TEXT cells and column headers that begin with formula operators are prefixed safely, including operators hidden behind ASCII or Unicode whitespace, control/format characters, and full-width variants. Numeric negative values keep their numeric meaning.
- **Native IPC typed arrays expose only their own bytes.** Deserialized values now receive exact-extent backing buffers, so callers cannot widen `.buffer` to inspect or modify adjacent values from the same serialized message. The aligned path remains zero-copy and adds no IPC round trip.
- **Runtime artifact refreshes fail closed on provenance and layout.** The sql.js and txiki.js refresh scripts now require the exact successful GitHub Actions run, branch, commit, relative payload manifest, and SHA-256 hashes before writing any destination; symlinked, duplicate, misplaced, missing, or unexpected payloads are rejected.

### Fixes

- **Heterogeneous batch inserts preserve caller order.** Rows with different column/default shapes now execute in the supplied sequence, so trigger side effects and generated row IDs remain correctly ordered while prepared statements are still reused. Prepare, execution, cleanup, and commit failures roll back explicitly without hiding the primary error.

## 1.7.0

### Features

- **Huge databases open instantly.** Databases are now read page-by-page on demand instead of being loaded whole into memory: a multi-gigabyte file opens to a browsable grid in a fraction of a second, with almost no memory use. This applies to the desktop extension and the web demo alike — the old practical size ceiling is gone.
- **Huge databases are editable too.** Files opened in page-on-demand mode can be edited like any other database. Your edits are kept separately while you work — the file on disk is never touched until you save — and only changed pages are transferred from the database worker. To preserve crash safety, saving then reconstructs the complete database in an adjacent temporary file and atomically replaces the destination, so save time, disk I/O, and required free space still scale with the full database size; a warning appears in the output channel for large saves, and the save is refused before writing if the volume cannot hold the temporary copy. Saving keeps the file's permissions and, where the system allows it, its owner; rarely-used system metadata (like macOS quarantine tags or custom ACLs) isn't carried over, and a note appears in the output channel if ownership couldn't be restored.
- **Much smaller downloads.** The extension now ships as per-platform packages: the marketplace automatically delivers the one matching your machine (~3 MB) instead of a single package containing every platform's engine (previously ~19 MB at its worst). VS Code for Web gets a 1.3 MB package.
- **Faster, smoother large tables.** Pages now hold 5,000 rows by default (selectable up to 10,000), jumping to a deep page is as fast as the first page, repeat visits to a table skip the row-count query entirely, and the grid only renders the rows actually on screen — so even maximum-size pages scroll smoothly.
- **Sidebar width is remembered.** Resizing the table list now persists across sessions.

### Fixes

- **Wide tables show their data again.** A 50-column table at large page sizes could render ordinary small values as "TEXT · N bytes" placeholders instead of the actual content; cells now always display inline unless they are genuinely oversized.
- **Undoing a column deletion puts the column back where it was.** Previously the restored column reappeared at the end of the table; it now returns to its original position with its data, type, and constraints intact.
- **Reverting a cell edited in a VS Code tab no longer blanks it.** Editing a cell through "open in VS Code editor" and then reverting the database could replace the original value with NULL. The original value is now restored exactly.
- **Opening the same file in both editor modes no longer risks conflicting edits.** Both SQLite Explorer editor entries now share a single underlying session per file, so two panels can't fight over the same database.
- **Batch update visuals stay consistent.** After a batch update completes, the column header no longer stays highlighted once the selection is cleared.
- **Exports from the web demo no longer lose data.** SQL and JSON exports now carry binary (BLOB) values and text containing NUL characters faithfully instead of silently dropping or mangling them, matching the desktop extension.
- **Exports preserve SQLite TEXT that is not valid Unicode.** These values no longer abort the whole export: SQL emits the byte-exact `CAST(X'…' AS TEXT)` form, JSON emits a typed `$sqliteExplorerTextBytes` object with encoding and Base64 data, and CSV/Excel emit the same metadata in a tagged scalar.
- **Deleting a column in the web demo preserves the rest of the table.** The demo previously rebuilt the table in a way that could silently drop constraints, indexes, and triggers; it now uses the same safe path as the extension.
- **The settings (PRAGMA) panel tells the truth.** It now shows the value SQLite actually applied (not just what was requested) and clearly marks settings that only last for the current session.
- **Double-clicking a dialog button can't apply a change twice.** Add-row and similar dialogs now ignore repeated submissions while the first one is in flight.
- **Databases with active write-ahead logs open read-only.** If a database has a live `-wal` companion file that can't be safely merged, it opens protected instead of risking inconsistent reads and writes.
- **A failed open can no longer damage the file.** Errors while opening a database by path now surface properly instead of, in the worst case, leaving an empty database where your file was.
- **Cell edits always land in the cell you edited.** Confirming an edit after switching tables could previously write the value into the newly selected table.
- **Clearer auto-save setting.** The instant-commit setting now explains that the default desktop engine always writes changes straight to the file, and that the setting governs the in-memory engine.

### Performance

- **Batch updates are dramatically faster.** Updating three columns across 10,000 rows went from about 2.5 seconds to under 50 ms (single-column batches improved similarly). Undo and redo of large batches stay instant.
- **Deep pagination is no longer a cliff.** Turning to a late page in a large table dropped from ~200 ms to ~3 ms.

### Security

- **The bundled database engine lost its network stack.** The native engine that powers desktop SQLite no longer contains TLS, HTTP, WebSocket, foreign-function, or WebAssembly-runtime code — none of it was used, and removing it shrinks the download and the attack surface at the same time.
- **Read-only documents are enforced one layer deeper.** Edit events arriving from the interface are validated and refused outright on read-only documents.

### Maintenance

- **A real end-to-end test rig for the desktop extension.** A new automated suite drives an actual VS Code instance through opening, editing, saving, reverting, backup/restore, and export on both engines — the class of testing that caught several of the fixes above. The unit suite grew from ~1,100 to ~1,385 tests alongside it.
- **Reproducible engine builds.** Both bundled engines (WebAssembly and native) are built by CI from pinned, published fork sources, and the artifacts are hash-verified — with the WebAssembly build independently reproduced bit-for-bit locally.

## 1.6.0

### Features

- **Create, edit, and drop views from the sidebar.** The Views section now has a Create View action, and each view row has inline Edit and Drop actions. Editing opens the view's SELECT body in a real VS Code editor tab as a writable `.sql` document (native SQL syntax highlighting); the web demo falls back to an in-webview modal editor. Definitions can be validated (compiled by SQLite itself, without executing) and previewed (bounded sample) before saving. Because SQLite has no `CREATE OR REPLACE VIEW`, edits atomically drop and recreate the view inside a SAVEPOINT — an invalid definition rolls back leaving the original view untouched. `INSTEAD OF` triggers and explicit view column lists are preserved and recreated by default; choosing to discard triggers requires an explicit confirmation listing what would be lost, as does dropping a view. Create, edit, and drop all participate in undo/redo, and the sidebar refreshes after every change. (#510)
- **Tri-state column sorting.** Clicking a column header now cycles none → ascending → descending → none, instead of toggling between ascending and descending with no way back to the natural row order. (#501)
- **Filter match highlighting.** Grid cells highlight the matching substrings of the active filter, built from DOM text nodes and `<mark>` elements (never HTML injection), with duplicate terms deduplicated and longer terms matched first so overlapping terms don't shadow each other. (#499)
- **Enter navigates filter matches.** With a filter active, Enter jumps to the next matching cell and Shift+Enter to the previous one, scrolling the match into view. Composition (IME) input is respected, a failed filter application restores the previous term, and navigation is suppressed when a newer load superseded the one that produced the matches. (#500)
- **Clearer filter controls.** Every column filter has a clear (×) button, Escape dismisses the match cursor, filters apply as you type without losing focus, and edits across several filters are preserved when any one of them is applied.
- **Big numbers are exact everywhere.** 64-bit integers beyond JavaScript's safe range no longer get silently rounded (e.g. 9007199254740993 shown as …992): they now display, copy, edit, filter, navigate, and export with their exact database value — including in the "edit in VS Code" round-trip, where saving an unchanged cell leaves the stored value untouched. Row identity uses the exact value too, so edits and deletes always land on the intended row.
- **Very wide tables load.** Tables and views with more than a thousand columns now open and browse normally instead of failing with an engine error.

### Fixes

- **Highlighting matches what your filter actually matched.** Match highlights and counts now follow SQLite's own matching: placeholders like NULL or [BLOB] no longer light up as false matches, and a match hidden behind pinned rows or columns scrolls fully into view instead of slipping underneath them.
- **Editing polish.** Clicking away from a cell clears its highlight, Shift+Click range selection no longer triggers stray text selection, and Tab indents inside the view editor instead of jumping focus to the buttons.
- **Concurrent editing is safe.** Two editor panels on the same database can work simultaneously without a failed change in one silently undoing the other's work, and reloading the database mid-operation can no longer record changes that never made it into the file.
- **Dialogs left open no longer misfire.** Leaving a confirmation, file picker, or export dialog open for more than a minute previously reported a timeout while the action could still run afterwards; interactive dialogs now simply wait for you.
- **Read-only databases are fully protected.** Every write path — cells, rows, columns, views, settings — refuses cleanly with a clear message, in the extension, the native engine, and the web demo alike.
- **Tables without rowids get a clear message.** Editing WITHOUT ROWID tables isn't supported yet; instead of a cryptic SQL error you now get an explicit explanation.
- **Exports include every row.** Fixed an edge case where the row with the very lowest rowid could be skipped in streamed exports, and large exports no longer abort on a fixed timeout.
- **Screen readers announce dialogs properly.** All modal dialogs now expose standard dialog semantics and keep focus contained.
- **No more grid flicker on refresh.** Reloading the same table (after an edit, undo, or filter change) previously unmounted the grid and showed the loading spinner, flashing the UI on every refresh. The grid now stays mounted during same-table refetches; the spinner only appears on a real table switch. Overlapping loads are serialized with a request token so a stale response can never render over a newer one, and a dedicated reload guard blocks the full stale-grid interaction surface (cell click/double-click/keyboard/scroll, the global select-all and delete shortcuts, and BLOB drag-and-drop) in both the extension webview and the web demo. (#498)

### Security

- **View DDL is hardened by construction.** The new view operations escape every identifier, parameterize all schema lookups, compile user SQL through a single-statement `EXPLAIN` in a SELECT-only context (trailing statements cannot execute; DML cannot hide in a subquery), clamp preview sizes engine-side, and run every schema change inside a SAVEPOINT that rolls back on failure. Destructive confirmations (drop view, discard triggers) run in the extension host, outside the webview's reach.
- **Web demo messaging locked down.** The demo viewer only exchanges database content with its verified embedding page — never a wildcard target — while cross-origin embedding keeps working, including on Firefox. Demo PRAGMA values are validated with the same rules as the extension.

### Dependencies

- Extension dev-dependencies: `tsx` 4.22.4 → 4.23.1, `@types/node` → 26.1.2, plus transitive security refreshes (`js-yaml`, `fast-uri`, `linkify-it`, `brace-expansion`, `form-data`, `markdown-it`). Nothing in the shipped `.vsix` was affected.
- Website: `next` 16.2.7 → 16.2.12 (security) with `sharp` → 0.35.3 forced via override (`next` still defaults to a vulnerable `sharp` line), `react`/`react-dom` 19.2.8, `eslint` 10.8.0, `tailwindcss` + `@tailwindcss/postcss` 4.3.3, `eslint-config-next` 16.2.12, `lucide-react` 1.28.0, `@types/node` 26.1.2.

## 1.5.3

### Fixes

- **Row-id validation no longer silently accepts non-integers.** `validateRowId` previously used `Number()` + `Number.isFinite`, which coerced `''` and `'   '` to `0` (a missing rowid became "row 0") and accepted `'123.45'` / `'1e3'` as rowids. It now rejects blank, non-integer, and exponential inputs, so a malformed rowid fails loudly instead of operating on the wrong row. (#456)
- **Broader sensitive-data masking.** The credit-card and SSN regexes in `maskSensitiveData` were too strict (e.g. required 16 digits split into dash/space groups of four), so 15-digit Amex numbers and unbroken digit runs could slip through unredacted when logged or displayed. The patterns now cover 13–16-digit cards and more SSN formats, and credit cards are matched before phone numbers so a partial match can't leak the remaining digits. (#453)

### Security

- **Cryptographically secure SAVEPOINT names.** The WASM engine generated nested-transaction savepoint names with `Math.random()`; they are now derived from `crypto.randomUUID()` (via the crypto shim) through a single `createSavepointName` helper, removing the predictability that could collide or be guessed across nested savepoint release/rollback. (#449)

### Performance

- **~100× faster multi-column deletes.** `deleteColumns` used `Array.includes()` inside a filter (O(n²)); switching the lookup to a `Set` cut filtering on a 10k-element case from ~350 ms to ~3 ms. (#443)
- **Concurrent undo-value computation.** `WasmDatabaseEngine.undoCellUpdate` awaited `computeUndoValue` sequentially per cell; running the independent calls with `Promise.all` took a 1,000-cell undo (e.g. paste / multi-select) from ~1,155 ms to ~9 ms. (#439)
- **Batched sidebar DOM writes.** The batch-edit sidebar now accumulates its rows in a `DocumentFragment` and appends once, avoiding per-row layout thrashing when many columns are selected. (#440)

### Maintenance

- **Diagnostic logging consolidated to the SQLite Explorer output channel.** Replaced `console.error` / `console.warn` with the extension output channel across the cell virtual filesystem, the document model's undo/redo, auto-save, and save-fallback paths, and the "missing undo/redo entry" warnings — so failures surface in the Output panel instead of the (usually hidden) extension-host console. (#464, #483, #455, #447)
- **Type-safety pass.** Dropped `any` for `unknown`/explicit types in the webview message handler, the cross-platform worker-thread plumbing, and the table exporter's stream sink (a minimal `ExportWritable` interface). (#475, #471, #489)
- **Refactors.** Reuse `safeRollbackSavepoint` in `updateCellBatch`; extract a shared JSON-parse-for-patching helper in the WASM engine; drop the unused `name` parameter from `serializeDatabase` / `exportDatabase`; add an optional error-context argument to `doTry`; remove dead benchmark code. (#465, #470, #452, #474, #466)
- **Expanded unit-test coverage.** Added tests for `validateRowId` / `validateRowIds` boundaries, `getUriParts`, `applyMergePatch` (depth limit + own-properties / prototype-pollution guard), `getFormatHelper`, `generateDatabaseDocumentKey`, `doTry` falsy-success returns, `themeToCss` unknown-kind, `invalidateCapturedCheckpointPositions`, and the unsupported-export-format path; plus test-infra cleanups (centralized `getExtension` mock, simplified `import.meta.env` mock, removed `@ts-ignore`s). (#438, #441, #442, #445, #446, #451, #467, #469, #476, #478, #480, #481, #482, #489)

### Dependencies

- Extension dev-dependencies: `esbuild` 0.28.0 → 0.28.1, `@vscode/vsce` 3.9.1 → 3.9.2, `tsx` 4.22.3 → 4.22.4, `@types/node` → 25.9.3.
- Website: `next` and `eslint-config-next` 16.2.6 → 16.2.7, `react-dom` 19.2.6 → 19.2.7, `lucide-react` 1.16.0 → 1.17.0, plus `postcss`, `eslint`, `@types/react`, and `@types/node` bumps.

## 1.5.2

### Fixes

- **Button text now follows the active VS Code theme instead of hardcoded white.** Action buttons (Apply Changes, Add Row, Create Table, Export, Save, …) used hardcoded white for their label, which could be hard to read on custom themes whose button/accent colors are light. Primary and secondary buttons now use the built-in VS Code button theme tokens (`--vscode-button-background` / `-foreground` / `-hoverBackground` and the `secondary*` variants), and the active cell-preview toolbar toggle uses the matching button background/foreground pair, so contrast is defined by the active theme. The destructive (danger) button keeps a fixed white label on its error-red background, where white stays readable across themes. Fallback values matching the previous appearance are retained for the standalone web demo, which renders outside VS Code. Closes #436.

## 1.5.1

### Fixes

- **Undo of a JSON cell edit no longer clobbers concurrent changes to other keys.** When a JSON cell was edited as a merge patch, undo now restores only the keys that edit changed (reading the current value and writing the whole object back), preserving a concurrent change to a different key of the same cell. Cells whose value is not a JSON object, and JSON numbers that cannot survive a parse/serialize round-trip (large integers, overflow, high-precision decimals), fall back to an exact whole-value restore. The undo read/compute/write is serialized so a concurrent edit cannot interleave.
- **Hot exit and Revert now reconstruct the exact undo/redo state, including re-edited undos.** Closing with unsaved changes and reopening (or File: Revert) previously lost the redo stack, could silently drop an undo of an already-saved edit on the web build, and — if you undid a saved edit and then made a new one — failed to rebuild the branched state. The redo history and the abandoned saved edits are now persisted in the hot-exit backup and reconstructed atomically on reopen. Closes #425.

## 1.5.0

### Features

- **Editing databases in VS Code for Web (vscode.dev / github.dev)**. The web build was previously read-only — any edit reported "Document is read-only". Editing had been disabled since the original release because the web engine path was unreliable. The in-process WASM engine now works in the web extension host (since 1.3.9), so the read-write editor is enabled in web mode. Edits apply to the in-memory database, then persist on save: the database is serialized and written back through the VS Code filesystem (for example, committing via github.dev).

### Safety

- **No silent data loss on web save failure**. When the underlying filesystem rejects a write (for example, a read-only web filesystem provider), save now surfaces a clear "Failed to save database" error. The edit history is kept uncommitted so changes can be retried or recovered, rather than being marked as saved.
- **WAL databases open read-only in web mode**. When a database has an active write-ahead log (`-wal`), the web build opens it read-only instead of risking a save that writes back a main image missing committed WAL pages. Read-only state is enforced on the cell-editor write path too, not just on save.
- **JSON cell edits apply as merge patches**. Editing a JSON cell applies an RFC 7396 merge patch to the stored value (web and desktop), so a concurrent change to a different key is preserved instead of being overwritten by a stale full-document write.
- **Faithful, atomic recovery of unsaved edits**. Hot-exit restore replays uncommitted edits into a freshly opened in-memory database inside a single SAVEPOINT, rolled back on any error or cancellation, so a partially replayed database is never left behind.

## 1.4.0

### Changed

- **Removed the temporary #418 web open-sequence diagnostic logging.** The instrumentation added in 1.3.8 to locate the VS Code for Web loading hang is no longer needed now that the root cause is fixed (1.3.9) and verified in vscode.dev. The browser connection path (`establishConnection`, `loadDatabaseFiles`) is restored to its clean form; opening a database no longer writes `[#418 web-open]` step logs to the output channel.

## 1.3.9

### Bug Fixes

- **VS Code for Web (vscode.dev / github.dev): databases stuck on the loading screen — root cause fixed** ([#418]). The browser extension bundle (`out/extension-browser.js`) was built as an IIFE, which exports nothing on `module.exports`. The VS Code Web extension host loads the extension entry as a CommonJS module and calls `module.exports.activate(context)`; with no `activate` export it found nothing to call, so the extension never registered its custom editor and every database spun forever on the loading screen. The browser entry is now built as CommonJS (matching the desktop build), so `activate()` runs. This is the underlying reason the web build never worked — the earlier 1.3.6/1.3.7/1.3.8 changes (worker → in-process engine, instrumentation) were necessary groundwork but could not take effect while activation itself never ran.

[#418]: https://github.com/zknpr/SQLite-Explorer/issues/418

## 1.3.8

### Diagnostics

- **VS Code for Web (vscode.dev): added open-sequence instrumentation for the remaining loading hang** ([#418]). The 1.3.7 in-process engine fix removed the worker-construction crash, but databases can still hang on the loading screen in the web build due to a second, environment-specific stall in the extension host that does not reproduce locally. This release logs each step of the web open sequence (database read, WASM read, engine init) to the **SQLite Explorer** output channel (and the Extension Host console) and surfaces step failures as error notifications, so the exact stalling call can be identified. No behavior change to the desktop build.

[#418]: https://github.com/zknpr/SQLite-Explorer/issues/418

## 1.3.7

### Bug Fixes

- **VS Code for Web (vscode.dev / github.dev): databases stuck on the loading screen — actual fix** ([#418]). Every SQLite database (`.db`, `.sqlite`, `.gpkg`, …) hung forever on the loading screen in the web build. Root cause (confirmed in real vscode.dev): VS Code Web enforces Trusted Types (`require-trusted-types-for 'script'`) on the extension host with a fixed policy allowlist, so the SQLite engine's `new Worker(blobUrl)` was blocked (`Failed to construct 'Worker': This document requires 'TrustedScriptURL' assignment`) — the worker never started and every database operation timed out silently. In browser mode the sql.js engine now runs **in-process in the extension host** (no Web Worker), which Trusted Types permits; desktop VS Code continues to use a worker thread. The engine's WASM memory is released when a database is closed.

  Note: the 1.3.6 web fix (a `parentPort` adapter) addressed a real but downstream bug and did **not** resolve #418, because the worker is blocked at construction before that code runs. 1.3.7 supersedes it.

[#418]: https://github.com/zknpr/SQLite-Explorer/issues/418

## 1.3.6

### Bug Fixes

- **VS Code for Web (vscode.dev): databases stuck on the loading screen**: Fixed the browser SQLite worker never starting. The worker entry point calls Node's `parentPort.on('message', …)`, but inside a browser Web Worker the global scope only exposes `addEventListener`, not Node's `.on()` — so the worker threw `TypeError: parentPort.on is not a function` before wiring up its message handler, and every database operation silently timed out. A Node-style `parentPort` adapter is now provided for the browser runtime. This affected all database files (`.db`, `.sqlite`, `.gpkg`, …) in the web build; the desktop build and the website demo were unaffected because they use different worker paths (#418).
- **Error Cause Preservation**: The worker now preserves the original error `cause` when re-throwing a database open failure, so the underlying reason is no longer lost (#351).
- **Web Demo Query Parameterization**: Parameterized the filter queries in the web-demo worker, removing string-interpolated SQL in the demo data path (#401).

### Performance

- **Batched ALTER TABLE ADD COLUMN**: `undoColumnDrop` batches its `ADD COLUMN` statements into a single call instead of one per column (#405).
- **Batched ALTER TABLE DROP COLUMN**: `deleteColumns` batches its `DROP COLUMN` statements into a single call (#408).
- **Cached JSON Patches**: The `updateCells` JS fallback caches parsed JSON patches across a batch instead of re-parsing per row (#387).
- **updateCellBatch SAVEPOINT Fallback**: The sequential `hostBridge` cell-batch fallback is wrapped in a single `SAVEPOINT` to avoid per-row transaction overhead (#364).
- **Grid Selection Allocation**: Avoided string-key allocations in batch cell/column selection for large selections (#375).
- **Allocation Trimming**: Dropped `Object.keys` allocations in the JSON-merge-patch key iteration (#362) and in serialization, and tidied the `Uint8Array` marker check (#356).

### Improvements

- **Browser Worker Bundle Format**: The browser worker bundle (`out/worker-browser.js`) is now emitted as a classic-worker (IIFE) bundle to match how it is loaded (`new Worker(blobUrl)`), removing a latent module-vs-classic mismatch. Added regression tests that fail if the bundle reverts to ESM or if the browser `parentPort` adapter is removed (#418).
- **UI Module Extraction**: Extracted the pure batch-update logic out of `sidebar.js` into a DOM-free, unit-testable module (#416); split `renderSidebar` into helper functions; and modularized the grid render/events and viewer initialization paths.
- **Code Organization**: Extracted file-signature byte arrays into a shared `FILE_SIGNATURES` table (#374), per-format streaming into `getFormatHelper()` (#380), `maskSensitiveData()` into helpers (#398), a `requireEngine()` helper in `createWorkerEndpoint` (#357), and a `DatabaseMethodName` type alias (#386); converted panel-handler arrow-fields to methods (#383).
- **Type Safety**: Tightened the webview message-handler types (`any` → `unknown`) (#377).
- **Webview Hygiene**: Dropped a CSP-blocked inline `onerror` handler from the codicons `<link>` (#353), and removed several unused imports across `edit.js` (#359), `dnd.js` (#354), `blob-inspector.js` (#355), and `main.ts` (#352).

### Tests

- Expanded unit coverage: activation/deactivation entrypoint (#406); `disposeAll` null-skip and child `AggregateError` (#403); WASM `establishConnection` failure + worker termination (#402); RPC transfer-fallback warning args (#394); `doTry` null/non-error branches (#391); `deleteColumns` undo-history fetch-error path (#385); delegated worker-endpoint operations after init (#370); comprehensive virtual-filesystem `writeFile` + delete/rename/stat/watch coverage (#365); and consolidated overlapping error-path coverage.

### CI / Tooling

- **PR Workflow**: Added a pull-request workflow that builds, typechecks, and tests on every PR, and fixed the latent type errors it surfaced (#414); addressed follow-up review feedback (#417).

### Documentation

- Added GitHub community health files (#343); clarified the auto-save failure comment (#358) and rephrased the save-edit comment in `edit.js` (#382).

### Website

- Migrated the website to Tailwind CSS v4 (#415).
- Bumped `react`/`react-dom` to 19.2.6 (#344, #347), `@types/node` to 25.9.1 (#348), and `eslint` to 10.4.0 (#349).

### Dependencies

**Extension:**

- @types/node 25.9.0 → 25.9.1 (#345)
- tsx 4.21.0 → 4.22.3 (#346)
- tmp 0.2.5 → 0.2.7 (transitive, npm_and_yarn group) (#381)

## 1.3.5

### Security

- **Native Worker Environment Isolation**: Restricted the environment variables passed to the native (txiki-js) worker process, preventing inheritance of unrelated host environment state (#277).
- **Save Dialog Path Traversal**: Sanitized the user-supplied filename in the save dialog to prevent path traversal via crafted names (#284).
- **Webview Token Exposure**: Removed `accessToken` and `machineId` from the environment data sent to the webview — sensitive identifiers no longer cross the host→webview boundary (#281).
- **Directory Containment Hardening**: `hostBridge` directory-containment checks are now robust against name-prefix edge cases (e.g. `/foo` no longer matches `/foobar`), tightening path validation (#263).
- **postMessage Origin Restriction**: Replaced the wildcard (`*`) `postMessage` target origin with `window.location.origin`, preventing the webview from posting messages to arbitrary origins.
- **Subresource Integrity**: Added an SRI hash to the unpkg codicon CSS `<link>` so the CDN-served stylesheet is integrity-checked.
- **Dependency CVE**: Bumped the transitive `@nevware21/ts-utils` 0.13.0 → 0.14.0, picking up the fix for CVE-2026-46681 (prototype pollution in `objDeepCopy`/`objCopyProps`) (#339). Pinned the website's bundled `postcss` to the patched ≥ 8.5.10 line via an npm override (#295).
- **Build-Tooling Dependency Security**: Bumped `qs` 6.14.2 → 6.15.2 via npm override (`parse` fix for nested bracket groups) and updated the transitive `uuid` and `@azure/msal-*` dev dependencies pulled in by `@vscode/vsce`, resolving a Dependabot security-group advisory in the packaging toolchain. These are dev/tooling dependencies and are not shipped in the extension bundle (#340).

### Performance

- **Batched DROP INDEX (Native)**: DROP INDEX operations are batched into a single IPC round-trip instead of one per index (#254).
- **Batched PRAGMA Reads**: `getPragmas` batches its PRAGMA statements into a single call, reducing worker round-trips (#313).
- **Batched ALTER TABLE (Native)**: `ADD`/`DROP COLUMN` statements in the native worker are now batched (#335).
- **hostBridge Cell Batch Updates**: Replaced the concurrent IPC `map`+`Promise.all` fan-out in cell batch updates with a single batched call, reducing IPC pressure for large edits (#323).
- **undoColumnDrop**: Optimized by grouping row updates instead of issuing per-row statements (#262).

### Bug Fixes

- **JSON Parse Error Swallowing**: Fixed empty `catch` blocks in `sqlite-db.ts` that silently swallowed JSON parse errors; failures are now surfaced (#280).
- **postMessage TS Build**: Used `WindowPostMessageOptions` for the `postMessage` `targetOrigin` typing, fixing a TypeScript build error introduced alongside the origin-restriction change.

### Improvements

- **Type Safety (`any` → `unknown`/typed)**: Eliminated `any` across the RPC layer (#305); sql.js declarations now use a shared `SqlValue` type (#306); `loggingDatabaseOperations` uses safer generic constraints (#320); and `hostBridge.ts` (#327), `editorController.ts` (#330), `undo-history`'s `calculateSize` (#261), and the internal `WasmDatabaseEngine`/`WorkerPort` contracts (#338) are now strictly typed.
- **Module Extraction**: Extracted `WasmDatabaseEngine` and a platform `fs` helper into their own modules (#291), split the dense `grid.js` UI module into cohesive sub-components (#290), moved `WebviewCollection` to its own file (#258), and extracted the database-initialization check into a shared utility (#289).
- **Code-Scanner Hygiene**: Reworded comments to avoid false-positive code-scanning alerts (#318).

### Dependencies

**Extension:**

- @types/node 25.5.0 → 25.9.0
- typescript 6.0.2 → 6.0.3
- esbuild 0.27.4 → 0.28.0
- @vscode/vsce 3.7.1 → 3.9.1
- @vscode/extension-telemetry 1.5.1 → 1.5.2
- @scure/base 2.0.0 → 2.2.0
- @nevware21/ts-utils 0.13.0 → 0.14.0 (transitive; CVE-2026-46681)
- fast-uri (transitive bump, #296)
- qs 6.14.2 → 6.15.2 (npm override) + transitive uuid / @azure/msal-* dev bumps (#340)
- @types/vscode bumped to 1.116.0 then reverted/pinned to 1.110.0 to match `engines.vscode` (net unchanged)

**Website:**

- next 16.2.1 → 16.2.6
- react 19.0.0 → 19.2.5
- lucide-react 0.577.0 → 1.16.0 (major)
- eslint 9.17.0 → 10.3.0 (major)
- eslint-config-next 16.1.6 → 16.2.6
- typescript 5.7.2 → 6.0.3 (major)
- @types/node 25.5.0 → 25.7.0
- autoprefixer 10.4.27 → 10.5.0
- postcss 8.5.8 → 8.5.12 (+ ≥ 8.5.10 override, #295)

### Testing

- **New Suites**: Added `connectWorkerPort` RPC tests (#326), serialization API tests (#278), `ModificationTracker` API coverage (#282), `uiKindToString` coverage (#304), and `registerEditorProvider` tests for `editorController` (#338).
- **Error-Path Coverage**: Added tests for the undo-history error path in `deleteRows` (#325), the stringify error fallback in the logging wrapper (#333), and `validateRowIds` edge cases — empty, NaN, Infinity, non-numeric.
- **Test Count**: 269 tests across 36 unit test files, zero failures (up from 237 across 33 at 1.3.4).

## 1.3.4

### Security

- **PRAGMA Value Hardening**: Replaced quote-escaping with strict whitelist validation (`/^[a-zA-Z0-9_-]+$/`) for string PRAGMA values and `Number.isFinite()` for numeric values. Applied to both WASM and native backends.
- **Native Worker Spawn Hardening**: Added explicit `shell: false` and absolute path validation to `NativeWorkerProcess` constructor, preventing command injection via shell metacharacters and relative path traversal.
- **Virtual File System Escaping**: Replaced manual `replace(/"/g, '""')` with `escapeIdentifier()` in `SQLiteFileSystemProvider.readFile()`, aligning with the project's SQL injection prevention standard.
- **Web Demo Worker Escaping**: Extracted `escapeIdentifier()` function in the standalone web demo worker for consistent identifier escaping.
- **Native JSON Patch NULL Fix**: Added `COALESCE` wrapping to the native worker's `updateCell` json_patch path so NULL columns are treated as empty objects, matching the WASM backend behavior.
- **Dependency Security**: Updated lodash 4.17.23 → 4.18.1 (prototype pollution fix via `_.unset`/`_.omit`, code injection fix in `_.template`) and picomatch 2.3.1 → 2.3.2 (CVE-2026-33671, CVE-2026-33672).

### Bug Fixes

- **Read-Only Editor Guard**: Fixed `registerEditorProvider` missing `!readOnly` check — passing `readOnly: true` previously still registered a read-write `DatabaseEditorProvider` if `verified` was true. Now correctly selects `DatabaseViewerProvider`.
- **Nested Transaction Error**: `updateCellBatch` used `BEGIN TRANSACTION` which failed when called from within an outer transaction (e.g., `undoColumnDrop`). Replaced with `SAVEPOINT`/`RELEASE`/`ROLLBACK TO` for safe nesting.

### Performance

- **Optimized insertRowBatch**: Rows are now grouped by column set and each group uses a single prepared statement instead of re-preparing per row. Includes a benchmark in `tests/performance/`.
- **Batched Prepared Statements (Native)**: Native worker `updateCellBatch` now groups updates by column and sends `paramsList` for single-prepare-multi-execute, reusing statements across rows.
- **DRY Undo/Redo Row Insertion**: Both WASM and native undo paths for `row_delete` now delegate to `insertRowBatch` instead of manual loops, benefiting from the prepared statement optimization.

### Improvements

- **TypeScript 6.0**: Upgraded from 5.9.3 to 6.0.2 with `"types": ["node"]` in tsconfig.json.
- **Type Safety**: Comprehensive `any` → `unknown` refactor in `json-utils.ts` with proper `isObject` type guard. Added `ProxyWithPendingInvocations<T>` type in RPC layer, eliminating `as any` casts on webview bridge. Replaced `any[]` with `CellValue[]` in `tableExporter.ts` and `Record<string, CellValue>` in `mapRowsByName`.
- **Structured Logging**: Extension host logging migrated from `console.log`/`console.warn` to `GlobalOutputChannel?.appendLine()` in `workerFactory.ts` and `main.ts`. Statement `free()` and ROLLBACK failures now logged instead of silently caught.
- **DRY Transaction Error Handling**: Extracted `safeRollback(context)` private helper in `WasmDatabaseEngine`, replacing 3 identical bare ROLLBACK catch blocks.
- **Dead Code Removal**: Removed unused `globalProviderSubs` WeakSet in `main.ts`, leftover `console.log` statements in extension activation and worker initialization, commented-out code in tests.

### Dependencies

- TypeScript 5.9.3 → 6.0.2
- esbuild 0.27.3 → 0.27.4
- @types/node 25.3.3 → 25.5.0
- @vscode/codicons 0.0.44 → 0.0.45
- @vercel/analytics 1.6.1 → 2.0.1 (website)
- @vercel/speed-insights 1.3.1 → 2.0.0 (website)
- Next.js 16.1.6 → 16.2.1 (website)
- lodash 4.17.23 → 4.18.1
- picomatch 2.3.1 → 2.3.2

### Testing

- **New Test Suites**: Added tests for `createWorkerEndpoint` (initialization, delegation, re-initialization) and `isNativeAvailable` (platform detection, binary existence, web UI kind).
- **Edge Cases**: Added root-level null test for `applyMergePatch` and empty string test for `escapeIdentifier`.
- **Type Strict Compliance**: All test files now satisfy `tsc --noEmit` — added missing `notNull`/`primaryKey` to `ColumnDefinition` literals, `maxSize` to `DatabaseInitConfig`, proper `Object.defineProperty` for readonly mock properties.
- **Test Count**: 237 tests across 33 files, zero failures.

## 1.3.3

### Security

- **WebviewMessageHandler Prototype Pollution Guard**: Added `hasOwnProperty` validation to both the modern and legacy RPC handlers in `WebviewMessageHandler`, preventing attackers from invoking inherited Object.prototype methods (e.g., `constructor`, `toString`) via crafted webview messages. The core RPC layer already had this guard; it is now applied consistently at all entry points.
- **HTML Attribute Injection Prevention**: `toDatasetAttrs()` now escapes double quotes in attribute values, preventing breakout from `data-*` HTML attributes if user-derived data is passed.
- **Regex Injection in Index Detection**: `findDependentIndexes()` (both WASM and native backends) now escapes regex metacharacters in column names before constructing match patterns. Column names like `data[0]` or `a+b` previously caused broken or incorrect regex matches, potentially missing dependent indexes during column deletion.

### Bug Fixes

- **Missing `insertRowBatch` in WASM Engine**: The `DatabaseOperations` interface declared `insertRowBatch`, and the native backend implemented it, but the WASM engine (`WasmDatabaseEngine`) did not — causing a runtime error for browser/VS Code Web users. Added the implementation using a transaction with individual `insertRow` calls, and plumbed it through the worker proxy, operations facade, and `LoggingDatabaseOperations` wrapper.
- **RPC Cross-Connection Collision Risk**: The `pendingInvocations` map and correlation counter were module-level singletons shared across all `buildMethodProxy` instances. When multiple database documents were open, all workers shared the same pending response map. Moved the map into each proxy's closure and threaded it through `processProtocolMessage` and `connectWorkerPort`, so each worker connection is fully isolated. The internal map is exposed as a non-enumerable `__pendingInvocations` property to prevent leaking in serialization or logging.
- **Leaked `cancelTokenToAbortSignal` Disposable**: The `helpers.ts` version of `cancelTokenToAbortSignal` never cleaned up the `onCancellationRequested` listener. Replaced it with a re-export of the canonical `cancellation-utils.ts` implementation, which properly calls `disposable.dispose()` after abort.
- **Array Mutation During Iteration**: `activateProviders()` in `main.ts` used a forward `for` loop with `splice()` on the subscriptions array, causing index shifting that could skip entries. Fixed by iterating in reverse.
- **PDF Fallback Never Rendered**: The blob inspector created a PDF fallback `div` (with download link) but never appended it to the DOM. The fallback is now appended after the iframe.
- **Unused `updateAutoCommit` Interface Method**: `WebviewBridgeFunctions` declared `updateAutoCommit()` but it was never implemented in the webview or registered in the proxy method list. Removed the dead declaration.
- **Pointless Catch/Throw in Document Creation**: `DatabaseDocument.create()` had a `try { ... } catch (err) { throw err; }` block that added a stack frame without value. Removed the wrapper.

### Improvements

- **Extension Deactivation Hook**: Added an explicit `deactivate()` export to `main.ts`. VS Code expects this for proper extension lifecycle management.
- **Consistent XSS Prevention in Grid**: Replaced `innerHTML` with DOM creation methods (`createTextNode`, `createElement`) for row number cells in the data grid, matching the `textContent` pattern already used for data cells.
- **Query Builder Type Safety**: Replaced all `any[]` parameter types in `query-builder.ts` with `CellValue[]`, strengthening the type boundary for SQL query construction.
- **Empty Event Handler Removed**: Removed a no-op `onDidChangeActiveTextEditor` listener in `editorController.ts` that allocated resources without purpose.

## 1.3.2

### Security

- **Dependency Updates**: Bumped `sql.js` from 1.13.0 to 1.14.0, `@vscode/extension-telemetry` to 1.5.1, `@types/node` to 25.3.3, and patched `qs` via npm_and_yarn group update.

### Performance

- **Base64 Encoding Optimization**: Replaced string concatenation with array-chunk approach for Base64 encoding, reducing GC pressure and improving throughput for large binary data serialization.

### Improvements

- **Type Safety**: Eliminated `as any` casts across the codebase:
  - Added function overloads to `cancelTokenToAbortSignal` for correct return type inference.
  - Extracted `showToast` helper in `hostBridge.ts` to properly map `DialogConfig` → `MessageOptions` and `DialogButton` → `MessageItem`.
  - Added strict typing for `DatabaseConnectionBundle.workerMethods`.
- **Configuration Accessors**: Extracted `getMaximumFileSizeBytes()` and `getQueryTimeout()` from `workerFactory.ts` to `config.ts`, making them independently testable without `import.meta.env` side effects.
- **Row ID Validation**: Extracted `validateRowId()` / `validateRowIds()` utilities to `sql-utils.ts`, replacing 6 duplicated inline validation blocks across `sqlite-db.ts` and `nativeWorker.ts`.
- **Error Logging**: `doTry()` now always logs caught errors via `console.warn` instead of silently swallowing them.

### Refactoring

- **Dead Code Removal**: Removed unused `onRowClick` placeholder in webview UI and unreachable `rowIds` filtering block in `tableExporter.ts`.
- **Viewer Bundle Rebuild**: Rebuilt webview bundles to include Base64 optimization and dead code removal.

### Testing

- **New Test Suites**: Added comprehensive tests for:
  - `isAutoCommitEnabled` configuration logic with environment mocking
  - `LoggingDatabaseOperations` sanitizeValue and PII redaction
  - `DocumentRegistry` lifecycle management
  - `themeToCss` helper utility
  - `validateRowId` / `validateRowIds` edge cases
  - `getMaximumFileSizeBytes` / `getQueryTimeout` configuration accessors
  - `doTry` error logging behavior
- **Mock Infrastructure**: Upgraded VS Code mock to use `Map`-backed `_config` store for proper `getConfiguration().get()` default handling.

## 1.3.1

### Improvements

- **Sidebar Filter**: Added a filter input to the sidebar that lets you search tables, views, and indexes by name. Useful for databases with many tables. Badge counts show filtered/total when a filter is active.

## 1.3.0

### Security

- **SQL Wildcard Injection Prevention**: Added `escapeLikePattern()` function to escape `%`, `_`, and `\` characters in LIKE queries. Prevents attackers from crafting inputs that cause expensive full table scans or bypass filters. All filter queries now use `ESCAPE '\\'` clause.
- **NUL Byte Escaping**: Fixed potential SQL injection via NUL characters in exported SQL strings. Strings containing `\0` are now encoded as hex blobs with `CAST(X'...' AS TEXT)`.
- **JSON Merge Patch Stack Overflow**: Added `MAX_DEPTH=1000` limit to prevent stack overflow from malicious or deeply nested JSON data.
- **Unbounded Undo History Memory**: Added `maxMemory` limit (50MB default) to undo history to prevent memory exhaustion on long editing sessions.
- **CSP Hardening**: Removed unsafe inline styles from webview HTML, extracting 20+ inline styles to CSS classes for stricter Content Security Policy compliance.

### Performance

- **Query Timeout Protection**: Added 30-second query timeout using `iterateStatements` API. Prevents runaway queries from freezing the extension. Timeout is checked during row iteration for interruptible execution.
- **Async File Operations**: Converted synchronous `fs.existsSync` and `readFileSync` calls to async equivalents in native worker, preventing main thread blocking.
- **Batch Undo Operations**: Undo/redo for batch cell updates now uses `updateCellBatch` instead of individual transactions, significantly improving performance.
- **Batch Row Insertions**: Added `insertRowBatch` for bulk row operations, respecting SQLite's 999 parameter limit.
- **Optimized Pragma Fetching**: Added `queryBatch` for fetching multiple pragmas in a single IPC round-trip.
- **Native JSON Patch**: Uses SQLite's native `json_patch()` function when available, with JS fallback for older versions.

### Improvements

- **Type Safety**: Replaced `any[]` with proper `Transferable[]` types throughout the RPC layer, removing `@ts-ignore` comments.
- **Memory Leak Fix**: Fixed listener leak in `cancelTokenToAbortSignal` by properly disposing the cancellation listener after abort.
- **Table Existence Validation**: Virtual file system now validates table/view existence before attempting cell reads.
- **Configurable Query Timeout**: Added `sqliteExplorer.queryTimeout` setting (default 30s) to control query execution timeout.
- **Configurable Undo Memory**: Added `sqliteExplorer.maxUndoMemory` setting (default 50MB) to control undo/redo history memory limit.
- **Full CSP Compliance**: Removed all `'unsafe-inline'` usage from both scripts and styles. Dynamic styles now use CSSOM which is CSP-compliant.

### Refactoring

- **Extracted Serialization Module**: Moved RPC serialization utilities to `src/core/serialization.ts` for reuse.
- **WebviewMessageHandler**: Extracted webview message handling to dedicated class for better separation of concerns.
- **Query Builder DRY**: Extracted `buildFilterConditions` helper to eliminate duplicated filter logic between SELECT and COUNT queries.
- **Undo/Redo Refactor**: Extracted undo operations into private methods (`undoCellUpdate`, `undoRowInsert`, etc.) for better readability.
- **BlobInspector Cleanup**: Removed unused `hostBridge` constructor parameter, using `backendApi` consistently.
- **Worker Endpoint Cleanup**: Removed redundant operations proxy object from worker endpoint initialization.
- **Type Definitions**: Added `WasmPreparedStatement` interface replacing `any` types for sql.js statements.

### Testing

- **New Test Suites**: Added comprehensive tests for:
  - `ModificationTracker` serialization/deserialization
  - `cancelTokenToAbortSignal` utility
  - `WebviewCollection` management
  - `getUriParts` URI parsing
  - `WasmDatabaseEngine.updateCellBatch` batch operations
  - `WasmDatabaseEngine.addColumn` column creation
  - `toDatasetAttrs` HTML attribute generation
  - `SQLiteFileSystemProvider` read/write operations
  - `escapeLikePattern` wildcard escaping
  - RPC `Transfer` wrapper handling
- **VS Code Mocks**: Added comprehensive VS Code API mocks for unit testing extension code.
- **Test Configuration**: Added `tsconfig.test.json` for proper test compilation with mock paths.

## 1.2.7

### Bug Fixes

- **VS Code Web Worker Loading**: Fixed database files not loading in VS Code Web. Web Workers cannot load scripts from `vscode-vfs://` URIs directly. Now uses the VS Code workspace.fs API to read the worker script and creates a Blob URL for Worker instantiation.

## 1.2.6

### Bug Fixes

- **VS Code Web Compatibility**: Fixed extension failing to load in VS Code Web (vscode.dev) with "Cannot use import statement outside a module" error. The browser extension bundle was incorrectly built with ESM format, which VS Code Web's extension host cannot evaluate. Changed build output to IIFE format for proper compatibility.

### Performance

- **Web Demo Static Generation**: Fixed slow page loads for the `/demo` page by enabling static generation. The page is now pre-rendered at build time and served from Vercel's edge CDN, eliminating serverless function cold starts. This dramatically improves TTFB and FCP, especially for users in distant regions (e.g., Japan saw 8.35s FCP reduced to sub-second loads).

## 1.2.5

### Bug Fixes

- **Blob Upload Freeze**: Fixed UI freezing during blob uploads caused by debug logging that serialized binary data as massive JSON strings. Large blob uploads now complete in under 1 second instead of 15+ seconds.
- **Upload State Management**: Added proper state tracking for drag-and-drop blob uploads to prevent concurrent operations and ensure UI recovery after failed uploads.

### Performance

- **Zero-Copy Blob Transfer**: Added `Transfer` wrapper for blob operations from extension host to worker, eliminating buffer copying for large binary data.
- **Async Base64 Encoding**: Converted synchronous Base64 encoding to async chunked encoding with event loop yields, keeping the UI responsive during large blob serialization.

## 1.2.4

### New Features

- **Blob Inspector**: Added comprehensive blob preview and editing modal:
  - **Image Preview**: View PNG, JPEG, GIF, BMP, and WebP images directly in the inspector
  - **Audio Preview**: Play MP3, OGG, WAV, and FLAC audio files with native controls
  - **Video Preview**: Play MP4, WebM, MOV, and AVI video files with native controls
  - **PDF Preview**: View PDF documents inline with download fallback
  - **Text/JSON Preview**: View and format text and JSON content
  - **Hex View**: Inspect raw binary data in hex dump format
  - **Download**: Save any blob to disk with auto-detected file extension
  - **Replace**: Upload a new file to replace existing blob data

### Bug Fixes

- **Blob Replace**: Fixed blob replacement failing with empty data. The issue was caused by `Uint8Array` being serialized to `{}` (empty object) during RPC postMessage communication. Implemented proper serialization/deserialization for both request and response payloads.

### Technical

- **RPC Serialization**: Added bidirectional `Uint8Array` serialization in the RPC layer:
  - Webview serializes `Uint8Array` in requests and deserializes in responses
  - Extension host deserializes `Uint8Array` in requests and serializes in responses
  - Uses `{__type: 'Uint8Array', data: [...]}` marker format for safe JSON transmission
  - Security: Marker objects must have exactly `__type` and `data` keys to prevent collision with user data

## 1.2.3

### Bug Fixes

- **Revert Functionality**: Fixed a critical bug where the "Revert File" action was not actually rolling back data. Implemented the missing `discardModifications` logic in both WASM and Native backends to ensure changes are properly undone.
- **Large File UX**: Added an explicit error message when opening files larger than `sqliteExplorer.maxFileSize` (default 200MB), instead of silently loading an empty database.
- **Extension Lifecycle**: Fixed a bug where closing a single database tab would inadvertently dispose the entire editor provider, breaking the extension for subsequent file opens.

### Security

- **Asset Integrity**: Hardened the extension package by bundling Codicons font assets directly into the `assets/` directory instead of referencing `node_modules` at runtime. This improves stability and aligns with VS Code packaging best practices.

### Maintenance

- **Test Coverage**: Added comprehensive test suites for `revert` logic and JSON Merge Patch (RFC 7396) utilities, increasing test count from 25 to 39.
- **Web Demo**: Updated the web demo build to use the correct version of `@vscode/codicons` (0.0.44) to match the extension.

## 1.2.2

### Security

- **Web API Hardening**: Restricted `postMessage` communication in the Web API module to trusted origins, preventing unauthorized access when embedded in untrusted contexts.
- **XSS Prevention**: Refactored the Data Grid rendering logic to use `textContent` instead of `innerHTML`. This eliminates Cross-Site Scripting (XSS) risks from malicious database content.
- **SQL Injection Prevention**: Implemented strict validation for SQL types in DDL statements (`CREATE TABLE`, `ALTER TABLE`, `ADD COLUMN`). Column definitions are now validated against a safe pattern to prevent injection attacks.
- **Form Safety**: Added explicit `type="button"` attributes to all UI buttons to prevent accidental form submissions.

### Maintenance

- **Type Safety**: Enhanced TypeScript type safety in `HostBridge` by removing `any` casts and improving `DatabaseOperations` interfaces.
- **Documentation**: Updated `CLAUDE.md` with comprehensive security standards regarding CSP, XSS prevention, and SQL injection hardening.

## 1.2.1

### Improvements

- **Enhanced Grid Selection**:
  - Added range selection for rows and columns using `Shift + Click`.
  - Added multi-range selection for rows and columns using `Cmd/Ctrl + Shift + Click`.
  - Prevented default browser text selection highlight (blue background) when selecting cells, rows, or columns.

### Maintenance

- **Dependency Updates**: Updated core dependencies including `react-dom`, `@vscode/extension-telemetry`, and build tools.
- **Engine Update**: Bumped minimum VS Code engine requirement to `^1.108.1` to match type definitions.

## 1.2.0

### New Features

- **Web Demo**: Added a standalone web preview at `/demo` on the website. Users can now try SQLite Explorer directly in their browser without installing the VS Code extension.
  - Upload your own SQLite databases via drag-and-drop or file picker
  - Try sample databases (Chinook, Northwind)
  - Full editing capabilities (CRUD operations, cell editing)
  - All processing happens client-side using WebAssembly - no data is sent to servers
  - Download modified databases back to your computer

### Website

- Added "Try in Browser" button to the hero section linking to the web demo
- Bundled sample databases for the demo (Chinook ~1MB, Northwind ~25MB)

## 1.1.7

### Security

- **Workspace Isolation**: Enforced stricter file access controls. The extension now prevents reading files outside the current workspace when using drag-and-drop or URI uploads, mitigating arbitrary file read vulnerabilities.
- **Enhanced Log Sanitization**: Implemented comprehensive PII masking in the Output channel. The following patterns are now automatically redacted in SQL logs:
  - Email addresses
  - Phone numbers (various formats)
  - API keys and tokens (sk_live_, api_key_, etc.)
  - Long hex strings (potential secrets/hashes)
  - Credit card numbers
  - Social Security Numbers (SSN)
  - BLOBs and long strings are truncated to prevent data leakage
- **CSP Documentation**: Added security documentation explaining the current CSP configuration and XSS mitigations (escapeHtml, escapeIdentifier).

## 1.1.6

### New Features

- **Comprehensive Undo/Redo**: Added full support for undoing and redoing all operations including row/column creation and deletion, batch updates, and drag-and-drop.
- **Smart Delete**: `Cmd+Delete` (or `Ctrl+Delete`) now intelligently deletes selected columns or rows, or clears selected cells if no structure is selected.

### Performance

- **Large Export Optimization**: Implemented streaming and keyset pagination for table exports, preventing OOM crashes on large datasets.
- **Rendering Optimization**: Refactored data grid rendering to use `DocumentFragment` for reduced DOM thrashing.
- **Batch Update Optimization**: Refactored `applyBatchUpdate` to parse JSON patches once per column instead of per cell.

### Bug Fixes

- **JSON Visualization**: Fixed double-escaping of HTML entities in the data grid, ensuring JSON objects display correctly.
- **Pinned Highlighting**: Improved visual styling for pinned rows and columns to maintain legibility when selected.

### Maintenance

- **Cleanup**: Removed dead code, unused RPC methods (`enterAccessTokenCommand`, `downloadBlob`), and unused files (`batch.js`).
- **Dependency Cleanup**: Removed unused `@workers/v8-value-serializer` and moved `@vscode/vsce` to devDependencies.
- **Refactoring**: Converted internal monologue comments to professional documentation.

## 1.1.5

### Bug Fixes

- **Fixed Export Table Crash**: Resolved a `ReferenceError` when exporting tables caused by accessing the file URI before initialization. The export dialog now correctly prompts for a destination before processing.

### Performance

- **Zero-Copy Data Transfer**: Implemented `Transfer` wrapper for RPC to enable zero-copy transfer of ArrayBuffers between extension host and worker. This significantly reduces memory usage and startup time when opening large databases.
- **Optimized Batch Updates**: Rewrote the batch update logic in the sidebar to use O(N) lookup instead of O(N*M), dramatically improving performance when updating many rows simultaneously.
- **Efficient Query Execution**: Refactored `fetchTableData` and JSON patch operations to reuse prepared statements and avoid unnecessary intermediate object allocation.

### Improvements

- **Drag & Drop**: Relaxed security restrictions on `readWorkspaceFileUri` to allow dropping files from VS Code's "Open Editors" view or when running in Single File mode.

### Maintenance

- **Refactoring**: Extracted `DocumentRegistry` to a separate file to resolve circular dependencies and improve code organization.
- **Cleanup**: Removed unused core modules.

## 1.1.4

### Bug Fixes

- **Fixed Sticky Column Headers Transparency**: Resolved a visual bug where sticky column headers would become transparent when hovered or selected, causing the data scrolling underneath to show through. The headers now maintain their opacity while correctly displaying hover and selection states.

## 1.1.3

### Security

- **Strict Table Creation**: `createTable` now requires structured column definitions instead of raw strings. This prevents potential SQL injection vulnerabilities where malicious column definitions could be passed to the table creation query.
- **Workspace Isolation**: `readWorkspaceFileUri` now validates that the requested file is located within the current workspace folder, preventing unauthorized access to files outside the project scope.

### Bug Fixes

- **Fixed Pinned Column Layout**: Resolved an issue where pinned columns would detach from the left border when horizontal scrolling was active. Fixed sticky positioning logic in the data grid to ensure headers and rows stay correctly aligned.

## 1.1.2

### Performance
- **Optimized Large File Handling**: Loading and saving large databases in VS Code Desktop now bypasses the extension host memory buffer, significantly reducing RAM usage and preventing crashes with large files (200MB+). Native backend now uses `VACUUM INTO` for atomic saves.
- **Faster Batch Updates**: Cell updates are now grouped into a single transaction with prepared statements, drastically improving performance when updating multiple rows.
- **Efficient Schema Loading**: Combined multiple schema queries into a single round-trip to the worker thread.

### UI/UX
- **Scrollable Sidebar**: The table/view list is now independently scrollable, ensuring the explorer header and configuration footer remain accessible even with hundreds of tables.
- **Selection Clearing**: Pressing `Esc` key now unselects any highlighted cells or rows in the data grid.

### Maintenance
- **Cleanup**: Removed dead code, unused exports, and redundant polyfills to reduce bundle size and improve maintainability.


## 1.1.1

### New Features

- **Virtual File System Integration**: Edit cell contents in a full VS Code editor tab. Perfect for large JSON blobs, SQL queries, or extensive text data. Saving the file automatically updates the database.
- **Batch Updates**: New sidebar panel allows updating specific columns for multiple selected rows simultaneously.
- **Database Settings Editor**: A new UI to inspect and configure SQLite pragmas (Journal Mode, Foreign Keys, Synchronous, Cache Size, etc.) and extension preferences.
- **Drag & Drop Binary Upload**: Drag files from your OS or VS Code Explorer directly onto a cell to upload them as BLOB data.
- **Smart JSON Patching**: Edits to JSON cells now use **RFC 7396 Merge Patching**, sending only the specific changes to the database rather than rewriting the entire string.
- **SQL Query Logging**: View all executed SQL queries (Reads and Writes) in the VS Code Output panel for debugging and auditing.

### Improvements

- **Export Options**: Added granular controls to export dialogs (Include/Exclude headers for CSV/Excel, Toggle Table Name for SQL).
- **Export Selection**: Added ability to export only the currently selected rows.
- **Auto-Open JSON**: The editor now detects JSON content and offers to open it in a specialized preview or VS Code editor.

### Security

- **Dependency Updates**: Updated various dependencies to patch known security vulnerabilities and improve stability, including `brace-expansion`, `semver`, `lodash`, `qs`, and `minimist`.


## 1.1.0

- **Security**: Moved SQL generation for write operations (UPDATE, INSERT, DELETE) from the frontend to the backend to prevent SQL injection risks.
- **Security**: Centralized SQL escaping logic in `src/core/sql-utils.ts`.
- **Security**: Pinned GitHub Actions dependencies to specific commit hashes.
- **Architecture**: Refactored the monolithic `viewer.js` into modular components (`core/ui/modules/`) for better maintainability.
- **Build**: Updated build system to bundle frontend modules using `esbuild`.
- **Fix**: Resolved visual regression in cell editing mode where input styling was missing.
- **Fix**: Resolved "not a function" error during cell updates in native backend by using explicit `run` command for write operations.
- **Fix**: The export table dialog now defaults to the directory containing the database file, rather than the workspace root.
- **Docs**: Added "Buy Me a Coffee" link to the README and package configuration.

## 1.0.11

### Security

- **Fixed SQL injection in webview queries**: The frontend viewer now uses `escapeIdentifier()` for all table and column names in SQL queries (SELECT, INSERT, UPDATE, DELETE, ALTER TABLE, CREATE TABLE, PRAGMA). Previously, table names containing double quotes like `my"table` would cause syntax errors or potential SQL injection.

- **Fixed rowId injection vulnerability**: All SQL queries that use `rowid` in WHERE clauses now validate that the value is a finite number using `validateRowId()`. This prevents a compromised webview from injecting malicious SQL via crafted rowId values. Affected: `viewer.js` (UPDATE, DELETE queries), `nativeWorker.ts` (undo/redo operations).

### Bug Fixes

- **Fixed binary data serialization in undo history**: The main undo/redo tracker (`src/core/undo-history.ts`) now properly serializes `Uint8Array` (BLOB data) using base64 encoding. This ensures undo/redo works correctly when editing binary cells.

## 1.0.10

### Security

- **Fixed XSS vulnerability in schema names**: The `escapeHtml` function now escapes single quotes (`'` → `&#39;`), preventing DOM-based XSS attacks through malicious table or column names. Previously, a table named `user'); alert('XSS'); //` could execute arbitrary JavaScript when rendered in the sidebar.

- **Fixed SQL injection in identifier escaping**: Table and column names are now properly escaped by doubling internal double quotes (SQL standard). Previously, identifiers like `table"--DROP TABLE other` could break out of the quoted context. Affected: `nativeWorker.ts` (undo/redo), `tableExporter.ts` (export queries).

- **Fixed RPC prototype pollution**: The RPC message handler now uses `hasOwnProperty` check before invoking methods, preventing attackers from calling Object prototype methods like `constructor` or `__proto__`.

- **Fixed path traversal in downloadBlob**: Filenames are now sanitized using `path.basename()` to prevent writing files outside the intended directory. Previously, a filename like `../../etc/passwd` could write to arbitrary locations.

- **Fixed binary data serialization**: The undo/redo history tracker now properly serializes `Uint8Array` (BLOB data) using base64 encoding. Previously, `JSON.stringify` would corrupt binary data by converting it to `{"0": 1, "1": 2, ...}`.

- **Improved write operation detection**: SQL write detection now handles leading comments (`/* */`, `--`) and CTEs (`WITH ... AS`). Previously, queries like `/* log */ INSERT INTO...` would not be detected as write operations.

### Bug Fixes

- **Native SQLite fallback to WASM**: When the native SQLite backend fails to open a specific file (e.g., due to macOS sandboxing, permission issues, or file locks), the extension now automatically falls back to the WASM backend instead of showing an error. This fixes "SQLite error 14: unable to open database file" on macOS.

## 1.0.9

### Bug Fixes

- **Scroll position preserved when filtering**: Column filtering no longer resets the horizontal/vertical scroll position. When filtering columns on the far right of a wide table, the view now stays in place after the table re-renders.

## 1.0.8

### Improvements

- **Column widths fit titles**: Column widths are now calculated based on the column name length, ensuring headers are fully visible. Long column names are truncated with ellipsis (max 250px).
- **Default page size reduced**: Default rows per page changed from 1000 to 500 for better performance on large tables.
- **Simplified page size options**: Removed 5000 and 10000 row options to prevent performance issues. Options are now 100/250/500/1000.

### Internal

- Refactored webview into separate source files (HTML template, CSS, JavaScript) for better maintainability. The build process bundles and minifies them into a single HTML file.

## 1.0.7

### New Features

- **Primary key indicator**: Column headers now display a key icon for primary key columns, making it easy to identify primary keys at a glance.

### Improvements

- **Manual column filter**: Filters now require pressing Enter or clicking the search button to apply, instead of auto-filtering while typing. This provides better control and avoids unnecessary queries.

### Bug Fixes

- Fixed column filter returning no results causing headers to disappear, leaving users stuck with no way to clear the filter. Now shows a "No rows match the current filter" message while keeping filter inputs accessible.
- Fixed "n.on is not a function" error when opening databases in VS Code Web. The browser worker communication now correctly uses addEventListener instead of Node.js-style .on() method.

## 1.0.6

### Bug Fixes

- Fixed icons not showing

## 1.0.5

### New Features

- **Fully customizable column widths**: Columns can now be resized to any width (minimum 30px). Resize handle extends beyond cell border for easier grabbing on narrow columns.
- **Cell preview modal**: Click the expand icon on truncated cells to view and edit full content in a floating window. Includes JSON formatting, word wrap toggle, and character count.
- **Delete columns**: Select a column (click header selection icon) and press Delete button to remove the column and all its data.
- **Clear cell values (Cmd+Delete / Ctrl+Delete)**: Select cells and press Cmd+Delete (Mac) or Ctrl+Delete (Windows/Linux) to clear their values to NULL (or empty string for NOT NULL columns).

### Improvements

- Resize handle is now 10px wide with 4px extension beyond cell border for easier grabbing
- Column width minimum reduced from 60px to 30px for compact display
- Delete button now works for both row and column deletion

## 1.0.4

### Bug Fixes

- Fixed "no such column: rowid" error when viewing SQL views
- Views now display correctly (read-only, as SQLite views don't have rowid)

## 1.0.3

### New Features

- Column selection: Click on column header to select all cells in a column
- Cmd/Ctrl+Click on column header to add column to existing selection
- Visual indicator on column header when entire column is selected

## 1.0.2

### New Features

- Multi-cell selection with Cmd+Click (Mac) / Ctrl+Click (Windows/Linux)
- Range selection with Shift+Click
- Add to selection with Cmd+Shift+Click / Ctrl+Shift+Click
- Copy multiple cells to clipboard as tab-separated values

## 1.0.1

### Bug Fixes

- Fixed telemetry error when connection string is empty
- Fixed spam-clicking on cell borders preventing editing
- Fixed cell selection blocking edit mode on other cells
- Fixed empty column values showing 'undefined' instead of NULL
- Improved cell selection speed (reduced debounce from 200ms to 80ms)
- Added comprehensive error handling to prevent UI from breaking
- Added failsafe timeout to recover from stuck states

## 1.0.0

- Initial release
- View SQLite databases directly in VS Code
- Browse tables, views, and indexes
- Inline cell editing with double-click
- Sorting and filtering
- Pagination for large tables
- VS Code theme integration
