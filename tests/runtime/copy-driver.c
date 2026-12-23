/*
** Sanitizer driver for the copy functions in src/runtime/query-plan.c that
** only the native library has (sqlite3_sqliteexplorercopy_init): a save's
** copy into an existing database and the VFS its registration makes the
** default, which opens a name in the working folder's path by its bare name
** (register_folder_vfs); on macOS also its access-list functions and its
** volume reader, on Linux its reader of what a directory hands down
** (sqlite3_sqliteexplorerentries_init). On Windows the registration makes
** the win32 VFS the default with the rule for the files beside a database
** and the lists it gives them (register_beside_vfs), and the file functions
** find a folder by its identity; that part is built for Windows apart from
** the sanitizer lane (scripts/test-runtime-sanitizers.mjs --windows-copy-driver).
** scripts/test-runtime-sanitizers.mjs
** compiles that file as the native build does, as a loadable extension,
** with AddressSanitizer and UndefinedBehaviorSanitizer, and runs this
** against the amalgamation the runtime builder pins; its mutation arm then
** breaks the functions in one place at a time and requires this driver to
** fail.
**
** The amalgamation is part of this file, so the extension is handed SQLite's
** own table of API routines as a load would hand it.
*/
#include "sqlite3.c"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#include <limits.h>
#include <stdarg.h>
#include <errno.h>

int sqlite3_sqliteexplorercopy_init(sqlite3 *db, char **error, const sqlite3_api_routines *api);

static int failures = 0;

static void fail(const char *what, const char *detail){
  failures++;
  fprintf(stderr, "FAIL %s%s%s\n", what, detail ? ": " : "", detail ? detail : "");
}

static void exec_or_fail(sqlite3 *db, const char *sql){
  char *error = 0;
  if( sqlite3_exec(db, sql, 0, 0, &error)!=SQLITE_OK ) fail(sql, error);
  sqlite3_free(error);
}

#if !defined(_WIN32)
#include <signal.h>
#include <fcntl.h>
#include <sys/wait.h>
static volatile sig_atomic_t owner_may_waited;
static void owner_may_alarm(int number){ (void) number; owner_may_waited = 1; }

/* What sqlite_explorer_owner_may says about the account `uid` and the
** database at `name`: 1 or 0, and -1 for an error. */
/* Whether another process finds SQLite's reserved lock taken on the file at
** `path`. A process that closes any descriptor of a file ends every lock it
** holds on that file (POSIX record locks), which only another process sees. */
static int locked_elsewhere(const char *path, off_t start, off_t length){
  int status = 0;
  pid_t child = fork();
  if( child==0 ){
    struct flock probe;
    int fd = open(path, O_RDONLY);
    memset(&probe, 0, sizeof probe);
    probe.l_type = F_WRLCK;
    probe.l_whence = SEEK_SET;
    probe.l_start = start;
    probe.l_len = length;
    _exit(fd>=0 && fcntl(fd, F_GETLK, &probe)==0 && probe.l_type!=F_UNLCK ? 0 : 1);
  }
  return child>0 && waitpid(child, &status, 0)==child && WIFEXITED(status) && WEXITSTATUS(status)==0;
}
static int reserved_elsewhere(const char *path){
  return locked_elsewhere(path, 0x40000001 /* RESERVED_BYTE */, 1);
}
/* A read lock of a connection on a database. */
static int shared_elsewhere(const char *path){
  return locked_elsewhere(path, 0x40000002 /* SHARED_FIRST */, 510);
}
/* The lock every connection with a log index open holds on it (UNIX_SHM_DMS). */
static int index_held_elsewhere(const char *path){
  return locked_elsewhere(path, 128, 1);
}
/* This program, which main() runs as another process's write with --write. */
static const char *driver_path;
/* Whether another process's SQLite, through the unix VFS and without waiting
** for a lock, commits `sql` on the database at `path`. */
static int writer_elsewhere(const char *path, const char *sql){
  int status = 0;
  pid_t child = fork();
  if( child==0 ){
    execl(driver_path, driver_path, "--write", path, sql, (char *) 0);
    _exit(127);
  }
  return child>0 && waitpid(child, &status, 0)==child && WIFEXITED(status) && WEXITSTATUS(status)==0;
}
/* How many descriptors this process has open. */
static int open_descriptors(void){
  int count = 0;
  for( int fd=0; fd<4096; fd++ ) if( fcntl(fd, F_GETFD)!=-1 ) count++;
  return count;
}

static int owner_may_of(sqlite3 *db, const char *name, unsigned uid){
  sqlite3_stmt *statement = 0;
  int got = -1;
  if( sqlite3_prepare_v2(db, "SELECT sqlite_explorer_owner_may(?1, ?2)", -1, &statement, 0)==SQLITE_OK ){
    sqlite3_bind_text(statement, 1, name, -1, SQLITE_STATIC);
    sqlite3_bind_int64(statement, 2, (sqlite3_int64) uid);
    if( sqlite3_step(statement)==SQLITE_ROW ) got = sqlite3_column_int(statement, 0);
  }
  sqlite3_finalize(statement);
  return got;
}
#endif

/* Set where SQLite's EXCLUSIVE lock taken straight from SHARED is to be refused (refusing_fcntl). */
static int refused_exclusive;

static void make_database(const char *path, const char *sql){
  sqlite3 *db = 0;
  int refusing = refused_exclusive;
  /* Made whole, its log checkpointed into it at the close. */
  refused_exclusive = 0;
  unlink(path);
  if( sqlite3_open(path, &db)!=SQLITE_OK ) fail("open a new database", path);
  exec_or_fail(db, sql);
  sqlite3_close(db);
  refused_exclusive = refusing;
}

/*
** Runs one function of the copy with a text argument (or NULL). Returns the
** statement's result code; *text gets the result as text, or the message.
*/
static int call(sqlite3 *copier, const char *function, const char *argument, char *text, size_t room){
  char sql[128];
  sqlite3_stmt *statement = 0;
  int rc;
  snprintf(sql, sizeof sql, "SELECT %s(?)", function);
  text[0] = 0;
  if( sqlite3_prepare_v2(copier, sql, -1, &statement, 0)!=SQLITE_OK ){
    fail("prepare", sqlite3_errmsg(copier));
    return SQLITE_ERROR;
  }
  if( argument ) sqlite3_bind_text(statement, 1, argument, -1, SQLITE_TRANSIENT);
  rc = sqlite3_step(statement);
  if( rc==SQLITE_ROW ){
    const unsigned char *value = sqlite3_column_text(statement, 0);
    snprintf(text, room, "%s", value ? (const char *) value : "(null)");
    rc = SQLITE_OK;
  }else{
    snprintf(text, room, "%s", sqlite3_errmsg(copier));
    rc = sqlite3_extended_errcode(copier);
  }
  sqlite3_finalize(statement);
  return rc;
}

static void tables_are(const char *path, const char *expected){
  sqlite3 *db = 0;
  sqlite3_stmt *statement = 0;
  const unsigned char *names;
  if( sqlite3_open_v2(path, &db, SQLITE_OPEN_READONLY, 0)!=SQLITE_OK
   || sqlite3_prepare_v2(db, "SELECT group_concat(name) FROM sqlite_schema WHERE type='table'", -1, &statement, 0)!=SQLITE_OK
   || sqlite3_step(statement)!=SQLITE_ROW ){
    fail("read the tables", sqlite3_errmsg(db));
  }else{
    names = sqlite3_column_text(statement, 0);
    if( !names || strcmp((const char *) names, expected)!=0 ) fail("the tables after a copy", names ? (const char *) names : "(none)");
  }
  sqlite3_finalize(statement);
  sqlite3_close(db);
}

#if defined(__APPLE__)
/*
** The access-list functions of the same library (sqlite3_sqliteexplorerentries_init):
** a list read and set through a descriptor, malformed lists refused before the
** system reads them, a list the file refuses to show is an error and not "no list",
** and the ids of a group and an account.
*/
#include <fcntl.h>
#include <membership.h>
#include <stddef.h>
#include <sys/mount.h>

int sqlite3_sqliteexplorerentries_init(sqlite3 *db, char **error, const sqlite3_api_routines *api);

static void put_word(unsigned char *at, unsigned value){
  at[0] = value & 0xff; at[1] = (value >> 8) & 0xff; at[2] = (value >> 16) & 0xff; at[3] = (value >> 24) & 0xff;
}

/* A list in the external form: `entries` entries, each `id` with `flags` and `rights`. */
static int make_list(unsigned char *out, unsigned magic, unsigned count, int entries, const unsigned char *id, const unsigned *flags, const unsigned *rights){
  memset(out, 0, 44);
  put_word(out, magic);
  put_word(out + 36, count);
  for( int i=0; i<entries; i++ ){
    memcpy(out + 44 + i*24, id, 16);
    put_word(out + 44 + i*24 + 16, flags[i]);
    put_word(out + 44 + i*24 + 20, rights[i]);
  }
  return 44 + entries*24;
}

/* Runs `sql` with ?1 = first and ?2 = a blob (kind 1), text (kind 2) or NULL (kind 0).
** Returns the result code; the value's type, length and bytes go to the rest. */
static int entries_call(sqlite3 *db, const char *sql, sqlite3_int64 first, const void *value, int length, int kind,
                        int *type, unsigned char *out, int *out_length){
  sqlite3_stmt *statement = 0;
  int rc;
  *type = 0;
  *out_length = -1;
  if( sqlite3_prepare_v2(db, sql, -1, &statement, 0)!=SQLITE_OK ){
    fail("prepare", sqlite3_errmsg(db));
    return SQLITE_ERROR;
  }
  sqlite3_bind_int64(statement, 1, first);
  if( kind==1 ) sqlite3_bind_blob(statement, 2, value, length, SQLITE_TRANSIENT);
  if( kind==2 ) sqlite3_bind_text(statement, 2, (const char *) value, length, SQLITE_TRANSIENT);
  if( kind==3 ) sqlite3_bind_int64(statement, 2, (sqlite3_int64) length);
  rc = sqlite3_step(statement);
  if( rc==SQLITE_ROW ){
    *type = sqlite3_column_type(statement, 0);
    *out_length = sqlite3_column_bytes(statement, 0);
    if( out && *out_length>0 && *out_length<=4096 ) memcpy(out, sqlite3_column_blob(statement, 0), (size_t) *out_length);
    rc = SQLITE_OK;
  }
  sqlite3_finalize(statement);
  return rc;
}

#include <sys/acl.h>

/* The library's acl_set_fd_np, as a check has the system refuse it with refused_with. */
static void (*(*refused_real_dlsym)(sqlite3_vfs *, void *, const char *))(void);
static int refused_with;

static int refused_set_fd(int fd, acl_t list, acl_type_t kind){
  (void) fd; (void) list; (void) kind;
  errno = refused_with;
  return -1;
}

static void (*refused_dlsym(sqlite3_vfs *vfs, void *program, const char *name))(void){
  if( strcmp(name, "acl_set_fd_np")==0 ) return (void (*)(void)) refused_set_fd;
  return refused_real_dlsym(vfs, program, name);
}

/* A list taken off fd that the system refuses with `code` gives the error `expected`. */
static void refused_set_is(sqlite3 *db, int fd, int code, const char *expected){
  sqlite3_vfs *vfs = sqlite3_vfs_find(0);
  sqlite3_stmt *statement = 0;
  int rc;
  if( !vfs || !vfs->xDlSym ){ fail("find the VFS's xDlSym", 0); return; }
  refused_real_dlsym = vfs->xDlSym;
  refused_with = code;
  vfs->xDlSym = refused_dlsym;
  if( sqlite3_prepare_v2(db, "SELECT sqlite_explorer_set_entries(?1, NULL)", -1, &statement, 0)!=SQLITE_OK ){
    vfs->xDlSym = refused_real_dlsym;
    fail("prepare a change of a list", sqlite3_errmsg(db));
    return;
  }
  sqlite3_bind_int(statement, 1, fd);
  rc = sqlite3_step(statement);
  vfs->xDlSym = refused_real_dlsym;
  if( rc==SQLITE_ROW ) fail("a change of a list the system refuses", "taken");
  else if( strcmp(sqlite3_errmsg(db), expected)!=0 ) fail(expected, sqlite3_errmsg(db));
  sqlite3_finalize(statement);
}

static void entries_checks(sqlite3 *db, const char *directory){
  static const char *READ = "SELECT sqlite_explorer_entries(?1)";
  static const char *SET = "SELECT sqlite_explorer_set_entries(?1, ?2)";
  unsigned char list[44 + 130*24], got[4096], expected[32];
  unsigned flags[130], rights[130];
  uuid_t nobody, me;
  char path[1024];
  char *error = 0;
  int fd, length, type, got_length;
  if( sqlite3_sqliteexplorerentries_init(db, &error, &sqlite3Apis)!=SQLITE_OK ) fail("register the access-list functions", error);
  sqlite3_free(error);
  snprintf(path, sizeof path, "%s/entries.bin", directory);
  unlink(path);
  fd = open(path, O_RDWR | O_CREAT | O_EXCL, 0600);
  if( fd<0 ){ fail("make a file for the access lists", path); return; }

  /* None yet: NULL, not an error. */
  if( entries_call(db, READ, fd, 0, 0, 0, &type, got, &got_length)!=SQLITE_OK || type!=SQLITE_NULL ) fail("no list reads as NULL", 0);

  /* The ids of this process's group and account, in that order. */
  if( mbr_gid_to_uuid(getgid(), expected)!=0 || mbr_uid_to_uuid(getuid(), expected + 16)!=0 ) fail("the system's ids", 0);
  if( entries_call(db, "SELECT sqlite_explorer_member_ids(?1, ?2)", getgid(), 0, (int) getuid(), 3, &type, got, &got_length)!=SQLITE_OK
   || type!=SQLITE_BLOB || got_length!=32 || memcmp(got, expected, 32)!=0 ){
    fail("the ids of a group and an account", 0);
  }
  memcpy(me, expected + 16, 16);
  if( mbr_uid_to_uuid((uid_t) -2, nobody)!=0 ) fail("the id of nobody", 0);

  /* Set, and read back as set: one that allows read, one that refuses write. */
  flags[0] = 1; rights[0] = 0x2;
  flags[1] = 2; rights[1] = 0x4;
  length = make_list(list, 0x012cc16du, 2, 2, nobody, flags, rights);
  if( entries_call(db, SET, fd, list, length, 1, &type, got, &got_length)!=SQLITE_OK ) fail("set a list", sqlite3_errmsg(db));
  if( entries_call(db, READ, fd, 0, 0, 0, &type, got, &got_length)!=SQLITE_OK || type!=SQLITE_BLOB || got_length!=length
   || memcmp(got + 36, list + 36, (size_t) (length - 36))!=0 ){
    fail("the list read back", 0);
  }

  /* Refused, and the list stays as it was: too short, a length that is no
  ** count of entries, a count that is not the length's, another first word,
  ** more entries than the system keeps, text. */
  {
    unsigned char bad[44 + 130*24];
    int bad_length;
    struct { const char *what; int count_field, entries, magic_ok, cut, text; } cases[] = {
      {"a list too short", 0, 0, 1, 34, 0},
      {"a length that is no count of entries", 1, 1, 1, 1, 0},
      {"a count that is not the length's", 1, 2, 1, 0, 0},
      {"another first word", 1, 1, 0, 0, 0},
      {"more entries than the system keeps", 129, 129, 1, 0, 0},
      {"text", 1, 1, 1, 0, 1},
    };
    for( int i=0; i<130; i++ ){ flags[i] = 1; rights[i] = 0x2; }
    for( size_t c=0; c<sizeof cases/sizeof cases[0]; c++ ){
      bad_length = make_list(bad, cases[c].magic_ok ? 0x012cc16du : 0x12345678u, (unsigned) cases[c].count_field, cases[c].entries, nobody, flags, rights) - cases[c].cut;
      if( entries_call(db, SET, fd, bad, bad_length, cases[c].text ? 2 : 1, &type, got, &got_length)==SQLITE_OK ) fail("a malformed list was taken", cases[c].what);
    }
    if( entries_call(db, READ, fd, 0, 0, 0, &type, got, &got_length)!=SQLITE_OK || got_length!=length
     || memcmp(got + 36, list + 36, (size_t) (length - 36))!=0 ){
      fail("the list after the refused ones", 0);
    }
  }

  /* Cleared: NULL again. */
  if( entries_call(db, SET, fd, 0, 0, 0, &type, got, &got_length)!=SQLITE_OK ) fail("clear a list", sqlite3_errmsg(db));
  if( entries_call(db, READ, fd, 0, 0, 0, &type, got, &got_length)!=SQLITE_OK || type!=SQLITE_NULL ) fail("a cleared list reads as NULL", 0);

  /* A change the system refuses: told apart where the volume keeps no lists. */
  refused_set_is(db, fd, ENOTSUP, "This volume keeps no access lists.");
  refused_set_is(db, fd, EOPNOTSUPP, "This volume keeps no access lists.");
  refused_set_is(db, fd, EPERM, "The access list could not be set.");

  /* A list the file refuses to show this account is an error, not "no list". */
  if( getuid()!=0 ){
    flags[0] = 2; rights[0] = 0x800;
    length = make_list(list, 0x012cc16du, 1, 1, me, flags, rights);
    if( entries_call(db, SET, fd, list, length, 1, &type, got, &got_length)!=SQLITE_OK ) fail("set a list that refuses to be read", sqlite3_errmsg(db));
    if( entries_call(db, READ, fd, 0, 0, 0, &type, got, &got_length)==SQLITE_OK ) fail("a list the file refuses to show", type==SQLITE_NULL ? "read as no list" : "read");
    if( entries_call(db, SET, fd, 0, 0, 0, &type, got, &got_length)!=SQLITE_OK ) fail("clear a list that refuses to be read", sqlite3_errmsg(db));
  }

  /* A descriptor that is not open. */
  if( entries_call(db, READ, 1000000, 0, 0, 0, &type, got, &got_length)==SQLITE_OK ) fail("read through a descriptor not open", 0);
  if( entries_call(db, SET, 1000000, 0, 0, 0, &type, got, &got_length)==SQLITE_OK ) fail("set through a descriptor not open", 0);

  close(fd);
  unlink(path);
}

/*
** The kind of a volume read through a descriptor: the same name and the same
** "local" as the system's fstatfs gives this program, for a directory and a
** file on the scratch volume and for the system's own mounts (devfs, and the
** automounter's, which is not local, where there is one). A descriptor that
** is not open is an error.
*/
/*
** A volume that ignores owners, as an image this program attaches with
** ownership off gives one: the account that mounted it is this one, and the
** answer says that the volume ignores owners.
*/
static void owners_ignored_check(sqlite3 *db, const char *directory){
  static const char *OWNER = "SELECT sqlite_explorer_volume_owner(?1)";
  char image[1024], point[1024], command[3300], expected[64], got[4096];
  int fd, type, got_length;
  if( strchr(directory, '\'') ) fail("a scratch folder the shell can be given in quotes", directory);
  snprintf(image, sizeof image, "%s/owners.dmg", directory);
  snprintf(point, sizeof point, "%s/owners", directory);
  unlink(image);
  mkdir(point, 0700);
  snprintf(command, sizeof command,
    "hdiutil create -quiet -size 4m -fs APFS -volname owners '%s' && hdiutil attach -quiet -nobrowse -owners off -mountpoint '%s' '%s'",
    image, point, image);
  if( system(command)!=0 ) fail("attach an image that ignores owners", image);
  fd = open(point, O_RDONLY);
  if( fd<0 ) fail("open the image that ignores owners", point);
  snprintf(expected, sizeof expected, "%u 1", (unsigned) getuid());
  if( entries_call(db, OWNER, fd, 0, 0, 0, &type, (unsigned char *) got, &got_length)!=SQLITE_OK || type!=SQLITE_TEXT
   || got_length!=(int) strlen(expected) || memcmp(got, expected, (size_t) got_length)!=0 ){
    fail("the owner of a volume that ignores owners", point);
  }
  close(fd);
  snprintf(command, sizeof command, "hdiutil detach -quiet '%s'", point);
  if( system(command)!=0 ) fail("detach the image that ignores owners", point);
  rmdir(point);
  unlink(image);
}

/*
** A stored list read by a folder's descriptor and a name, for a file this
** account cannot open: the list sqlite_explorer_entries reads through the
** file's descriptor, with the owner, group and mode of that same file; and
** "changed" for a link at the name, a directory, nothing there, or a device or
** number that is not the file's.
*/
static int entries_at_call(sqlite3 *db, int folder, const char *name, sqlite3_uint64 device, sqlite3_uint64 inode,
                           int *type, unsigned char *out, int *out_length){
  sqlite3_stmt *statement = 0;
  char device_text[32], inode_text[32];
  int rc;
  *type = 0;
  *out_length = -1;
  snprintf(device_text, sizeof device_text, "%llu", (unsigned long long) device);
  snprintf(inode_text, sizeof inode_text, "%llu", (unsigned long long) inode);
  if( sqlite3_prepare_v2(db, "SELECT sqlite_explorer_entries_at(?1, ?2, ?3, ?4)", -1, &statement, 0)!=SQLITE_OK ){
    fail("prepare", sqlite3_errmsg(db));
  }
  sqlite3_bind_int(statement, 1, folder);
  sqlite3_bind_text(statement, 2, name, -1, SQLITE_TRANSIENT);
  sqlite3_bind_text(statement, 3, device_text, -1, SQLITE_TRANSIENT);
  sqlite3_bind_text(statement, 4, inode_text, -1, SQLITE_TRANSIENT);
  rc = sqlite3_step(statement);
  if( rc==SQLITE_ROW ){
    *type = sqlite3_column_type(statement, 0);
    *out_length = sqlite3_column_bytes(statement, 0);
    if( out && *out_length>0 && *out_length<=4096 ) memcpy(out, sqlite3_column_blob(statement, 0), (size_t) *out_length);
    rc = SQLITE_OK;
  }
  sqlite3_finalize(statement);
  return rc;
}

static int answers_changed(int type, const unsigned char *got, int got_length){
  return type==SQLITE_TEXT && got_length==7 && memcmp(got, "changed", 7)==0;
}

static void entries_at_checks(sqlite3 *db, const char *directory){
  static const char *READ = "SELECT sqlite_explorer_entries(?1)";
  static const char *SET = "SELECT sqlite_explorer_set_entries(?1, ?2)";
  unsigned char list[44 + 24], got[4096], read_back[4096];
  unsigned flags[1] = { 1 }, rights[1] = { 0x2 | 0x4 };
  uuid_t nobody;
  char file_path[1024], link_path[1024], folder_path[1024], plain_path[1024];
  struct stat file_stat, folder_stat, plain_stat;
  int folder, fd, type, got_length, read_length, length;
  snprintf(file_path, sizeof file_path, "%s/at-file", directory);
  snprintf(link_path, sizeof link_path, "%s/at-link", directory);
  snprintf(folder_path, sizeof folder_path, "%s/at-dir", directory);
  snprintf(plain_path, sizeof plain_path, "%s/at-plain", directory);
  unlink(file_path); unlink(link_path); rmdir(folder_path); unlink(plain_path);
  /* An entry for another account: this one is left only the mode, which allows nothing. */
  if( mbr_uid_to_uuid((uid_t) -2, nobody)!=0 ) fail("the id of another account", 0);
  fd = open(file_path, O_RDWR | O_CREAT | O_EXCL, 0640);
  if( fd<0 ) fail("make a file", file_path);
  length = make_list(list, 0x012cc16d, 1, 1, nobody, flags, rights);
  if( entries_call(db, SET, fd, list, length, 1, &type, got, &got_length)!=SQLITE_OK ) fail("set a list to read by name", file_path);
  if( entries_call(db, READ, fd, 0, 0, 0, &type, read_back, &read_length)!=SQLITE_OK || type!=SQLITE_BLOB || read_length<44 ){
    fail("read that list through the file", file_path);
  }
  close(fd);
  if( chmod(file_path, 0)!=0 || stat(file_path, &file_stat)!=0 ) fail("take every right off the file", file_path);
  if( geteuid()!=0 && open(file_path, O_RDONLY)>=0 ) fail("a file this account cannot open", file_path);
  folder = open(directory, O_RDONLY | O_DIRECTORY);
  if( folder<0 ) fail("open the folder", directory);

  /* The list, as read through the file, with that file's owner, group and mode. */
  if( entries_at_call(db, folder, "at-file", (sqlite3_uint64) (sqlite3_int64) file_stat.st_dev, file_stat.st_ino, &type, got, &got_length)!=SQLITE_OK
   || type!=SQLITE_BLOB || got_length!=12 + read_length || memcmp(got + 12, read_back, (size_t) read_length)!=0 ){
    fail("the list of a file read by its name", file_path);
  }
  if( (unsigned) (got[0] | got[1]<<8 | got[2]<<16 | (unsigned) got[3]<<24)!=(unsigned) file_stat.st_uid
   || (unsigned) (got[4] | got[5]<<8 | got[6]<<16 | (unsigned) got[7]<<24)!=(unsigned) file_stat.st_gid
   || ((unsigned) (got[8] | got[9]<<8 | got[10]<<16 | (unsigned) got[11]<<24) & 07777)!=(unsigned) (file_stat.st_mode & 07777) ){
    fail("the owner, group and mode of a file read by its name", file_path);
  }
  /* Another device or number than the file's. */
  if( entries_at_call(db, folder, "at-file", (sqlite3_uint64) (sqlite3_int64) file_stat.st_dev, file_stat.st_ino + 1, &type, got, &got_length)!=SQLITE_OK
   || !answers_changed(type, got, got_length) ){
    fail("a list read by name for another number", file_path);
  }
  if( entries_at_call(db, folder, "at-file", (sqlite3_uint64) (sqlite3_int64) file_stat.st_dev + 1, file_stat.st_ino, &type, got, &got_length)!=SQLITE_OK
   || !answers_changed(type, got, got_length) ){
    fail("a list read by name for another device", file_path);
  }
  /* A link at the name is not followed, a directory is not a file, and nothing there is not one either. */
  if( symlink("at-file", link_path)!=0 ) fail("make a link", link_path);
  if( entries_at_call(db, folder, "at-link", (sqlite3_uint64) (sqlite3_int64) file_stat.st_dev, file_stat.st_ino, &type, got, &got_length)!=SQLITE_OK
   || !answers_changed(type, got, got_length) ){
    fail("a list read by the name of a link", link_path);
  }
  if( mkdir(folder_path, 0700)!=0 || stat(folder_path, &folder_stat)!=0 ) fail("make a directory", folder_path);
  if( entries_at_call(db, folder, "at-dir", (sqlite3_uint64) (sqlite3_int64) folder_stat.st_dev, folder_stat.st_ino, &type, got, &got_length)!=SQLITE_OK
   || !answers_changed(type, got, got_length) ){
    fail("a list read by the name of a directory", folder_path);
  }
  if( entries_at_call(db, folder, "at-none", (sqlite3_uint64) (sqlite3_int64) file_stat.st_dev, file_stat.st_ino, &type, got, &got_length)!=SQLITE_OK
   || !answers_changed(type, got, got_length) ){
    fail("a list read by a name nothing has", directory);
  }
  /* A file with no list: its owner, group and mode alone. */
  fd = open(plain_path, O_RDWR | O_CREAT | O_EXCL, 0600);
  if( fd<0 || fstat(fd, &plain_stat)!=0 ) fail("make a file without a list", plain_path);
  close(fd);
  if( entries_at_call(db, folder, "at-plain", (sqlite3_uint64) (sqlite3_int64) plain_stat.st_dev, plain_stat.st_ino, &type, got, &got_length)!=SQLITE_OK
   || type!=SQLITE_BLOB || got_length!=12 ){
    fail("the answer for a file without a list", plain_path);
  }
  /* Not a bare name, and a descriptor not open. */
  if( entries_at_call(db, folder, "at-dir/x", (sqlite3_uint64) (sqlite3_int64) file_stat.st_dev, file_stat.st_ino, &type, got, &got_length)==SQLITE_OK ){
    fail("a list read by a name that is not bare", 0);
  }
  if( entries_at_call(db, 1000000, "at-file", (sqlite3_uint64) (sqlite3_int64) file_stat.st_dev, file_stat.st_ino, &type, got, &got_length)==SQLITE_OK ){
    fail("a list read in a folder not open", 0);
  }
  close(folder);
  chmod(file_path, 0600);
  unlink(file_path); unlink(link_path); rmdir(folder_path); unlink(plain_path);
}

/*
** A folder's new directory or file with nothing that folder hands down
** (sqlite_explorer_make_bare): made with no entry, at 0700 or 0600, inside a
** folder that hands an entry down; the answer names what is at the name and
** gives the list it then has; a taken name, a link included, is "exists" and
** the link is not followed; a folder that refuses this account the name is
** "The system refused it."; the thread's working folder is given back.
*/
#include <pwd.h>
static void (*(*bare_dlsym)(sqlite3_vfs *, void *, const char *))(void);
static int (*bare_mkdirx)(const char *, void *);
static int (*bare_openx)(const char *, int, void *);
static int bare_handing;
/* What the stand-in does to what is made: another file of this account's put
** at the name (1, by a rename) or a second name of one (2) once the file is
** made; another owner (1) or mode (2) for the directory made; a working
** folder that is given back with a failure. */
static int bare_swap, bare_fake, bare_fail_restore;
static const char *bare_other;
static ino_t bare_marked;
static int (*bare_fstat)(int, struct stat *);
static int (*bare_fchdir)(int);
static int handing_fstat(int fd, struct stat *stats){
  int rc = bare_fstat(fd, stats);
  if( rc==0 && bare_marked && stats->st_ino==bare_marked ){
    if( bare_fake==1 ) stats->st_uid = 4242;
    if( bare_fake==2 ) stats->st_mode = (stats->st_mode & ~07777) | 0755;
  }
  return rc;
}
static int handing_fchdir(int fd){
  int rc = bare_fchdir(fd);
  if( fd==-1 && bare_fail_restore ){ errno = EPERM; return -1; }
  return rc;
}
/* An entry for the group everyone to read, as a volume might put on what is made whatever is asked. */
static acl_t bare_entry(void){
  acl_t acl = acl_init(1);
  acl_entry_t entry;
  acl_permset_t rights;
  uuid_t everyone;
  if( !acl || mbr_gid_to_uuid(12, everyone)!=0 || acl_create_entry(&acl, &entry)!=0 ) return acl;
  acl_set_tag_type(entry, ACL_EXTENDED_ALLOW);
  acl_set_qualifier(entry, everyone);
  acl_get_permset(entry, &rights);
  acl_add_perm(rights, ACL_READ_DATA);
  acl_set_permset(entry, rights);
  return acl;
}
static int handing_mkdirx(const char *name, void *security){
  int made = bare_mkdirx(name, security);
  struct stat stats;
  if( made==0 && bare_fake && lstat(name, &stats)==0 ) bare_marked = stats.st_ino;
  if( made==0 && bare_handing ){
    acl_t acl = bare_entry();
    if( !acl || acl_set_link_np(name, ACL_TYPE_EXTENDED, acl)!=0 ) fail("hand an entry to a directory made", name);
    if( acl ) acl_free(acl);
  }
  return made;
}
static int handing_openx(const char *name, int flags, void *security){
  int fd = bare_openx(name, flags, security);
  if( fd>=0 && bare_swap==1 && rename(bare_other, name)!=0 ) fail("put another file at the name", name);
  if( fd>=0 && bare_swap==2 && (unlink(name)!=0 || link(bare_other, name)!=0) ) fail("put a second name of another file at the name", name);
  if( fd>=0 && bare_handing ){
    acl_t acl = bare_entry();
    if( !acl || acl_set_fd_np(fd, acl, ACL_TYPE_EXTENDED)!=0 ) fail("hand an entry to a file made", name);
    if( acl ) acl_free(acl);
  }
  return fd;
}
static void (*handing_dlsym(sqlite3_vfs *vfs, void *program, const char *symbol))(void){
  void (*found)(void) = bare_dlsym(vfs, program, symbol);
  if( strcmp(symbol, "mkdirx_np")==0 ){ bare_mkdirx = (int (*)(const char *, void *)) found; return found ? (void (*)(void)) handing_mkdirx : 0; }
  if( strcmp(symbol, "openx_np")==0 ){ bare_openx = (int (*)(const char *, int, void *)) found; return found ? (void (*)(void)) handing_openx : 0; }
  if( strcmp(symbol, "fstat")==0 || strcmp(symbol, "fstat$INODE64")==0 ){ bare_fstat = (int (*)(int, struct stat *)) found; return found ? (void (*)(void)) handing_fstat : 0; }
  if( strcmp(symbol, "pthread_fchdir_np")==0 ){ bare_fchdir = (int (*)(int)) found; return found ? (void (*)(void)) handing_fchdir : 0; }
  return found;
}

/* sqlite_explorer_make_bare(folder, name, kind): the result code; the answer's type, bytes and length go to the rest. */
static int bare_call(sqlite3 *db, int folder, const char *name, const char *kind, int *type, unsigned char *out, int *length, char *message, size_t room){
  sqlite3_stmt *statement = 0;
  int rc;
  *type = 0;
  *length = -1;
  message[0] = 0;
  if( sqlite3_prepare_v2(db, "SELECT sqlite_explorer_make_bare(?1, ?2, ?3)", -1, &statement, 0)!=SQLITE_OK ){
    fail("prepare", sqlite3_errmsg(db));
    return SQLITE_ERROR;
  }
  sqlite3_bind_int(statement, 1, folder);
  sqlite3_bind_text(statement, 2, name, -1, SQLITE_TRANSIENT);
  sqlite3_bind_text(statement, 3, kind, -1, SQLITE_TRANSIENT);
  rc = sqlite3_step(statement);
  if( rc==SQLITE_ROW ){
    *type = sqlite3_column_type(statement, 0);
    *length = sqlite3_column_bytes(statement, 0);
    if( *length>0 && *length<=4096 ) memcpy(out, sqlite3_column_blob(statement, 0), (size_t) *length);
    rc = SQLITE_OK;
  }else{
    snprintf(message, room, "%s", sqlite3_errmsg(db));
  }
  sqlite3_finalize(statement);
  return rc;
}

/* Whether the answer names the object at path (device, number, owner) and gives the list it has. */
static void bare_answer_is(const unsigned char *got, int length, const char *path, int directory, const char *what){
  struct stat stats;
  sqlite3_uint64 device = 0, number = 0;
  unsigned owner = 0;
  unsigned char external[4096];
  int fd = open(path, O_RDONLY | O_NOFOLLOW | (directory ? O_DIRECTORY : 0));
  acl_t list = fd>=0 ? acl_get_fd_np(fd, ACL_TYPE_EXTENDED) : 0;
  ssize_t size = list ? acl_size(list) : 0;
  if( fd<0 || fstat(fd, &stats)!=0 || length<20 ){
    fail(what, path);
  }else{
    for( int at=0; at<8; at++ ){
      device |= (sqlite3_uint64) got[at] << (8 * at);
      number |= (sqlite3_uint64) got[8 + at] << (8 * at);
    }
    for( int at=0; at<4; at++ ) owner |= (unsigned) got[16 + at] << (8 * at);
    if( device!=(sqlite3_uint64) (sqlite3_int64) (int) stats.st_dev || number!=(sqlite3_uint64) stats.st_ino || owner!=(unsigned) stats.st_uid ){
      fail(what, "the device, number or owner differ from the object's");
    }
    if( !list ? length!=20 : (size<=0 || size>4096 || acl_copy_ext_native(external, list, size)!=size || length!=20 + size || memcmp(got + 20, external, (size_t) size)!=0) ){
      fail(what, "the list differs from the object's");
    }
  }
  if( list ) acl_free(list);
  if( fd>=0 ) close(fd);
}

/* Whether the object at path has no entry. */
static int bare_no_entry(const char *path, int directory){
  int fd = open(path, O_RDONLY | O_NOFOLLOW | (directory ? O_DIRECTORY : 0));
  acl_t list = fd>=0 ? acl_get_fd_np(fd, ACL_TYPE_EXTENDED) : 0;
  acl_entry_t entry;
  int none = fd>=0 && (!list || acl_get_entry(list, ACL_FIRST_ENTRY, &entry)!=0);
  if( list ) acl_free(list);
  if( fd>=0 ) close(fd);
  return none;
}

static void bare_checks(sqlite3 *db, const char *directory){
  char folder_path[1024], denied_path[1024], path[1100], target[1100], message[512], before[1024], after[1024], command[1300];
  unsigned char got[4096];
  struct stat stats;
  int folder, denied, type, length;
  const char *kinds[] = { "directory", "file" };
  snprintf(folder_path, sizeof folder_path, "%s/bare", directory);
  snprintf(denied_path, sizeof denied_path, "%s/bare-denied", directory);
  if( mkdir(folder_path, 0700)!=0 || mkdir(denied_path, 0700)!=0 ){ fail("make folders", folder_path); return; }
  /* The folder hands an entry down to what is made in it. */
  snprintf(command, sizeof command, "chmod +a 'group:everyone allow read,file_inherit,directory_inherit,only_inherit' '%s'", folder_path);
  if( system(command)!=0 ) fail("give a folder an entry it hands down", folder_path);
  folder = open(folder_path, O_RDONLY | O_DIRECTORY);
  if( folder<0 || !getcwd(before, sizeof before) ){ fail("open a folder", folder_path); return; }
  /* Control: a directory made there by mkdir takes the entry the folder hands down. */
  snprintf(path, sizeof path, "%s/plain", folder_path);
  if( mkdir(path, 0700)!=0 || bare_no_entry(path, 1) ) fail("a directory made by mkdir takes the entry its folder hands down (control)", path);
  for( int k=0; k<2; k++ ){
    int directory_kind = k==0;
    char name[32];
    snprintf(name, sizeof name, "made-%s", kinds[k]);
    snprintf(path, sizeof path, "%s/%s", folder_path, name);
    if( bare_call(db, folder, name, kinds[k], &type, got, &length, message, sizeof message)!=SQLITE_OK || type!=SQLITE_BLOB ){
      fail("make a bare object", message[0] ? message : kinds[k]);
      continue;
    }
    if( lstat(path, &stats)!=0 || (directory_kind ? !S_ISDIR(stats.st_mode) : !S_ISREG(stats.st_mode))
     || (stats.st_mode & 07777)!=(directory_kind ? 0700 : 0600) ){
      fail("a bare object is made with its mode", path);
    }
    if( !bare_no_entry(path, directory_kind) ) fail("a bare object has no entry its folder hands down", path);
    bare_answer_is(got, length, path, directory_kind, "the answer names the object made and its list");
    if( !getcwd(after, sizeof after) || strcmp(before, after)!=0 ) fail("the working folder is given back", after);
    /* Taken: "exists". */
    if( bare_call(db, folder, name, kinds[1 - k], &type, got, &length, message, sizeof message)!=SQLITE_OK
     || type!=SQLITE_TEXT || length!=6 || memcmp(got, "exists", 6)!=0 ){
      fail("a taken name answers exists", path);
    }
    if( bare_call(db, folder, name, kinds[k], &type, got, &length, message, sizeof message)!=SQLITE_OK
     || type!=SQLITE_TEXT || length!=6 || memcmp(got, "exists", 6)!=0 ){
      fail("a name taken by the same kind answers exists", path);
    }
  }
  /* A link at the name: "exists", and nothing is made where it leads. */
  snprintf(path, sizeof path, "%s/link", folder_path);
  snprintf(target, sizeof target, "%s/led-to", folder_path);
  if( symlink(target, path)!=0 ) fail("make a link", path);
  for( int k=0; k<2; k++ ){
    if( bare_call(db, folder, "link", kinds[k], &type, got, &length, message, sizeof message)!=SQLITE_OK
     || type!=SQLITE_TEXT || length!=6 || memcmp(got, "exists", 6)!=0 ){
      fail("a link at the name answers exists", path);
    }
    if( lstat(target, &stats)==0 ) fail("nothing is made where a link at the name leads", target);
  }
  unlink(path);
  /* A volume that puts an entry on what is made whatever is asked: the answer gives that list. */
  {
    sqlite3_vfs *was = sqlite3_vfs_find(0);
    static sqlite3_vfs handing;
    char other[1100];
    handing = *was;
    handing.zName = "bare-handing";
    handing.pNext = 0;
    bare_dlsym = was->xDlSym;
    handing.xDlSym = handing_dlsym;
    sqlite3_vfs_register(&handing, 1);
    /* What is looked at once the file is made is that file, not what is at its name by then:
    ** another file of this account's of the same mode, or a second name of one. */
    snprintf(other, sizeof other, "%s/other-file", directory);
    bare_other = other;
    for( int swap=1; swap<=2; swap++ ){
      char name[32];
      int fd = open(other, O_RDWR | O_CREAT | O_EXCL, 0600);
      if( fd<0 ) fail("make another file of this account's", other);
      else close(fd);
      bare_swap = swap;
      snprintf(name, sizeof name, "moved-%d", swap);
      if( bare_call(db, folder, name, "file", &type, got, &length, message, sizeof message)==SQLITE_OK || strcmp(message, "What is at the name is not what was made.")!=0 ){
        fail(swap==1 ? "a file at the name of the file made is not said as it" : "a second name of another file at the name of the file made is not said as it", message);
      }
      bare_swap = 0;
      if( !getcwd(after, sizeof after) || strcmp(before, after)!=0 ) fail("the working folder is given back", after);
      unlink(other);
    }
    /* A directory that is not this account's, or not of mode 0700, is not said as made. */
    for( int fake=1; fake<=2; fake++ ){
      char name[32];
      bare_fake = fake;
      snprintf(name, sizeof name, "faked-%d", fake);
      if( bare_call(db, folder, name, "directory", &type, got, &length, message, sizeof message)==SQLITE_OK || strcmp(message, "What is at the name is not what was made.")!=0 ){
        fail(fake==1 ? "a directory of another account's at the name is not said as made" : "a directory of another mode at the name is not said as made", message);
      }
      bare_fake = 0;
      bare_marked = 0;
    }
    /* A working folder that could not be given back fails the call. */
    bare_fail_restore = 1;
    if( bare_call(db, folder, "restored", "directory", &type, got, &length, message, sizeof message)==SQLITE_OK
     || strcmp(message, "The thread's working folder could not be given back.")!=0 ){
      fail("a working folder that could not be given back fails the call", message);
    }
    bare_fail_restore = 0;
    bare_handing = 1;
    for( int k=0; k<2; k++ ){
      char name[32];
      snprintf(name, sizeof name, "handed-%s", kinds[k]);
      snprintf(path, sizeof path, "%s/%s", folder_path, name);
      if( bare_call(db, folder, name, kinds[k], &type, got, &length, message, sizeof message)!=SQLITE_OK || type!=SQLITE_BLOB ){
        fail("make an object on a volume that hands an entry down", message[0] ? message : kinds[k]);
        continue;
      }
      if( bare_no_entry(path, k==0) ) fail("the object made has the entry the volume put on it", path);
      if( length<=20 ) fail("the answer gives the entry the volume put on the object", path);
      bare_answer_is(got, length, path, k==0, "the answer gives the list of an object the volume put an entry on");
    }
    bare_handing = 0;
    sqlite3_vfs_register(was, 1);
    sqlite3_vfs_unregister(&handing);
  }
  /* A folder that refuses this account new names. Root is refused nothing. */
  if( geteuid()!=0 ){
    snprintf(command, sizeof command, "chmod +a 'user:%s deny add_subdirectory,add_file' '%s'", getpwuid(geteuid())->pw_name, denied_path);
    if( system(command)!=0 ) fail("deny this account new names in a folder", denied_path);
    denied = open(denied_path, O_RDONLY | O_DIRECTORY);
    for( int k=0; k<2; k++ ){
      if( bare_call(db, denied, "refused", kinds[k], &type, got, &length, message, sizeof message)==SQLITE_OK || strcmp(message, "The system refused it.")!=0 ){
        fail("a folder that refuses this account the name", message);
      }
      if( !getcwd(after, sizeof after) || strcmp(before, after)!=0 ) fail("the working folder is given back after a refusal", after);
    }
    if( denied>=0 ) close(denied);
    snprintf(command, sizeof command, "chmod -N '%s'", denied_path);
    if( system(command)!=0 ) fail("take the entries off a folder", denied_path);
  }
  /* Bad arguments. */
  if( bare_call(db, folder, "x", "socket", &type, got, &length, message, sizeof message)==SQLITE_OK || !strstr(message, "takes a folder") ) fail("a kind that is neither", message);
  if( bare_call(db, folder, "../x", "file", &type, got, &length, message, sizeof message)==SQLITE_OK || !strstr(message, "takes a folder") ) fail("a name that is not bare", message);
  if( bare_call(db, folder, "..", "directory", &type, got, &length, message, sizeof message)==SQLITE_OK || !strstr(message, "takes a folder") ) fail("the name ..", message);
  close(folder);
  snprintf(command, sizeof command, "chmod -R -N '%s'", folder_path);
  if( system(command)!=0 ) fail("take the entries off a folder", folder_path);
}

static void volume_checks(sqlite3 *db, const char *directory){
  static const char *KIND = "SELECT sqlite_explorer_volume_kind(?1)";
  static const char *OWNER = "SELECT sqlite_explorer_volume_owner(?1)";
  /* The layout the library reads, as this program's headers have it. */
  _Static_assert(offsetof(struct statfs, f_owner) == 56, "owner at 56");
  _Static_assert(offsetof(struct statfs, f_flags) == 64, "flags at 64");
  _Static_assert(offsetof(struct statfs, f_fstypename) == 72, "kind at 72");
  _Static_assert(offsetof(struct statfs, f_mntonname) == 88, "mount point at 88");
  _Static_assert(sizeof(struct statfs) <= 64 + 4 + 4 + 16 + 4096, "room for the rest");
  const char *places[] = { directory, 0, "/", "/dev", "/System/Volumes/Data/home" };
  char path[1024], expected[64], got[4096];
  struct statfs facts;
  int fd, type, got_length, read = 0;
  snprintf(path, sizeof path, "%s/volume.bin", directory);
  unlink(path);
  fd = open(path, O_RDWR | O_CREAT | O_EXCL, 0600);
  if( fd>=0 ) close(fd);
  places[1] = path;
  for( size_t i=0; i<sizeof places/sizeof places[0]; i++ ){
    fd = open(places[i], O_RDONLY);
    if( fd<0 ){
      if( i<4 ) fail("open a place to read the volume of", places[i]);
      continue;
    }
    if( fstatfs(fd, &facts)!=0 ){
      fail("the system's own reading of a volume", places[i]);
    }else{
      snprintf(expected, sizeof expected, "%s %d", facts.f_fstypename, (facts.f_flags & MNT_LOCAL)!=0);
      if( entries_call(db, KIND, fd, 0, 0, 0, &type, (unsigned char *) got, &got_length)!=SQLITE_OK || type!=SQLITE_TEXT
       || got_length!=(int) strlen(expected) || memcmp(got, expected, (size_t) got_length)!=0 ){
        fail("the kind of a volume", places[i]);
      }
      snprintf(expected, sizeof expected, "%u %d", (unsigned) facts.f_owner, (facts.f_flags & MNT_IGNORE_OWNERSHIP)!=0);
      if( entries_call(db, OWNER, fd, 0, 0, 0, &type, (unsigned char *) got, &got_length)!=SQLITE_OK || type!=SQLITE_TEXT
       || got_length!=(int) strlen(expected) || memcmp(got, expected, (size_t) got_length)!=0 ){
        fail("the owner of a volume", places[i]);
      }
      read++;
    }
    close(fd);
  }
  if( read<4 ) fail("the volumes read", 0);
  if( entries_call(db, KIND, 1000000, 0, 0, 0, &type, (unsigned char *) got, &got_length)==SQLITE_OK ) fail("the volume of a descriptor not open", 0);
  if( entries_call(db, OWNER, 1000000, 0, 0, 0, &type, (unsigned char *) got, &got_length)==SQLITE_OK ) fail("the owner of the volume of a descriptor not open", 0);
  unlink(path);
  owners_ignored_check(db, directory);
}

/* acl_get_fd_np for the runtime library, which looks it up through the VFS:
** with unread_list_error set, a database's list cannot be read. */
#include <sys/acl.h>
static int unread_list_error;
static sqlite3_syscall_ptr (*unread_list_real_dlsym)(sqlite3_vfs *, void *, const char *);
static acl_t unread_list_get_fd(int fd, acl_type_t type){
  if( unread_list_error ){ errno = unread_list_error; return 0; }
  return acl_get_fd_np(fd, type);
}
static sqlite3_syscall_ptr unread_list_dlsym(sqlite3_vfs *vfs, void *program, const char *symbol){
  if( strcmp(symbol, "acl_get_fd_np")==0 ) return (sqlite3_syscall_ptr) unread_list_get_fd;
  return unread_list_real_dlsym(vfs, program, symbol);
}
#elif defined(__linux__)
/*
** The function of the same library that reads what a directory hands down
** (sqlite3_sqliteexplorerentries_init): none reads as NULL, entries set read
** back as set, a list past a thousand entries and a descriptor that only
** names the directory included, the entries the directory has for itself are
** not taken for them, its NFSv4 list is not read from them, and a descriptor
** that is not open is an error and not "none".
*/
#include <errno.h>
#include <fcntl.h>
#include <sys/xattr.h>
#ifndef O_PATH
#define O_PATH 010000000
#endif

int sqlite3_sqliteexplorerentries_init(sqlite3 *db, char **error, const sqlite3_api_routines *api);

/* Named entries of the long list: with the four others, 8,191 entries in 65,532 bytes, the most the kernel keeps. */
#define DEFAULTS_LONG 8187
#define DEFAULTS_BYTES (4 + (DEFAULTS_LONG + 4)*8)

static int defaults_read_as(sqlite3 *db, const char *sql, int fd, int *type, unsigned char *out, int *length){
  sqlite3_stmt *statement = 0;
  int rc;
  *type = 0;
  *length = -1;
  if( sqlite3_prepare_v2(db, sql, -1, &statement, 0)!=SQLITE_OK ){
    fail("prepare", sqlite3_errmsg(db));
    return SQLITE_ERROR;
  }
  sqlite3_bind_int(statement, 1, fd);
  rc = sqlite3_step(statement);
  if( rc==SQLITE_ROW ){
    *type = sqlite3_column_type(statement, 0);
    *length = sqlite3_column_bytes(statement, 0);
    if( out && *length>0 && *length<=DEFAULTS_BYTES ) memcpy(out, sqlite3_column_blob(statement, 0), (size_t) *length);
    rc = SQLITE_OK;
  }
  sqlite3_finalize(statement);
  return rc;
}

static int defaults_read(sqlite3 *db, int fd, int *type, unsigned char *out, int *length){
  return defaults_read_as(db, "SELECT sqlite_explorer_handed_down(?1)", fd, type, out, length);
}

/* One entry of the kernel's form: tag and rights, 16 bits each, then the id. */
static void put_entry(unsigned char *at, unsigned tag, unsigned rights, unsigned id){
  at[0] = tag & 0xff; at[1] = (tag >> 8) & 0xff; at[2] = rights & 0xff; at[3] = (rights >> 8) & 0xff;
  at[4] = id & 0xff; at[5] = (id >> 8) & 0xff; at[6] = (id >> 16) & 0xff; at[7] = (id >> 24) & 0xff;
}

/* The folder whose group fstat reads as this account's id, and fstat itself. */
static ino_t own_group_inode;
static int (*own_group_real_fstat)(int, struct stat *);
static int own_group_fstat(int fd, struct stat *stats){
  int rc = own_group_real_fstat(fd, stats);
  if( rc==0 && own_group_inode && stats->st_ino==own_group_inode ) stats->st_gid = geteuid();
  return rc;
}

/* An NFSv4 access list for getxattr, as a volume that keeps one gives it:
** the runtime library looks the call up through the VFS, which these
** replace. `nfs4_fake_name` is the attribute that has the list; the other
** has none, and `nfs4_fake_error` fails both. */
static const char *nfs4_fake_name;
static unsigned char nfs4_fake_list[512];
static long nfs4_fake_length;
static int nfs4_fake_error;
static sqlite3_syscall_ptr (*nfs4_real_dlsym)(sqlite3_vfs *, void *, const char *);
static ssize_t nfs4_getxattr(const char *path, const char *name, void *value, size_t size){
  if( nfs4_fake_name && strncmp(name, "system.nfs4_acl", 15)==0 ){
    if( nfs4_fake_error ){ errno = nfs4_fake_error; return -1; }
    if( strcmp(name, nfs4_fake_name)!=0 ){ errno = ENODATA; return -1; }
    if( size==0 ) return nfs4_fake_length;
    if( size<(size_t) nfs4_fake_length ){ errno = ERANGE; return -1; }
    memcpy(value, nfs4_fake_list, (size_t) nfs4_fake_length);
    return nfs4_fake_length;
  }
  return getxattr(path, name, value, size);
}
/* fgetxattr for the runtime library, which looks it up through the VFS: with
** access_fake_error set, a database's access ACL cannot be read. */
static int access_fake_error;
static sqlite3_syscall_ptr (*access_real_dlsym)(sqlite3_vfs *, void *, const char *);
static sqlite3_syscall_ptr (*current_real_dlsym)(sqlite3_vfs *, void *, const char *);
static ssize_t access_fgetxattr(int fd, const char *name, void *value, size_t size){
  if( access_fake_error && strcmp(name, "system.posix_acl_access")==0 ){ errno = access_fake_error; return -1; }
  return fgetxattr(fd, name, value, size);
}
static sqlite3_syscall_ptr access_dlsym(sqlite3_vfs *vfs, void *program, const char *symbol){
  if( strcmp(symbol, "fgetxattr")==0 ) return (sqlite3_syscall_ptr) access_fgetxattr;
  return access_real_dlsym(vfs, program, symbol);
}
/* fremovexattr for the runtime library: with removal_fake_error set it fails
** with that error, as a filesystem that answers ENODATA for an access ACL a
** file does not have does (others take it off as done). */
static int removal_fake_error;
static sqlite3_syscall_ptr (*removal_real_dlsym)(sqlite3_vfs *, void *, const char *);
static int removal_fremovexattr(int fd, const char *name){
  if( removal_fake_error ){ errno = removal_fake_error; return -1; }
  return fremovexattr(fd, name);
}
static sqlite3_syscall_ptr removal_dlsym(sqlite3_vfs *vfs, void *program, const char *symbol){
  if( strcmp(symbol, "fremovexattr")==0 ) return (sqlite3_syscall_ptr) removal_fremovexattr;
  return removal_real_dlsym(vfs, program, symbol);
}
static sqlite3_syscall_ptr nfs4_dlsym(sqlite3_vfs *vfs, void *program, const char *symbol){
  if( strcmp(symbol, "getxattr")==0 ) return (sqlite3_syscall_ptr) nfs4_getxattr;
  return nfs4_real_dlsym(vfs, program, symbol);
}
/* The list as hex, in the attribute `name`. */
static void nfs4_list_is(const char *name, const char *hex){
  nfs4_fake_name = name;
  nfs4_fake_error = 0;
  for( nfs4_fake_length = 0; hex[0] && hex[1] && nfs4_fake_length<(long) sizeof nfs4_fake_list; hex += 2 ){
    unsigned value = 0;
    sscanf(hex, "%2x", &value);
    nfs4_fake_list[nfs4_fake_length++] = (unsigned char) value;
  }
}
/* What sqlite_explorer_handed_down(fd, 'nfs4 adds') says: its value, or -1 for NULL, -2 for an error. */
static int nfs4_adds_read(sqlite3 *db, int fd){
  sqlite3_stmt *statement = 0;
  int got = -2;
  if( sqlite3_prepare_v2(db, "SELECT sqlite_explorer_handed_down(?1, 'nfs4 adds')", -1, &statement, 0)==SQLITE_OK ){
    sqlite3_bind_int(statement, 1, fd);
    if( sqlite3_step(statement)==SQLITE_ROW ){
      got = sqlite3_column_type(statement, 0)==SQLITE_NULL ? -1 : sqlite3_column_int(statement, 0);
    }
  }
  sqlite3_finalize(statement);
  return got;
}

/* What sqlite_explorer_beside_rules says about the database at `name`. */
static void rules_are(sqlite3 *db, const char *name, int expected, const char *what){
  sqlite3_stmt *statement = 0;
  char text[32];
  int got = -1;
  if( sqlite3_prepare_v2(db, "SELECT sqlite_explorer_beside_rules(?1)", -1, &statement, 0)==SQLITE_OK ){
    sqlite3_bind_text(statement, 1, name, -1, SQLITE_STATIC);
    if( sqlite3_step(statement)==SQLITE_ROW ) got = sqlite3_column_int(statement, 0);
  }
  sqlite3_finalize(statement);
  snprintf(text, sizeof text, "%d", got);
  if( got!=expected ) fail(what, text);
}

static void defaults_checks(sqlite3 *db, const char *directory){
  /* user::rwx, user:1001:rwx, group::r-x, group:2001:r-x, mask::rwx, other::r-x */
  static unsigned char got[DEFAULTS_BYTES], long_list[DEFAULTS_BYTES];
  unsigned char handed[4 + 6*8], own[4 + 5*8];
  char path[1024];
  char *error = 0;
  int fd, type, length;
  if( sqlite3_sqliteexplorerentries_init(db, &error, &sqlite3Apis)!=SQLITE_OK ) fail("register the function for handed-down entries", error);
  sqlite3_free(error);
  snprintf(path, sizeof path, "%s/handing-down", directory);
  rmdir(path);
  if( mkdir(path, 0700)!=0 ){ fail("make a directory", path); return; }
  fd = open(path, O_RDONLY | O_DIRECTORY);
  if( fd<0 ){ fail("open the directory", path); return; }

  /* None yet: NULL, not an error. */
  if( defaults_read(db, fd, &type, got, &length)!=SQLITE_OK || type!=SQLITE_NULL ) fail("no handed-down entries read as NULL", 0);
  if( defaults_read_as(db, "SELECT sqlite_explorer_handed_down(?1, 'access')", fd, &type, got, &length)!=SQLITE_OK || type!=SQLITE_NULL ){
    fail("no entries of its own read as NULL", 0);
  }

  /* Entries the directory has for itself are not what it hands down. */
  memset(own, 0, sizeof own);
  own[0] = 2;
  put_entry(own + 4, 0x01, 7, 0xffffffffu);
  put_entry(own + 12, 0x02, 5, 1001);
  put_entry(own + 20, 0x04, 0, 0xffffffffu);
  put_entry(own + 28, 0x10, 5, 0xffffffffu);
  put_entry(own + 36, 0x20, 0, 0xffffffffu);
  if( fsetxattr(fd, "system.posix_acl_access", own, sizeof own, 0)!=0 ){
    fail("set the directory's own entries", strerror(errno));
  }else if( defaults_read(db, fd, &type, got, &length)!=SQLITE_OK || type!=SQLITE_NULL ){
    fail("the directory's own entries read as handed down", 0);
  }
  if( defaults_read_as(db, "SELECT sqlite_explorer_handed_down(?1, 'access')", fd, &type, got, &length)!=SQLITE_OK || type!=SQLITE_BLOB
   || length!=(int) sizeof own || memcmp(got, own, sizeof own)!=0 ){
    fail("the directory's own entries read back", 0);
  }

  /* Set, and read back as set. */
  memset(handed, 0, sizeof handed);
  handed[0] = 2;
  put_entry(handed + 4, 0x01, 7, 0xffffffffu);
  put_entry(handed + 12, 0x02, 7, 1001);
  put_entry(handed + 20, 0x04, 5, 0xffffffffu);
  put_entry(handed + 28, 0x08, 5, 2001);
  put_entry(handed + 36, 0x10, 7, 0xffffffffu);
  put_entry(handed + 44, 0x20, 5, 0xffffffffu);
  if( fsetxattr(fd, "system.posix_acl_default", handed, sizeof handed, 0)!=0 ){
    fail("set handed-down entries", strerror(errno));
  }else if( defaults_read(db, fd, &type, got, &length)!=SQLITE_OK || type!=SQLITE_BLOB
         || length!=(int) sizeof handed || memcmp(got, handed, sizeof handed)!=0 ){
    fail("the handed-down entries read back", 0);
  }

  /* Through a descriptor that only names the directory (O_PATH), the same. */
  {
    int named = open(path, O_PATH | O_DIRECTORY);
    if( named<0 ){
      fail("open the directory by name only", strerror(errno));
    }else{
      if( defaults_read(db, named, &type, got, &length)!=SQLITE_OK || type!=SQLITE_BLOB
       || length!=(int) sizeof handed || memcmp(got, handed, sizeof handed)!=0 ){
        fail("the handed-down entries read through a descriptor that only names the directory", 0);
      }
      close(named);
    }
  }

  /* Its NFSv4 list, which this filesystem does not keep, is not the entries it hands down. */
  if( defaults_read_as(db, "SELECT sqlite_explorer_handed_down(?1, 'nfs4')", fd, &type, got, &length)!=SQLITE_OK || type!=SQLITE_NULL ){
    fail("the NFSv4 list read as the handed-down entries", 0);
  }
  if( defaults_read_as(db, "SELECT sqlite_explorer_handed_down(?1, 'other')", fd, &type, got, &length)==SQLITE_OK ){
    fail("a list of no known kind read as an answer", 0);
  }

  /* A descriptor that is not open: an error, not "none". */
  close(fd);
  if( defaults_read(db, fd, &type, got, &length)==SQLITE_OK ) fail("a closed descriptor read as an answer", 0);
  rmdir(path);

  /* A list past 1,024 entries, as long as the kernel keeps, read whole, on a
  ** filesystem that keeps one that long (tmpfs; a 4 KiB block of ext4 does not). */
  snprintf(path, sizeof path, "/dev/shm/sqlite-explorer-long-%d", (int) getpid());
  rmdir(path);
  if( mkdir(path, 0700)!=0 ){ fail("make a directory on tmpfs", strerror(errno)); return; }
  fd = open(path, O_RDONLY | O_DIRECTORY);
  if( fd<0 ){ fail("open the directory on tmpfs", path); rmdir(path); return; }
  memset(long_list, 0, sizeof long_list);
  long_list[0] = 2;
  put_entry(long_list + 4, 0x01, 7, 0xffffffffu);
  /* The kernel takes named entries in the order of their ids. */
  for( int i=0; i<DEFAULTS_LONG; i++ ) put_entry(long_list + 12 + 8*i, 0x02, 5, 20000u + (unsigned) i);
  put_entry(long_list + 12 + 8*DEFAULTS_LONG, 0x04, 5, 0xffffffffu);
  put_entry(long_list + 20 + 8*DEFAULTS_LONG, 0x10, 5, 0xffffffffu);
  put_entry(long_list + 28 + 8*DEFAULTS_LONG, 0x20, 0, 0xffffffffu);
  if( fsetxattr(fd, "system.posix_acl_default", long_list, sizeof long_list, 0)!=0 ){
    fail("set a list past 1,024 entries", strerror(errno));
  }else if( defaults_read(db, fd, &type, got, &length)!=SQLITE_OK || type!=SQLITE_BLOB
         || length!=(int) sizeof long_list || memcmp(got, long_list, sizeof long_list)!=0 ){
    fail("a list past 1,024 entries read back whole", 0);
  }
  close(fd);
  rmdir(path);

  /* A folder whose group is this account's own (sqlite_explorer_own_group)
  ** and which has nothing past its mode lets no other account add names to
  ** it, also where this account may enter it and not list it (root reads
  ** such a folder all the same); an entry of its own counts. The folder's
  ** group is read as the account's id, which the account running this may
  ** not have as a group of its own. */
  {
    sqlite3_vfs *unix_vfs = sqlite3_vfs_find("unix");
    struct stat folder_stats;
    char inside[1024];
    unsigned char extra[4 + 5*8];
    snprintf(path, sizeof path, "%s/own-group", directory);
    snprintf(inside, sizeof inside, "%s/x.db", path);
    if( !unix_vfs || mkdir(path, 0700)!=0 || stat(path, &folder_stats)!=0 ){ fail("make a directory", path); return; }
    make_database(inside, "CREATE TABLE x (v)");
    chmod(inside, 0644);
    own_group_real_fstat = (int (*)(int, struct stat *)) unix_vfs->xGetSystemCall(unix_vfs, "fstat");
    own_group_inode = folder_stats.st_ino;
    unix_vfs->xSetSystemCall(unix_vfs, "fstat", (sqlite3_syscall_ptr) own_group_fstat);
    exec_or_fail(db, "SELECT sqlite_explorer_own_group(1)");
    chmod(path, 0370);
    rules_are(db, inside, 0, "a folder of this account's own group that it cannot list lets no other account add names");
    chmod(path, 0770);
    memset(extra, 0, sizeof extra);
    extra[0] = 2;
    put_entry(extra + 4, 0x01, 7, 0xffffffffu);
    put_entry(extra + 12, 0x02, 7, 1001);
    put_entry(extra + 20, 0x04, 7, 0xffffffffu);
    put_entry(extra + 28, 0x10, 7, 0xffffffffu);
    put_entry(extra + 36, 0x20, 0, 0xffffffffu);
    fd = open(path, O_RDONLY | O_DIRECTORY);
    if( fd<0 || fsetxattr(fd, "system.posix_acl_access", extra, sizeof extra, 0)!=0 ){
      fail("set the folder's own entries", strerror(errno));
    }else{
      rules_are(db, inside, 1, "an entry of the folder's own lets another account add names");
    }
    if( fd>=0 ) close(fd);
    exec_or_fail(db, "SELECT sqlite_explorer_own_group(0)");
    unix_vfs->xSetSystemCall(unix_vfs, "fstat", 0);
    own_group_inode = 0;
    unlink(inside);
    rmdir(path);
  }

  /* A folder whose mode lets no other account add names to it, on a volume
  ** that keeps NFSv4 access lists: an entry of its list that lets another
  ** principal change it counts, one of its group's only where that group is
  ** not this account's own, and its owner's, one that refuses and one that
  ** is only passed down do not. A list that cannot be read, or is not in its
  ** form, counts. The first lists are as a Linux NFS server gives them for a
  ** folder of mode 755, one of 775, and one of 755 with an entry for account
  ** 1001 that lets it write. */
  {
    static const char *const as_755 = "000000030000000000000000001601e7000000064f574e45524000000000000000000000001200a10000000647524f55504000000000000000000000001200a10000000945564552594f4e4540000000";
    static const char *const as_775 = "000000030000000000000000001601e7000000064f574e45524000000000000000000000001200e70000000647524f55504000000000000000000000001200a10000000945564552594f4e4540000000";
    static const char *const named = "000000040000000000000000001601e7000000064f574e45524000000000000000000000001200e700000004313030310000000000000000001200a10000000647524f55504000000000000000000000001200a10000000945564552594f4e4540000000";
    sqlite3_vfs *unix_vfs = sqlite3_vfs_find("unix");
    sqlite3_vfs *current = sqlite3_vfs_find(0);
    sqlite3_syscall_ptr (*current_dlsym)(sqlite3_vfs *, void *, const char *) = current ? current->xDlSym : 0;
    struct stat folder_stats;
    char inside[1024], cut[512];
    int held;
    snprintf(path, sizeof path, "%s/nfs4", directory);
    snprintf(inside, sizeof inside, "%s/x.db", path);
    if( !unix_vfs || !current || mkdir(path, 0755)!=0 || stat(path, &folder_stats)!=0 ){ fail("make a directory", path); return; }
    chmod(path, 0755);
    make_database(inside, "CREATE TABLE x (v)");
    chmod(inside, 0644);
    held = open(path, O_PATH | O_DIRECTORY);
    if( held<0 ) fail("open the directory by name only", strerror(errno));
    nfs4_real_dlsym = unix_vfs->xDlSym;
    unix_vfs->xDlSym = nfs4_dlsym;
    current->xDlSym = nfs4_dlsym;

    rules_are(db, inside, 0, "a folder of mode 755 on a volume without NFSv4 lists lets no other account add names");
    if( nfs4_adds_read(db, held)!=-1 ) fail("no NFSv4 list read as none", 0);
    nfs4_list_is("system.nfs4_acl", as_755);
    rules_are(db, inside, 0, "the NFSv4 list of a folder of mode 755 lets no other account add names");
    if( nfs4_adds_read(db, held)!=0 ) fail("the NFSv4 list of a folder of mode 755 read", 0);
    nfs4_list_is("system.nfs4_acl", named);
    rules_are(db, inside, 1, "an NFSv4 entry that lets another account write lets it add names");
    if( nfs4_adds_read(db, held)!=2 ) fail("an NFSv4 entry that lets another account write read", 0);
    nfs4_list_is("system.nfs4_acl", as_775);
    rules_are(db, inside, 1, "an NFSv4 entry that lets the folder's group write lets it add names");
    if( nfs4_adds_read(db, held)!=1 ) fail("an NFSv4 entry that lets the folder's group write read", 0);
    own_group_real_fstat = (int (*)(int, struct stat *)) unix_vfs->xGetSystemCall(unix_vfs, "fstat");
    own_group_inode = folder_stats.st_ino;
    unix_vfs->xSetSystemCall(unix_vfs, "fstat", (sqlite3_syscall_ptr) own_group_fstat);
    exec_or_fail(db, "SELECT sqlite_explorer_own_group(1)");
    rules_are(db, inside, 0, "an NFSv4 entry that lets the folder's group write, where that group is this account's own");
    exec_or_fail(db, "SELECT sqlite_explorer_own_group(0)");
    unix_vfs->xSetSystemCall(unix_vfs, "fstat", 0);
    own_group_inode = 0;
    /* OWNER@ allowed all; 1001 allowed to write, for what is made in the folder only. */
    nfs4_list_is("system.nfs4_acl", "000000020000000000000000001601e7000000064f574e4552400000000000000000000b001200e70000000431303031");
    rules_are(db, inside, 0, "an NFSv4 entry only passed down lets no other account add names");
    /* OWNER@ allowed all; 1001 refused writing. */
    nfs4_list_is("system.nfs4_acl", "000000020000000000000000001601e7000000064f574e45524000000000000100000000001200e70000000431303031");
    rules_are(db, inside, 0, "an NFSv4 entry that refuses lets no other account add names");
    /* OWNER@ allowed all; 1001 allowed to set the list. */
    nfs4_list_is("system.nfs4_acl", "000000020000000000000000001601e7000000064f574e45524000000000000000000000000400000000000431303031");
    rules_are(db, inside, 1, "an NFSv4 entry that lets another account set the list lets it add names");
    snprintf(cut, sizeof cut, "%.*s", (int) strlen(as_755) - 8, as_755);
    nfs4_list_is("system.nfs4_acl", cut);
    rules_are(db, inside, 1, "an NFSv4 list cut short");
    if( nfs4_adds_read(db, held)!=2 ) fail("an NFSv4 list cut short read", 0);
    /* An entry whose name is longer than the list. */
    nfs4_list_is("system.nfs4_acl", "000000010000000000000000001601e7ffffffff4f574e45");
    rules_are(db, inside, 1, "an NFSv4 entry whose name runs past the list");
    nfs4_list_is("system.nfs4_acl", as_755);
    nfs4_fake_error = EIO;
    rules_are(db, inside, 1, "an NFSv4 list that cannot be read");
    if( nfs4_adds_read(db, held)!=-2 ) fail("an NFSv4 list that cannot be read read as an answer", 0);
    /* By number (TrueNAS): OWNER@, GROUP@ and EVERYONE@ as for mode 755. */
    nfs4_list_is("system.nfs4_acl_xdr", "0000000000000003000000000000000000000001001601e700000001000000000000000000000001001200a100000002000000000000000000000001001200a100000003");
    rules_are(db, inside, 0, "an NFSv4 list by number of a folder of mode 755");
    if( nfs4_adds_read(db, held)!=0 ) fail("an NFSv4 list by number of a folder of mode 755 read", 0);
    /* By number: account 1001 allowed to write. */
    nfs4_list_is("system.nfs4_acl_xdr", "0000000000000002000000000000000000000001001601e700000001000000000000000000000000001200e7000003e9");
    rules_are(db, inside, 1, "an NFSv4 entry by number that lets another account write");
    if( nfs4_adds_read(db, held)!=2 ) fail("an NFSv4 entry by number that lets another account write read", 0);
    /* By number, a count the list does not hold. */
    nfs4_list_is("system.nfs4_acl_xdr", "0000000000000003000000000000000000000001001601e700000001");
    rules_are(db, inside, 1, "an NFSv4 list by number whose count is not its length");
    /* A list with no entries lets no one in, in either form; a value of no bytes is not a list. */
    nfs4_list_is("system.nfs4_acl", "00000000");
    rules_are(db, inside, 0, "an NFSv4 list with no entries");
    if( nfs4_adds_read(db, held)!=0 ) fail("an NFSv4 list with no entries read", 0);
    nfs4_list_is("system.nfs4_acl_xdr", "0000000000000000");
    rules_are(db, inside, 0, "an NFSv4 list by number with no entries");
    if( nfs4_adds_read(db, held)!=0 ) fail("an NFSv4 list by number with no entries read", 0);
    nfs4_list_is("system.nfs4_acl", "");
    rules_are(db, inside, 1, "an NFSv4 value of no bytes");
    if( nfs4_adds_read(db, held)!=2 ) fail("an NFSv4 value of no bytes read", 0);
    nfs4_fake_name = 0;

    unix_vfs->xDlSym = nfs4_real_dlsym;
    current->xDlSym = current_dlsym;
    if( held>=0 ) close(held);
    unlink(inside);
    rmdir(path);
  }
}

/* sqlite_explorer_set_entries(fd, blob or NULL): SQLITE_OK where it answers 1,
** and otherwise the error's words in said. */
static int entries_set_call(sqlite3 *db, int fd, const unsigned char *blob, int length, char *said, int room){
  sqlite3_stmt *stmt = 0;
  int rc = sqlite3_prepare_v2(db, "SELECT sqlite_explorer_set_entries(?1, ?2)", -1, &stmt, 0);
  said[0] = 0;
  if( rc!=SQLITE_OK ){ snprintf(said, room, "%s", sqlite3_errmsg(db)); return rc; }
  sqlite3_bind_int(stmt, 1, fd);
  if( blob ) sqlite3_bind_blob(stmt, 2, blob, length, SQLITE_TRANSIENT); else sqlite3_bind_null(stmt, 2);
  rc = sqlite3_step(stmt);
  if( rc==SQLITE_ROW && sqlite3_column_type(stmt, 0)==SQLITE_INTEGER && sqlite3_column_int(stmt, 0)==1 ) rc = SQLITE_OK;
  else{ snprintf(said, room, "%s", sqlite3_errmsg(db)); if( rc==SQLITE_ROW ) rc = SQLITE_ERROR; }
  sqlite3_finalize(stmt);
  return rc;
}

/* A file's own entries set through its descriptor, as the kernel keeps them. */
/* NFSv4 access lists a volume keeps, by file number, for
** sqlite_explorer_nfs4_copy: the runtime library looks the calls up through
** the VFS, which these replace for "system.nfs4_acl". `store_alters` keeps
** another list than the one set, `store_refuses` refuses every set, and
** `store_read_error` fails every read. */
static struct { ino_t ino; unsigned char list[256]; long length; } store[4];
static int store_alters, store_refuses, store_read_error;
static sqlite3_syscall_ptr (*store_real_dlsym)(sqlite3_vfs *, void *, const char *);
static int store_slot(ino_t ino, int make){
  int i;
  for( i=0; i<4; i++ ) if( store[i].ino==ino ) return i;
  for( i=0; make && i<4; i++ ) if( store[i].ino==0 ){ store[i].ino = ino; store[i].length = 0; return i; }
  return -1;
}
static ssize_t store_get(ino_t ino, const char *name, void *value, size_t size){
  int i;
  if( strcmp(name, "system.nfs4_acl")!=0 ){ errno = ENODATA; return -1; }
  if( store_read_error ){ errno = store_read_error; return -1; }
  i = store_slot(ino, 0);
  if( i<0 ){ errno = ENODATA; return -1; }
  if( size==0 ) return store[i].length;
  if( size<(size_t) store[i].length ){ errno = ERANGE; return -1; }
  memcpy(value, store[i].list, (size_t) store[i].length);
  return store[i].length;
}
static int store_set(ino_t ino, const char *name, const void *value, size_t size){
  int i;
  if( strcmp(name, "system.nfs4_acl")!=0 ){ errno = EOPNOTSUPP; return -1; }
  if( store_refuses ){ errno = EPERM; return -1; }
  i = store_slot(ino, 1);
  if( i<0 || size>sizeof store[i].list ){ errno = E2BIG; return -1; }
  memcpy(store[i].list, value, size);
  store[i].length = (long) size;
  if( store_alters && size>0 ) store[i].list[size - 1] ^= 1;
  return 0;
}
/* As the kernel: a descriptor that only names its file (O_PATH) is refused. */
static int store_names_only(int fd){
  int flags = fcntl(fd, F_GETFL);
  if( flags>=0 && (flags & O_PATH) ){ errno = EBADF; return 1; }
  return 0;
}
static ssize_t store_fgetxattr(int fd, const char *name, void *value, size_t size){
  struct stat st;
  if( strncmp(name, "system.nfs4_acl", 15)!=0 ) return fgetxattr(fd, name, value, size);
  if( store_names_only(fd) || fstat(fd, &st)!=0 ) return -1;
  return store_get(st.st_ino, name, value, size);
}
static ssize_t store_getxattr(const char *path, const char *name, void *value, size_t size){
  struct stat st;
  if( strncmp(name, "system.nfs4_acl", 15)!=0 ) return getxattr(path, name, value, size);
  if( stat(path, &st)!=0 ) return -1;
  return store_get(st.st_ino, name, value, size);
}
static int store_fsetxattr(int fd, const char *name, const void *value, size_t size, int flags){
  struct stat st;
  if( strncmp(name, "system.nfs4_acl", 15)!=0 ) return fsetxattr(fd, name, value, size, flags);
  if( store_names_only(fd) || fstat(fd, &st)!=0 ) return -1;
  return store_set(st.st_ino, name, value, size);
}
static int store_setxattr(const char *path, const char *name, const void *value, size_t size, int flags){
  struct stat st;
  if( strncmp(name, "system.nfs4_acl", 15)!=0 ) return setxattr(path, name, value, size, flags);
  if( stat(path, &st)!=0 ) return -1;
  return store_set(st.st_ino, name, value, size);
}
static sqlite3_syscall_ptr store_dlsym(sqlite3_vfs *vfs, void *program, const char *symbol){
  if( strcmp(symbol, "fgetxattr")==0 ) return (sqlite3_syscall_ptr) store_fgetxattr;
  if( strcmp(symbol, "getxattr")==0 ) return (sqlite3_syscall_ptr) store_getxattr;
  if( strcmp(symbol, "fsetxattr")==0 ) return (sqlite3_syscall_ptr) store_fsetxattr;
  if( strcmp(symbol, "setxattr")==0 ) return (sqlite3_syscall_ptr) store_setxattr;
  return store_real_dlsym(vfs, program, symbol);
}
/* What sqlite_explorer_nfs4_copy(from, to) answers: its value, or -1 with the error in `said`. */
static int nfs4_copy_call(sqlite3 *db, int from, int to, char *said, size_t room){
  sqlite3_stmt *statement = 0;
  int got = -1;
  said[0] = 0;
  if( sqlite3_prepare_v2(db, "SELECT sqlite_explorer_nfs4_copy(?1, ?2)", -1, &statement, 0)==SQLITE_OK ){
    sqlite3_bind_int(statement, 1, from);
    sqlite3_bind_int(statement, 2, to);
    if( sqlite3_step(statement)==SQLITE_ROW ) got = sqlite3_column_int(statement, 0);
    else snprintf(said, room, "%s", sqlite3_errmsg(db));
  }
  sqlite3_finalize(statement);
  return got;
}
/* The list the store keeps for the file at `path`: 1 where it is `list`. */
static int store_holds(const char *path, const unsigned char *list, long length){
  struct stat st;
  int i;
  if( stat(path, &st)!=0 || (i = store_slot(st.st_ino, 0))<0 ) return length==0;
  return store[i].length==length && memcmp(store[i].list, list, (size_t) length)==0;
}
static void store_put(const char *path, const unsigned char *list, long length){
  struct stat st;
  int i;
  if( stat(path, &st)!=0 || (i = store_slot(st.st_ino, 1))<0 ) return;
  memcpy(store[i].list, list, (size_t) length);
  store[i].length = length;
}

static void nfs4_copy_checks(sqlite3 *db, const char *directory){
  /* OWNER@ allowed all, EVERYONE@ allowed to read; and one with 1001 allowed to read too. */
  static const unsigned char kept[] = { 0,0,0,2, 0,0,0,0, 0,0,0,0, 0,0x16,0x01,0xe7, 0,0,0,6, 'O','W','N','E','R','@',0,0,
    0,0,0,0, 0,0,0,0, 0,0x12,0,0xa1, 0,0,0,9, 'E','V','E','R','Y','O','N','E','@',0,0,0 };
  static const unsigned char other[] = { 0,0,0,1, 0,0,0,0, 0,0,0,0, 0,0x12,0,0xa1, 0,0,0,4, '1','0','0','1' };
  sqlite3_vfs *unix_vfs = sqlite3_vfs_find("unix");
  sqlite3_vfs *current = sqlite3_vfs_find(0);
  sqlite3_syscall_ptr (*current_dlsym)(sqlite3_vfs *, void *, const char *) = current ? current->xDlSym : 0;
  char old_path[1024], new_path[1024], said[256];
  int old_fd, new_fd, old_named, new_named, got;
  snprintf(old_path, sizeof old_path, "%s/nfs4-old", directory);
  snprintf(new_path, sizeof new_path, "%s/nfs4-new", directory);
  unlink(old_path); unlink(new_path);
  old_fd = open(old_path, O_RDWR | O_CREAT | O_EXCL, 0640);
  new_fd = open(new_path, O_RDWR | O_CREAT | O_EXCL, 0600);
  old_named = open(old_path, O_PATH);
  new_named = open(new_path, O_PATH);
  if( !unix_vfs || !current || old_fd<0 || new_fd<0 || old_named<0 || new_named<0 ){ fail("make files for an NFSv4 list", strerror(errno)); return; }

  /* A volume that keeps no NFSv4 lists: nothing to copy, and nothing changed. */
  got = nfs4_copy_call(db, old_fd, new_fd, said, sizeof said);
  if( got!=0 ) fail("a file on a volume without NFSv4 lists answered as having none", said);

  store_real_dlsym = unix_vfs->xDlSym;
  unix_vfs->xDlSym = store_dlsym;
  current->xDlSym = store_dlsym;
  memset(store, 0, sizeof store);
  store_put(old_path, kept, sizeof kept);
  store_put(new_path, other, sizeof other);

  got = nfs4_copy_call(db, old_fd, new_fd, said, sizeof said);
  if( got!=1 || !store_holds(new_path, kept, sizeof kept) ) fail("a file given the NFSv4 list of the file it replaces", said);
  if( !store_holds(old_path, kept, sizeof kept) ) fail("the NFSv4 list of the file it replaces left as it was", 0);

  /* Through descriptors that only name the files. */
  store_put(new_path, other, sizeof other);
  got = nfs4_copy_call(db, old_named, new_named, said, sizeof said);
  if( got!=1 || !store_holds(new_path, kept, sizeof kept) ) fail("an NFSv4 list copied through descriptors that only name the files", said);

  /* The volume refuses the list: an error, and the file keeps its own. */
  store_put(new_path, other, sizeof other);
  store_refuses = 1;
  got = nfs4_copy_call(db, old_fd, new_fd, said, sizeof said);
  store_refuses = 0;
  if( got!=-1 || strcmp(said, "The access list could not be set.")!=0 || !store_holds(new_path, other, sizeof other) ) fail("an NFSv4 list the volume refuses", said);

  /* The volume keeps another list than the one given: an error. */
  store_alters = 1;
  got = nfs4_copy_call(db, old_fd, new_fd, said, sizeof said);
  store_alters = 0;
  if( got!=-1 || strcmp(said, "The access list was not kept.")!=0 ) fail("an NFSv4 list read back otherwise", said);

  /* The list of the file it replaces cannot be read: an error, not none. */
  store_put(new_path, other, sizeof other);
  store_read_error = EIO;
  got = nfs4_copy_call(db, old_fd, new_fd, said, sizeof said);
  store_read_error = 0;
  if( got!=-1 || strcmp(said, "The access list could not be read.")!=0 || !store_holds(new_path, other, sizeof other) ) fail("an NFSv4 list that cannot be read", said);

  /* The file it replaces has none: nothing copied. */
  memset(store, 0, sizeof store);
  store_put(new_path, other, sizeof other);
  got = nfs4_copy_call(db, old_fd, new_fd, said, sizeof said);
  if( got!=0 || !store_holds(new_path, other, sizeof other) ) fail("a file whose NFSv4 list is none left as it was", said);

  unix_vfs->xDlSym = store_real_dlsym;
  current->xDlSym = current_dlsym;
  close(old_fd); close(new_fd); close(old_named); close(new_named);
  unlink(old_path); unlink(new_path);
}

static void set_entries_checks(sqlite3 *db, const char *directory){
  unsigned char list[4 + 6*8], wrong[4 + 6*8], got[DEFAULTS_BYTES];
  char path[1024], said[256];
  struct stat st;
  long length;
  int fd, named;
  snprintf(path, sizeof path, "%s/set-entries", directory);
  unlink(path);
  fd = open(path, O_RDWR | O_CREAT | O_EXCL, 0640);
  if( fd<0 ){ fail("make a file for its entries", strerror(errno)); return; }

  /* user::rw-, user:1001:r--, group::r--, group:2001:rw-, mask::rw-, other::--- */
  memset(list, 0, sizeof list);
  list[0] = 2;
  put_entry(list + 4, 0x01, 6, 0xffffffffu);
  put_entry(list + 12, 0x02, 4, 1001);
  put_entry(list + 20, 0x04, 4, 0xffffffffu);
  put_entry(list + 28, 0x08, 6, 2001);
  put_entry(list + 36, 0x10, 6, 0xffffffffu);
  put_entry(list + 44, 0x20, 0, 0xffffffffu);
  if( entries_set_call(db, fd, list, sizeof list, said, sizeof said)!=SQLITE_OK ){
    fail("set a file's own entries", said);
  }else{
    length = fgetxattr(fd, "system.posix_acl_access", got, sizeof got);
    if( length!=(long) sizeof list || memcmp(got, list, sizeof list)!=0 ) fail("a file's own entries read back as set", 0);
    if( fstat(fd, &st)!=0 || (st.st_mode & 0777)!=0660 ) fail("a file's mode made of the entries set", 0);
  }

  /* Out of the kernel's order, named without a mask, a named account twice,
  ** rights past read, write and run: refused, and the file keeps its entries. */
  memcpy(wrong, list, sizeof list);
  put_entry(wrong + 12, 0x04, 4, 0xffffffffu);
  put_entry(wrong + 20, 0x02, 4, 1001);
  if( entries_set_call(db, fd, wrong, sizeof wrong, said, sizeof said)==SQLITE_OK || strcmp(said, "Not an access list.")!=0 ){
    fail("entries out of the kernel's order refused", said);
  }
  memset(wrong, 0, sizeof wrong);
  wrong[0] = 2;
  put_entry(wrong + 4, 0x01, 6, 0xffffffffu);
  put_entry(wrong + 12, 0x02, 4, 1001);
  put_entry(wrong + 20, 0x04, 4, 0xffffffffu);
  put_entry(wrong + 28, 0x20, 0, 0xffffffffu);
  if( entries_set_call(db, fd, wrong, 4 + 4*8, said, sizeof said)==SQLITE_OK || strcmp(said, "Not an access list.")!=0 ){
    fail("named entries without a mask refused", said);
  }
  memcpy(wrong, list, sizeof list);
  put_entry(wrong + 20, 0x02, 4, 1001);
  put_entry(wrong + 28, 0x04, 4, 0xffffffffu);
  if( entries_set_call(db, fd, wrong, sizeof wrong, said, sizeof said)==SQLITE_OK || strcmp(said, "Not an access list.")!=0 ){
    fail("a named account given twice refused", said);
  }
  memcpy(wrong, list, sizeof list);
  put_entry(wrong + 44, 0x20, 8, 0xffffffffu);
  if( entries_set_call(db, fd, wrong, sizeof wrong, said, sizeof said)==SQLITE_OK || strcmp(said, "Not an access list.")!=0 ){
    fail("rights past read, write and run refused", said);
  }
  length = fgetxattr(fd, "system.posix_acl_access", got, sizeof got);
  if( length!=(long) sizeof list || memcmp(got, list, sizeof list)!=0 ) fail("a refused list left the file's entries as they were", 0);

  /* NULL takes them off; on a file that has none it is done already. */
  if( entries_set_call(db, fd, 0, 0, said, sizeof said)!=SQLITE_OK ) fail("a file's own entries taken off", said);
  else if( fgetxattr(fd, "system.posix_acl_access", got, sizeof got)>=0 || errno!=ENODATA ) fail("no entries left once taken off", 0);
  if( entries_set_call(db, fd, 0, 0, said, sizeof said)!=SQLITE_OK ) fail("entries taken off a file that has none", said);
  {
    sqlite3_vfs *current = sqlite3_vfs_find(0);
    removal_real_dlsym = current->xDlSym;
    current->xDlSym = removal_dlsym;
    removal_fake_error = ENODATA;
    if( entries_set_call(db, fd, 0, 0, said, sizeof said)!=SQLITE_OK ) fail("entries taken off a file that has none, where the system says it has none", said);
    removal_fake_error = 0;
    current->xDlSym = removal_real_dlsym;
  }

  /* Through a descriptor that only names the file (O_PATH), the same. */
  named = open(path, O_PATH);
  if( named<0 ){
    fail("open the file by name only", strerror(errno));
  }else{
    if( entries_set_call(db, named, list, sizeof list, said, sizeof said)!=SQLITE_OK ){
      fail("entries set through a descriptor that only names the file", said);
    }else{
      length = fgetxattr(fd, "system.posix_acl_access", got, sizeof got);
      if( length!=(long) sizeof list || memcmp(got, list, sizeof list)!=0 ) fail("entries set through a name-only descriptor read back", 0);
    }
    close(named);
    /* A descriptor that is not open: an error. */
    if( entries_set_call(db, named, list, sizeof list, said, sizeof said)==SQLITE_OK ) fail("entries set through a closed descriptor", 0);
  }
  close(fd);
  unlink(path);
}
#endif

#if !defined(_WIN32)
/*
** The VFS the copy's registration made the default (register_folder_vfs):
** a database opened by its bare name keeps its journal, or its log and the
** log's index, in the folder it was opened in, not in another folder at
** that folder's path; a bare name that is a symbolic link keeps its journal
** beside the file it leads to; and a bare name is not opened once the folder
** has had more paths than the VFS keeps.
*/
static void folder_checks(const char *directory){
  char folder[1024], moved[1024], other[1024], real[1024], here[1024], journal[1024], again[1024], previous[1024];
  struct stat stats;
  sqlite3 *db = 0;
  const char *name;
  int rc, refused = 0;
  if( !getcwd(here, sizeof here) ){ fail("read the working folder", 0); return; }
  snprintf(folder, sizeof folder, "%s/held", directory);
  snprintf(moved, sizeof moved, "%s/held-moved", directory);
  snprintf(other, sizeof other, "%s/elsewhere", directory);
  if( mkdir(folder, 0700)!=0 || mkdir(other, 0700)!=0 || chdir(folder)!=0 ){ fail("enter a folder", folder); return; }
  if( sqlite3_open("folder.db", &db)!=SQLITE_OK ) fail("open by a bare name", sqlite3_errmsg(db));
  name = sqlite3_db_filename(db, "main");
  if( !name || !strstr(name, "/held/folder.db") ) fail("a bare name made whole from the working folder", name);
  exec_or_fail(db, "PRAGMA journal_mode = PERSIST; CREATE TABLE t (v); INSERT INTO t VALUES (1)");
  if( rename(folder, moved)!=0 || mkdir(folder, 0700)!=0 ) fail("put another folder at the path", folder);
  exec_or_fail(db, "UPDATE t SET v = 2");
  snprintf(journal, sizeof journal, "%s/folder.db-journal", folder);
  if( stat(journal, &stats)==0 ) fail("no journal in the folder at the path", journal);
  snprintf(journal, sizeof journal, "%s/folder.db-journal", moved);
  if( stat(journal, &stats)!=0 ) fail("the journal in the folder the database was opened in", journal);
  sqlite3_close(db);
  db = 0;
  /* A link of the same name as the file it leads to. */
  snprintf(real, sizeof real, "%s/same.db", other);
  if( symlink(real, "same.db")!=0 ) fail("make a link", real);
  if( sqlite3_open("same.db", &db)!=SQLITE_OK ) fail("open a link by a bare name", sqlite3_errmsg(db));
  name = sqlite3_db_filename(db, "main");
  if( !name || !strstr(name, "/elsewhere/same.db") ) fail("a link's name made whole", name);
  exec_or_fail(db, "PRAGMA journal_mode = PERSIST; CREATE TABLE t (v)");
  snprintf(journal, sizeof journal, "%s/same.db-journal", other);
  if( stat(journal, &stats)!=0 ) fail("a link's journal beside the file it leads to", journal);
  sqlite3_close(db);
  db = 0;
  /* Write-ahead mode: the log and its index stay in the folder it was opened in. */
  if( sqlite3_open("wal.db", &db)!=SQLITE_OK ) fail("open by a bare name in write-ahead mode", sqlite3_errmsg(db));
  exec_or_fail(db, "PRAGMA journal_mode = WAL; CREATE TABLE t (v); INSERT INTO t VALUES (1)");
  snprintf(again, sizeof again, "%s/held-again", directory);
  if( rename(moved, again)!=0 || mkdir(moved, 0700)!=0 ) fail("put another folder at the path", moved);
  exec_or_fail(db, "INSERT INTO t VALUES (2)");
  for( int i=0; i<2; i++ ){
    snprintf(journal, sizeof journal, "%s/wal.db-%s", moved, i ? "shm" : "wal");
    if( stat(journal, &stats)==0 ) fail("no log or index in the folder at the path", journal);
    snprintf(journal, sizeof journal, "%s/wal.db-%s", again, i ? "shm" : "wal");
    if( stat(journal, &stats)!=0 ) fail("the log and its index in the folder the database was opened in", journal);
  }
  sqlite3_close(db);
  db = 0;
  /* Past the room for this folder's paths, a bare name is not opened. */
  for( int i=0; i<12 && !refused; i++ ){
    char next[1024];
    snprintf(next, sizeof next, "%s/held-%d", directory, i);
    if( !getcwd(previous, sizeof previous) || rename(previous, next)!=0 ){ fail("move the working folder", next); break; }
    rc = sqlite3_open_v2("folder.db", &db, SQLITE_OPEN_READWRITE, 0);
    if( rc==SQLITE_CANTOPEN ) refused = 1;
    else if( rc!=SQLITE_OK ) fail("open by a bare name after a move", sqlite3_errmsg(db));
    sqlite3_close(db);
    db = 0;
  }
  if( !refused ) fail("a bare name past the room for its folder's paths is refused", 0);
  if( chdir(here)!=0 ) fail("leave the folder", here);
}

/*
** The rule for the files beside a database (folder_open, and the "open" the
** VFS puts in the unix VFS for the log index): another account's file,
** modelled by an fstat that gives one file another owner, is used only where
** the database's mode lets others write it; a second name only where no
** other account can add files to the folder. A refused file is closed, the
** statement fails without writing, and sqlite_explorer_refused_file() says
** why and which file.
*/
#include <pwd.h>
#if defined(__linux__)
#include <grp.h>
#endif

static int (*real_fstat)(int, struct stat *);
static ino_t foreign_inode;
/* The account fstat gives the foreign file: by default one no account has. */
static unsigned foreign_uid = 4242;
/* A second file fstat gives foreign_uid as its owner. */
static ino_t foreign_inode_too;
/* The file whose group fstat reads as group_gid. */
static ino_t group_inode, group_inode_too;
static unsigned group_gid;

#if defined(__linux__)
/* The files above are told by their inode number, and ext4 gives the number
** of a file just removed to the next file made in its folder: SQLite removes
** a journal and makes its own at once, which would then read as the other
** account's. So each file the fakes apply to is held by a descriptor of the
** driver's own until it ends, which keeps its number from being given again.
** O_PATH: such a descriptor reads nothing and holds no lock or lease. */
static struct { dev_t device; ino_t inode; } faked_kept[1024];
static int faked_kept_count;
static void keep_faked(const struct stat *stats, int fd, const char *path){
  char name[64];
  struct stat seen;
  int keeper;
  for( int at=0; at<faked_kept_count; at++ ){
    if( faked_kept[at].device==stats->st_dev && faked_kept[at].inode==stats->st_ino ) return;
  }
  if( faked_kept_count>=(int) (sizeof faked_kept / sizeof faked_kept[0]) ){ fail("hold the files the fakes apply to", "too many"); return; }
  if( !path ){
    snprintf(name, sizeof name, "/proc/self/fd/%d", fd);
    path = name;
  }
  keeper = open(path, O_PATH | O_CLOEXEC);
  if( keeper<0 ) return;
  if( fstat(keeper, &seen)!=0 || seen.st_dev!=stats->st_dev || seen.st_ino!=stats->st_ino ){
    close(keeper);
    return;
  }
  {
    /* Above the numbers SQLite opens files at, so that a keeper never takes
    ** the number of a file SQLite has just closed. */
    int high = fcntl(keeper, F_DUPFD_CLOEXEC, 768);
    if( high>=0 ){
      close(keeper);
      keeper = high;
    }
  }
  faked_kept[faked_kept_count].device = stats->st_dev;
  faked_kept[faked_kept_count].inode = stats->st_ino;
  faked_kept_count++;
}
#else
#define keep_faked(stats, fd, path) ((void) 0)
#endif

static int fake_fstat(int fd, struct stat *stats){
  int rc = real_fstat(fd, stats);
  if( rc==0 && foreign_inode && stats->st_ino==foreign_inode ) stats->st_uid = foreign_uid;
  if( rc==0 && foreign_inode_too && stats->st_ino==foreign_inode_too ) stats->st_uid = foreign_uid;
  if( rc==0 && group_inode && stats->st_ino==group_inode ) stats->st_gid = group_gid;
  if( rc==0 && group_inode_too && stats->st_ino==group_inode_too ) stats->st_gid = group_gid;
  if( rc==0 && ((foreign_inode && stats->st_ino==foreign_inode) || (foreign_inode_too && stats->st_ino==foreign_inode_too)
             || (group_inode && stats->st_ino==group_inode) || (group_inode_too && stats->st_ino==group_inode_too)) ){
    keep_faked(stats, fd, 0);
  }
  return rc;
}

/* stat as the unix VFS looks it up, for the same files: SQLite reads the
** owner and group it gives a file it makes beside a database there (root). */
static int (*real_stat)(const char *, struct stat *);
static int fake_stat(const char *path, struct stat *stats){
  int rc = real_stat(path, stats);
  if( rc==0 && group_inode && stats->st_ino==group_inode ) stats->st_gid = group_gid;
  if( rc==0 && group_inode_too && stats->st_ino==group_inode_too ) stats->st_gid = group_gid;
  if( rc==0 && ((group_inode && stats->st_ino==group_inode) || (group_inode_too && stats->st_ino==group_inode_too)) ){
    keep_faked(stats, -1, path);
  }
  return rc;
}
static void fake_stats(sqlite3_vfs *unix_vfs){
  real_fstat = (int (*)(int, struct stat *)) unix_vfs->xGetSystemCall(unix_vfs, "fstat");
  unix_vfs->xSetSystemCall(unix_vfs, "fstat", (sqlite3_syscall_ptr) fake_fstat);
  real_stat = (int (*)(const char *, struct stat *)) unix_vfs->xGetSystemCall(unix_vfs, "stat");
  unix_vfs->xSetSystemCall(unix_vfs, "stat", (sqlite3_syscall_ptr) fake_stat);
}
static void real_stats(sqlite3_vfs *unix_vfs){
  unix_vfs->xSetSystemCall(unix_vfs, "fstat", 0);
  /* The library's own (folder_stat_call), not the system's. */
  unix_vfs->xSetSystemCall(unix_vfs, "stat", (sqlite3_syscall_ptr) real_stat);
}

/* lstat as the runtime library looks it up through the VFS: the name
** lstat_shifted reads as another file than the one an open of that name
** then gets. */
static int (*real_lstat)(const char *, struct stat *);
static const char *lstat_shifted;
static int shifted_lstat(const char *path, struct stat *stats){
  int rc = real_lstat(path, stats);
  if( rc==0 && lstat_shifted && strcmp(path, lstat_shifted)==0 ) stats->st_ino += 1000000007;
  return rc;
}

/* An account other than this one, and its own group: id 1 (daemon) on macOS and Linux. */
static int other_account(unsigned *uid, unsigned *gid){
  struct passwd *account = getpwuid(1);
  if( !account ){ fail("an account with id 1", 0); return 0; }
  *uid = (unsigned) account->pw_uid;
  *gid = (unsigned) account->pw_gid;
  return 1;
}

/* fcntl as the unix VFS looks it up: with refused_exclusive, SQLite's
** EXCLUSIVE lock on a database taken straight from SHARED (a write lock over
** its shared range, with no PENDING lock taken first on that descriptor) is
** refused as where another process holds a read lock there. A commit, which
** takes PENDING first, is not. */
static int pending_on = -1;
static int (*real_fcntl)(int, int, ...);
static int refusing_fcntl(int fd, int op, ...){
  va_list rest;
  void *argument;
  va_start(rest, op);
  argument = va_arg(rest, void *);
  va_end(rest);
  if( (op==F_SETLK || op==F_SETLKW) && argument ){
    const struct flock *lock = (const struct flock *) argument;
    if( lock->l_type==F_WRLCK && lock->l_start==0x40000000 ) pending_on = fd;
    if( lock->l_type==F_UNLCK && pending_on==fd && lock->l_start<=0x40000000
     && (lock->l_len==0 || lock->l_start + lock->l_len>0x40000000) ) pending_on = -1;
    if( refused_exclusive && lock->l_type==F_WRLCK && lock->l_start==0x40000002 && lock->l_len==510 && pending_on!=fd ){
      errno = EAGAIN;
      return -1;
    }
  }
  return real_fcntl(fd, op, argument);
}
static void hook_fcntl(sqlite3_vfs *unix_vfs){
  if( !real_fcntl ){
    real_fcntl = (int (*)(int, int, ...)) unix_vfs->xGetSystemCall(unix_vfs, "fcntl");
    unix_vfs->xSetSystemCall(unix_vfs, "fcntl", (sqlite3_syscall_ptr) refusing_fcntl);
  }
}

/* close as the unix VFS looks it up: closing a descriptor of the file
** swap_inode first renames swap_from onto swap_to, so that the name SQLite
** judged leads to another file when it is replaced. */
static ino_t swap_inode;
static const char *swap_from, *swap_to;
static int (*real_close)(int);
static int swapping_close(int fd){
  struct stat stats;
  if( swap_inode && fstat(fd, &stats)==0 && stats.st_ino==swap_inode ){
    swap_inode = 0;
    if( rename(swap_from, swap_to)!=0 ) fail("put another file at the name", swap_to);
  }
  return real_close(fd);
}

/* lstat as the runtime library looks it up: a look at a name a replaced file
** was moved to first makes a file at made_again, so that a file is at
** that name when the look is made. */
static const char *made_again;
static int (*look_lstat)(const char *, struct stat *);
static int making_lstat(const char *path, struct stat *stats){
  if( made_again && strstr(path, ".sqlite-explorer-") && strstr(path, ".replaced") ){
    FILE *file = fopen(made_again, "wbx");
    if( !file ) fail("make the name again", made_again);
    else { fputs("again", file); fclose(file); }
    made_again = 0;
  }
  return look_lstat(path, stats);
}

/* What the VFS said it replaced since the last look: with file, a line for a
** name ending in file whose owner is owner (a leading "(" matches the start of
** what follows the tab); without, nothing. */
static void beside_replaced_is(sqlite3 *copier, const char *file, const char *owner, const char *what){
  sqlite3_stmt *statement = 0;
  const char *text = 0;
  char line[1200];
  if( sqlite3_prepare_v2(copier, "SELECT sqlite_explorer_beside_replaced()", -1, &statement, 0)!=SQLITE_OK
   || sqlite3_step(statement)!=SQLITE_ROW ){
    fail("read what was replaced", sqlite3_errmsg(copier));
  }else{
    text = (const char *) sqlite3_column_text(statement, 0);
    if( file ){
      snprintf(line, sizeof line, "%s\t%s", file, owner);
      if( !text || !strstr(text, line) || (owner[0]!='(' && strstr(text, line)[strlen(line)]!=0 && strstr(text, line)[strlen(line)]!='\n') ) fail(what, text ? text : "(none)");
    }else if( text ){
      fail(what, text);
    }
  }
  sqlite3_finalize(statement);
}
/* That the VFS says it judges no file beside a database (NULL). */
static void judges_are_none(sqlite3 *copier, const char *what){
  sqlite3_stmt *statement = 0;
  if( sqlite3_prepare_v2(copier, "SELECT sqlite_explorer_beside_judges()", -1, &statement, 0)!=SQLITE_OK
   || sqlite3_step(statement)!=SQLITE_ROW ){
    fail("read which files the VFS judges", sqlite3_errmsg(copier));
  }else if( sqlite3_column_type(statement, 0)!=SQLITE_NULL ){
    fail(what, (const char *) sqlite3_column_text(statement, 0));
  }
  sqlite3_finalize(statement);
}

/* Which files beside a database the VFS says it judges (sqlite_explorer_beside_judges). */
static void judges_is(sqlite3 *copier, const char *kinds, const char *what){
  sqlite3_stmt *statement = 0;
  const char *text = 0;
  if( sqlite3_prepare_v2(copier, "SELECT sqlite_explorer_beside_judges()", -1, &statement, 0)!=SQLITE_OK
   || sqlite3_step(statement)!=SQLITE_ROW ){
    fail("read which files the VFS judges", sqlite3_errmsg(copier));
  }else{
    text = (const char *) sqlite3_column_text(statement, 0);
    if( !text || strcmp(text, kinds)!=0 ) fail(what, text ? text : "(none)");
  }
  sqlite3_finalize(statement);
}
static void uid_replaced_is(sqlite3 *copier, const char *file, unsigned uid, const char *what){
  char owner[24];
  snprintf(owner, sizeof owner, "%u", uid);
  beside_replaced_is(copier, file, owner, what);
}

#endif

/* The refusal said last: its reason, and a name that ends in `file`; or none. */
static void refused_is(sqlite3 *copier, char reason, const char *file, const char *what){
  sqlite3_stmt *statement = 0;
  const char *text = 0;
  size_t length;
  if( sqlite3_prepare_v2(copier, "SELECT sqlite_explorer_refused_file()", -1, &statement, 0)!=SQLITE_OK
   || sqlite3_step(statement)!=SQLITE_ROW ){
    fail("read the refusal", sqlite3_errmsg(copier));
  }else{
    text = (const char *) sqlite3_column_text(statement, 0);
    length = text ? strlen(text) : 0;
    if( reason ? (!text || text[0]!=reason || text[1]!=' ' || length<strlen(file) || strcmp(text + length - strlen(file), file)!=0) : text!=0 ){
      fail(what, text ? text : "(none)");
    }
  }
  sqlite3_finalize(statement);
}

static void make_file(const char *path, int bytes){
  FILE *file = fopen(path, "wb");
  if( !file ){ fail("make a file", path); return; }
  for( int i=0; i<bytes; i++ ) fputc('n', file);
  fclose(file);
}

static int unchanged(const char *path, int bytes){
  FILE *file = fopen(path, "rb");
  int count = 0, c;
  if( !file ) return 0;
  while( (c = fgetc(file))!=EOF ){ if( c!='n' ){ fclose(file); return 0; } count++; }
  fclose(file);
  return count==bytes;
}

/* The value in t of the database at path, or -1. */
static sqlite3_int64 value_of(const char *path){
  sqlite3 *db = 0;
  sqlite3_stmt *statement = 0;
  sqlite3_int64 value = -1;
  if( sqlite3_open_v2(path, &db, SQLITE_OPEN_READONLY, 0)==SQLITE_OK
   && sqlite3_prepare_v2(db, "SELECT v FROM t", -1, &statement, 0)==SQLITE_OK
   && sqlite3_step(statement)==SQLITE_ROW ){
    value = sqlite3_column_int64(statement, 0);
  }
  sqlite3_finalize(statement);
  sqlite3_close(db);
  return value;
}

/* Runs sql on a new connection to path; its result code. */
static int run_on(const char *path, const char *sql){
  sqlite3 *db = 0;
  int rc = sqlite3_open_v2(path, &db, SQLITE_OPEN_READWRITE, 0);
  if( rc==SQLITE_OK ) rc = sqlite3_exec(db, sql, 0, 0, 0);
  if( rc!=SQLITE_OK ) rc = sqlite3_extended_errcode(db);
  sqlite3_close(db);
  return rc;
}

#if !defined(_WIN32)
static void peek_is(sqlite3 *copier, const char *name, sqlite3_int64 offset, sqlite3_int64 length, const char *expected, const char *what);

/*
** A journal, a log and a log index whose names lead to a file this process
** holds locks on (a database open here, or a log index SQLite opened beside
** one) are not opened, in a folder only this account can change and in one
** others can add names to: the statement that needs one fails, the write
** that holds the file keeps its lock, so another process's write stays
** refused, and nothing is written into the file.
*/
/* The lowest descriptor of this process on the file `stats` describes, below
** the keepers' numbers, or -1. */
static int descriptor_on(const struct stat *stats){
  struct stat open_stats;
  for( int fd=0; fd<768; fd++ ){
    if( fstat(fd, &open_stats)==0 && open_stats.st_dev==stats->st_dev && open_stats.st_ino==stats->st_ino ) return fd;
  }
  return -1;
}

static void held_name_checks(sqlite3 *copier, const char *directory){
  static const char *places[] = { "held-own", "held-shared" };
  for( int p=0; p<2; p++ ){
    char folder[1024], database[1100], journal[1100], wal_database[1100], wal[1100], index_name[1100];
    char other[1100], other_index[1100], text[1300];
    sqlite3 *held = 0, *reader = 0;
    struct stat before, after;
    int rc;
    snprintf(folder, sizeof folder, "%s/%s", directory, places[p]);
    snprintf(database, sizeof database, "%s/h.db", folder);
    snprintf(journal, sizeof journal, "%s-journal", database);
    snprintf(wal_database, sizeof wal_database, "%s/hw.db", folder);
    snprintf(wal, sizeof wal, "%s-wal", wal_database);
    snprintf(index_name, sizeof index_name, "%s-shm", wal_database);
    snprintf(other, sizeof other, "%s/ho.db", folder);
    snprintf(other_index, sizeof other_index, "%s-shm", other);
    if( mkdir(folder, 0700)!=0 || chmod(folder, p ? 0777 : 0700)!=0 ){ fail("make a folder", folder); continue; }

    /* The database at its own journal's name, made while a write holds it. */
    make_database(database, "CREATE TABLE t (v); INSERT INTO t VALUES (1)");
    if( sqlite3_open_v2(database, &held, SQLITE_OPEN_READWRITE, 0)!=SQLITE_OK ) fail("open a database", database);
    exec_or_fail(held, "BEGIN IMMEDIATE");
    if( !reserved_elsewhere(database) ) fail("another process sees a connection's write lock", places[p]);
    if( link(database, journal)!=0 ) fail("link a database at its journal's name", strerror(errno));
    rc = sqlite3_exec(held, "UPDATE t SET v = v + 1", 0, 0, 0);
    snprintf(text, sizeof text, "a write whose journal's name leads to its database is refused (%s)", places[p]);
    if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail(text, sqlite3_errstr(rc));
    snprintf(text, sizeof text, "the refusal says the file at the journal's name is one this process holds (%s)", places[p]);
    refused_is(copier, '6', "/h.db-journal", text);
    snprintf(text, sizeof text, "a write whose journal's name leads to its database keeps its lock (%s)", places[p]);
    if( !reserved_elsewhere(database) ) fail(text, 0);
    snprintf(text, sizeof text, "another process's write waits for a write whose journal's name leads to its database (%s)", places[p]);
    if( writer_elsewhere(database, "UPDATE t SET v = 100") ) fail(text, 0);
    sqlite3_exec(held, "ROLLBACK", 0, 0, 0);
    sqlite3_close(held);
    held = 0;
    unlink(journal);
    snprintf(text, sizeof text, "a database at its own journal's name keeps its value (%s)", places[p]);
    if( value_of(database)!=1 ) fail(text, 0);

    /* Its log index at a log's name, made while a write holds the index. */
    make_database(wal_database, "PRAGMA journal_mode=WAL; CREATE TABLE t (v); INSERT INTO t VALUES (1)");
    if( sqlite3_open_v2(wal_database, &held, SQLITE_OPEN_READWRITE, 0)!=SQLITE_OK ) fail("open a database", wal_database);
    exec_or_fail(held, "BEGIN IMMEDIATE; INSERT INTO t VALUES (2)");
    if( !locked_elsewhere(index_name, 120 /* WAL_WRITE_LOCK */, 1) ) fail("another process sees a write's lock on the log index", places[p]);
    if( unlink(wal)!=0 || link(index_name, wal)!=0 ) fail("link a log index at the log's name", strerror(errno));
    if( sqlite3_open_v2(wal_database, &reader, SQLITE_OPEN_READWRITE, 0)!=SQLITE_OK ) fail("open a database", wal_database);
    rc = sqlite3_exec(reader, "SELECT count(*) FROM t", 0, 0, 0);
    snprintf(text, sizeof text, "a connection whose log's name leads to the log index is refused (%s)", places[p]);
    if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail(text, sqlite3_errstr(rc));
    snprintf(text, sizeof text, "the refusal says the file at the log's name is one this process holds (%s)", places[p]);
    refused_is(copier, '6', "/hw.db-wal", text);
    sqlite3_close(reader);
    reader = 0;
    snprintf(text, sizeof text, "a write keeps its lock on the log index that another connection's log name leads to (%s)", places[p]);
    if( !locked_elsewhere(index_name, 120, 1) ) fail(text, 0);
    snprintf(text, sizeof text, "another process's write waits for a write whose log index is at a log's name (%s)", places[p]);
    if( writer_elsewhere(wal_database, "INSERT INTO t VALUES (3)") ) fail(text, 0);
    sqlite3_exec(held, "ROLLBACK", 0, 0, 0);
    sqlite3_close(held);
    held = 0;
    unlink(wal);

    /* A database at another database's log index name, made while a write holds it. */
    make_database(other, "PRAGMA journal_mode=WAL; CREATE TABLE t (v); INSERT INTO t VALUES (1)");
    if( sqlite3_open_v2(database, &held, SQLITE_OPEN_READWRITE, 0)!=SQLITE_OK ) fail("open a database", database);
    exec_or_fail(held, "BEGIN IMMEDIATE");
    if( stat(database, &before)!=0 || link(database, other_index)!=0 ) fail("link a database at another's log index name", strerror(errno));
    if( sqlite3_open_v2(other, &reader, SQLITE_OPEN_READWRITE, 0)!=SQLITE_OK ) fail("open a database", other);
    rc = sqlite3_exec(reader, "SELECT count(*) FROM t", 0, 0, 0);
    snprintf(text, sizeof text, "a connection whose log index's name leads to a database this process holds is refused (%s)", places[p]);
    if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail(text, sqlite3_errstr(rc));
    snprintf(text, sizeof text, "the refusal says the file at the log index's name is one this process holds (%s)", places[p]);
    refused_is(copier, '6', "/ho.db-shm", text);
    sqlite3_close(reader);
    reader = 0;
    snprintf(text, sizeof text, "a write keeps its lock on a database at another's log index name (%s)", places[p]);
    if( !reserved_elsewhere(database) ) fail(text, 0);
    snprintf(text, sizeof text, "nothing is written into a database at another's log index name (%s)", places[p]);
    if( stat(database, &after)!=0 || after.st_size!=before.st_size ) fail(text, 0);
    sqlite3_exec(held, "ROLLBACK", 0, 0, 0);
    sqlite3_close(held);
    unlink(other_index);
    snprintf(text, sizeof text, "a database at another's log index name keeps its value (%s)", places[p]);
    if( value_of(database)!=1 ) fail(text, 0);

    /* A WAL database replaced at its path while a connection keeps the first
    ** file open: a connection to the new file finds the first one's log index
    ** at its own log index name, which is not opened, and the first keeps its
    ** lock on it. */
    {
      char fresh_wal[1100], kept_name[1100];
      snprintf(fresh_wal, sizeof fresh_wal, "%s/hr.db", folder);
      snprintf(kept_name, sizeof kept_name, "%s/hr-kept.db", folder);
      make_database(wal_database, "PRAGMA journal_mode=WAL; CREATE TABLE t (v); INSERT INTO t VALUES (1)");
      make_database(fresh_wal, "PRAGMA journal_mode=WAL; CREATE TABLE t (v); INSERT INTO t VALUES (7)");
      if( sqlite3_open_v2(wal_database, &held, SQLITE_OPEN_READWRITE, 0)!=SQLITE_OK ) fail("open a database", wal_database);
      exec_or_fail(held, "BEGIN; SELECT count(*) FROM t");
      if( !index_held_elsewhere(index_name) ) fail("another process sees a connection's lock on its log index", places[p]);
      if( link(wal_database, kept_name)!=0 || rename(fresh_wal, wal_database)!=0 ) fail("replace the file at a WAL database's path", strerror(errno));
      if( sqlite3_open_v2(wal_database, &reader, SQLITE_OPEN_READWRITE, 0)!=SQLITE_OK ) fail("open a database", wal_database);
      rc = sqlite3_exec(reader, "SELECT count(*) FROM t", 0, 0, 0);
      snprintf(text, sizeof text, "a connection to a WAL database's new file does not use the first file's log index (%s)", places[p]);
      if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail(text, sqlite3_errstr(rc));
      snprintf(text, sizeof text, "the refusal says the file at the new file's log index name is one this process holds (%s)", places[p]);
      refused_is(copier, '6', "/hw.db-shm", text);
      sqlite3_close(reader);
      reader = 0;
      snprintf(text, sizeof text, "the first file's connection keeps its lock on its log index (%s)", places[p]);
      if( !index_held_elsewhere(index_name) ) fail(text, 0);
      exec_or_fail(held, "COMMIT");
      sqlite3_close(held);
      held = 0;
      unlink(kept_name);
      unlink(wal);
      unlink(index_name);
    }

    /* A descriptor SQLite has closed holds nothing. A file at a log's name
    ** that has the number of a descriptor SQLite closed, and is the file that
    ** descriptor was on (a filesystem may give a freed file's number to the
    ** next file made), is opened: first a log index's, then a database's. */
    for( int kind=0; kind<2; kind++ ){
      char closed[1100], closed_index[1100], closed_wal[1100], kept_name[1100], fresh[1100];
      struct stat stats;
      int number = -1, again = -1;
      snprintf(closed, sizeof closed, "%s/hc.db", folder);
      snprintf(closed_index, sizeof closed_index, "%s-shm", closed);
      snprintf(closed_wal, sizeof closed_wal, "%s-wal", closed);
      snprintf(kept_name, sizeof kept_name, "%s/hc-kept", folder);
      snprintf(fresh, sizeof fresh, "%s/hc-fresh.db", folder);
      make_database(closed, "PRAGMA journal_mode=WAL; CREATE TABLE t (v); INSERT INTO t VALUES (1)");
      if( kind ) make_database(fresh, "PRAGMA journal_mode=WAL; CREATE TABLE t (v); INSERT INTO t VALUES (7)");
      if( sqlite3_open_v2(closed, &held, SQLITE_OPEN_READWRITE, 0)!=SQLITE_OK ) fail("open a database", closed);
      exec_or_fail(held, "SELECT count(*) FROM t");
      if( stat(kind ? closed : closed_index, &stats)==0 ) number = descriptor_on(&stats);
      /* The file kept under another name; a database's replaced at its path. */
      if( number<0 || link(kind ? closed : closed_index, kept_name)!=0 || (kind && rename(fresh, closed)!=0) ){
        fail("keep the file of a connection's descriptor", strerror(errno));
      }
      sqlite3_close(held);
      held = 0;
      if( number>=0 && fcntl(number, F_GETFD)!=-1 ) fail("the connection closed its descriptor", closed);
      if( rename(kept_name, closed_wal)==0 ) again = open(closed_wal, O_RDONLY);
      if( number<0 || again<0 || (again!=number && dup2(again, number)!=number) ){
        fail("open the file at its descriptor's number, at the log's name", strerror(errno));
      }
      if( again>=0 && again!=number ) close(again);
      rc = run_on(closed, "SELECT count(*) FROM t");
      snprintf(text, sizeof text, "a log at the number and on the file of %s closed since is opened (%s)", kind ? "a database's descriptor" : "a log index's descriptor", places[p]);
      if( rc!=SQLITE_OK ) fail(text, sqlite3_errstr(rc));
      if( number>=0 ) close(number);
      snprintf(text, sizeof text, "the database keeps its value beside a log at a closed descriptor's number (%s)", places[p]);
      if( value_of(closed)!=(kind ? 7 : 1) ) fail(text, 0);
      unlink(closed_wal);
      unlink(closed_index);
      unlink(closed);
      unlink(kept_name);
      unlink(fresh);
    }
  }
}

static void beside_checks(sqlite3 *copier, const char *directory){
  char folder[1024], database[1024], journal[1024], other[1024], log[1024], index[1024];
  struct stat stats;
  sqlite3_vfs *unix_vfs = sqlite3_vfs_find("unix");
  int rc;
  snprintf(folder, sizeof folder, "%s/beside", directory);
  snprintf(database, sizeof database, "%s/b.db", folder);
  snprintf(journal, sizeof journal, "%s-journal", database);
  snprintf(other, sizeof other, "%s/other.bin", folder);
  if( mkdir(folder, 0700)!=0 || !unix_vfs ){ fail("make a folder", folder); return; }
  make_database(database, "CREATE TABLE t (v); INSERT INTO t VALUES (1)");
  chmod(database, 0644);
  fake_stats(unix_vfs);
  hook_fcntl(unix_vfs);
  refused_is(copier, 0, 0, "no refusal before one");
  /* A folder at the journal's name, and a device there (only root makes one),
  ** are never used as the journal: a read and an edit are refused, and what
  ** is at the name stays as it was. A link there that leads to a device is no
  ** journal: a read goes on, an edit replaces the link, and the device is
  ** left as it was. */
  {
    struct stat zero;
    const char *statements[] = { "SELECT count(*) FROM t", "UPDATE t SET v = v" };
    const char *kinds[] = { "a link to a device", "a folder", "a device" };
    if( stat("/dev/zero", &zero)!=0 || !S_ISCHR(zero.st_mode) ) fail("read /dev/zero", strerror(errno));
    for( int kind=0; kind<3; kind++ ){
      int made = kind==0 ? symlink("/dev/zero", journal) : kind==1 ? mkdir(journal, 0700) : mknod(journal, S_IFCHR | 0666, zero.st_rdev);
      if( made!=0 ){
        if( kind!=2 || errno!=EPERM ) fail("make something at the journal's name", kinds[kind]);
        continue;
      }
      if( kind==0 ){
        struct stat after;
        rc = run_on(database, statements[0]);
        if( rc!=SQLITE_OK ) fail("a read beside a link at the journal's name", sqlite3_errstr(rc));
        /* An UPDATE that changes no value writes nothing. */
        rc = run_on(database, "BEGIN; UPDATE t SET v = v + 1; ROLLBACK");
        if( rc!=SQLITE_OK ) fail("an edit beside a link at the journal's name", sqlite3_errstr(rc));
        if( lstat(journal, &after)==0 ) fail("the link at the journal's name is replaced", journal);
        if( stat("/dev/zero", &after)!=0 || !S_ISCHR(after.st_mode) || after.st_rdev!=zero.st_rdev ) fail("the device a link led to stays", 0);
        uid_replaced_is(copier, "/b.db-journal", (unsigned) geteuid(), "the link at the journal's name replaced is said");
        tables_are(database, "t");
        continue;
      }
      for( int s=0; s<2; s++ ){
        struct stat after;
        char what[128];
        rc = run_on(database, statements[s]);
        snprintf(what, sizeof what, "%s at the journal's name is not used", kinds[kind]);
        if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail(what, sqlite3_errstr(rc));
        snprintf(what, sizeof what, "the refusal says %s at the journal's name is %s", kinds[kind], kind ? "not a file" : "a link");
        refused_is(copier, kind ? '3' : '4', "/b.db-journal", what);
        if( lstat(journal, &after)!=0
         || (kind==0 ? !S_ISLNK(after.st_mode) : kind==1 ? !S_ISDIR(after.st_mode) : !S_ISCHR(after.st_mode) || after.st_rdev!=zero.st_rdev) ){
          fail("what is at the journal's name stays", kinds[kind]);
        }
      }
      if( kind==1 ) rmdir(journal); else unlink(journal);
      tables_are(database, "t");
    }
  }

  /* A write keeps its locks on its database while SQLite makes its journal: a
  ** process that closes any descriptor of a file ends every lock it holds on
  ** that file, which only another process sees. Through this library's VFS
  ** and through the unix VFS, whose open this library gives SQLite too; the
  ** lock seen before the write is the control. */
  {
    const char *vfs_names[] = { 0, "unix" };
    char old_name[1100], fresh[1100], text[256];
    snprintf(old_name, sizeof old_name, "%s/old.db", folder);
    snprintf(fresh, sizeof fresh, "%s/fresh.db", folder);
    for( int v=0; v<2; v++ ){
      const char *by = v ? "the unix VFS" : "this library's VFS";
      sqlite3 *held = 0;
      /* A write once SQLite has made its journal: another process's write waits. */
      if( sqlite3_open_v2(database, &held, SQLITE_OPEN_READWRITE, vfs_names[v])!=SQLITE_OK ) fail("open a database", database);
      exec_or_fail(held, "BEGIN IMMEDIATE");
      snprintf(text, sizeof text, "another process sees a connection's write lock (%s)", by);
      if( !reserved_elsewhere(database) ) fail(text, 0);
      exec_or_fail(held, "UPDATE t SET v = v + 1");
      snprintf(text, sizeof text, "a write keeps its lock on the database once SQLite has made its journal (%s)", by);
      if( !reserved_elsewhere(database) ) fail(text, 0);
      snprintf(text, sizeof text, "another process's write waits for a write that has made its journal (%s)", by);
      if( writer_elsewhere(database, "UPDATE t SET v = 100") ) fail(text, 0);
      exec_or_fail(held, "ROLLBACK");
      sqlite3_close(held);
    }
    /* Two files under one name (the file at the path replaced while a
    ** connection keeps the first open): a write beside the second keeps the
    ** locks on both. */
    {
      sqlite3 *first = 0, *second = 0;
      make_database(fresh, "CREATE TABLE t (v); INSERT INTO t VALUES (1)");
      chmod(fresh, 0644);
      if( sqlite3_open_v2(database, &first, SQLITE_OPEN_READWRITE, 0)!=SQLITE_OK ) fail("open a database", database);
      exec_or_fail(first, "BEGIN");
      exec_or_fail(first, "SELECT count(*) FROM t");
      if( link(database, old_name)!=0 || rename(fresh, database)!=0 ) fail("replace the file at a database's path", strerror(errno));
      if( !shared_elsewhere(old_name) ) fail("another process sees a connection's read lock on a file replaced at its path", 0);
      if( sqlite3_open_v2(database, &second, SQLITE_OPEN_READWRITE, 0)!=SQLITE_OK ) fail("open a database", database);
      exec_or_fail(second, "BEGIN IMMEDIATE");
      exec_or_fail(second, "UPDATE t SET v = v + 1");
      if( !reserved_elsewhere(database) ) fail("a write beside a name two files go by keeps its lock once SQLite has made its journal", 0);
      if( !shared_elsewhere(old_name) ) fail("a write beside a name two files go by keeps the other file's read lock", 0);
      exec_or_fail(second, "ROLLBACK");
      exec_or_fail(first, "COMMIT");
      sqlite3_close(second);
      sqlite3_close(first);
      unlink(old_name);
    }
  }

  /* A look at a name (sqlite_explorer_peek) and sqlite_explorer_owner_may
  ** never close a descriptor of a file this process holds locks on: a database
  ** open here, or its log index, under another name. Not opened where the
  ** look by name finds it; kept open where the look by name saw another file
  ** (lstat_shifted), and closed once its database is. */
  {
    sqlite3 *held = 0;
    char linked[1100], wal_database[1100], index_name[1100], plain_name[1100];
    int baseline, before;
    snprintf(linked, sizeof linked, "%s/linked.bin", folder);
    snprintf(plain_name, sizeof plain_name, "%s/plain.bin", folder);
    snprintf(wal_database, sizeof wal_database, "%s/w.db", folder);
    snprintf(index_name, sizeof index_name, "%s-shm", wal_database);
    make_file(plain_name, 10);
    real_lstat = (int (*)(const char *, struct stat *)) unix_vfs->xGetSystemCall(unix_vfs, "lstat");
    unix_vfs->xSetSystemCall(unix_vfs, "lstat", (sqlite3_syscall_ptr) shifted_lstat);
    baseline = open_descriptors();
    if( sqlite3_open_v2(database, &held, SQLITE_OPEN_READWRITE, 0)!=SQLITE_OK ) fail("open a database", database);
    exec_or_fail(held, "BEGIN IMMEDIATE");
    if( !reserved_elsewhere(database) ) fail("another process sees a connection's write lock", 0);
    if( link(database, linked)!=0 ) fail("link a database under another name", strerror(errno));
    before = open_descriptors();
    peek_is(copier, linked, 0, 1, "other", "a look at another name of a database this process holds");
    if( owner_may_of(copier, linked, (unsigned) geteuid())!=-1 ) fail("sqlite_explorer_owner_may answers for another name of a database this process holds", 0);
    if( open_descriptors()!=before ) fail("a look at another name of a database this process holds opens nothing", 0);
    if( !reserved_elsewhere(database) ) fail("a look at another name of a database keeps this process's lock on it", 0);
    lstat_shifted = linked;
    peek_is(copier, linked, 0, 1, "other", "a look that opens a database this process holds under another name");
    if( !reserved_elsewhere(database) ) fail("a look that opens a database this process holds keeps its lock", 0);
    if( owner_may_of(copier, linked, (unsigned) geteuid())!=-1 ) fail("sqlite_explorer_owner_may answers for a database this process holds that it opened under another name", 0);
    if( !reserved_elsewhere(database) ) fail("sqlite_explorer_owner_may keeps the lock on a database this process holds that it opened under another name", 0);
    lstat_shifted = 0;
    exec_or_fail(held, "ROLLBACK");
    sqlite3_close(held);
    held = 0;
    unlink(linked);
    /* The descriptors kept are closed at the next look once the database is. */
    {
      char *look = sqlite3_mprintf("SELECT sqlite_explorer_peek(%Q, 0, 0)", plain_name);
      exec_or_fail(copier, look);
      sqlite3_free(look);
    }
    if( open_descriptors()!=baseline ) fail("a descriptor kept for a database this process held is closed once it is not", 0);
    /* The same where SQLite closes the database with its own close, as where
    ** the library could not replace it (folder_close_call). */
    {
      sqlite3_syscall_ptr library_close = unix_vfs->xGetSystemCall(unix_vfs, "close");
      char *look = sqlite3_mprintf("SELECT sqlite_explorer_peek(%Q, 0, 0)", plain_name);
      sqlite3 *previous = 0;
      sqlite3_file *handle = 0;
      struct stat kept_stats, database_stats;
      int number = -1, placeholder;
      /* A connection SQLite closed with its own close, whose descriptor's
      ** number the library's descriptor of the same file then takes. */
      if( sqlite3_open_v2(database, &previous, SQLITE_OPEN_READWRITE, 0)!=SQLITE_OK
       || sqlite3_exec(previous, "SELECT count(*) FROM t", 0, 0, 0)!=SQLITE_OK
       || sqlite3_file_control(previous, "main", SQLITE_FCNTL_FILE_POINTER, &handle)!=SQLITE_OK || !handle ){
        fail("open a database", database);
      }else{
        number = ((const struct { const sqlite3_io_methods *methods; sqlite3_vfs *vfs; void *inode; int h; } *) handle)->h;
      }
      unix_vfs->xSetSystemCall(unix_vfs, "close", 0);
      sqlite3_close(previous);
      unix_vfs->xSetSystemCall(unix_vfs, "close", library_close);
      /* Held on the database's file, so that the entry SQLite's own close left
      ** stays one of an open database and is not taken for the next. */
      placeholder = open(database, O_RDONLY);
      if( placeholder!=number ) fail("hold the number of the descriptor SQLite closed", 0);
      if( sqlite3_open_v2(database, &held, SQLITE_OPEN_READWRITE, 0)!=SQLITE_OK ) fail("open a database", database);
      exec_or_fail(held, "BEGIN IMMEDIATE");
      if( placeholder>=0 ) close(placeholder);
      if( link(database, linked)!=0 ) fail("link a database under another name", strerror(errno));
      lstat_shifted = linked;
      peek_is(copier, linked, 0, 1, "other", "a look that opens a database this process holds under another name, closed by SQLite's own close");
      lstat_shifted = 0;
      if( number<0 || fstat(number, &kept_stats)!=0 || stat(database, &database_stats)!=0 || kept_stats.st_ino!=database_stats.st_ino ){
        fail("the library's descriptor of the database takes the number SQLite closed", 0);
      }
      exec_or_fail(held, "ROLLBACK");
      unix_vfs->xSetSystemCall(unix_vfs, "close", 0);
      sqlite3_close(held);
      unix_vfs->xSetSystemCall(unix_vfs, "close", library_close);
      held = 0;
      unlink(linked);
      exec_or_fail(copier, look);
      sqlite3_free(look);
      if( open_descriptors()!=baseline ) fail("a descriptor kept for a database this process held is closed once it is not, closed by SQLite's own close", 0);
    }
    /* Its log index. */
    make_database(wal_database, "PRAGMA journal_mode=WAL; CREATE TABLE t (v); INSERT INTO t VALUES (1)");
    if( sqlite3_open_v2(wal_database, &held, SQLITE_OPEN_READWRITE, 0)!=SQLITE_OK ) fail("open a database", wal_database);
    exec_or_fail(held, "BEGIN");
    exec_or_fail(held, "SELECT count(*) FROM t");
    if( !index_held_elsewhere(index_name) ) fail("another process sees a connection's lock on its log index", 0);
    if( link(index_name, linked)!=0 ) fail("link a log index under another name", strerror(errno));
    peek_is(copier, linked, 0, 1, "other", "a look at another name of a log index this process holds");
    if( !index_held_elsewhere(index_name) ) fail("a look at another name of a log index keeps this process's lock on it", 0);
    lstat_shifted = linked;
    peek_is(copier, linked, 0, 1, "other", "a look that opens a log index this process holds under another name");
    if( !index_held_elsewhere(index_name) ) fail("a look that opens a log index this process holds keeps its lock", 0);
    lstat_shifted = 0;
    unlink(linked);
    exec_or_fail(held, "COMMIT");
    sqlite3_close(held);
    unix_vfs->xSetSystemCall(unix_vfs, "lstat", 0);
    unlink(plain_name);
  }
  held_name_checks(copier, directory);

  /* Another account's file renamed onto the journal's name,
  ** with something in it: not used, nothing is written into it, and the
  ** database keeps its value. */
  make_file(other, 100);
  stat(other, &stats);
  foreign_inode = stats.st_ino;
  if( rename(other, journal)!=0 ) fail("rename a file onto the journal's name", journal);
  rc = run_on(database, "UPDATE t SET v = v + 1");
  if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("another account's file renamed onto the journal's name is not used", sqlite3_errstr(rc));
  refused_is(copier, '1', "/b.db-journal", "the refusal says the file at the journal's name is another account's");
  if( !unchanged(journal, 100) ) fail("nothing is written into another account's file at the journal's name", journal);
  foreign_inode = 0;
  unlink(journal);
  if( value_of(database)!=1 ) fail("the database keeps its value beside another account's file at the journal's name", 0);

  /* Another account's journal beside a database only its owner may write. */
  make_file(journal, 32);
  stat(journal, &stats);
  foreign_inode = stats.st_ino;
  rc = run_on(database, "UPDATE t SET v = 2");
  if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("another account's journal is not used", sqlite3_errstr(rc));
  refused_is(copier, '1', "/b.db-journal", "the refusal says the journal is another account's");
  refused_is(copier, 0, 0, "a refusal is said once");
  if( !unchanged(journal, 32) ) fail("another account's journal stays as it was", journal);
  /* Beside a database its group may write: used where its owner is in that
  ** group, as the system answers, and not where it is not. */
  {
    unsigned other_uid, other_gid;
    if( other_account(&other_uid, &other_gid) ){
      chmod(database, 0664);
      stat(database, &stats);
      group_inode = stats.st_ino;
      foreign_uid = other_uid;
      group_gid = 4243;
      rc = run_on(database, "UPDATE t SET v = 2");
      if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("a journal whose owner is not in the database's group is not used", sqlite3_errstr(rc));
      refused_is(copier, '1', "/b.db-journal", "the refusal says the journal is another account's");
      if( !unchanged(journal, 32) ) fail("another account's journal stays as it was", journal);
      group_gid = other_gid;
      rc = run_on(database, "UPDATE t SET v = 2");
      if( rc!=SQLITE_OK ) fail("a journal whose owner is in the database's group", sqlite3_errstr(rc));
      /* The first class that applies to the owner decides: the group's where
      ** it is in the database's group, before everyone's. */
      chmod(database, 0646);
      make_file(journal, 32);
      stat(journal, &stats);
      foreign_inode = stats.st_ino;
      rc = run_on(database, "UPDATE t SET v = v + 1");
      if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("a journal whose owner is in a database's group that may not write it, where everyone may, is not used", sqlite3_errstr(rc));
      refused_is(copier, '1', "/b.db-journal", "the refusal says the journal is another account's");
      if( !unchanged(journal, 32) ) fail("another account's journal stays as it was", journal);
      group_gid = 4243;
      rc = run_on(database, "UPDATE t SET v = v + 1");
      if( rc!=SQLITE_OK ) fail("a journal whose owner is not in a database's group that may not write it, where everyone may", sqlite3_errstr(rc));
      /* sqlite_explorer_owner_may answers as the library judges such a file. */
      {
        struct { mode_t mode; unsigned gid; unsigned uid; int may; const char *what; } asked[] = {
          { 0664, 0, 0, 1, "an account in a database's group that may write it" },
          { 0664, 4243, 0, 0, "an account not in a database's group that may write it" },
          { 0646, 0, 0, 0, "an account in a database's group that may not write it, where everyone may" },
          { 0646, 4243, 0, 1, "an account not in a database's group that may not write it, where everyone may" },
          { 0644, 4243, 1, 1, "the database's owner" },
        };
        for( int a=0; a<(int) (sizeof asked / sizeof asked[0]); a++ ){
          char text[32];
          int got;
          chmod(database, asked[a].mode);
          group_gid = asked[a].gid ? asked[a].gid : other_gid;
          got = owner_may_of(copier, database, asked[a].uid ? (unsigned) geteuid() : other_uid);
          snprintf(text, sizeof text, "%d", got);
          if( got!=asked[a].may ) fail(asked[a].what, text);
        }
        /* A database this process has open by that name is judged through its
        ** own descriptor: asked while a connection of this process holds its
        ** write lock, the lock stays. */
        {
          sqlite3 *held = 0;
          char *rules = sqlite3_mprintf("SELECT sqlite_explorer_beside_rules(%Q)", database);
          chmod(database, 0664);
          group_gid = other_gid;
          if( sqlite3_open_v2(database, &held, SQLITE_OPEN_READWRITE, 0)!=SQLITE_OK ) fail("open a database", database);
          exec_or_fail(held, "BEGIN IMMEDIATE");
          if( !reserved_elsewhere(database) ) fail("another process sees a connection's write lock", 0);
          if( owner_may_of(copier, database, other_uid)!=1 ) fail("sqlite_explorer_owner_may for a database open by that name", 0);
          if( !reserved_elsewhere(database) ) fail("sqlite_explorer_owner_may keeps this process's lock on the database", 0);
          exec_or_fail(copier, rules);
          if( !reserved_elsewhere(database) ) fail("sqlite_explorer_beside_rules keeps this process's lock on the database", 0);
          exec_or_fail(held, "COMMIT");
          sqlite3_close(held);
          sqlite3_free(rules);
        }
        if( owner_may_of(copier, "no-such.db", other_uid)!=-1 ) fail("sqlite_explorer_owner_may answers for a database that is not there", 0);
        if( owner_may_of(copier, folder, other_uid)!=-1 ) fail("sqlite_explorer_owner_may answers for a folder", 0);
        /* A FIFO is answered at once, as an error. */
        {
          char fifo[1100];
          struct sigaction quiet, before;
          snprintf(fifo, sizeof fifo, "%s/owner-may.fifo", folder);
          memset(&quiet, 0, sizeof quiet);
          /* No SA_RESTART: an open that waits is ended. */
          quiet.sa_handler = owner_may_alarm;
          sigaction(SIGALRM, &quiet, &before);
          if( mkfifo(fifo, 0600)!=0 ) fail("make a FIFO", strerror(errno));
          owner_may_waited = 0;
          alarm(2);
          if( owner_may_of(copier, fifo, other_uid)!=-1 ) fail("sqlite_explorer_owner_may answers for a FIFO", 0);
          alarm(0);
          if( owner_may_waited ) fail("sqlite_explorer_owner_may waits on a FIFO", 0);
          sigaction(SIGALRM, &before, 0);
          unlink(fifo);
        }
        /* Only top-level SQL calls it: not a view or a trigger of a database's schema. */
        {
          char *sql = sqlite3_mprintf(
            "CREATE VIEW main.owner_may_view AS SELECT sqlite_explorer_owner_may(%Q, %u) AS may;"
            "CREATE TABLE main.owner_may_rows (v);"
            "CREATE TRIGGER main.owner_may_trigger AFTER INSERT ON owner_may_rows BEGIN SELECT sqlite_explorer_owner_may(%Q, %u); END",
            database, (unsigned) geteuid(), database, (unsigned) geteuid());
          exec_or_fail(copier, sql);
          sqlite3_free(sql);
          if( owner_may_of(copier, database, (unsigned) geteuid())!=1 ) fail("sqlite_explorer_owner_may for the database's owner, called directly", 0);
          if( sqlite3_exec(copier, "SELECT * FROM owner_may_view", 0, 0, 0)==SQLITE_OK ) fail("a view calls sqlite_explorer_owner_may", 0);
          if( sqlite3_exec(copier, "INSERT INTO owner_may_rows VALUES (1)", 0, 0, 0)==SQLITE_OK ) fail("a trigger calls sqlite_explorer_owner_may", 0);
          exec_or_fail(copier, "DROP VIEW owner_may_view; DROP TABLE owner_may_rows");
        }
        chmod(database, 0646);
        group_gid = 4243;
      }
#if defined(__linux__)
      /* An account whose groups cannot be read: only where both classes let write. */
      if( getpwuid(4242)==0 ){
        foreign_uid = 4242;
        make_file(journal, 32);
        stat(journal, &stats);
        foreign_inode = stats.st_ino;
        rc = run_on(database, "UPDATE t SET v = v + 1");
        if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("a journal of an account whose groups cannot be read, where the database's group may not write it and everyone may, is not used", sqlite3_errstr(rc));
        refused_is(copier, '1', "/b.db-journal", "the refusal says the journal is another account's");
        chmod(database, 0666);
        rc = run_on(database, "UPDATE t SET v = v + 1");
        if( rc!=SQLITE_OK ) fail("a journal of an account whose groups cannot be read, where the database's group and everyone may write it", sqlite3_errstr(rc));
      }
      printf("an account whose groups cannot be read: %s\n", getpwuid(4242)==0 ? "used" : "none on this system");
#endif
      chmod(database, 0644);
      group_inode = 0;
      foreign_uid = 4242;
    }
  }
  /* And beside a database everyone may write, by any account. */
  unlink(journal);
  make_file(journal, 32);
  stat(journal, &stats);
  foreign_inode = stats.st_ino;
  chmod(database, 0666);
  rc = run_on(database, "UPDATE t SET v = 3");
  if( rc!=SQLITE_OK ) fail("another account's journal beside a database everyone may write", sqlite3_errstr(rc));
  chmod(database, 0644);
  foreign_inode = 0;
  unlink(journal);
#if defined(__linux__)
  /* An account in the database's group by that group's list of members, not
  ** by its own group: where the system has one, other than this one and root. */
  {
    struct group *group;
    unsigned member_uid = 0, member_gid = 0;
    int have = 0;
    setgrent();
    while( !have && (group = getgrent())!=0 ){
      for( char **name = group->gr_mem; name && *name && !have; name++ ){
        struct passwd *account = getpwnam(*name);
        if( account && account->pw_gid!=group->gr_gid && account->pw_uid!=geteuid() && account->pw_uid!=0 ){
          member_uid = (unsigned) account->pw_uid;
          member_gid = (unsigned) group->gr_gid;
          have = 1;
        }
      }
    }
    endgrent();
    if( have ){
      chmod(database, 0664);
      stat(database, &stats);
      group_inode = stats.st_ino;
      group_gid = member_gid;
      make_file(journal, 32);
      stat(journal, &stats);
      foreign_inode = stats.st_ino;
      foreign_uid = member_uid;
      rc = run_on(database, "UPDATE t SET v = v + 1");
      if( rc!=SQLITE_OK ) fail("a journal whose owner is in the database's group by its list of members", sqlite3_errstr(rc));
      group_inode = 0;
      foreign_uid = 4242;
      foreign_inode = 0;
      chmod(database, 0644);
      unlink(journal);
    }
    printf("an account in a group other than its own: %s\n", have ? "used" : "none on this system");
  }
#endif
#if defined(__linux__)
  /* Beside a database with an access ACL, whose mode's group bits are then
  ** its mask: the entry that names the file's owner, else the entries of the
  ** groups it is in, each with the mask, else the entry for others. An ACL
  ** that cannot be read lets no group write. */
  {
    unsigned other_uid, other_gid;
    if( other_account(&other_uid, &other_gid) ){
      sqlite3_vfs *current = sqlite3_vfs_find(0);
      const unsigned none = 0xffffffffu;
      struct { unsigned tags[5], rights[5], ids[5]; unsigned gid; int unread; int used; const char *what; unsigned uid; } cases[] = {
        { { 1, 4, 8, 16, 32 }, { 6, 4, 6, 6, 4 }, { none, none, 4243, none, none }, other_gid, 0, 0, "the mask taken for the rights of the file's group" },
        { { 1, 2, 4, 16, 32 }, { 6, 6, 4, 6, 4 }, { none, other_uid, none, none, none }, 4243, 0, 1, "an entry that names the file's owner" },
        { { 1, 2, 4, 16, 32 }, { 6, 6, 4, 4, 4 }, { none, other_uid, none, none, none }, 4243, 0, 0, "an entry that names the file's owner, under a mask without write" },
        { { 1, 2, 4, 16, 32 }, { 6, 4, 4, 6, 6 }, { none, other_uid, none, none, none }, 4243, 0, 0, "an entry that names the file's owner without write, where others may write" },
        { { 1, 2, 4, 16, 32 }, { 6, 4, 6, 6, 4 }, { none, other_uid, none, none, none }, other_gid, 0, 0, "an entry that names the file's owner without write, where a group it is in may write" },
        { { 1, 4, 8, 16, 32 }, { 6, 4, 6, 6, 4 }, { none, none, other_gid, none, none }, 4243, 0, 1, "an entry that names a group the file's owner is in" },
        { { 1, 4, 8, 16, 32 }, { 6, 6, 6, 6, 4 }, { none, none, 4243, none, none }, other_gid, 1, 0, "an ACL that cannot be read" },
        { { 1, 4, 8, 16, 32 }, { 6, 4, 4, 6, 6 }, { none, none, 4243, none, none }, 4243, 1, 0, "an ACL that cannot be read, where others may write" },
        { { 1, 4, 8, 16, 32 }, { 6, 4, 6, 6, 6 }, { none, none, 4243, none, none }, other_gid, 0, 0, "the entry of the file's group, which the file's owner is in, without write, where others may write" },
        { { 1, 4, 8, 16, 32 }, { 6, 6, 4, 6, 6 }, { none, none, other_gid, none, none }, 4243, 0, 0, "an entry that names a group the file's owner is in, without write, where others may write" },
        { { 1, 4, 8, 16, 32 }, { 6, 4, 6, 6, 6 }, { none, none, 4243, none, none }, other_gid, 0, 0, "an account whose groups cannot be read, where the file's group may not write and others may", 4242 },
        { { 1, 4, 8, 16, 32 }, { 6, 6, 6, 6, 6 }, { none, none, 4243, none, none }, other_gid, 0, 1, "an account whose groups cannot be read, where each group's entry and others may write", 4242 },
      };
      for( int c=0; c<(int) (sizeof cases / sizeof cases[0]); c++ ){
        unsigned char list[4 + 5*8];
        if( cases[c].uid && getpwuid(cases[c].uid)!=0 ) continue;
        foreign_uid = cases[c].uid ? cases[c].uid : other_uid;
        memset(list, 0, sizeof list);
        list[0] = 2;
        for( int e=0; e<5; e++ ) put_entry(list + 4 + e*8, cases[c].tags[e], cases[c].rights[e], cases[c].ids[e]);
        chmod(database, 0644);
        if( setxattr(database, "system.posix_acl_access", list, sizeof list, 0)!=0 ){ fail("set the database's access ACL", strerror(errno)); continue; }
        stat(database, &stats);
        group_inode = stats.st_ino;
        group_gid = cases[c].gid;
        unlink(journal);
        make_file(journal, 32);
        stat(journal, &stats);
        foreign_inode = stats.st_ino;
        access_fake_error = cases[c].unread ? EIO : 0;
        access_real_dlsym = unix_vfs->xDlSym;
        current_real_dlsym = current->xDlSym;
        unix_vfs->xDlSym = access_dlsym;
        current->xDlSym = access_dlsym;
        rc = run_on(database, "UPDATE t SET v = v + 1");
        unix_vfs->xDlSym = access_real_dlsym;
        current->xDlSym = current_real_dlsym;
        access_fake_error = 0;
        if( cases[c].used ? rc!=SQLITE_OK : (rc & 0xff)!=SQLITE_CANTOPEN ) fail(cases[c].what, sqlite3_errstr(rc));
        if( !cases[c].used ) refused_is(copier, '1', "/b.db-journal", "the refusal says the journal is another account's");
        group_inode = 0;
        removexattr(database, "system.posix_acl_access");
      }
      chmod(database, 0644);
      foreign_uid = 4242;
      foreign_inode = 0;
      unlink(journal);
    }
  }
#endif
#if defined(__APPLE__)
  /* Each edit below changes the value: SQLite opens no journal for a row it
  ** leaves as it was. */
  /* Beside a database with a list: each right is settled by the first entry,
  ** in order, that names the file's owner or a group it is in (everyone's
  ** among them), and what no entry settles is the mode's. */
  {
    unsigned other_uid, other_gid;
    if( other_account(&other_uid, &other_gid) ){
      static const char *SET = "SELECT sqlite_explorer_set_entries(?1, ?2)";
      sqlite3 *lists = 0;
      char *error = 0;
      unsigned char list[44 + 2*24], got[64], nobody[16], owner_id[16], group_id[16], everyone[16];
      int type, got_length, fd;
      struct { int count; const unsigned char *ids[2]; unsigned kinds[2]; mode_t mode; int used; const char *what; unsigned gid; int unread; unsigned uid; } cases[] = {
        { 1, { nobody }, { 1 }, 0644, 0, "an entry that names another account" },
        { 1, { owner_id }, { 1 }, 0644, 1, "an entry that names the file's owner" },
        { 1, { group_id }, { 1 }, 0644, 1, "an entry that names a group the file's owner is in" },
        { 1, { everyone }, { 1 }, 0644, 1, "an entry for everyone" },
        /* Every account is in everyone's group, as the kernel takes it, also one the directory does not place,
        ** of which mbr_check_membership answers that it is in no group. */
        { 1, { everyone }, { 1 }, 0644, 1, "an entry for everyone, for an account the directory does not place", 0, 0, 987654 },
        { 2, { owner_id, everyone }, { 2, 1 }, 0644, 0, "an entry that refuses the file's owner before one that lets everyone" },
        { 2, { owner_id, group_id }, { 1, 2 }, 0644, 1, "an entry that lets the file's owner before one that refuses a group it is in" },
        { 1, { owner_id }, { 2 }, 0666, 0, "an entry that refuses the file's owner where the mode lets everyone write" },
        { 1, { nobody }, { 2 }, 0666, 1, "an entry that refuses another account where the mode lets everyone write" },
        { 1, { nobody }, { 1 }, 0646, 0, "an entry that names another account, where the mode lets everyone write and not the database's group, which the file's owner is in", other_gid },
        { 1, { nobody }, { 1 }, 0646, 1, "an entry that names another account, where the mode lets everyone write and not the database's group, which the file's owner is not in", 4243 },
        /* A list that cannot be read lets no other account write, whatever the mode: it might refuse it. */
        { 1, { nobody }, { 1 }, 0666, 0, "a list that cannot be read, where the mode lets everyone write", 0, 1 },
        { 1, { nobody }, { 1 }, 0666, 1, "an entry that names another account, where the mode lets everyone write", 0, 0 },
      };
      if( mbr_uid_to_uuid((uid_t) -2, nobody)!=0 || mbr_uid_to_uuid(other_uid, owner_id)!=0
       || mbr_gid_to_uuid(other_gid, group_id)!=0 || mbr_gid_to_uuid(12 /* everyone */, everyone)!=0 ){
        fail("the ids for a list", 0);
      }
      if( sqlite3_open(":memory:", &lists)!=SQLITE_OK || sqlite3_sqliteexplorerentries_init(lists, &error, &sqlite3Apis)!=SQLITE_OK ){
        fail("register the access-list functions", error);
      }
      sqlite3_free(error);
      for( int c=0; c<(int) (sizeof cases / sizeof cases[0]); c++ ){
        unsigned rights[2] = { 0x4 /* write */, 0x4 };
        foreign_uid = cases[c].uid ? cases[c].uid : other_uid;
        unlink(journal);
        make_file(journal, 32);
        stat(journal, &stats);
        foreign_inode = stats.st_ino;
        chmod(database, cases[c].mode);
        if( cases[c].gid ){
          stat(database, &stats);
          group_inode = stats.st_ino;
          group_gid = cases[c].gid;
        }
        fd = open(database, O_RDWR);
        memset(list, 0, 44);
        put_word(list, 0x012cc16du);
        put_word(list + 36, (unsigned) cases[c].count);
        for( int e=0; e<cases[c].count; e++ ){
          memcpy(list + 44 + e*24, cases[c].ids[e], 16);
          put_word(list + 44 + e*24 + 16, cases[c].kinds[e]);
          put_word(list + 44 + e*24 + 20, rights[e]);
        }
        if( fd<0 || entries_call(lists, SET, fd, list, 44 + cases[c].count*24, 1, &type, got, &got_length)!=SQLITE_OK ){
          fail("set the database's list", cases[c].what);
        }
        if( cases[c].unread ){
          sqlite3_vfs *current = sqlite3_vfs_find(0);
          unread_list_real_dlsym = unix_vfs->xDlSym;
          unix_vfs->xDlSym = unread_list_dlsym;
          if( current && current!=unix_vfs ) current->xDlSym = unread_list_dlsym;
          unread_list_error = EIO;
          rc = run_on(database, "UPDATE t SET v = v + 1");
          unread_list_error = 0;
          unix_vfs->xDlSym = unread_list_real_dlsym;
          if( current && current!=unix_vfs ) current->xDlSym = unread_list_real_dlsym;
        }else{
          rc = run_on(database, "UPDATE t SET v = v + 1");
        }
        if( cases[c].used ? rc!=SQLITE_OK : (rc & 0xff)!=SQLITE_CANTOPEN ) fail(cases[c].what, sqlite3_errstr(rc));
        if( !cases[c].used ) refused_is(copier, '1', "/b.db-journal", "the refusal says the journal is another account's");
        if( fd>=0 ){
          if( entries_call(lists, SET, fd, 0, 0, 0, &type, got, &got_length)!=SQLITE_OK ) fail("clear the database's list", cases[c].what);
          close(fd);
        }
        group_inode = 0;
        chmod(database, 0644);
      }
      foreign_uid = 4242;
      foreign_inode = 0;
      unlink(journal);
      sqlite3_close(lists);
    }
  }
#endif

  /* A second name: refused where others can add files to the folder, used where they cannot. */
  make_file(other, 100);
  if( link(other, journal)!=0 ) fail("make a second name", journal);
  chmod(folder, 0777);
  rc = run_on(database, "UPDATE t SET v = 3");
  chmod(folder, 0700);
  if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("a second name in a folder others can add files to is not used", sqlite3_errstr(rc));
  refused_is(copier, '2', "/b.db-journal", "the refusal says the journal has a second name");
  if( !unchanged(other, 100) ) fail("the other file is left as it was", other);
  rc = run_on(database, "UPDATE t SET v = 3");
  if( rc!=SQLITE_OK ) fail("a second name in a folder only this account can add files to", sqlite3_errstr(rc));
  unlink(journal);
  unlink(other);

  /* Write-ahead mode: another account's log, and its log index, which the unix VFS opens itself.
  ** Beside a connection of another process (whose lock refuses the EXCLUSIVE
  ** lock a replacement takes): refused, as a file that is not replaced. */
  refused_exclusive = 1;
  make_database(database, "PRAGMA journal_mode = WAL; CREATE TABLE w (v); INSERT INTO w VALUES (1)");
  chmod(database, 0644);
  snprintf(log, sizeof log, "%s-wal", database);
  snprintf(index, sizeof index, "%s-shm", database);
  for( int which=0; which<2; which++ ){
    const char *name = which ? index : log;
    unlink(log);
    unlink(index);
    make_file(name, 0);
    stat(name, &stats);
    foreign_inode = stats.st_ino;
    rc = run_on(database, "SELECT count(*) FROM w");
    if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail(which ? "another account's log index is not used" : "another account's log is not used", sqlite3_errstr(rc));
    refused_is(copier, '1', which ? "/b.db-shm" : "/b.db-wal", "the refusal names the file");
    {
      /* Its group may write it, and the file's owner is in that group. The
      ** file has the database's mode and group, as SQLite makes it there. */
      unsigned other_uid, other_gid;
      if( other_account(&other_uid, &other_gid) ){
        chmod(database, 0664);
        chmod(name, 0664);
        group_inode_too = foreign_inode;
        stat(database, &stats);
        group_inode = stats.st_ino;
        group_gid = other_gid;
        foreign_uid = other_uid;
        rc = run_on(database, "SELECT count(*) FROM w");
        if( rc!=SQLITE_OK ) fail(which ? "another account's log index beside a database its group may write" : "another account's log beside a database its group may write", sqlite3_errstr(rc));
        group_inode = group_inode_too = 0;
        foreign_uid = 4242;
      }
    }
    chmod(database, 0644);
    foreign_inode = 0;
  }

  /* The log index is checked by the name its database was opened by: a
  ** database of the same name open in another folder does not decide for this
  ** folder's, and databases opened and closed meanwhile take no entry of an
  ** open one, also of one opened by a name that is a symbolic link. */
  {
    char first[1024], second[1024], here[1024], name[1024], real[1024], target[1024];
    sqlite3 *held_first = 0, *held = 0;
    if( !getcwd(here, sizeof here) ) fail("read the working folder", 0);
    snprintf(first, sizeof first, "%s/beside-first", directory);
    snprintf(second, sizeof second, "%s/beside-second", directory);
    snprintf(real, sizeof real, "%s/beside-real", directory);
    if( mkdir(first, 0700)!=0 || mkdir(second, 0700)!=0 || mkdir(real, 0700)!=0 ) fail("make three folders", first);
    snprintf(name, sizeof name, "%s/w.db", first);
    make_database(name, "PRAGMA journal_mode = WAL; CREATE TABLE w (v); INSERT INTO w VALUES (1)");
    chmod(name, 0664);
    snprintf(name, sizeof name, "%s/w.db", second);
    make_database(name, "PRAGMA journal_mode = WAL; CREATE TABLE w (v); INSERT INTO w VALUES (1)");
    chmod(name, 0644);
    snprintf(index, sizeof index, "%s/w.db-shm", second);
    if( chdir(first)!=0 ) fail("enter a folder", first);
    rc = sqlite3_open_v2("w.db", &held_first, SQLITE_OPEN_READWRITE, 0);
    if( rc==SQLITE_OK ) rc = sqlite3_exec(held_first, "SELECT count(*) FROM w", 0, 0, 0);
    if( rc!=SQLITE_OK ) fail("open by a bare name", sqlite3_errmsg(held_first));
    if( chdir(second)!=0 ) fail("enter another folder", second);
    make_file(index, 0);
    stat(index, &stats);
    foreign_inode = stats.st_ino;
    rc = run_on("w.db", "SELECT count(*) FROM w");
    if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("a database of the same name open in another folder does not decide for its log index", sqlite3_errstr(rc));
    refused_is(copier, '1', "/w.db-shm", "the refusal names the log index");
    foreign_inode = 0;
    unlink(index);
    /* Nor where this folder's database lets others write it and the other's does not. */
    snprintf(name, sizeof name, "%s/w.db", first);
    chmod(name, 0644);
    snprintf(name, sizeof name, "%s/w.db", second);
    chmod(name, 0666);
    make_file(index, 0);
    stat(index, &stats);
    foreign_inode = stats.st_ino;
    rc = run_on("w.db", "SELECT count(*) FROM w");
    if( rc!=SQLITE_OK ) fail("a database of the same name open in another folder does not refuse this folder's log index", sqlite3_errstr(rc));
    refused_is(copier, 0, "", "nothing is refused beside a database everyone may write");
    foreign_inode = 0;
    unlink(index);
    chmod(name, 0644);
    {
      /* The log that run made stays (its close could not take the lock), with
      ** the mode of a database everyone may write. */
      char left[1100];
      snprintf(left, sizeof left, "%s-wal", name);
      unlink(left);
    }
    /* Twice and more the first room of the table, opened and closed. */
    for( int link_name=0; link_name<2; link_name++ ){
      const char *opened = link_name ? "l.db" : "w.db";
      if( link_name ){
        snprintf(target, sizeof target, "%s/l.db", real);
        make_database(target, "PRAGMA journal_mode = WAL; CREATE TABLE w (v); INSERT INTO w VALUES (1)");
        chmod(target, 0644);
        if( symlink(target, "l.db")!=0 ) fail("make a link", target);
        snprintf(index, sizeof index, "%s-shm", target);
      }
      rc = sqlite3_open_v2(opened, &held, SQLITE_OPEN_READWRITE, 0);
      if( rc!=SQLITE_OK ) fail("open a database", sqlite3_errmsg(held));
      for( int i=0; i<17; i++ ){
        char elsewhere[1024];
        snprintf(elsewhere, sizeof elsewhere, "%s/elsewhere-%d.db", directory, i);
        make_database(elsewhere, "CREATE TABLE e (v)");
      }
      make_file(index, 0);
      stat(index, &stats);
      foreign_inode = stats.st_ino;
      rc = sqlite3_exec(held, "SELECT count(*) FROM w", 0, 0, 0);
      if( (rc & 0xff)!=SQLITE_CANTOPEN ){
        fail(link_name ? "the log index of a database opened by a link is checked after other databases were opened" : "the log index is checked after other databases were opened", sqlite3_errmsg(held));
      }
      refused_is(copier, '1', link_name ? "/l.db-shm" : "/w.db-shm", "the refusal names the log index");
      sqlite3_close(held);
      held = 0;
      foreign_inode = 0;
      unlink(index);
    }
    /* Databases held open past the table's first room keep their entries:
    ** the first and the last opened. */
    {
      sqlite3 *many[10] = {0};
      char opened_name[64];
      int all_open = 1;
      for( int i=0; i<10; i++ ){
        snprintf(opened_name, sizeof opened_name, "m%d.db", i);
        snprintf(name, sizeof name, "%s/%s", second, opened_name);
        make_database(name, "PRAGMA journal_mode = WAL; CREATE TABLE w (v); INSERT INTO w VALUES (1)");
        chmod(name, 0644);
        rc = sqlite3_open_v2(opened_name, &many[i], SQLITE_OPEN_READWRITE, 0);
        if( rc!=SQLITE_OK ){
          fail("hold many databases open", sqlite3_errmsg(many[i]));
          all_open = 0;
        }
      }
      for( int i=0; all_open && i<10; i+=9 ){
        snprintf(index, sizeof index, "%s/m%d.db-shm", second, i);
        make_file(index, 0);
        stat(index, &stats);
        foreign_inode = stats.st_ino;
        rc = sqlite3_exec(many[i], "SELECT count(*) FROM w", 0, 0, 0);
        if( (rc & 0xff)!=SQLITE_CANTOPEN ){
          fail(i ? "the log index of the last of many open databases is checked" : "the log index of the first of many open databases is checked", sqlite3_errmsg(many[i]));
        }
        refused_is(copier, '1', i ? "/m9.db-shm" : "/m0.db-shm", "the refusal names the log index");
        foreign_inode = 0;
        unlink(index);
      }
      rc = all_open ? sqlite3_exec(many[4], "SELECT count(*) FROM w", 0, 0, 0) : SQLITE_OK;
      if( rc!=SQLITE_OK ) fail("one of many open databases reads beside its own log index", sqlite3_errmsg(many[4]));
      for( int i=0; i<10; i++ ) sqlite3_close(many[i]);
    }
    /* A database closed since does not decide once its descriptor's number
    ** is another file's: closed by the library's close, and by SQLite's own,
    ** as where the library could not replace it (folder_close_call). */
    for( int own_close=0; own_close<2; own_close++ ){
      sqlite3_syscall_ptr library_close = unix_vfs->xGetSystemCall(unix_vfs, "close");
      sqlite3 *closed = 0, *again = 0;
      sqlite3_file *handle = 0;
      char plain[1024];
      int descriptor = -1, other_fd;
      snprintf(name, sizeof name, "%s/z.db", second);
      snprintf(plain, sizeof plain, "%s/plain.bin", second);
      make_database(name, "PRAGMA journal_mode = WAL; CREATE TABLE w (v); INSERT INTO w VALUES (1)");
      chmod(name, 0644);
      rc = sqlite3_open_v2("z.db", &closed, SQLITE_OPEN_READWRITE, 0);
      if( rc==SQLITE_OK ) rc = sqlite3_file_control(closed, "main", SQLITE_FCNTL_FILE_POINTER, &handle);
      if( rc!=SQLITE_OK || !handle ) fail("open a database", sqlite3_errmsg(closed));
      else descriptor = ((const struct { const sqlite3_io_methods *methods; sqlite3_vfs *vfs; void *inode; int h; } *) handle)->h;
      if( own_close ) unix_vfs->xSetSystemCall(unix_vfs, "close", 0);
      sqlite3_close(closed);
      if( own_close ) unix_vfs->xSetSystemCall(unix_vfs, "close", library_close);
      make_file(plain, 4);
      chmod(plain, 0644);
      other_fd = open(plain, O_RDONLY);
      if( descriptor<0 || other_fd<0 || (other_fd!=descriptor && dup2(other_fd, descriptor)<0) ) fail("give the number to another file", plain);
      chmod(name, 0666);
      rc = sqlite3_open_v2("z.db", &again, SQLITE_OPEN_READWRITE, 0);
      if( rc!=SQLITE_OK ) fail("open the database again", sqlite3_errmsg(again));
      snprintf(index, sizeof index, "%s/z.db-shm", second);
      make_file(index, 0);
      stat(index, &stats);
      foreign_inode = stats.st_ino;
      rc = sqlite3_exec(again, "SELECT count(*) FROM w", 0, 0, 0);
      if( rc!=SQLITE_OK ) fail(own_close ? "a log index beside a database everyone may write is used after another file took the descriptor number of a database SQLite's own close closed" : "a log index beside a database everyone may write is used after another file took a closed database's descriptor number", sqlite3_errmsg(again));
      refused_is(copier, 0, "", "nothing is refused beside a database everyone may write");
      foreign_inode = 0;
      sqlite3_close(again);
      if( descriptor>=0 && other_fd!=descriptor ) close(descriptor);
      if( other_fd>=0 ) close(other_fd);
      unlink(index);
      {
        char left[1100];
        snprintf(left, sizeof left, "%s-wal", name);
        unlink(left);
      }
    }
    /* Where the file at a database's path was replaced while a connection to
    ** the one before stays open, a file beside it must suit both. */
    {
      sqlite3 *before = 0, *after = 0;
      char replacement[1024];
      snprintf(name, sizeof name, "%s/r.db", second);
      snprintf(replacement, sizeof replacement, "%s/r.db.new", second);
      make_database(name, "PRAGMA journal_mode = WAL; CREATE TABLE w (v); INSERT INTO w VALUES (1)");
      chmod(name, 0666);
      rc = sqlite3_open_v2("r.db", &before, SQLITE_OPEN_READWRITE, 0);
      if( rc!=SQLITE_OK ) fail("open a database", sqlite3_errmsg(before));
      make_database(replacement, "PRAGMA journal_mode = WAL; CREATE TABLE w (v); INSERT INTO w VALUES (2)");
      chmod(replacement, 0644);
      if( rename(replacement, name)!=0 ) fail("replace the file at a path", name);
      rc = sqlite3_open_v2("r.db", &after, SQLITE_OPEN_READWRITE, 0);
      if( rc!=SQLITE_OK ) fail("open the file now at the path", sqlite3_errmsg(after));
      snprintf(index, sizeof index, "%s/r.db-shm", second);
      make_file(index, 0);
      stat(index, &stats);
      foreign_inode = stats.st_ino;
      rc = sqlite3_exec(after, "SELECT count(*) FROM w", 0, 0, 0);
      if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("a log index another account owns beside the file now at a path is checked against it", sqlite3_errmsg(after));
      refused_is(copier, '1', "/r.db-shm", "the refusal names the log index");
      foreign_inode = 0;
      sqlite3_close(after);
      sqlite3_close(before);
      unlink(index);
    }
    sqlite3_close(held_first);
    if( chdir(here)!=0 ) fail("leave the folder", here);
  }
  refused_exclusive = 0;
  real_stats(unix_vfs);
}
#endif

#if !defined(_WIN32)
/* The inode at path, or 0. */
static ino_t inode_of(const char *path){
  struct stat stats;
  return lstat(path, &stats)==0 ? stats.st_ino : 0;
}

/* A file of bytes bytes whose first is 0, as a journal SQLite has finished with. */
static void make_zeroed(const char *path, int bytes){
  FILE *file = fopen(path, "wb");
  if( !file ){ fail("make a file", path); return; }
  for( int i=0; i<bytes; i++ ) fputc(i ? 'n' : 0, file);
  fclose(file);
}

/* How many names in folder start with prefix. */
static int names_starting(const char *folder, const char *prefix){
  char command[1300];
  FILE *listing;
  int count = 0, c;
  snprintf(command, sizeof command, "ls -a '%s' | grep -c '^%s' 2>/dev/null", folder, prefix);
  if( (listing = popen(command, "r"))!=0 ){
    if( fscanf(listing, "%d", &count)!=1 ) count = 0;
    while( (c = fgetc(listing))!=EOF ){}
    pclose(listing);
  }
  return count;
}

/* A connection of another process to the WAL database at path, with a read
** transaction open, until release_reader: its pid, with *until the pipe it
** waits on. */
static pid_t hold_reader(const char *path, int *until){
  int ready[2], wait_on[2];
  char byte = 0;
  pid_t child;
  if( pipe(ready)!=0 || pipe(wait_on)!=0 ){ fail("make pipes", strerror(errno)); return -1; }
  child = fork();
  if( child==0 ){
    sqlite3 *db = 0;
    int ok;
    close(ready[0]);
    close(wait_on[1]);
    ok = sqlite3_open_v2(path, &db, SQLITE_OPEN_READWRITE, "unix")==SQLITE_OK
      && sqlite3_exec(db, "BEGIN; SELECT count(*) FROM w", 0, 0, 0)==SQLITE_OK;
    byte = ok ? 'y' : 'n';
    if( write(ready[1], &byte, 1)!=1 ) _exit(2);
    if( read(wait_on[0], &byte, 1)<0 ) _exit(3);
    sqlite3_close(db);
    _exit(0);
  }
  close(ready[1]);
  close(wait_on[0]);
  if( child<0 || read(ready[0], &byte, 1)!=1 || byte!='y' ) fail("another process's connection reads", path);
  close(ready[0]);
  *until = wait_on[1];
  return child;
}
static void release_reader(pid_t child, int until){
  int status = 0;
  close(until);
  if( child>0 ) waitpid(child, &status, 0);
}

/*
** A journal, a log and a log index at their names that the rule refuses
** (another account's, a link, a second name where others can add files) are
** replaced where they hold nothing SQLite would recover, and each one is said
** with its owner; what would be recovered, a name that no longer leads to
** the file judged, a file this account may not remove, and a
** log beside a connection of another process stay as they are and are
** refused. A name taken again when a file is put back keeps what is there, and
** the file is left under the name it was moved to, which is said.
*/
static void replace_checks(sqlite3 *copier, const char *directory){
  char folder[1024], database[1100], journal[1100], other[1100], again[1100], log[1100], index[1100], wal_database[1100];
  sqlite3_vfs *unix_vfs = sqlite3_vfs_find("unix");
  struct stat stats;
  ino_t theirs;
  int rc;
  snprintf(folder, sizeof folder, "%s/replace", directory);
  snprintf(database, sizeof database, "%s/r.db", folder);
  snprintf(journal, sizeof journal, "%s-journal", database);
  snprintf(other, sizeof other, "%s/other.bin", folder);
  snprintf(again, sizeof again, "%s/again.bin", folder);
  snprintf(wal_database, sizeof wal_database, "%s/rw.db", folder);
  snprintf(log, sizeof log, "%s-wal", wal_database);
  snprintf(index, sizeof index, "%s-shm", wal_database);
  if( mkdir(folder, 0700)!=0 || !unix_vfs ){ fail("make a folder", folder); return; }
  make_database(database, "CREATE TABLE t (v); INSERT INTO t VALUES (1)");
  chmod(database, 0644);
  fake_stats(unix_vfs);
  hook_fcntl(unix_vfs);
  beside_replaced_is(copier, 0, 0, "nothing replaced before a replacement");

  /* Controls: no file at the name, and a journal of this account's that
  ** SQLite has finished with, which it uses: nothing replaced. */
  if( run_on(database, "UPDATE t SET v = 2")!=SQLITE_OK ) fail("an edit with nothing at the journal's name", 0);
  beside_replaced_is(copier, 0, 0, "nothing replaced where nothing is at the journal's name");
  make_zeroed(journal, 512);
  if( run_on(database, "UPDATE t SET v = 3")!=SQLITE_OK ) fail("an edit beside this account's finished journal", 0);
  beside_replaced_is(copier, 0, 0, "this account's journal is used, not replaced");
  if( value_of(database)!=3 ) fail("the edit beside this account's finished journal", 0);
  unlink(journal);

  /* Another account's empty journal, and one whose first byte is 0 (read to
  ** learn whether it is hot): replaced, said, and the edit made. */
  for( int bytes=0; bytes<=512; bytes+=512 ){
    char what[160];
    make_zeroed(journal, bytes);
    theirs = foreign_inode = inode_of(journal);
    rc = run_on(database, "UPDATE t SET v = v + 1");
    snprintf(what, sizeof what, "an edit beside another account's journal of %d bytes that holds nothing to recover", bytes);
    if( rc!=SQLITE_OK ) fail(what, sqlite3_errstr(rc));
    uid_replaced_is(copier, "/r.db-journal", foreign_uid, "another account's journal replaced is said with its owner");
    refused_is(copier, 0, 0, "nothing refused where a journal was replaced");
    if( inode_of(journal)==theirs ) fail("another account's journal is no longer at its name", journal);
    if( names_starting(folder, "r.db-journal.sqlite-explorer-")!=0 ) fail("nothing left beside a journal replaced", folder);
    foreign_inode = 0;
    unlink(journal);
  }
  if( value_of(database)!=5 ) fail("the edits beside journals replaced", 0);

  /* Another account's journal that holds what SQLite would recover: refused,
  ** as it was. */
  make_file(journal, 64);
  foreign_inode = inode_of(journal);
  rc = run_on(database, "UPDATE t SET v = 100");
  if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("another account's hot journal is not replaced", sqlite3_errstr(rc));
  refused_is(copier, '1', "/r.db-journal", "the refusal says the hot journal is another account's");
  beside_replaced_is(copier, 0, 0, "a hot journal is not replaced");
  if( !unchanged(journal, 64) ) fail("another account's hot journal stays as it was", journal);
  unlink(journal);
  {
    sqlite3 *db = 0;
    if( sqlite3_open_v2(database, &db, SQLITE_OPEN_READWRITE, 0)!=SQLITE_OK ) fail("open a database", database);
    exec_or_fail(db, "BEGIN; SELECT count(*) FROM t");
    make_file(journal, 64);
    foreign_inode = inode_of(journal);
    rc = sqlite3_exec(db, "UPDATE t SET v = 100", 0, 0, 0);
    if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("a journal that turns hot between a read and the write is not replaced", sqlite3_errstr(rc));
    beside_replaced_is(copier, 0, 0, "a journal that turns hot is not replaced");
    if( !unchanged(journal, 64) ) fail("a journal that turns hot stays as it was", journal);
    sqlite3_exec(db, "ROLLBACK", 0, 0, 0);
    sqlite3_close(db);
    refused_is(copier, '1', "/r.db-journal", "the refusal says the journal is another account's");
    unlink(journal);
  }
  foreign_inode = 0;
  if( value_of(database)!=5 ) fail("the database keeps its value beside a hot journal", 0);

  /* A journal SQLite would recover that names a super-journal: played back
  ** beside this account's own (the control, which removes the super-journal
  ** as SQLite does once the journal is finished), never beside another
  ** account's, whose super-journal stays. */
  for( int foreign=0; foreign<2; foreign++ ){
    char whole[PATH_MAX], super[1100], listed[PATH_MAX + 16];
    static const unsigned char magic[8] = { 0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7 };
    unsigned char tail[16];
    unsigned sum = 0, length;
    FILE *file;
    if( !realpath(database, whole) ){ fail("read the database's whole name", database); break; }
    snprintf(super, sizeof super, "%s-mj0123459AB", whole);
    snprintf(listed, sizeof listed, "%s-journal", whole);
    file = fopen(super, "wb");
    if( !file ){ fail("make a super-journal", super); break; }
    fwrite(listed, 1, strlen(listed) + 1, file);
    fclose(file);
    length = (unsigned) strlen(super);
    for( unsigned at=0; at<length; at++ ) sum += (unsigned) (unsigned char) super[at];
    file = fopen(journal, "wb");
    if( !file ){ fail("make a journal", journal); break; }
    for( int at=0; at<512; at++ ) fputc('n', file);
    fputc(0, file); fputc(0, file); fputc(0, file); fputc(1, file);
    fwrite(super, 1, length, file);
    tail[0] = (unsigned char) (length >> 24); tail[1] = (unsigned char) (length >> 16); tail[2] = (unsigned char) (length >> 8); tail[3] = (unsigned char) length;
    tail[4] = (unsigned char) (sum >> 24); tail[5] = (unsigned char) (sum >> 16); tail[6] = (unsigned char) (sum >> 8); tail[7] = (unsigned char) sum;
    memcpy(tail + 8, magic, 8);
    fwrite(tail, 1, 16, file);
    fclose(file);
    foreign_inode = foreign ? inode_of(journal) : 0;
    rc = run_on(database, "SELECT count(*) FROM t");
    if( foreign ){
      if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("another account's journal that names a super-journal is not played back", sqlite3_errstr(rc));
      refused_is(copier, '1', "/r.db-journal", "the refusal says the journal is another account's");
      if( lstat(super, &stats)!=0 ) fail("the super-journal another account's journal names stays", super);
      if( lstat(journal, &stats)!=0 || stats.st_size!=512 + 4 + (off_t) length + 16 ) fail("another account's journal that names a super-journal stays as it was", journal);
    }else{
      if( rc!=SQLITE_OK ) fail("a read beside this account's journal that names a super-journal", sqlite3_errstr(rc));
      if( lstat(super, &stats)==0 ) fail("this account's journal is played back and its super-journal removed (control)", super);
    }
    beside_replaced_is(copier, 0, 0, "a journal SQLite would recover is not replaced");
    foreign_inode = 0;
    unlink(journal);
    unlink(super);
  }

  /* A link at the journal's name to a file with something in it: a read goes
  ** on, the edit replaces the link, and the file it leads to stays. */
  make_file(other, 40);
  if( symlink(other, journal)!=0 ) fail("make a link", journal);
  if( run_on(database, "SELECT count(*) FROM t")!=SQLITE_OK ) fail("a read beside a link at the journal's name", 0);
  if( run_on(database, "UPDATE t SET v = v + 1")!=SQLITE_OK ) fail("an edit beside a link at the journal's name", 0);
  uid_replaced_is(copier, "/r.db-journal", (unsigned) geteuid(), "the link replaced is said");
  if( lstat(journal, &stats)==0 ) fail("the link at the journal's name is replaced", journal);
  if( !unchanged(other, 40) ) fail("the file a link at the journal's name led to stays", other);
  unlink(other);

  /* A second name of a file SQLite has finished with, where others can add
  ** names to the folder: only that name is removed. */
  make_zeroed(other, 512);
  if( link(other, journal)!=0 ) fail("make a second name", journal);
  chmod(folder, 0777);
  rc = run_on(database, "UPDATE t SET v = v + 1");
  chmod(folder, 0700);
  if( rc!=SQLITE_OK ) fail("an edit beside a second name at the journal's name", sqlite3_errstr(rc));
  uid_replaced_is(copier, "/r.db-journal", (unsigned) geteuid(), "the second name replaced is said");
  if( stat(other, &stats)!=0 || stats.st_nlink!=1 || stats.st_size!=512 ) fail("the file with a second name keeps its other name", other);
  unlink(other);

  /* Another account's journal that a process holds open: replaced; that
  ** process keeps the file it has. */
  {
    int held;
    make_zeroed(journal, 0);
    foreign_inode = inode_of(journal);
    held = open(journal, O_RDONLY);
    if( run_on(database, "UPDATE t SET v = v + 1")!=SQLITE_OK ) fail("an edit beside another account's journal a process holds open", 0);
    uid_replaced_is(copier, "/r.db-journal", foreign_uid, "a journal a process holds open replaced is said");
    if( held<0 || fstat(held, &stats)!=0 || stats.st_nlink!=0 ) fail("the process keeps the file it held, under no name", 0);
    if( held>=0 ) close(held);
    foreign_inode = 0;
  }
  if( value_of(database)!=8 ) fail("the edits beside a link, a second name and a journal held open", 0);

  /* The name leads to another file than the one judged: that file
  ** is put back and stays, and the edit is refused. */
  real_close = (int (*)(int)) unix_vfs->xGetSystemCall(unix_vfs, "close");
  unix_vfs->xSetSystemCall(unix_vfs, "close", (sqlite3_syscall_ptr) swapping_close);
  make_zeroed(journal, 0);
  make_file(other, 24);
  swap_inode = foreign_inode = inode_of(journal);
  theirs = inode_of(other);
  swap_from = other;
  swap_to = journal;
  rc = run_on(database, "UPDATE t SET v = 200");
  if( swap_inode ) fail("the look and the replacement found different files at the name", 0);
  if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("an edit where the journal's name leads to another file by the replacement", sqlite3_errstr(rc));
  refused_is(copier, '1', "/r.db-journal", "the refusal says the journal is another account's");
  beside_replaced_is(copier, 0, 0, "nothing replaced where the name led to another file");
  if( inode_of(journal)!=theirs || !unchanged(journal, 24) ) fail("the other file is back under the journal's name, as it was", journal);
  if( names_starting(folder, "r.db-journal.sqlite-explorer-")!=0 ) fail("nothing left beside a file put back", folder);
  unlink(journal);

  /* And where its name is taken again when it is put back: the file made
  ** there stays, the other one is left under the name it was moved to, which
  ** is said, and the edit is refused. */
  make_zeroed(journal, 0);
  make_file(other, 24);
  swap_inode = foreign_inode = inode_of(journal);
  theirs = inode_of(other);
  swap_from = other;
  swap_to = journal;
  look_lstat = (int (*)(const char *, struct stat *)) unix_vfs->xGetSystemCall(unix_vfs, "lstat");
  unix_vfs->xSetSystemCall(unix_vfs, "lstat", (sqlite3_syscall_ptr) making_lstat);
  made_again = journal;
  rc = run_on(database, "UPDATE t SET v = 200");
  unix_vfs->xSetSystemCall(unix_vfs, "lstat", 0);
  if( made_again ) fail("the name made again before the file was put back", 0);
  if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("an edit where the name was made again before the file was put back", sqlite3_errstr(rc));
  beside_replaced_is(copier, "/r.db-journal", "(moved to ", "a file left under the name it was moved to is said");
  {
    FILE *made = fopen(journal, "rb");
    char text[16] = {0};
    if( !made || !fgets(text, sizeof text, made) || strcmp(text, "again")!=0 ) fail("the file made at the name again stays", journal);
    if( made ) fclose(made);
  }
  if( names_starting(folder, "r.db-journal.sqlite-explorer-")!=1 ) fail("the other file is left under the name it was moved to", folder);
  unlink(journal);
  {
    char command[1300];
    snprintf(command, sizeof command, "rm -f '%s'/r.db-journal.sqlite-explorer-*", folder);
    if( system(command)!=0 ) fail("remove what was left", folder);
  }
  /* The close it replaced, the library's own (folder_close_call). */
  unix_vfs->xSetSystemCall(unix_vfs, "close", (sqlite3_syscall_ptr) real_close);
  swap_inode = 0;
  foreign_inode = 0;
  if( value_of(database)!=8 ) fail("the database keeps its value where the journal's name changed", 0);

  /* A file this account may not remove: refused, and it stays. Root may remove any. */
  if( geteuid()!=0 ){
    make_zeroed(journal, 0);
    theirs = foreign_inode = inode_of(journal);
    chmod(folder, 0500);
    rc = run_on(database, "UPDATE t SET v = 300");
    chmod(folder, 0700);
    if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("another account's journal in a folder this account may not change is not replaced", sqlite3_errstr(rc));
    refused_is(copier, '1', "/r.db-journal", "the refusal says the journal is another account's");
    beside_replaced_is(copier, 0, 0, "a journal this account may not remove is not replaced");
    if( inode_of(journal)!=theirs ) fail("a journal this account may not remove stays", journal);
    foreign_inode = 0;
    unlink(journal);
  }

  /* Write-ahead mode: another account's log that holds nothing to recover
  ** (empty, or a header that fails SQLite's checks), and another account's
  ** log index: replaced, said, and the database read and written. */
  make_database(wal_database, "PRAGMA journal_mode = WAL; CREATE TABLE w (v); INSERT INTO w VALUES (1)");
  chmod(wal_database, 0644);
  for( int bytes=0; bytes<=4096; bytes+=4096 ){
    make_file(log, bytes);
    theirs = foreign_inode = inode_of(log);
    rc = run_on(wal_database, "INSERT INTO w VALUES (2)");
    if( rc!=SQLITE_OK ) fail(bytes ? "a write beside another account's log whose header fails its checks" : "a write beside another account's empty log", sqlite3_errstr(rc));
    uid_replaced_is(copier, "/rw.db-wal", foreign_uid, "another account's log replaced is said with its owner");
    if( inode_of(log)==theirs ) fail("another account's log is no longer at its name", log);
    foreign_inode = 0;
  }
  make_file(index, 0);
  theirs = foreign_inode = inode_of(index);
  if( run_on(wal_database, "INSERT INTO w VALUES (3)")!=SQLITE_OK ) fail("a write beside another account's log index", 0);
  uid_replaced_is(copier, "/rw.db-shm", foreign_uid, "another account's log index replaced is said with its owner");
  if( inode_of(index)==theirs ) fail("another account's log index is no longer at its name", index);
  foreign_inode = 0;
  tables_are(wal_database, "w");

  /* Where the database's EXCLUSIVE lock is refused (another process reads
  ** it): another account's log and log index stay, and are refused. */
  for( int which=0; which<2; which++ ){
    const char *name = which ? index : log;
    unlink(log);
    unlink(index);
    make_file(name, 0);
    theirs = foreign_inode = inode_of(name);
    refused_exclusive = 1;
    rc = run_on(wal_database, "SELECT count(*) FROM w");
    refused_exclusive = 0;
    if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail(which ? "another account's log index is not replaced without the lock" : "another account's log is not replaced without the lock", sqlite3_errstr(rc));
    refused_is(copier, '1', which ? "/rw.db-shm" : "/rw.db-wal", "the refusal names the file not replaced");
    beside_replaced_is(copier, 0, 0, "nothing replaced without the lock");
    if( inode_of(name)!=theirs ) fail("a file not replaced without the lock stays", name);
    foreign_inode = 0;
  }
  unlink(log);
  unlink(index);

  /* Another account's log with a frame SQLite would recover: refused, as it was. */
  {
    sqlite3 *db = 0;
    char copy_command[2400];
    if( sqlite3_open_v2(wal_database, &db, SQLITE_OPEN_READWRITE, 0)!=SQLITE_OK ) fail("open a database", wal_database);
    exec_or_fail(db, "PRAGMA wal_autocheckpoint = 0; INSERT INTO w VALUES (4)");
    snprintf(copy_command, sizeof copy_command, "cp '%s' '%s'", log, other);
    if( system(copy_command)!=0 ) fail("copy a log with a frame", log);
    sqlite3_close(db);
    unlink(log);
    unlink(index);
    if( rename(other, log)!=0 ) fail("put a log with a frame at the log's name", log);
    stat(log, &stats);
    theirs = foreign_inode = stats.st_ino;
    rc = run_on(wal_database, "SELECT count(*) FROM w");
    if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("another account's log with a frame SQLite would recover is not replaced", sqlite3_errstr(rc));
    refused_is(copier, '1', "/rw.db-wal", "the refusal names the log with a frame");
    beside_replaced_is(copier, 0, 0, "a log with a frame is not replaced");
    if( inode_of(log)!=theirs || lstat(log, &stats)!=0 || stats.st_size<32 + 24 + 512 ) fail("a log with a frame stays as it was", log);
    foreign_inode = 0;
    unlink(log);
    unlink(index);
  }

  /* A connection of another process has the log open: its log and log index
  ** are never replaced, and after the refusal another process still reads. */
  {
    sqlite3 *db = 0;
    ino_t log_before, index_before;
    int until = -1;
    pid_t reader = hold_reader(wal_database, &until);
    log_before = inode_of(log);
    index_before = inode_of(index);
    foreign_inode = log_before;
    if( sqlite3_open_v2(wal_database, &db, SQLITE_OPEN_READWRITE, 0)!=SQLITE_OK ) fail("open a database", wal_database);
    rc = sqlite3_exec(db, "SELECT count(*) FROM w", 0, 0, 0);
    if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("a log another process's connection has open is not replaced", sqlite3_errstr(rc));
    refused_is(copier, '1', "/rw.db-wal", "the refusal names the log another process has open");
    beside_replaced_is(copier, 0, 0, "a log another process has open is not replaced");
    if( !log_before || inode_of(log)!=log_before || inode_of(index)!=index_before ) fail("the log and log index another process has open stay", log);
    if( !writer_elsewhere(wal_database, "SELECT count(*) FROM w") ) fail("another process reads after a replacement was refused", 0);
    sqlite3_close(db);
    foreign_inode = 0;
    release_reader(reader, until);
  }
  tables_are(wal_database, "w");

  /* A read-only connection cannot take a write lock (its descriptor is not
  ** open for writing), so it replaces no log: it is refused, and the log
  ** stays. */
  {
    struct flock probe;
    int fd = open(wal_database, O_RDONLY);
    memset(&probe, 0, sizeof probe);
    probe.l_type = F_WRLCK;
    probe.l_whence = SEEK_SET;
    probe.l_start = 0x40000002;
    probe.l_len = 510;
    errno = 0;
    if( fd<0 || fcntl(fd, F_SETLK, &probe)==0 || errno!=EBADF ) fail("a write lock through a descriptor open for reading is refused with EBADF", strerror(errno));
    if( fd>=0 ) close(fd);
  }
  {
    sqlite3 *reader = 0;
    unlink(log);
    unlink(index);
    make_file(log, 0);
    theirs = foreign_inode = inode_of(log);
    if( sqlite3_open_v2(wal_database, &reader, SQLITE_OPEN_READONLY, 0)!=SQLITE_OK ) fail("open a database read-only", wal_database);
    rc = sqlite3_exec(reader, "SELECT count(*) FROM w", 0, 0, 0);
    if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("a read-only connection does not replace another account's log", sqlite3_errmsg(reader));
    refused_is(copier, '1', "/rw.db-wal", "the refusal names the log a read-only connection did not replace");
    beside_replaced_is(copier, 0, 0, "nothing replaced by a read-only connection");
    if( inode_of(log)!=theirs ) fail("the log a read-only connection did not replace stays", log);
    sqlite3_close(reader);
    foreign_inode = 0;
    unlink(log);
    unlink(index);
  }

  /* Which files beside a database the VFS judges: the log index only while
  ** its open goes through the VFS. With the system's open given back, another
  ** account's log index that the log's open could not replace (the database's
  ** EXCLUSIVE lock refused) is opened unjudged, and the answer leaves it to
  ** the scripts' check by name. */
  {
    sqlite3 *db = 0;
    sqlite3_syscall_ptr given = unix_vfs->xGetSystemCall(unix_vfs, "open");
    judges_is(copier, "journal,wal,shm", "the VFS judges the log index whose open it was given");
    unix_vfs->xSetSystemCall(unix_vfs, "open", 0);
    judges_is(copier, "journal,wal", "the VFS does not say it judges the log index whose open it was not given");
    make_database(wal_database, "PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS w (v)");
    unlink(log);
    unlink(index);
    make_file(index, 0);
    theirs = foreign_inode = inode_of(index);
    refused_exclusive = 1;
    if( sqlite3_open(wal_database, &db)!=SQLITE_OK || sqlite3_exec(db, "SELECT count(*) FROM w", 0, 0, 0)!=SQLITE_OK ){
      fail("another account's log index is left to the scripts where the VFS was not given its open", sqlite3_errmsg(db));
    }
    if( inode_of(index)!=theirs ) fail("the log index the VFS was not given the open of stays", index);
    sqlite3_close(db);
    refused_exclusive = 0;
    foreign_inode = 0;
    unix_vfs->xSetSystemCall(unix_vfs, "open", given);
    judges_is(copier, "journal,wal,shm", "the VFS judges the log index again once given its open back");
    beside_replaced_is(copier, 0, 0, "nothing replaced where the VFS was not given the log index's open");
    unlink(log);
    unlink(index);
  }

  /* Running as root, SQLite gives each journal and log it opens the
  ** database's owner before the VFS judges it (robustFchown): another
  ** account's file keeps its owner (folder_fchown_call) and is judged as it
  ** is, here owned for real by another account. Where SQLite's chown is not
  ** the VFS's, root says it judges no file beside a database. */
  {
    sqlite3_syscall_ptr hooked = unix_vfs->xGetSystemCall(unix_vfs, "fchown");
    if( geteuid()==0 ){
      sqlite3 *db = 0;
      char copy_command[2400];
      unlink(journal);
      make_file(journal, 32);
      if( chown(journal, 4242, 4242)!=0 ) fail("give a journal another owner", journal);
      rc = run_on(database, "SELECT count(*) FROM t");
      if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("root does not play back another account's hot journal", sqlite3_errstr(rc));
      if( stat(journal, &stats)!=0 || stats.st_uid!=4242 || !unchanged(journal, 32) ) fail("another account's hot journal keeps its owner and bytes beside root", journal);
      beside_replaced_is(copier, 0, 0, "nothing replaced beside root where a journal is hot");
      unlink(journal);
      make_file(journal, 0);
      if( chown(journal, 4242, 4242)!=0 ) fail("give a journal another owner", journal);
      if( run_on(database, "UPDATE t SET v = v + 1")!=SQLITE_OK ) fail("an edit as root beside another account's empty journal", 0);
      uid_replaced_is(copier, "/r.db-journal", 4242, "root replaces another account's empty journal, said with that account");
      unlink(journal);
      if( sqlite3_open_v2(wal_database, &db, SQLITE_OPEN_READWRITE, 0)!=SQLITE_OK ) fail("open a database", wal_database);
      exec_or_fail(db, "PRAGMA wal_autocheckpoint = 0; INSERT INTO w VALUES (5)");
      snprintf(copy_command, sizeof copy_command, "cp '%s' '%s'", log, other);
      if( system(copy_command)!=0 ) fail("copy a log with a frame", log);
      sqlite3_close(db);
      unlink(log);
      unlink(index);
      if( rename(other, log)!=0 || chown(log, 4242, 4242)!=0 ) fail("put another account's log with a frame at the log's name", log);
      rc = run_on(wal_database, "SELECT count(*) FROM w");
      if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("root does not use another account's log with a frame", sqlite3_errstr(rc));
      if( stat(log, &stats)!=0 || stats.st_uid!=4242 ) fail("another account's log keeps its owner beside root", log);
      beside_replaced_is(copier, 0, 0, "nothing replaced beside root where a log has a frame");
      unlink(log);
      unlink(index);
      unix_vfs->xSetSystemCall(unix_vfs, "fchown", 0);
      judges_are_none(copier, "root says it judges no file beside a database where SQLite's chown is not the VFS's");
      unix_vfs->xSetSystemCall(unix_vfs, "fchown", hooked);
      judges_is(copier, "journal,wal,shm", "root says it judges the files beside a database with the VFS's chown");
    }else{
      unix_vfs->xSetSystemCall(unix_vfs, "fchown", 0);
      judges_is(copier, "journal,wal,shm", "an account other than root judges the files beside a database whatever chown SQLite calls");
      unix_vfs->xSetSystemCall(unix_vfs, "fchown", hooked);
    }
  }
  real_stats(unix_vfs);
}
#endif

#if defined(_WIN32)
/*
** Windows. The copy's registration makes the win32 VFS the default with the
** rule for the files beside a database (register_beside_vfs), and that VFS
** makes each journal, log and log index SQLite makes beside a database with
** the database's own list (give_database_list). sqlite3_sqliteexplorerfile_init
** adds sqlite_explorer_folder_where, which finds a folder by its identity.
** A database is opened only by its own path (path_checks).
** Lists are set here in SDDL. A file's owner is set to another account with
** the restore privilege, so the owner rule runs from one account: run this
** as SYSTEM or from an elevated administrator, or those checks fail.
*/
#include <windows.h>
#include <sddl.h>

int sqlite3_sqliteexplorerfile_init(sqlite3 *db, char **error, const sqlite3_api_routines *api);

/* An account no process here runs as; with the restore privilege it can own a file. */
#define OTHER "S-1-5-21-1000-1000-1000-1001"

/* This account's SID as text, for the lists below. */
static char me[96];
/* This machine's DefaultAccount (RID 503), an account Windows looks up as a
** user and that is in no group a list below names: another account that has
** signed in, for the checks that need one Windows knows. */
static char a_user[96];

static void read_me(void){
  HANDLE token = 0;
  union { TOKEN_USER user; unsigned char bytes[256]; } answer;
  DWORD length = 0;
  LPSTR text = 0;
  TOKEN_PRIVILEGES wanted;
  if( !OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY | TOKEN_ADJUST_PRIVILEGES, &token) ){ fail("open this process's token", 0); return; }
  if( GetTokenInformation(token, TokenUser, &answer, sizeof answer, &length) && ConvertSidToStringSidA(answer.user.User.Sid, &text) ){
    snprintf(me, sizeof me, "%s", text);
    LocalFree(text);
  }else{
    fail("read this account", 0);
  }
  {
    char computer[MAX_COMPUTERNAME_LENGTH + 1], domain[256];
    unsigned char machine[SECURITY_MAX_SID_SIZE];
    DWORD computer_room = sizeof computer, machine_room = sizeof machine, domain_room = sizeof domain;
    SID_NAME_USE use;
    LPSTR machine_text = 0;
    if( GetComputerNameA(computer, &computer_room)
     && LookupAccountNameA(0, computer, machine, &machine_room, domain, &domain_room, &use) && use==SidTypeDomain
     && ConvertSidToStringSidA((PSID) machine, &machine_text) ){
      snprintf(a_user, sizeof a_user, "%s-503", machine_text);
      LocalFree(machine_text);
    }else{
      fail("find this machine's SID", computer);
    }
  }
  /* The restore privilege lets a file's owner be set to another account. */
  wanted.PrivilegeCount = 1;
  wanted.Privileges[0].Attributes = SE_PRIVILEGE_ENABLED;
  if( !LookupPrivilegeValueA(0, "SeRestorePrivilege", &wanted.Privileges[0].Luid)
   || !AdjustTokenPrivileges(token, FALSE, &wanted, 0, 0, 0) || GetLastError()!=ERROR_SUCCESS ){
    fail("enable the restore privilege (run as SYSTEM or elevated)", 0);
  }
  CloseHandle(token);
}

/*
** The win32 VFS's "CreateFileW" as the library finds it when it registers:
** the system's, except that where free_at_open names a file, that file is
** removed right before the first open of it that asks to write and is not
** CREATE_NEW; and where move_at_make names one, the file CREATE_NEW makes
** there is renamed aside at once and another file is put at its name.
*/
typedef HANDLE (WINAPI *create_call)(LPCWSTR, DWORD, DWORD, LPSECURITY_ATTRIBUTES, DWORD, DWORD, HANDLE);
static create_call system_create_file;
static WCHAR freed_name[1024], moved_name[1024];
static int freed, moved_aside_count;
/* A file at this name, opened for removal, is renamed aside first and another put at its name. */
static WCHAR swap_name[1024];
static int swapped_count;
/* The first byte of a file at this name is set to 0 right before the first open of it that asks to write. */
static WCHAR cleared_name[1024];
static int cleared;

static HANDLE WINAPI driver_create_file(LPCWSTR path, DWORD access, DWORD share, LPSECURITY_ATTRIBUTES attributes,
    DWORD disposition, DWORD how, HANDLE template_file){
  HANDLE made;
  if( freed_name[0] && path && disposition!=CREATE_NEW && (access & (GENERIC_WRITE | FILE_WRITE_DATA))
   && _wcsicmp(path, freed_name)==0 ){
    freed_name[0] = 0;
    if( DeleteFileW(path) ) freed++;
  }
  if( cleared_name[0] && path && disposition==OPEN_EXISTING && (access & GENERIC_WRITE) && _wcsicmp(path, cleared_name)==0 ){
    HANDLE first = system_create_file(path, GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, 0, OPEN_EXISTING, 0, 0);
    DWORD wrote = 0;
    cleared_name[0] = 0;
    if( first!=INVALID_HANDLE_VALUE ){
      if( WriteFile(first, "", 1, &wrote, 0) && wrote==1 ) cleared++;
      CloseHandle(first);
    }
  }
  if( swap_name[0] && path && disposition==OPEN_EXISTING && (access & DELETE) && _wcsicmp(path, swap_name)==0 ){
    WCHAR aside[1100];
    swap_name[0] = 0;
    _snwprintf(aside, 1100, L"%ls.moved", path);
    aside[1099] = 0;
    if( MoveFileExW(path, aside, 0) ){
      HANDLE other = system_create_file(path, GENERIC_WRITE, 0, 0, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, 0);
      if( other!=INVALID_HANDLE_VALUE ){ CloseHandle(other); swapped_count++; }
    }
  }
  made = system_create_file(path, access, share, attributes, disposition, how, template_file);
  if( moved_name[0] && path && disposition==CREATE_NEW && made!=INVALID_HANDLE_VALUE && _wcsicmp(path, moved_name)==0 ){
    WCHAR aside[1100];
    HANDLE other;
    moved_name[0] = 0;
    _snwprintf(aside, 1100, L"%ls.aside", path);
    aside[1099] = 0;
    if( MoveFileExW(path, aside, 0) ){
      other = system_create_file(path, GENERIC_WRITE, 0, 0, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, 0);
      if( other!=INVALID_HANDLE_VALUE ){ CloseHandle(other); moved_aside_count++; }
    }
  }
  return made;
}

/*
** The win32 VFS's "GetFileAttributesExW", by which it looks a name up, as the
** library finds it: the system's, except that the names holding watched_part
** are counted, and one on another host is answered as not found unasked.
*/
typedef BOOL (WINAPI *attributes_call)(LPCWSTR, GET_FILEEX_INFO_LEVELS, LPVOID);
static attributes_call system_attributes;
static WCHAR watched_part[64];
static int looked_up;

static BOOL WINAPI driver_attributes(LPCWSTR path, GET_FILEEX_INFO_LEVELS level, LPVOID data){
  if( watched_part[0] && path && wcsstr(path, watched_part) ){
    looked_up++;
    if( path[0]==L'\\' && path[1]==L'\\' && path[2]!=L'?' ){
      SetLastError(ERROR_FILE_NOT_FOUND);
      return FALSE;
    }
  }
  return system_attributes(path, level, data);
}

static void hook_create_file(void){
  sqlite3_vfs *win = sqlite3_vfs_find("win32");
  if( !win || !win->xGetSystemCall || !(system_create_file = (create_call) win->xGetSystemCall(win, "CreateFileW"))
   || win->xSetSystemCall(win, "CreateFileW", (sqlite3_syscall_ptr) driver_create_file)!=SQLITE_OK ){
    fail("put the driver's CreateFileW before the library's", 0);
  }
  if( !win || !(system_attributes = (attributes_call) win->xGetSystemCall(win, "GetFileAttributesExW"))
   || win->xSetSystemCall(win, "GetFileAttributesExW", (sqlite3_syscall_ptr) driver_attributes)!=SQLITE_OK ){
    fail("put the driver's GetFileAttributesExW before the library is registered", 0);
  }
}

/* Where path names a file, the file made at it with CREATE_NEW is renamed aside
** right after it is made, and another file is put at its name. */
static void move_at_make(const char *path){
  moved_aside_count = 0;
  if( !MultiByteToWideChar(CP_UTF8, 0, path, -1, moved_name, 1024) ) fail("name a file to move", path);
}

static void clear_at_open(const char *path){
  cleared = 0;
  if( !MultiByteToWideChar(CP_UTF8, 0, path, -1, cleared_name, 1024) ) fail("name a file to clear", path);
}

static void free_at_open(const char *path){
  freed = 0;
  if( !MultiByteToWideChar(CP_UTF8, 0, path, -1, freed_name, 1024) ) fail("name a file to free", path);
}

/* Turns the restore privilege on or off: with it on, a file's list does not
** keep this account from removing the file (DeleteFileW opens for backup). */
static void use_restore(int on){
  HANDLE token = 0;
  TOKEN_PRIVILEGES wanted;
  wanted.PrivilegeCount = 1;
  wanted.Privileges[0].Attributes = on ? SE_PRIVILEGE_ENABLED : 0;
  if( !OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_PRIVILEGES, &token)
   || !LookupPrivilegeValueA(0, "SeRestorePrivilege", &wanted.Privileges[0].Luid)
   || !AdjustTokenPrivileges(token, FALSE, &wanted, 0, 0, 0) || GetLastError()!=ERROR_SUCCESS ){
    fail("turn the restore privilege", on ? "on" : "off");
  }
  if( token ) CloseHandle(token);
}

/* Sets what sddl gives of path's security: its owner (O:) and its list (D:), as given. */
static void set_security(const char *path, const char *sddl){
  PSECURITY_DESCRIPTOR descriptor = 0;
  SECURITY_INFORMATION parts = 0;
  if( strstr(sddl, "O:") ) parts |= OWNER_SECURITY_INFORMATION;
  if( strstr(sddl, "D:") ) parts |= DACL_SECURITY_INFORMATION;
  if( !ConvertStringSecurityDescriptorToSecurityDescriptorA(sddl, SDDL_REVISION_1, &descriptor, 0) ){
    fail("read a descriptor", sddl);
    return;
  }
  if( !SetFileSecurityA(path, parts, descriptor) ){
    char said[1200];
    snprintf(said, sizeof said, "%s (error %lu)", path, (unsigned long) GetLastError());
    fail("set a descriptor", said);
  }
  LocalFree(descriptor);
}

/* The list of path as SDDL, or "" where it cannot be read. */
static void list_of(const char *path, char *out, size_t room){
  DWORD needed = 0;
  void *descriptor;
  LPSTR text = 0;
  out[0] = 0;
  GetFileSecurityA(path, DACL_SECURITY_INFORMATION, 0, 0, &needed);
  if( !needed || !(descriptor = malloc(needed)) ) return;
  if( GetFileSecurityA(path, DACL_SECURITY_INFORMATION, descriptor, needed, &needed)
   && ConvertSecurityDescriptorToStringSecurityDescriptorA(descriptor, SDDL_REVISION_1, DACL_SECURITY_INFORMATION, &text, 0) ){
    snprintf(out, room, "%s", text);
    LocalFree(text);
  }
  free(descriptor);
}

/* Whether the list got (SDDL) is protected and has exactly the entries of expected. */
static int same_list(const char *got, const char *expected){
  const char *entries = strchr(got, '('), *wanted = strchr(expected, '(');
  const char *p = strstr(got, "D:");
  return entries && wanted && p && memchr(p + 2, 'P', (size_t) (entries - p - 2)) && strcmp(entries, wanted)==0;
}

/* "serial:index" of what path names, as the runtime records a handle's file; "" where it cannot be read. */
static void identity_of(const char *path, char *out, size_t room, unsigned *serial, unsigned long long *index, int *directory){
  BY_HANDLE_FILE_INFORMATION info;
  HANDLE handle = CreateFileA(path, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, 0,
    OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, 0);
  out[0] = 0;
  if( handle==INVALID_HANDLE_VALUE ) return;
  if( GetFileInformationByHandle(handle, &info) ){
    unsigned long long number = ((unsigned long long) info.nFileIndexHigh << 32) | info.nFileIndexLow;
    snprintf(out, room, "%lu:%llu", (unsigned long) info.dwVolumeSerialNumber, number);
    if( serial ) *serial = info.dwVolumeSerialNumber;
    if( index ) *index = number;
    if( directory ) *directory = (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)!=0;
  }
  CloseHandle(handle);
}

static int exists(const char *path){
  return GetFileAttributesA(path)!=INVALID_FILE_ATTRIBUTES;
}

/* Removes path whatever its list says. The list goes first, as its owner may
** set it, and gives this account the right to take the file; where this
** account does not own it, the restore privilege sets list and owner together. */
static void remove_file(const char *path){
  char sddl[160];
  PSECURITY_DESCRIPTOR descriptor = 0;
  if( !exists(path) ) return;
  snprintf(sddl, sizeof sddl, "D:P(A;;FA;;;%s)", me);
  if( ConvertStringSecurityDescriptorToSecurityDescriptorA(sddl, SDDL_REVISION_1, &descriptor, 0) ){
    SetFileSecurityA(path, DACL_SECURITY_INFORMATION, descriptor);
    LocalFree(descriptor);
  }
  snprintf(sddl, sizeof sddl, "O:%sD:P(A;;FA;;;%s)", me, me);
  set_security(path, sddl);
  if( !DeleteFileA(path) ) fail("remove a file", path);
}

/* The last write and change times of a folder, which making or removing a file in it moves. */
static int folder_times(const char *path, LARGE_INTEGER *write, LARGE_INTEGER *change){
  FILE_BASIC_INFO basic;
  HANDLE handle = CreateFileA(path, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, 0,
    OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, 0);
  int ok;
  if( handle==INVALID_HANDLE_VALUE ) return 0;
  ok = GetFileInformationByHandleEx(handle, FileBasicInfo, &basic, sizeof basic);
  CloseHandle(handle);
  if( ok ){ *write = basic.LastWriteTime; *change = basic.ChangeTime; }
  return ok;
}

/* The list sddl gives a file as Windows keeps it (entries of one account with
** the same flags become one), read back from a file of its own in directory. */
static void stored_list(const char *directory, const char *sddl, char *out, size_t room){
  char probe[1024];
  HANDLE made;
  out[0] = 0;
  snprintf(probe, sizeof probe, "%s\\stored-list-probe", directory);
  made = CreateFileA(probe, GENERIC_WRITE, 0, 0, CREATE_NEW, 0, 0);
  if( made==INVALID_HANDLE_VALUE ){ fail("make a file", probe); return; }
  CloseHandle(made);
  set_security(probe, sddl);
  list_of(probe, out, room);
  remove_file(probe);
}

/*
** The lists of the files SQLite makes beside a database: the database's own,
** cut off from what the folder hands down (here: read for Users), in both
** journal modes; with one more entry first that lets this account remove the
** file where the database's list does not and the folder does not either;
** and a database's journal still removed by SQLite at the end.
*/
static void list_checks(sqlite3 *copier, const char *directory){
  char folder[1024], closed[1024], database[1024], journal[1024], log[1024], index[1024], moved[1100], source[1024], moved_aside[1100];
  char sddl[512], expected[512], got[512], text[512];
  int rc;
  sqlite3 *db = 0;
  snprintf(folder, sizeof folder, "%s\\lists", directory);
  snprintf(closed, sizeof closed, "%s\\lists-kept", directory);
  if( !CreateDirectoryA(folder, 0) || !CreateDirectoryA(closed, 0) ){ fail("make a folder", folder); return; }
  snprintf(sddl, sizeof sddl, "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;%s)(A;OICI;FR;;;BU)", me);
  set_security(folder, sddl);

  /* A rollback journal. */
  snprintf(database, sizeof database, "%s\\j.db", folder);
  snprintf(journal, sizeof journal, "%s-journal", database);
  make_database(database, "PRAGMA journal_mode = DELETE; CREATE TABLE t (v); INSERT INTO t VALUES (1)");
  snprintf(sddl, sizeof sddl, "D:P(A;;FA;;;SY)(A;;FA;;;%s)", me);
  set_security(database, sddl);
  stored_list(directory, sddl, expected, sizeof expected);
  if( sqlite3_open_v2(database, &db, SQLITE_OPEN_READWRITE, 0)!=SQLITE_OK ) fail("open a database", database);
  exec_or_fail(db, "BEGIN; UPDATE t SET v = 2");
  list_of(journal, got, sizeof got);
  if( !same_list(got, expected) ) fail("a journal has its database's list", got);
  exec_or_fail(db, "COMMIT");
  if( exists(journal) ) fail("a journal is removed at the end of its transaction", journal);
  sqlite3_close(db);

  /* A name taken, then free again: the journal is made all the same, with
  ** its database's list,
  ** and nobody can rename it while its transaction is open. */
  snprintf(database, sizeof database, "%s\\f.db", folder);
  snprintf(journal, sizeof journal, "%s-journal", database);
  make_database(database, "PRAGMA journal_mode = DELETE; CREATE TABLE t (v); INSERT INTO t VALUES (1)");
  snprintf(sddl, sizeof sddl, "D:P(A;;FA;;;SY)(A;;FA;;;%s)", me);
  set_security(database, sddl);
  if( sqlite3_open_v2(database, &db, SQLITE_OPEN_READWRITE, 0)!=SQLITE_OK ) fail("open a database", database);
  exec_or_fail(db, "BEGIN; SELECT count(*) FROM t");
  make_file(journal, 0);
  free_at_open(journal);
  exec_or_fail(db, "UPDATE t SET v = 2");
  if( !freed ) fail("the journal's name is freed at its open", journal);
  list_of(journal, got, sizeof got);
  if( !same_list(got, expected) ) fail("a journal made once its name is free again has its database's list", got);
  snprintf(moved, sizeof moved, "%s.moved", journal);
  if( MoveFileExA(journal, moved, 0) ){
    fail("a journal cannot be renamed while its transaction is open", moved);
    MoveFileExA(moved, journal, 0);
  }
  exec_or_fail(db, "COMMIT");
  if( exists(journal) ) fail("that journal is removed at the end of its transaction", journal);
  sqlite3_close(db);
  db = 0;
  freed_name[0] = 0;
  remove_file(database);

  /* The file made for a journal renamed aside, and
  ** another file at its name: refused, and the database is as it was. */
  snprintf(database, sizeof database, "%s\\m.db", folder);
  snprintf(journal, sizeof journal, "%s-journal", database);
  make_database(database, "PRAGMA journal_mode = DELETE; CREATE TABLE t (v); INSERT INTO t VALUES (1)");
  snprintf(sddl, sizeof sddl, "D:P(A;;FA;;;SY)(A;;FA;;;%s)", me);
  set_security(database, sddl);
  refused_is(copier, 0, 0, "no refusal before a journal made and moved aside");
  if( sqlite3_open_v2(database, &db, SQLITE_OPEN_READWRITE, 0)!=SQLITE_OK ) fail("open a database", database);
  move_at_make(journal);
  rc = sqlite3_exec(db, "UPDATE t SET v = 2", 0, 0, 0);
  if( !moved_aside_count ) fail("the journal made is moved aside", journal);
  if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("a journal whose name leads to another file than SQLite's is not used", sqlite3_errstr(rc));
  refused_is(copier, '5', "\\m.db-journal", "the refusal says the journal's name leads to another file");
  sqlite3_close(db);
  db = 0;
  moved_name[0] = 0;
  snprintf(moved_aside, sizeof moved_aside, "%s.aside", journal);
  DeleteFileA(moved_aside);
  DeleteFileA(journal);
  tables_are(database, "t");
  if( run_on(database, "SELECT CASE WHEN (SELECT v FROM t) = 1 THEN 1 ELSE abs(-9223372036854775808) END")!=SQLITE_OK ){
    fail("the database keeps its value after a refused edit", database);
  }
  if( run_on(database, "UPDATE t SET v = 3")!=SQLITE_OK ) fail("an edit once the name is free again", database);
  remove_file(database);
  snprintf(database, sizeof database, "%s\\j.db", folder);
  snprintf(journal, sizeof journal, "%s-journal", database);

  /* A log and its index. */
  snprintf(database, sizeof database, "%s\\w.db", folder);
  snprintf(log, sizeof log, "%s-wal", database);
  snprintf(index, sizeof index, "%s-shm", database);
  make_database(database, "PRAGMA journal_mode = WAL; CREATE TABLE t (v); INSERT INTO t VALUES (1)");
  snprintf(sddl, sizeof sddl, "D:P(A;;FA;;;SY)(A;;FA;;;%s)", me);
  set_security(database, sddl);
  if( sqlite3_open_v2(database, &db, SQLITE_OPEN_READWRITE, 0)!=SQLITE_OK ) fail("open a database", database);
  exec_or_fail(db, "UPDATE t SET v = 2");
  list_of(log, got, sizeof got);
  if( !same_list(got, expected) ) fail("a log has its database's list", got);
  list_of(index, got, sizeof got);
  if( !same_list(got, expected) ) fail("a log index has its database's list", got);
  sqlite3_close(db);
  if( exists(log) || exists(index) ) fail("a log and its index are removed at the last close", log);

  /* A journal that is there already is used as it is. */
  snprintf(database, sizeof database, "%s\\j.db", folder);
  make_file(journal, 0);
  if( run_on(database, "UPDATE t SET v = 3")!=SQLITE_OK ) fail("an edit beside an empty journal", database);
  if( exists(journal) ) fail("an empty journal is removed with the transaction", journal);

  /* A database whose list is its own but not cut off from what its folder
  ** hands down: its journal's list is cut off all the same. */
  snprintf(database, sizeof database, "%s\\u.db", folder);
  snprintf(journal, sizeof journal, "%s-journal", database);
  make_database(database, "PRAGMA journal_mode = DELETE; CREATE TABLE t (v); INSERT INTO t VALUES (1)");
  snprintf(sddl, sizeof sddl, "D:(A;;FA;;;SY)(A;;FA;;;%s)", me);
  set_security(database, sddl);
  snprintf(sddl, sizeof sddl, "D:P(A;;FA;;;SY)(A;;FA;;;%s)", me);
  stored_list(directory, sddl, expected, sizeof expected);
  if( sqlite3_open_v2(database, &db, SQLITE_OPEN_READWRITE, 0)!=SQLITE_OK ) fail("open a database", database);
  exec_or_fail(db, "BEGIN; UPDATE t SET v = 2");
  list_of(journal, got, sizeof got);
  if( !same_list(got, expected) ) fail("a journal is cut off from its folder where its database is not", got);
  exec_or_fail(db, "COMMIT");
  sqlite3_close(db);
  db = 0;
  remove_file(database);

  /* A folder that lets this account add files but remove none, and a
  ** database this account may read and write but not remove. */
  snprintf(sddl, sizeof sddl, "D:P(A;;0x1201bf;;;%s)(A;OICIIO;FA;;;SY)", me);
  set_security(closed, sddl);
  snprintf(database, sizeof database, "%s\\k.db", closed);
  snprintf(journal, sizeof journal, "%s-journal", database);
  make_database(database, "PRAGMA journal_mode = DELETE; CREATE TABLE t (v); INSERT INTO t VALUES (1)");
  snprintf(sddl, sizeof sddl, "D:P(A;;FRFW;;;%s)", me);
  set_security(database, sddl);
  snprintf(sddl, sizeof sddl, "D:P(A;;SD;;;%s)(A;;FRFW;;;%s)", me, me);
  stored_list(directory, sddl, expected, sizeof expected);
  if( sqlite3_open_v2(database, &db, SQLITE_OPEN_READWRITE, 0)!=SQLITE_OK ) fail("open a database", database);
  exec_or_fail(db, "BEGIN; UPDATE t SET v = 2");
  list_of(journal, got, sizeof got);
  if( !same_list(got, expected) ) fail("a journal this account may remove, and no more", got);
  exec_or_fail(db, "COMMIT");
  if( exists(journal) ) fail("a journal is removed where only its own list lets this account remove it", journal);
  sqlite3_close(db);

  /* A copy into that database: its journal is made with the same entry, so
  ** SQLite can remove it at the end, and the copy completes. */
  snprintf(source, sizeof source, "%s\\s.db", folder);
  make_database(source, "CREATE TABLE s (v); INSERT INTO s VALUES (1)");
  use_restore(0);
  call(copier, "sqlite_explorer_copy_open", database, text, sizeof text);
  if( call(copier, "sqlite_explorer_copy_from", source, text, sizeof text)!=SQLITE_OK || strcmp(text, "1")!=0 ){
    fail("a copy into a database whose list lets this account remove no file", text);
  }
  use_restore(1);
  if( exists(journal) ) fail("a copy's journal is removed where only its own list lets this account remove it", journal);
  tables_are(database, "s");
  remove_file(source);

  remove_file(database);
  snprintf(sddl, sizeof sddl, "D:P(A;OICI;FA;;;%s)", me);
  set_security(closed, sddl);
  RemoveDirectoryA(closed);
  snprintf(database, sizeof database, "%s\\j.db", folder);
  remove_file(database);
  snprintf(database, sizeof database, "%s\\w.db", folder);
  remove_file(database);
  RemoveDirectoryA(folder);
}

/*
** The rule for the files beside a database (beside_open, and the log index
** through beside_create_file): another account's file is used only where it
** may change the database; a name that is a link is not used; a second name
** only where no other account can add files to the folder.
*/
/* What the VFS said it replaced since the last look: with file, a line for a
** name ending in file whose owner is owner; without, nothing. */
static void replaced_is(sqlite3 *copier, const char *file, const char *owner, const char *what){
  sqlite3_stmt *statement = 0;
  const char *text = 0;
  char line[1200];
  if( sqlite3_prepare_v2(copier, "SELECT sqlite_explorer_beside_replaced()", -1, &statement, 0)!=SQLITE_OK
   || sqlite3_step(statement)!=SQLITE_ROW ){
    fail("read what was replaced", sqlite3_errmsg(copier));
  }else{
    text = (const char *) sqlite3_column_text(statement, 0);
    if( file ){
      /* An empty owner: any owner (a link's is the default owner of the account that made it). */
      snprintf(line, sizeof line, "%s\t%s", file, owner);
      if( !text || !strstr(text, line) ) fail(what, text ? text : "(none)");
    }else if( text ){
      fail(what, text);
    }
  }
  sqlite3_finalize(statement);
}

/* A file of bytes bytes whose first is 0, as a journal SQLite has finished with. */
static void make_cleared(const char *path, int bytes){
  FILE *file = fopen(path, "wb");
  if( !file ){ fail("make a file", path); return; }
  for( int i=0; i<bytes; i++ ) fputc(i ? 'n' : 0, file);
  fclose(file);
}

/* The owner of path as a SID's text, or "" where it cannot be read. */
static void owner_of(const char *path, char *out, size_t room){
  DWORD needed = 0;
  void *descriptor;
  PSID owner = 0;
  BOOL defaulted;
  LPSTR text = 0;
  out[0] = 0;
  GetFileSecurityA(path, OWNER_SECURITY_INFORMATION, 0, 0, &needed);
  if( !needed || !(descriptor = malloc(needed)) ) return;
  if( GetFileSecurityA(path, OWNER_SECURITY_INFORMATION, descriptor, needed, &needed)
   && GetSecurityDescriptorOwner(descriptor, &owner, &defaulted) && owner && ConvertSidToStringSidA(owner, &text) ){
    snprintf(out, room, "%s", text);
    LocalFree(text);
  }
  free(descriptor);
}

/*
** A file at the name of a database's journal or log that the beside rule does
** not admit is replaced where it holds nothing SQLite would recover, and only
** where nothing else has it open, this account may remove it, and the name
** still leads to the file judged; each one replaced is said with its owner.
*/
static void replace_checks(sqlite3 *copier, const char *directory){
  char folder[1024], database[1024], journal[1024], log[1024], aside[1100], sddl[512], got[512], text[512];
  int rc;
  sqlite3 *db = 0;
  snprintf(folder, sizeof folder, "%s\\replace", directory);
  if( !CreateDirectoryA(folder, 0) ){ fail("make a folder", folder); return; }
  snprintf(sddl, sizeof sddl, "O:%sD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;%s)", me, me);
  set_security(folder, sddl);
  snprintf(database, sizeof database, "%s\\r.db", folder);
  snprintf(journal, sizeof journal, "%s-journal", database);
  make_database(database, "PRAGMA journal_mode = DELETE; CREATE TABLE t (v); INSERT INTO t VALUES (1)");
  snprintf(sddl, sizeof sddl, "O:%sD:P(A;;FA;;;SY)(A;;FA;;;%s)", me, me);
  set_security(database, sddl);
  replaced_is(copier, 0, 0, "nothing replaced before");
  refused_is(copier, 0, 0, "no refusal before");

  /* Another account's empty journal: replaced, the edit goes on, and the journal is this account's. */
  make_file(journal, 0);
  set_security(journal, "O:" OTHER "D:P(A;;FA;;;WD)");
  if( sqlite3_open_v2(database, &db, SQLITE_OPEN_READWRITE, 0)!=SQLITE_OK ) fail("open a database", database);
  exec_or_fail(db, "BEGIN; UPDATE t SET v = 2");
  owner_of(journal, got, sizeof got);
  if( !got[0] || strcmp(got, OTHER)==0 ) fail("the journal in place of another account's is this account's", got);
  exec_or_fail(db, "COMMIT");
  sqlite3_close(db);
  db = 0;
  replaced_is(copier, "\\r.db-journal", OTHER, "another account's empty journal replaced is said, with its owner");
  refused_is(copier, 0, 0, "a journal replaced is not refused");
  /* One whose first byte is 0, as SQLite leaves a journal it has finished with. */
  make_cleared(journal, 512);
  set_security(journal, "O:" OTHER "D:P(A;;FA;;;WD)");
  rc = run_on(database, "UPDATE t SET v = 3");
  if( rc!=SQLITE_OK ) fail("another account's cleared journal is replaced", sqlite3_errstr(rc));
  replaced_is(copier, "\\r.db-journal", OTHER, "a cleared journal replaced is said");
  /* One SQLite would recover from: refused, and left as it is. */
  make_file(journal, 512);
  set_security(journal, "O:" OTHER "D:P(A;;FA;;;WD)");
  rc = run_on(database, "UPDATE t SET v = 4");
  if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("another account's journal to recover from is not replaced", sqlite3_errstr(rc));
  if( !unchanged(journal, 512) ) fail("another account's journal to recover from is left as it is", journal);
  replaced_is(copier, 0, 0, "a journal to recover from is not said replaced");
  refused_is(copier, '1', "\\r.db-journal", "a journal to recover from is refused as another account's");
  remove_file(journal);

  /* Open elsewhere without sharing its removal: refused and left; once closed, replaced. */
  make_file(journal, 0);
  set_security(journal, "O:" OTHER "D:P(A;;FA;;;WD)");
  {
    HANDLE kept = CreateFileA(journal, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, 0, OPEN_EXISTING, 0, 0);
    rc = run_on(database, "UPDATE t SET v = 5");
    if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("a journal open elsewhere is not replaced", sqlite3_errstr(rc));
    if( !exists(journal) ) fail("a journal open elsewhere is left as it is", journal);
    replaced_is(copier, 0, 0, "a journal open elsewhere is not said replaced");
    refused_is(copier, '1', "\\r.db-journal", "a journal open elsewhere is refused");
    if( kept!=INVALID_HANDLE_VALUE ) CloseHandle(kept);
  }
  rc = run_on(database, "UPDATE t SET v = 5");
  if( rc!=SQLITE_OK ) fail("that journal is replaced once nothing has it open", sqlite3_errstr(rc));
  replaced_is(copier, "\\r.db-journal", OTHER, "that journal replaced is said");

  /* The name leads to another file than the one judged: nothing is removed. */
  make_file(journal, 0);
  set_security(journal, "O:" OTHER "D:P(A;;FA;;;WD)");
  swapped_count = 0;
  if( !MultiByteToWideChar(CP_UTF8, 0, journal, -1, swap_name, 1024) ) fail("name the other file", journal);
  run_on(database, "UPDATE t SET v = 6");
  swap_name[0] = 0;
  snprintf(aside, sizeof aside, "%s.moved", journal);
  if( swapped_count!=1 ) fail("the test renamed the file at the name once, at its open for removal", journal);
  /* The file judged is left; the other file at the name is not replaced (SQLite may use it as its own). */
  owner_of(aside, got, sizeof got);
  if( strcmp(got, OTHER)!=0 ) fail("the file judged is left where the name changed", aside);
  replaced_is(copier, 0, 0, "nothing is said replaced where the name changed");
  refused_is(copier, '1', "\\r.db-journal", "the journal whose name changed is refused");
  remove_file(aside);
  remove_file(journal);

  /* One this account may not remove (without the restore privilege): refused and left. */
  make_file(journal, 0);
  set_security(journal, "O:" OTHER "D:P(D;;SD;;;WD)(A;;FA;;;WD)");
  snprintf(sddl, sizeof sddl, "D:P(A;OICI;0x1201bf;;;SY)(A;OICI;0x1201bf;;;%s)", me);
  set_security(folder, sddl);
  use_restore(0);
  rc = run_on(database, "UPDATE t SET v = 7");
  use_restore(1);
  if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("a journal this account may not remove is not replaced", sqlite3_errstr(rc));
  if( !exists(journal) ) fail("a journal this account may not remove is left as it is", journal);
  replaced_is(copier, 0, 0, "a journal this account may not remove is not said replaced");
  refused_is(copier, '1', "\\r.db-journal", "a journal this account may not remove is refused");
  snprintf(sddl, sizeof sddl, "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;%s)", me);
  set_security(folder, sddl);
  remove_file(journal);
  tables_are(database, "t");

  /* This account's own journal holding nothing is used as it is, and nothing is said. */
  make_file(journal, 0);
  rc = run_on(database, "UPDATE t SET v = 8");
  if( rc!=SQLITE_OK ) fail("this account's own empty journal is used", sqlite3_errstr(rc));
  replaced_is(copier, 0, 0, "this account's own journal is not said replaced");
  remove_file(journal);

  /* Logs: one of another account's that holds no frame is replaced; one with frames is not. */
  snprintf(database, sizeof database, "%s\\rw.db", folder);
  snprintf(log, sizeof log, "%s-wal", database);
  make_database(database, "PRAGMA journal_mode = WAL; CREATE TABLE w (v); INSERT INTO w VALUES (1)");
  snprintf(sddl, sizeof sddl, "O:%sD:P(A;;FA;;;SY)(A;;FA;;;%s)", me, me);
  set_security(database, sddl);
  remove_file(log);
  make_file(log, 100);
  set_security(log, "O:" OTHER "D:P(A;;FA;;;WD)");
  rc = run_on(database, "SELECT count(*) FROM w");
  if( rc!=SQLITE_OK ) fail("another account's log holding no frame is replaced", sqlite3_errstr(rc));
  replaced_is(copier, "\\rw.db-wal", OTHER, "the log replaced is said, with its owner");
  {
    /* Frames of another database's log, which pass their checksums. */
    char source[1024], source_log[1100];
    sqlite3 *writer = 0;
    FILE *from, *to;
    int byte, length = 0;
    snprintf(source, sizeof source, "%s\\frames.db", folder);
    snprintf(source_log, sizeof source_log, "%s-wal", source);
    if( sqlite3_open_v2(source, &writer, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, "win32")!=SQLITE_OK ) fail("open a database", source);
    exec_or_fail(writer, "PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE f (v); INSERT INTO f VALUES (1)");
    remove_file(log);
    if( (from = fopen(source_log, "rb"))!=0 && (to = fopen(log, "wb"))!=0 ){
      while( (byte = fgetc(from))!=EOF ){ fputc(byte, to); length++; }
      fclose(to);
    }
    if( from ) fclose(from);
    sqlite3_close(writer);
    if( length < 32 + 24 + 4096 ) fail("copy a log with frames", source_log);
    set_security(log, "O:" OTHER "D:P(A;;FA;;;WD)");
    rc = run_on(database, "SELECT count(*) FROM w");
    if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("another account's log with frames is not replaced", sqlite3_errstr(rc));
    replaced_is(copier, 0, 0, "a log with frames is not said replaced");
    refused_is(copier, '1', "\\rw.db-wal", "a log with frames is refused as another account's");
    if( !exists(log) ) fail("a log with frames is left as it is", log);
    set_security(log, "D:P(A;;FA;;;WD)");
    remove_file(log);
    remove_file(source);
  }
  {
    /* A log another process's connection has open, holding no frame (checkpointed and
    ** truncated): never touched, and that connection writes on through it afterwards. */
    char program[MAX_PATH], command[4096], ready[1100], done[1100];
    STARTUPINFOA start;
    PROCESS_INFORMATION child;
    DWORD code = 1;
    memset(&start, 0, sizeof start);
    start.cb = sizeof start;
    snprintf(ready, sizeof ready, "%s.ready", database);
    snprintf(done, sizeof done, "%s.done", database);
    if( !GetModuleFileNameA(0, program, sizeof program) ) fail("name this program", 0);
    snprintf(command, sizeof command, "\"%s\" --hold-wal \"%s\" \"%s\" \"%s\"", program, database, ready, done);
    if( !CreateProcessA(program, command, 0, 0, FALSE, 0, 0, 0, &start, &child) ){
      fail("start a connection in another process", command);
    }else{
      for( int waited=0; !exists(ready) && waited<600; waited++ ) Sleep(50);
      if( !exists(ready) ) fail("the other process's connection is open", ready);
      if( !unchanged(log, 0) ) fail("the other process's log holds no frame", log);
      set_security(log, "O:" OTHER "D:P(A;;FA;;;WD)");
      rc = run_on(database, "SELECT count(*) FROM w");
      if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("a log another process has open is not replaced", sqlite3_errstr(rc));
      if( !unchanged(log, 0) ) fail("a log another process has open is left as it is", log);
      owner_of(log, got, sizeof got);
      if( strcmp(got, OTHER)!=0 ) fail("a log another process has open keeps its owner", got);
      replaced_is(copier, 0, 0, "a log another process has open is not said replaced");
      refused_is(copier, '1', "\\rw.db-wal", "a log another process has open is refused");
      make_file(done, 0);
      if( WaitForSingleObject(child.hProcess, 60000)!=WAIT_OBJECT_0 ) TerminateProcess(child.hProcess, 3);
      if( !GetExitCodeProcess(child.hProcess, &code) || code!=0 ) fail("the other process's connection writes on through its log", command);
      CloseHandle(child.hThread);
      CloseHandle(child.hProcess);
    }
    remove_file(ready);
    remove_file(done);
    if( run_on(database, "SELECT count(*) FROM w")!=SQLITE_OK ) fail("the database reads after the other process", database);
  }
  remove_file(log);
  snprintf(text, sizeof text, "%s-shm", database);
  remove_file(text);
  remove_file(database);

  /* A copy's journal made and moved aside: removed through the handle that made it. */
  {
    char target[1024], target_journal[1100], source[1024], answer[512];
    snprintf(target, sizeof target, "%s\\copy-target.db", folder);
    snprintf(target_journal, sizeof target_journal, "%s-journal", target);
    snprintf(source, sizeof source, "%s\\copy-source.db", folder);
    make_database(target, "PRAGMA journal_mode = DELETE; CREATE TABLE old (v)");
    make_database(source, "CREATE TABLE fresh (v); INSERT INTO fresh VALUES (1)");
    snprintf(sddl, sizeof sddl, "D:P(A;;FA;;;SY)(A;;FA;;;%s)", me);
    set_security(target, sddl);
    call(copier, "sqlite_explorer_copy_open", target, answer, sizeof answer);
    move_at_make(target_journal);
    call(copier, "sqlite_explorer_copy_from", source, answer, sizeof answer);
    moved_name[0] = 0;
    snprintf(aside, sizeof aside, "%s.aside", target_journal);
    if( moved_aside_count!=1 ) fail("a copy's journal made is moved aside", target_journal);
    if( exists(aside) ) fail("a copy's journal moved aside before it was taken is removed through its handle", aside);
    remove_file(aside);
    remove_file(target_journal);
    remove_file(target);
    remove_file(source);
  }
  snprintf(database, sizeof database, "%s\\r.db", folder);
  remove_file(database);
  RemoveDirectoryA(folder);
}

/*
** A file at the name of a database's journal or log index that this account
** owns, but whose list lets an account change it that may not change the
** database, is replaced where it holds nothing and refused where it holds
** what SQLite would recover. One whose list lets in only the database's
** accounts, this account as OWNER RIGHTS among them, is used as it is; so is
** one beside a database whose list lets another account change it, as for an
** owner, except where that list refuses the account; and beside a database
** open only to read, the list is not judged.
*/
static void writers_checks(sqlite3 *copier, const char *directory){
  char folder[1024], database[1024], journal[1100], wal_database[1024], index_name[1100];
  char sddl[512], others_write[512], user_write[512], expected[512], got[512];
  int rc;
  sqlite3 *db = 0;
  snprintf(folder, sizeof folder, "%s\\writers", directory);
  if( !CreateDirectoryA(folder, 0) ){ fail("make a folder", folder); return; }
  snprintf(sddl, sizeof sddl, "O:%sD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;%s)", me, me);
  set_security(folder, sddl);
  snprintf(database, sizeof database, "%s\\w.db", folder);
  snprintf(journal, sizeof journal, "%s-journal", database);
  make_database(database, "PRAGMA journal_mode = DELETE; CREATE TABLE t (v); INSERT INTO t VALUES (1)");
  snprintf(sddl, sizeof sddl, "O:%sD:P(A;;FA;;;SY)(A;;FA;;;%s)", me, me);
  set_security(database, sddl);
  snprintf(others_write, sizeof others_write, "O:%sD:P(A;;FA;;;%s)(A;;0x1301bf;;;" OTHER ")", me, me);
  snprintf(user_write, sizeof user_write, "O:%sD:P(A;;FA;;;%s)(A;;0x1301bf;;;%s)", me, me, a_user);
  /* As Windows keeps it: one entry where this account is SYSTEM. */
  snprintf(sddl, sizeof sddl, "D:P(A;;FA;;;SY)(A;;FA;;;%s)", me);
  stored_list(folder, sddl, expected, sizeof expected);
  replaced_is(copier, 0, 0, "nothing replaced before the writers checks");
  refused_is(copier, 0, 0, "no refusal before the writers checks");

  /* Empty: replaced, and the journal SQLite writes has the database's list. */
  make_file(journal, 0);
  set_security(journal, others_write);
  if( sqlite3_open_v2(database, &db, SQLITE_OPEN_READWRITE, 0)!=SQLITE_OK ) fail("open a database", database);
  exec_or_fail(db, "BEGIN; UPDATE t SET v = 2");
  list_of(journal, got, sizeof got);
  if( !same_list(got, expected) ) fail("the journal in place of one others may change has the database's list", got);
  exec_or_fail(db, "COMMIT");
  sqlite3_close(db);
  db = 0;
  replaced_is(copier, "\\w.db-journal", me, "a journal others may change replaced is said, with its owner");
  refused_is(copier, 0, 0, "a journal replaced for its list is not refused");
  if( value_of(database)!=2 ) fail("the edit beside a journal replaced for its list", database);
  /* Cleared: replaced too. */
  make_cleared(journal, 512);
  set_security(journal, others_write);
  rc = run_on(database, "UPDATE t SET v = 3");
  if( rc!=SQLITE_OK ) fail("a cleared journal others may change is replaced", sqlite3_errstr(rc));
  replaced_is(copier, "\\w.db-journal", me, "a cleared journal replaced for its list is said");
  /* One SQLite would recover from: refused, with its reason, and left as it is. */
  make_file(journal, 512);
  set_security(journal, others_write);
  rc = run_on(database, "UPDATE t SET v = 4");
  if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("a journal to recover from that others may change is not used", sqlite3_errstr(rc));
  if( !unchanged(journal, 512) ) fail("a journal to recover from that others may change is left as it is", journal);
  refused_is(copier, '8', "\\w.db-journal", "the refusal says others may change the journal");
  replaced_is(copier, 0, 0, "a journal to recover from is not replaced for its list");
  remove_file(journal);

  /* Its list lets in only accounts the database lets in, this account as OWNER RIGHTS: used. */
  make_cleared(journal, 512);
  snprintf(sddl, sizeof sddl, "O:%sD:P(A;;FA;;;SY)(A;;FA;;;OW)", me);
  set_security(journal, sddl);
  rc = run_on(database, "UPDATE t SET v = 5");
  if( rc!=SQLITE_OK ) fail("a journal whose list lets in this account as its owner", sqlite3_errstr(rc));
  replaced_is(copier, 0, 0, "a journal whose list lets in only accounts the database lets in is not replaced");
  refused_is(copier, 0, 0, "nor refused");
  remove_file(journal);

  /* Beside a database whose list lets every signed-in account change it: used. */
  snprintf(sddl, sizeof sddl, "D:P(A;;FA;;;SY)(A;;FA;;;%s)(A;;FW;;;AU)", me);
  set_security(database, sddl);
  make_cleared(journal, 512);
  set_security(journal, user_write);
  rc = run_on(database, "UPDATE t SET v = 6");
  if( rc!=SQLITE_OK ) fail("beside a database every signed-in account may change, a journal another may change", sqlite3_errstr(rc));
  replaced_is(copier, 0, 0, "beside a database every signed-in account may change, a journal another may change is not replaced");
  /* Not where that list refuses the account the journal's list lets in. */
  snprintf(sddl, sizeof sddl, "D:P(D;;FW;;;%s)(A;;FA;;;SY)(A;;FA;;;%s)(A;;FW;;;AU)", a_user, me);
  set_security(database, sddl);
  make_file(journal, 512);
  set_security(journal, user_write);
  rc = run_on(database, "UPDATE t SET v = 7");
  if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("a journal whose list lets in an account the database's list refuses is not used", sqlite3_errstr(rc));
  refused_is(copier, '8', "\\w.db-journal", "the refusal names the journal");
  remove_file(journal);
  /* Nor beside a database whose list lets in one other account: the one the journal's list lets in is not it. */
  snprintf(sddl, sizeof sddl, "D:P(A;;FA;;;SY)(A;;FA;;;%s)(A;;FW;;;S-1-5-21-1000-1000-1000-1002)", me);
  set_security(database, sddl);
  make_file(journal, 512);
  set_security(journal, others_write);
  rc = run_on(database, "UPDATE t SET v = 7");
  if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("beside a database one other account may change, a journal a second may change is not used", sqlite3_errstr(rc));
  refused_is(copier, '8', "\\w.db-journal", "the refusal names the journal");
  remove_file(journal);
  /* Everyone is more than every signed-in account: a journal everyone may change is not used beside such a database. */
  snprintf(sddl, sizeof sddl, "D:P(A;;FA;;;SY)(A;;FA;;;%s)(A;;FW;;;AU)", me);
  set_security(database, sddl);
  make_file(journal, 512);
  snprintf(sddl, sizeof sddl, "O:%sD:P(A;;FA;;;%s)(A;;FA;;;WD)", me, me);
  set_security(journal, sddl);
  rc = run_on(database, "UPDATE t SET v = 7");
  if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("beside a database every signed-in account may change, a journal everyone may change is not used", sqlite3_errstr(rc));
  refused_is(copier, '8', "\\w.db-journal", "the refusal names the journal");
  remove_file(journal);
  /* Nor one the Guests alias may change: a guest signs in without being in Authenticated Users. */
  make_file(journal, 512);
  snprintf(sddl, sizeof sddl, "O:%sD:P(A;;FA;;;%s)(A;;0x1301bf;;;BG)", me, me);
  set_security(journal, sddl);
  rc = run_on(database, "UPDATE t SET v = 7");
  if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("beside a database every signed-in account may change, a journal Guests may change is not used", sqlite3_errstr(rc));
  refused_is(copier, '8', "\\w.db-journal", "the refusal names the journal");
  remove_file(journal);
  /* Nor one INTERACTIVE or Users may change: a guest signed in at this machine carries both, not Authenticated Users. */
  {
    static const char *const carried_by_guests[] = { "IU", "BU", "S-1-2-0" };
    for (int k = 0; k < 3; k++) {
      make_file(journal, 512);
      snprintf(sddl, sizeof sddl, "O:%sD:P(A;;FA;;;%s)(A;;0x1301bf;;;%s)", me, me, carried_by_guests[k]);
      set_security(journal, sddl);
      rc = run_on(database, "UPDATE t SET v = 7");
      if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("beside a database every signed-in account may change, a journal a group a guest carries may change is not used", carried_by_guests[k]);
      refused_is(copier, '8', "\\w.db-journal", "the refusal names the journal");
      remove_file(journal);
    }
  }
  /* Beside a database everyone may change, not one ANONYMOUS LOGON may: Windows leaves it out of Everyone. */
  snprintf(sddl, sizeof sddl, "D:P(A;;FA;;;SY)(A;;FA;;;%s)(A;;FW;;;WD)", me);
  set_security(database, sddl);
  make_file(journal, 512);
  snprintf(sddl, sizeof sddl, "O:%sD:P(A;;FA;;;%s)(A;;0x1301bf;;;AN)", me, me);
  set_security(journal, sddl);
  rc = run_on(database, "UPDATE t SET v = 7");
  if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("beside a database everyone may change, a journal ANONYMOUS LOGON may change is not used", sqlite3_errstr(rc));
  refused_is(copier, '8', "\\w.db-journal", "the refusal names the journal");
  remove_file(journal);
  snprintf(sddl, sizeof sddl, "D:P(A;;FA;;;SY)(A;;FA;;;%s)", me);
  set_security(database, sddl);

  /* Beside a database open only to read: not judged by its list. */
  make_cleared(journal, 512);
  set_security(journal, others_write);
  if( sqlite3_open_v2(database, &db, SQLITE_OPEN_READONLY, 0)!=SQLITE_OK ) fail("open a database to read", database);
  exec_or_fail(db, "SELECT count(*) FROM t");
  sqlite3_close(db);
  db = 0;
  replaced_is(copier, 0, 0, "beside a database open only to read, a journal is not replaced for its list");
  refused_is(copier, 0, 0, "nor refused");
  if( !exists(journal) ) fail("beside a database open only to read, a journal others may change is left", journal);
  remove_file(journal);

  /* A log index others may change: replaced as SQLite opens it. */
  snprintf(wal_database, sizeof wal_database, "%s\\l.db", folder);
  snprintf(index_name, sizeof index_name, "%s-shm", wal_database);
  make_database(wal_database, "PRAGMA journal_mode = WAL; CREATE TABLE t (v); INSERT INTO t VALUES (1)");
  snprintf(sddl, sizeof sddl, "O:%sD:P(A;;FA;;;SY)(A;;FA;;;%s)", me, me);
  set_security(wal_database, sddl);
  make_file(index_name, 0);
  set_security(index_name, others_write);
  rc = run_on(wal_database, "UPDATE t SET v = 2");
  if( rc!=SQLITE_OK ) fail("a log index others may change is replaced", sqlite3_errstr(rc));
  replaced_is(copier, "\\l.db-shm", me, "a log index replaced for its list is said");
  if( value_of(wal_database)!=2 ) fail("the edit beside a log index replaced for its list", wal_database);
}

/* Whether Authenticated Users is in Users: 1, 0, or -1 where it cannot be read. */
static int users_has_authenticated_users(void){
  typedef DWORD (WINAPI *members_call)(LPCWSTR, LPCWSTR, DWORD, LPBYTE *, DWORD, LPDWORD, LPDWORD, PDWORD_PTR);
  typedef DWORD (WINAPI *free_call)(LPVOID);
  typedef struct { PSID sid; } member_info; /* LOCALGROUP_MEMBERS_INFO_0 */
  static const unsigned char users_sid[] = { 1, 2, 0, 0, 0, 0, 0, 5, 32, 0, 0, 0, 33, 2, 0, 0 };
  static const unsigned char authenticated_sid[] = { 1, 1, 0, 0, 0, 0, 0, 5, 11, 0, 0, 0 };
  HMODULE netapi = LoadLibraryExW(L"netapi32.dll", 0, LOAD_LIBRARY_SEARCH_SYSTEM32);
  members_call members = netapi ? (members_call) (void *) GetProcAddress(netapi, "NetLocalGroupGetMembers") : 0;
  free_call release = netapi ? (free_call) (void *) GetProcAddress(netapi, "NetApiBufferFree") : 0;
  WCHAR name[257], domain[257];
  DWORD name_room = 257, domain_room = 257, read = 0, total = 0;
  SID_NAME_USE use;
  LPBYTE buffer = 0;
  int found = -1;
  if( members && release && LookupAccountSidW(0, (PSID) users_sid, name, &name_room, domain, &domain_room, &use)
   && members(0, name, 0, &buffer, (DWORD) -1, &read, &total, 0)==0 ){
    found = 0;
    for( DWORD at=0; at<read; at++ ){
      if( EqualSid(((member_info *) buffer)[at].sid, (PSID) authenticated_sid) ) found = 1;
    }
    release(buffer);
  }
  return found;
}

/*
** Who may change a database whose list names an account only through a
** group: accounts is "MEMBER,GROUP,OUTSIDER", the SIDs of a local account, a
** local group it is in and a local account that is not in it. Windows is
** asked who is in the group (an Authz client context built from each SID).
*/
/*
** The table of carried() in src/runtime/query-plan.c, cell by cell: a journal
** owned by an account of each kind (a row), beside a database whose list lets
** one SID (a column) change it, is used where the cell says y and refused for
** its owner where it says n. Columns: the account itself, Everyone,
** Authenticated Users, NETWORK, INTERACTIVE, Users, and with accounts given
** the local group. A user's cell for a group is Authz's answer.
*/
static void kind_table_cell(sqlite3 *copier, const char *database, const char *journal,
                            const char *row, const char *column, int used){
  char sddl[640], what[400];
  int rc;
  snprintf(what, sizeof what, "the journal of %s beside a database %s may change is %s", row, column, used ? "used" : "refused for its owner");
  snprintf(sddl, sizeof sddl, "O:%sD:P(A;;FA;;;SY)(A;;FA;;;%s)(A;;0x1301bf;;;%s)", me, me, column);
  set_security(database, sddl);
  if( used ) make_cleared(journal, 512); else make_file(journal, 512);
  snprintf(sddl, sizeof sddl, "O:%sD:P(A;;FA;;;%s)(A;;FA;;;%s)", row, row, me);
  set_security(journal, sddl);
  rc = run_on(database, "UPDATE t SET v = v + 1");
  if( used ){
    if( rc!=SQLITE_OK ) fail(what, sqlite3_errstr(rc));
    replaced_is(copier, 0, 0, what);
    refused_is(copier, 0, 0, what);
  }else{
    if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail(what, sqlite3_errstr(rc));
    refused_is(copier, '1', "\\k.db-journal", what);
  }
  remove_file(journal);
}

static void kind_table_checks(sqlite3 *copier, const char *directory, const char *accounts){
  static const struct { const char *sid; const char *cells; } rows[] = {
    /*                                     self WD AU NU IU BU */
    { "S-1-5-21-1000-1000-1000-501",      "yynyyn" }, /* a Guest account; Authz is not asked */
    { "WD",                               "yynnnn" },
    { "AU",                               "yyynnn" },
    { "AN",                               "ynnnnn" },
    { "S-1-0-0",                          "ynnnnn" },
    { "NU",                               "ynnynn" },
    { "IU",                               "yynnyn" },
    { "S-1-5-3",                          "yynnnn" }, /* BATCH */
    { "SU",                               "yynnnn" },
    { "S-1-5-14",                         "yynnnn" }, /* REMOTE INTERACTIVE */
    { "S-1-2-0",                          "yynnnn" }, /* LOCAL */
    { "S-1-2-1",                          "yynnnn" }, /* CONSOLE LOGON */
    { "BU",                               "ynnnny" },
    { "BG",                               "ynnnnn" },
    { "S-1-5-80-1000-1000-1000-1000-1000", "ynnnnn" }, /* a service's */
    { "S-1-5-21-1000-1000-1000-1513",     "ynnnnn" }, /* of a domain Windows does not know */
    { "S-1-12-1-1000-1000-1000-1000",     "ynnnnn" }  /* of an Entra ID tenant Windows does not know */
  };
  static const char *const columns[] = { 0, "WD", "AU", "NU", "IU", "BU" };
  char folder[1024], database[1024], journal[1100], member[96], group[96], outsider[96], guest[96];
  const char *first = accounts ? strchr(accounts, ',') : 0, *second = first ? strchr(first + 1, ',') : 0;
  snprintf(folder, sizeof folder, "%s\\kinds", directory);
  if( !CreateDirectoryA(folder, 0) ){ fail("make a folder", folder); return; }
  set_security(folder, "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)");
  snprintf(database, sizeof database, "%s\\k.db", folder);
  snprintf(journal, sizeof journal, "%s-journal", database);
  make_database(database, "PRAGMA journal_mode = DELETE; CREATE TABLE t (v); INSERT INTO t VALUES (1)");
  refused_is(copier, 0, 0, "no refusal before the table of kinds");
  for( size_t r=0; r<sizeof rows/sizeof rows[0]; r++ ){
    for( int c=0; c<6; c++ ){
      kind_table_cell(copier, database, journal, rows[r].sid, columns[c] ? columns[c] : rows[r].sid, rows[r].cells[c]=='y');
    }
  }
  if( !first || !second ){
    printf("not run: the rows of the table of kinds for a user, this machine's Guest and a local group, and its column for a local group (no MEMBER,GROUP,OUTSIDER given)\n");
    return;
  }
  snprintf(member, sizeof member, "%.*s", (int) (first - accounts), accounts);
  snprintf(group, sizeof group, "%.*s", (int) (second - first - 1), first + 1);
  snprintf(outsider, sizeof outsider, "%s", second + 1);
  {
    const char *last = strrchr(member, '-');
    snprintf(guest, sizeof guest, "%.*s-501", last ? (int) (last - member) : 0, member);
  }
  {
    /*                       self WD AU NU IU BU group */
    /* A local user that is not in Users itself is in it through Authenticated Users, while that is in Users (read here). */
    const char *outsider_cells = users_has_authenticated_users()==0 ? "yyyyynn" : "yyyyyyn";
    const struct { const char *sid; const char *cells; } own[] = {
      { member,   "yyyyyyy" }, /* a local user in the group: Authz says so for Users and the group */
      { outsider, outsider_cells }, /* a local user not in it */
      { guest,    "yynyynn" }, /* this machine's Guest, which Windows looks up as a user */
      { group,    "ynnnnny" }  /* a local group: itself only */
    };
    const char *with[] = { 0, "WD", "AU", "NU", "IU", "BU", group };
    for( int r=0; r<4; r++ ){
      for( int c=0; c<7; c++ ) kind_table_cell(copier, database, journal, own[r].sid, with[c] ? with[c] : own[r].sid, own[r].cells[c]=='y');
    }
    /* The column for the group, for the rows of fixed SIDs: none of them is in it. */
    for( size_t r=0; r<sizeof rows/sizeof rows[0]; r++ ) kind_table_cell(copier, database, journal, rows[r].sid, group, 0);
  }
}

/*
** One user of this machine (looked up by Windows) beside a database whose
** list names a way of signing in: one any user has counts; signing in as a
** batch job, as a service or through Remote Desktop, which takes a right not
** every user has, counts where the list refuses it and not where it lets it
** (by_a_right), also where Authz is asked.
*/
static void service_cell(sqlite3 *copier, const char *database, const char *journal, const char *row,
                         const char *list, const char *what, int used);

static void sign_in_checks(sqlite3 *copier, const char *directory){
  static const struct { const char *sid; int lets; } ways[] = {
    { "NU", 1 }, { "IU", 1 }, { "S-1-2-0", 1 }, { "S-1-2-1", 1 }, { "S-1-5-3", 0 }, { "SU", 0 }, { "S-1-5-14", 0 }
  };
  char folder[1024], database[1024], journal[1100], list[640], what[300], guest[96];
  int users;
  snprintf(folder, sizeof folder, "%s\\signin", directory);
  if( !CreateDirectoryA(folder, 0) ){ fail("make a folder", folder); return; }
  set_security(folder, "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)");
  snprintf(database, sizeof database, "%s\\s.db", folder);
  snprintf(journal, sizeof journal, "%s-journal", database);
  make_database(database, "PRAGMA journal_mode = DELETE; CREATE TABLE t (v); INSERT INTO t VALUES (1)");
  snprintf(guest, sizeof guest, "S-1-5-21-1000-1000-1000-501");
  users = users_has_authenticated_users();
  for( size_t w=0; w<sizeof ways/sizeof ways[0]; w++ ){
    for( int g=0; g<2; g++ ){
      snprintf(what, sizeof what, "%s journal beside a database %s may change is %s", g ? "a guest's" : "a user's", ways[w].sid, ways[w].lets ? "used" : "refused");
      snprintf(list, sizeof list, "O:%sD:P(A;;FA;;;SY)(A;;FA;;;%s)(A;;0x1301bf;;;%s)", me, me, ways[w].sid);
      service_cell(copier, database, journal, g ? guest : a_user, list, what, ways[w].lets);
    }
    snprintf(what, sizeof what, "a user's journal beside a database that refuses %s and lets every signed-in account in is refused", ways[w].sid);
    snprintf(list, sizeof list, "O:%sD:P(D;;FW;;;%s)(A;;FA;;;SY)(A;;FA;;;%s)(A;;0x1301bf;;;AU)", me, ways[w].sid, me);
    service_cell(copier, database, journal, a_user, list, what, 0);
    /* Users, which this account is in by what Authz finds. */
    if( users!=1 ) continue;
    snprintf(what, sizeof what, "a user's journal beside a database that refuses %s and lets Users in is refused", ways[w].sid);
    snprintf(list, sizeof list, "O:%sD:P(D;;FW;;;%s)(A;;FA;;;SY)(A;;FA;;;%s)(A;;0x1301bf;;;BU)", me, ways[w].sid, me);
    service_cell(copier, database, journal, a_user, list, what, 0);
  }
  if( users==1 ){
    snprintf(list, sizeof list, "O:%sD:P(A;;FA;;;SY)(A;;FA;;;%s)(A;;0x1301bf;;;BU)", me, me);
    service_cell(copier, database, journal, a_user, list, "a user's journal beside a database Users may change is used", 1);
  }else{
    printf("not run: the ways of signing in where Authz is asked about Users, which Authenticated Users is not in here\n");
  }
}

/*
** LOCAL SERVICE and NETWORK SERVICE (KIND_SERVICE in src/runtime/query-plan.c).
** A journal of each, beside a database whose list lets one SID change it, is
** used where every session of theirs carries that SID (service_carries) and
** refused for its owner otherwise. Users goes by Authz, which counts it only
** while Authenticated Users is in Users: read here, never changed (a harness
** takes it out and puts it back). A refusal in the database's list of a SID
** they do not carry answers no before Authz is asked. On a remote volume
** each is itself only (service_remote_checks).
*/
/* A journal of row beside the database whose list is list: used, or refused for its owner. */
static void service_cell(sqlite3 *copier, const char *database, const char *journal, const char *row,
                         const char *list, const char *what, int used){
  char sddl[640];
  int rc;
  set_security(database, list);
  if( used ) make_cleared(journal, 512); else make_file(journal, 512);
  snprintf(sddl, sizeof sddl, "O:%sD:P(A;;FA;;;%s)(A;;FA;;;%s)", row, row, me);
  set_security(journal, sddl);
  rc = run_on(database, "UPDATE t SET v = v + 1");
  if( used ){
    if( rc!=SQLITE_OK ) fail(what, sqlite3_errstr(rc));
    replaced_is(copier, 0, 0, what);
    refused_is(copier, 0, 0, what);
  }else{
    if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail(what, sqlite3_errstr(rc));
    refused_is(copier, '1', "\\s.db-journal", what);
  }
  remove_file(journal);
}

static void service_checks(sqlite3 *copier, const char *directory){
  static const char *const services[] = { "LS", "NS" };
  static const struct { const char *sid; int used; } columns[] = {
    { 0, 1 }, { "WD", 1 }, { "AU", 1 }, { "SU", 1 }, { "S-1-2-0", 1 }, { "S-1-2-1", 1 }, { "S-1-5-15", 1 },
    { "NU", 0 }, { "IU", 0 }, { "S-1-5-3", 0 }, { "S-1-5-14", 0 }, { "BG", 0 }, { "S-1-5-113", 0 }
  };
  /* Each before an entry that lets Authenticated Users write. */
  static const struct { const char *refused; const char *what; } refusals[] = {
    { "BG", "Guests, an alias they are not in" },
    { "IU", "INTERACTIVE, which their sessions do not carry" },
    { "BU", "Users, which their sessions carry" },
    { "S-1-5-15", "This Organization, which their sessions carry" }
  };
  char folder[1024], database[1024], journal[1100], list[640], what[400];
  int users = users_has_authenticated_users();
  snprintf(folder, sizeof folder, "%s\\services", directory);
  if( !CreateDirectoryA(folder, 0) ){ fail("make a folder", folder); return; }
  set_security(folder, "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)");
  snprintf(database, sizeof database, "%s\\s.db", folder);
  snprintf(journal, sizeof journal, "%s-journal", database);
  make_database(database, "PRAGMA journal_mode = DELETE; CREATE TABLE t (v); INSERT INTO t VALUES (1)");
  refused_is(copier, 0, 0, "no refusal before the checks of service accounts");
  for( int s=0; s<2; s++ ){
    for( int c=0; c<(int)(sizeof columns/sizeof columns[0]); c++ ){
      const char *column = columns[c].sid ? columns[c].sid : services[s];
      snprintf(list, sizeof list, "O:%sD:P(A;;FA;;;SY)(A;;FA;;;%s)(A;;0x1301bf;;;%s)", me, me, column);
      snprintf(what, sizeof what, "the journal of %s beside a database %s may change is %s", services[s], column, columns[c].used ? "used" : "refused for its owner");
      service_cell(copier, database, journal, services[s], list, what, columns[c].used);
    }
    /* The other service account. */
    snprintf(list, sizeof list, "O:%sD:P(A;;FA;;;SY)(A;;FA;;;%s)(A;;0x1301bf;;;%s)", me, me, services[1 - s]);
    snprintf(what, sizeof what, "the journal of %s beside a database only %s may change is refused for its owner", services[s], services[1 - s]);
    service_cell(copier, database, journal, services[s], list, what, 0);
    for( int r=0; r<(int)(sizeof refusals/sizeof refusals[0]); r++ ){
      snprintf(list, sizeof list, "O:%sD:P(D;;FW;;;%s)(A;;FA;;;SY)(A;;FA;;;%s)(A;;0x1301bf;;;AU)", me, refusals[r].refused, me);
      snprintf(what, sizeof what, "beside a database Authenticated Users may change but %s may not (%s), the journal of %s is refused for its owner", refusals[r].refused, refusals[r].what, services[s]);
      service_cell(copier, database, journal, services[s], list, what, 0);
    }
    /* Users: Authz's answer, which follows whether Authenticated Users is in Users. */
    if( users<0 ){
      printf("not run: the Users column of %s (who is in Users could not be read)\n", services[s]);
      continue;
    }
    snprintf(list, sizeof list, "O:%sD:P(A;;FA;;;SY)(A;;FA;;;%s)(A;;0x1301bf;;;BU)", me, me);
    snprintf(what, sizeof what, "the journal of %s beside a database Users may change, with Authenticated Users %s Users, is %s", services[s], users ? "in" : "out of", users ? "used" : "refused for its owner");
    service_cell(copier, database, journal, services[s], list, what, users);
  }
  if( users>=0 ) printf("the Users column of LOCAL SERVICE and NETWORK SERVICE ran with Authenticated Users %s Users\n", users ? "in" : "out of");
}

/* On a remote volume (remote: a folder of a share, by its UNC name) a service account is itself only. */
static void service_remote_checks(sqlite3 *copier, const char *remote){
  static const char *const services[] = { "LS", "NS" };
  static const char *const columns[] = { 0, "WD", "AU", "SU", "S-1-2-0", "S-1-2-1", "S-1-5-15", "BU", "NU" };
  char folder[1024], database[1100], journal[1200], list[640], what[400];
  PSECURITY_DESCRIPTOR descriptor = 0;
  int owned;
  snprintf(folder, sizeof folder, "%s\\services", remote);
  if( !CreateDirectoryA(folder, 0) ){ fail("make a folder", folder); return; }
  snprintf(database, sizeof database, "%s\\s.db", folder);
  snprintf(journal, sizeof journal, "%s-journal", database);
  make_database(database, "PRAGMA journal_mode = DELETE; CREATE TABLE t (v); INSERT INTO t VALUES (1)");
  /* Whether the share lets this account give a file another owner. */
  make_file(journal, 512);
  owned = ConvertStringSecurityDescriptorToSecurityDescriptorA("O:LS", SDDL_REVISION_1, &descriptor, 0)
       && SetFileSecurityA(journal, OWNER_SECURITY_INFORMATION, descriptor);
  if( descriptor ) LocalFree(descriptor);
  remove_file(journal);
  if( !owned ){
    printf("not run: the rows of service accounts on a remote volume (the share does not let this account give a file another owner, error %lu)\n", (unsigned long) GetLastError());
    return;
  }
  for( int s=0; s<2; s++ ){
    for( int c=0; c<(int)(sizeof columns/sizeof columns[0]); c++ ){
      const char *column = columns[c] ? columns[c] : services[s];
      snprintf(list, sizeof list, "O:%sD:P(A;;FA;;;SY)(A;;FA;;;%s)(A;;0x1301bf;;;%s)", me, me, column);
      snprintf(what, sizeof what, "on a remote volume, the journal of %s beside a database %s may change is %s", services[s], column, columns[c] ? "refused for its owner" : "used");
      service_cell(copier, database, journal, services[s], list, what, columns[c]==0);
    }
  }
}

/*
** A refusal in the database's list that an Authz context cannot apply as a
** session of the account would (a SID such a context does not hold, as Local
** account or This Organization) answers no before Authz is asked; a refusal
** of a group Windows finds accounts in is left to Authz.
*/
static void unmodelled_refusal_checks(sqlite3 *copier, const char *directory){
  static const struct { const char *refused; int used; } cases[] = {
    { "S-1-5-113", 0 },   /* Local account: every session of a local account holds it */
    { "S-1-5-15", 0 },    /* This Organization */
    { "S-1-5-64-10", 0 }, /* NTLM authentication */
    { "BG", 1 },          /* Guests, which this account is not in */
    { "S-1-5-21-1000-1000-1000-1002", 1 }, /* an account of a domain Windows does not know */
    { "BU", 0 }           /* Users, which every account that signs in is in through Authenticated Users */
  };
  char folder[1024], database[1024], journal[1100], sddl[640], what[300];
  int rc, users;
  snprintf(folder, sizeof folder, "%s\\unmodelled", directory);
  if( !CreateDirectoryA(folder, 0) ){ fail("make a folder", folder); return; }
  set_security(folder, "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)");
  snprintf(database, sizeof database, "%s\\u.db", folder);
  snprintf(journal, sizeof journal, "%s-journal", database);
  make_database(database, "PRAGMA journal_mode = DELETE; CREATE TABLE t (v); INSERT INTO t VALUES (1)");
  refused_is(copier, 0, 0, "no refusal before the checks of refusals Authz cannot apply");
  users = users_has_authenticated_users();
  for( int c=0; c<(int)(sizeof cases/sizeof cases[0]); c++ ){
    /* Users: the account is in it through Authenticated Users only while that is in Users (read here). */
    int used = cases[c].used || (strcmp(cases[c].refused, "BU")==0 && users==0);
    snprintf(what, sizeof what, "beside a database every signed-in account may write but %s, another account's journal is %s", cases[c].refused, used ? "used" : "refused");
    snprintf(sddl, sizeof sddl, "D:P(D;;FW;;;%s)(A;;FA;;;SY)(A;;FA;;;%s)(A;;FW;;;AU)", cases[c].refused, me);
    set_security(database, sddl);
    if( used ) make_cleared(journal, 512); else make_file(journal, 512);
    snprintf(sddl, sizeof sddl, "O:%sD:P(A;;FA;;;%s)(A;;FA;;;%s)", a_user, a_user, me);
    set_security(journal, sddl);
    rc = run_on(database, "UPDATE t SET v = v + 1");
    if( used ){
      if( rc!=SQLITE_OK ) fail(what, sqlite3_errstr(rc));
      replaced_is(copier, 0, 0, what);
      refused_is(copier, 0, 0, what);
    }else{
      if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail(what, sqlite3_errstr(rc));
      refused_is(copier, '1', "\\u.db-journal", what);
    }
    remove_file(journal);
  }
}

#if defined(COPY_DRIVER_TIMEOUTS)
/*
** Built with the first wait for an account's context at 0 and contexts kept
** for 0 ms (copy-driver-timeouts.exe): the first question about an account
** gets no answer in time and its journal is refused; a question after that
** asks Windows again and the journal is used.
*/
static void timeout_checks(sqlite3 *copier, const char *directory){
  char folder[1024], database[1024], journal[1100], sddl[640];
  int rc;
  snprintf(folder, sizeof folder, "%s\\timeouts", directory);
  if( !CreateDirectoryA(folder, 0) ){ fail("make a folder", folder); return; }
  set_security(folder, "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)");
  snprintf(database, sizeof database, "%s\\t.db", folder);
  snprintf(journal, sizeof journal, "%s-journal", database);
  make_database(database, "PRAGMA journal_mode = DELETE; CREATE TABLE t (v); INSERT INTO t VALUES (1)");
  snprintf(sddl, sizeof sddl, "D:P(A;;FA;;;SY)(A;;FA;;;%s)(A;;FW;;;AU)", me);
  set_security(database, sddl);
  snprintf(sddl, sizeof sddl, "O:%sD:P(A;;FA;;;%s)(A;;FA;;;%s)", a_user, a_user, me);
  make_file(journal, 512);
  set_security(journal, sddl);
  rc = run_on(database, "UPDATE t SET v = v + 1");
  if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("the journal of an account whose kind came too late is refused", sqlite3_errstr(rc));
  refused_is(copier, '1', "\\t.db-journal", "the journal of an account whose kind came too late is refused for its owner");
  remove_file(journal);
  /* Past the time a context, or its failure, is kept: asked again. */
  Sleep(100);
  make_cleared(journal, 512);
  set_security(journal, sddl);
  rc = run_on(database, "UPDATE t SET v = v + 1");
  /* Used, not replaced as a refused journal that holds nothing would be. */
  if( rc!=SQLITE_OK ) fail("the journal of an account whose kind came too late is used once Windows is asked again", sqlite3_errstr(rc));
  replaced_is(copier, 0, 0, "the journal of an account whose kind came too late is used once Windows is asked again");
  refused_is(copier, 0, 0, "the journal of an account whose kind came too late is used once Windows is asked again");
  remove_file(journal);
}
#endif

static void account_checks(sqlite3 *copier, const char *directory, const char *accounts){
  char folder[1024], database[1024], journal[1100], sddl[640], member[96], group[96], outsider[96];
  const char *first = strchr(accounts, ','), *second = first ? strchr(first + 1, ',') : 0;
  const char *writers[2];
  int rc;
  if( !first || !second || first - accounts >= (long) sizeof member || second - first - 1 >= (long) sizeof group
   || strlen(second + 1) >= sizeof outsider ){
    fail("accounts given as MEMBER,GROUP,OUTSIDER", accounts);
    return;
  }
  snprintf(member, sizeof member, "%.*s", (int) (first - accounts), accounts);
  snprintf(group, sizeof group, "%.*s", (int) (second - first - 1), first + 1);
  snprintf(outsider, sizeof outsider, "%s", second + 1);
  snprintf(folder, sizeof folder, "%s\\accounts", directory);
  if( !CreateDirectoryA(folder, 0) ){ fail("make a folder", folder); return; }
  snprintf(sddl, sizeof sddl, "O:%sD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;%s)", me, me);
  set_security(folder, sddl);
  snprintf(database, sizeof database, "%s\\g.db", folder);
  snprintf(journal, sizeof journal, "%s-journal", database);
  make_database(database, "PRAGMA journal_mode = DELETE; CREATE TABLE t (v); INSERT INTO t VALUES (1)");
  refused_is(copier, 0, 0, "no refusal before the account checks");

  /* A database the group may change. */
  snprintf(sddl, sizeof sddl, "O:%sD:P(A;;FA;;;SY)(A;;FA;;;%s)(A;;0x1301bf;;;%s)", me, me, group);
  set_security(database, sddl);
  /* The journal of an account not in the group: not used. */
  make_file(journal, 512);
  snprintf(sddl, sizeof sddl, "O:%sD:P(A;;FA;;;%s)(A;;FA;;;%s)", outsider, outsider, me);
  set_security(journal, sddl);
  rc = run_on(database, "UPDATE t SET v = 2");
  if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("beside a database a group may change, the journal of an account not in it is not used", sqlite3_errstr(rc));
  refused_is(copier, '1', "\\g.db-journal", "the refusal says the journal is another account's");
  remove_file(journal);
  /* A member's: used as it is. */
  make_cleared(journal, 512);
  snprintf(sddl, sizeof sddl, "O:%sD:P(A;;FA;;;%s)(A;;FA;;;%s)", member, member, me);
  set_security(journal, sddl);
  rc = run_on(database, "UPDATE t SET v = 3");
  if( rc!=SQLITE_OK ) fail("beside a database a group may change, a member's journal", sqlite3_errstr(rc));
  replaced_is(copier, 0, 0, "a member's journal is not replaced");
  refused_is(copier, 0, 0, "nor refused");
  if( value_of(database)!=3 ) fail("the edit beside a member's journal", database);
  remove_file(journal);
  /* A journal of this account's whose list lets an account not in the group change it: not used. */
  make_file(journal, 512);
  snprintf(sddl, sizeof sddl, "O:%sD:P(A;;FA;;;%s)(A;;0x1301bf;;;%s)", me, me, outsider);
  set_security(journal, sddl);
  rc = run_on(database, "UPDATE t SET v = 4");
  if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("a journal an account not in the group may change is not used", sqlite3_errstr(rc));
  refused_is(copier, '8', "\\g.db-journal", "the refusal says who may change the journal");
  remove_file(journal);
  /* One whose list lets the member, or the group, change it: used. */
  writers[0] = member;
  writers[1] = group;
  for( int at=0; at<2; at++ ){
    make_cleared(journal, 512);
    snprintf(sddl, sizeof sddl, "O:%sD:P(A;;FA;;;%s)(A;;0x1301bf;;;%s)", me, me, writers[at]);
    set_security(journal, sddl);
    rc = run_on(database, "UPDATE t SET v = 5");
    if( rc!=SQLITE_OK ) fail(at ? "a journal the group may change" : "a journal a member may change", sqlite3_errstr(rc));
    replaced_is(copier, 0, 0, "a journal the group or a member may change is not replaced");
    refused_is(copier, 0, 0, "nor refused");
    remove_file(journal);
  }

  /* A refusal of the group before an entry for every signed-in account: a member's journal is not used. */
  snprintf(sddl, sizeof sddl, "O:%sD:P(D;;FW;;;%s)(A;;FA;;;SY)(A;;FA;;;%s)(A;;FW;;;AU)", me, group, me);
  set_security(database, sddl);
  make_file(journal, 512);
  snprintf(sddl, sizeof sddl, "O:%sD:P(A;;FA;;;%s)(A;;FA;;;%s)", member, member, me);
  set_security(journal, sddl);
  rc = run_on(database, "UPDATE t SET v = 6");
  if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("beside a database that refuses a group, a member's journal is not used", sqlite3_errstr(rc));
  refused_is(copier, '1', "\\g.db-journal", "the refusal names the journal");
  remove_file(journal);
  /* That of an account not in the group is. */
  make_cleared(journal, 512);
  snprintf(sddl, sizeof sddl, "O:%sD:P(A;;FA;;;%s)(A;;FA;;;%s)", outsider, outsider, me);
  set_security(journal, sddl);
  rc = run_on(database, "UPDATE t SET v = 7");
  if( rc!=SQLITE_OK ) fail("beside a database that refuses a group, the journal of an account not in it", sqlite3_errstr(rc));
  replaced_is(copier, 0, 0, "the journal of an account not in a group refused is not replaced");
  remove_file(journal);
  /* As with an entry for INTERACTIVE: an account is taken as one that may sign in that way. */
  snprintf(sddl, sizeof sddl, "O:%sD:P(D;;FW;;;%s)(A;;FA;;;SY)(A;;FA;;;%s)(A;;FW;;;IU)", me, group, me);
  set_security(database, sddl);
  make_cleared(journal, 512);
  snprintf(sddl, sizeof sddl, "O:%sD:P(A;;FA;;;%s)(A;;FA;;;%s)", outsider, outsider, me);
  set_security(journal, sddl);
  rc = run_on(database, "UPDATE t SET v = 8");
  if( rc!=SQLITE_OK ) fail("beside a database that refuses a group and lets INTERACTIVE write it, the journal of an account not in the group", sqlite3_errstr(rc));
  replaced_is(copier, 0, 0, "that journal is not replaced");
  remove_file(journal);
  /* Nor where the group's entry follows a refusal of the member: a journal the group may change is
  ** one the member may change, and the group is not asked about as one account. */
  snprintf(sddl, sizeof sddl, "O:%sD:P(D;;FW;;;%s)(A;;FA;;;SY)(A;;FA;;;%s)(A;;0x1301bf;;;%s)", me, member, me, group);
  set_security(database, sddl);
  make_file(journal, 512);
  snprintf(sddl, sizeof sddl, "O:%sD:P(A;;FA;;;%s)(A;;0x1301bf;;;%s)", me, me, group);
  set_security(journal, sddl);
  rc = run_on(database, "UPDATE t SET v = 9");
  if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("beside a database that refuses a member, a journal its group may change is not used", sqlite3_errstr(rc));
  refused_is(copier, '8', "\\g.db-journal", "the refusal says who may change the journal");
  remove_file(journal);
  /* This machine's Guest account, beside a database every signed-in account may change: not one of them. */
  {
    char guest[96];
    const char *last = strrchr(member, '-');
    snprintf(guest, sizeof guest, "%.*s-501", last ? (int) (last - member) : 0, member);
    snprintf(sddl, sizeof sddl, "O:%sD:P(A;;FA;;;SY)(A;;FA;;;%s)(A;;FW;;;AU)", me, me);
    set_security(database, sddl);
    make_file(journal, 512);
    snprintf(sddl, sizeof sddl, "O:%sD:P(A;;FA;;;%s)(A;;FA;;;%s)", guest, guest, me);
    set_security(journal, sddl);
    rc = run_on(database, "UPDATE t SET v = 9");
    if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("beside a database every signed-in account may change, the Guest account's journal is not used", sqlite3_errstr(rc));
    refused_is(copier, '1', "\\g.db-journal", "the refusal names the journal");
    remove_file(journal);
  }
  /* A refusal of the member before the group's entry: its journal is not used. */
  snprintf(sddl, sizeof sddl, "O:%sD:P(D;;FW;;;%s)(A;;FA;;;SY)(A;;FA;;;%s)(A;;0x1301bf;;;%s)", me, member, me, group);
  set_security(database, sddl);
  make_file(journal, 512);
  snprintf(sddl, sizeof sddl, "O:%sD:P(A;;FA;;;%s)(A;;FA;;;%s)", member, member, me);
  set_security(journal, sddl);
  rc = run_on(database, "UPDATE t SET v = 9");
  if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("beside a database that refuses a member, its journal is not used", sqlite3_errstr(rc));
  refused_is(copier, '1', "\\g.db-journal", "the refusal names the journal");
  remove_file(journal);
  snprintf(sddl, sizeof sddl, "O:%sD:P(A;;FA;;;SY)(A;;FA;;;%s)", me, me);
  set_security(database, sddl);
}

static void windows_beside_checks(sqlite3 *copier, const char *directory){
  char folder[1024], database[1024], journal[1024], other[1024], log[1024], index[1024], sddl[512];
  int rc;
  snprintf(folder, sizeof folder, "%s\\beside", directory);
  snprintf(database, sizeof database, "%s\\b.db", folder);
  snprintf(journal, sizeof journal, "%s-journal", database);
  snprintf(other, sizeof other, "%s\\other.bin", folder);
  if( !CreateDirectoryA(folder, 0) ){ fail("make a folder", folder); return; }
  snprintf(sddl, sizeof sddl, "O:%sD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;%s)", me, me);
  set_security(folder, sddl);
  make_database(database, "CREATE TABLE t (v); INSERT INTO t VALUES (1)");
  snprintf(sddl, sizeof sddl, "O:%sD:P(A;;FA;;;SY)(A;;FA;;;%s)", me, me);
  set_security(database, sddl);
  refused_is(copier, 0, 0, "no refusal before one");

  /* Another account's journal beside a database only trusted accounts may write,
  ** one that holds what SQLite would recover: a journal holding nothing is
  ** replaced instead (replace_checks). */
  make_file(journal, 512);
  set_security(journal, "O:" OTHER "D:P(A;;FA;;;WD)");
  rc = run_on(database, "UPDATE t SET v = 2");
  if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("another account's journal is not used", sqlite3_errstr(rc));
  refused_is(copier, '1', "\\b.db-journal", "the refusal says the journal is another account's");
  refused_is(copier, 0, 0, "a refusal is said once");
  replaced_is(copier, 0, 0, "a journal SQLite would recover from is not replaced");
  {
    /* The database as it was, read with that journal set aside (SQLite would recover from it). */
    char aside_name[1100];
    snprintf(aside_name, sizeof aside_name, "%s.kept", journal);
    if( !MoveFileExA(journal, aside_name, 0) ) fail("set a journal aside", journal);
    tables_are(database, "t");
    if( !MoveFileExA(aside_name, journal, 0) ) fail("put a journal back", journal);
  }
  /* The same beside a database whose list lets every signed-in account write it: used, another account's. */
  snprintf(sddl, sizeof sddl, "O:%sD:P(A;;FA;;;%s)(A;;FA;;;%s)", a_user, a_user, me);
  set_security(journal, sddl);
  snprintf(sddl, sizeof sddl, "D:P(A;;FA;;;SY)(A;;FA;;;%s)(A;;FW;;;AU)", me);
  set_security(database, sddl);
  rc = run_on(database, "UPDATE t SET v = 2");
  if( rc!=SQLITE_OK ) fail("another account's journal beside a database every signed-in account may write", sqlite3_errstr(rc));
  /* Not beside a database whose list lets in one other account: the journal's owner is not it. */
  remove_file(journal);
  make_file(journal, 512);
  snprintf(sddl, sizeof sddl, "O:%sD:P(A;;FA;;;%s)(A;;FA;;;%s)", a_user, a_user, me);
  set_security(journal, sddl);
  snprintf(sddl, sizeof sddl, "D:P(A;;FA;;;SY)(A;;FA;;;%s)(A;;FW;;;S-1-5-21-1000-1000-1000-1002)", me);
  set_security(database, sddl);
  rc = run_on(database, "UPDATE t SET v = 3");
  if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("beside a database one other account may write, a second account's journal is not used", sqlite3_errstr(rc));
  refused_is(copier, '1', "\\b.db-journal", "the refusal names the journal");
  /* Nor where that list refuses the journal's owner. */
  snprintf(sddl, sizeof sddl, "D:P(D;;FW;;;%s)(A;;FA;;;SY)(A;;FA;;;%s)(A;;FW;;;AU)", a_user, me);
  set_security(database, sddl);
  rc = run_on(database, "UPDATE t SET v = 3");
  if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("a journal whose owner the database's list refuses is not used", sqlite3_errstr(rc));
  refused_is(copier, '1', "\\b.db-journal", "the refusal names the journal");
  /* Nor where it refuses a group the journal's owner may be in, for an account Windows does not know (a
  ** user Windows knows is asked of Authz, which knows its groups). */
  snprintf(sddl, sizeof sddl, "O:" OTHER "D:P(A;;FA;;;" OTHER ")(A;;FA;;;%s)", me);
  set_security(journal, sddl);
  snprintf(sddl, sizeof sddl, "D:P(D;;FW;;;S-1-5-21-1000-1000-1000-1002)(A;;FA;;;SY)(A;;FA;;;%s)(A;;FW;;;AU)", me);
  set_security(database, sddl);
  rc = run_on(database, "UPDATE t SET v = 3");
  if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("a journal whose owner the database's list may refuse through a group is not used", sqlite3_errstr(rc));
  refused_is(copier, '1', "\\b.db-journal", "the refusal names the journal");
  /* Nor beside one every signed-in account may write, a guest's: a guest is not one. */
  snprintf(sddl, sizeof sddl, "O:S-1-5-21-1000-1000-1000-501D:P(A;;FA;;;S-1-5-21-1000-1000-1000-501)(A;;FA;;;%s)", me);
  set_security(journal, sddl);
  snprintf(sddl, sizeof sddl, "D:P(A;;FA;;;SY)(A;;FA;;;%s)(A;;FW;;;AU)", me);
  set_security(database, sddl);
  rc = run_on(database, "UPDATE t SET v = 3");
  if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("beside a database every signed-in account may write, a guest's journal is not used", sqlite3_errstr(rc));
  refused_is(copier, '1', "\\b.db-journal", "the refusal names the journal");
  snprintf(sddl, sizeof sddl, "O:" OTHER "D:P(A;;FA;;;" OTHER ")(A;;FA;;;%s)", me);
  set_security(journal, sddl);
  /* An entry that only passes on to what is made inside lets nobody write the database: not the
  ** journal of an account that has signed in, which Windows knows. */
  snprintf(sddl, sizeof sddl, "O:%sD:P(A;;FA;;;%s)(A;;FA;;;%s)", a_user, a_user, me);
  set_security(journal, sddl);
  snprintf(sddl, sizeof sddl, "D:P(A;;FA;;;SY)(A;;FA;;;%s)(A;OICIIO;FA;;;AU)", me);
  set_security(database, sddl);
  rc = run_on(database, "UPDATE t SET v = 3");
  if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("an entry for what is made inside does not let another account's journal in", sqlite3_errstr(rc));
  refused_is(copier, '1', "\\b.db-journal", "the refusal names the journal");
  /* The database's own owner, with a list that lets in only that owner and
  ** this account: a journal whose list lets in others is judged by who may
  ** change the database (writers_checks). */
  snprintf(sddl, sizeof sddl, "O:" OTHER "D:P(A;;FA;;;SY)(A;;FA;;;%s)", me);
  set_security(database, sddl);
  snprintf(sddl, sizeof sddl, "O:" OTHER "D:P(A;;FA;;;" OTHER ")(A;;FA;;;%s)", me);
  set_security(journal, sddl);
  rc = run_on(database, "UPDATE t SET v = 3");
  if( rc!=SQLITE_OK ) fail("a journal of the database's owner", sqlite3_errstr(rc));
  snprintf(sddl, sizeof sddl, "O:%sD:P(A;;FA;;;SY)(A;;FA;;;%s)", me, me);
  set_security(database, sddl);
  remove_file(journal);

  /* A journal that is another name of a file: used where only this account
  ** and trusted ones can add files to the folder, not where others can,
  ** where it holds what SQLite would recover. */
  make_file(other, 512);
  if( !CreateHardLinkA(journal, other, 0) ) fail("make a second name", journal);
  rc = run_on(database, "UPDATE t SET v = 4");
  if( rc!=SQLITE_OK ) fail("a second name in a folder only this account changes", sqlite3_errstr(rc));
  if( !exists(journal) && !CreateHardLinkA(journal, other, 0) ) fail("make a second name", journal);
  /* An entry that only passes on to what is made inside lets no other account add a file. */
  snprintf(sddl, sizeof sddl, "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;%s)(A;OICIIO;0x2;;;S-1-5-21-1000-1000-1000-1002)", me);
  set_security(folder, sddl);
  rc = run_on(database, "UPDATE t SET v = 4");
  if( rc!=SQLITE_OK ) fail("a second name where others may add files only to what is made inside", sqlite3_errstr(rc));
  if( !exists(journal) && !CreateHardLinkA(journal, other, 0) ) fail("make a second name", journal);
  snprintf(sddl, sizeof sddl, "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;%s)(A;;0x2;;;S-1-5-21-1000-1000-1000-1002)", me);
  set_security(folder, sddl);
  rc = run_on(database, "UPDATE t SET v = 5");
  if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("a second name where others can add files", sqlite3_errstr(rc));
  refused_is(copier, '2', "\\b.db-journal", "the refusal says the journal has another name");
  replaced_is(copier, 0, 0, "a second name that holds what SQLite would recover is not replaced");
  /* Where it holds nothing SQLite would recover, the name is replaced and the file keeps its other name. */
  remove_file(journal);
  make_file(other, 0);
  if( !CreateHardLinkA(journal, other, 0) ) fail("make a second name", journal);
  rc = run_on(database, "UPDATE t SET v = 5");
  if( rc!=SQLITE_OK ) fail("a second name holding nothing is replaced where others can add files", sqlite3_errstr(rc));
  if( !exists(other) ) fail("the file of a second name replaced keeps its other name", other);
  replaced_is(copier, "\\b.db-journal", me, "the second name replaced is said, with its owner");
  snprintf(sddl, sizeof sddl, "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;%s)", me);
  set_security(folder, sddl);
  remove_file(journal);

  /* A journal that is a symbolic link (needs the privilege or developer mode):
  ** the link is replaced, and the file it leads to is left as it is. */
  make_file(other, 64);
  if( CreateSymbolicLinkA(journal, other, 0x2 /* SYMBOLIC_LINK_FLAG_ALLOW_UNPRIVILEGED_CREATE */) ){
    rc = run_on(database, "UPDATE t SET v = 6");
    if( rc!=SQLITE_OK ) fail("a journal that is a link is replaced", sqlite3_errstr(rc));
    if( !unchanged(other, 64) ) fail("the file a replaced link led to is left as it is", other);
    replaced_is(copier, "\\b.db-journal", "", "the link replaced is said");
    refused_is(copier, 0, 0, "a link replaced is not refused");
    DeleteFileA(journal);
  }else{
    fail("make a symbolic link", journal);
  }
  remove_file(other);

  /* Another account's log index beside a WAL database. */
  snprintf(database, sizeof database, "%s\\w.db", folder);
  snprintf(log, sizeof log, "%s-wal", database);
  snprintf(index, sizeof index, "%s-shm", database);
  make_database(database, "PRAGMA journal_mode = WAL; CREATE TABLE w (v); INSERT INTO w VALUES (1)");
  snprintf(sddl, sizeof sddl, "D:P(A;;FA;;;SY)(A;;FA;;;%s)", me);
  set_security(database, sddl);
  make_file(index, 0);
  set_security(index, "O:" OTHER "D:P(A;;FA;;;WD)");
  {
    /* While another handle that shares no removal has it open, it stays and is refused. */
    HANDLE kept = CreateFileA(index, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, 0, OPEN_EXISTING, 0, 0);
    rc = run_on(database, "SELECT count(*) FROM w");
    if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("another account's log index open elsewhere is not used", sqlite3_errstr(rc));
    refused_is(copier, '1', "\\w.db-shm", "the refusal names the log index");
    replaced_is(copier, 0, 0, "a log index open elsewhere is not replaced");
    if( !exists(index) ) fail("a log index open elsewhere is left as it is", index);
    if( kept!=INVALID_HANDLE_VALUE ) CloseHandle(kept);
  }
  rc = run_on(database, "SELECT count(*) FROM w");
  if( rc!=SQLITE_OK ) fail("another account's log index nobody has open is replaced", sqlite3_errstr(rc));
  replaced_is(copier, "\\w.db-shm", OTHER, "the log index replaced is said, with its owner");
  remove_file(index);
  rc = run_on(database, "SELECT count(*) FROM w");
  if( rc!=SQLITE_OK ) fail("a WAL database read with its own log index", sqlite3_errstr(rc));
  remove_file(log);
  remove_file(database);
  snprintf(database, sizeof database, "%s\\b.db", folder);
  remove_file(database);
  RemoveDirectoryA(folder);
}

/* On a volume that keeps no lists (a FAT folder given as a second argument), owners are not compared. */
static void unlisted_checks(const char *directory){
  char database[1024], journal[1024];
  int rc;
  snprintf(database, sizeof database, "%s\\f.db", directory);
  snprintf(journal, sizeof journal, "%s-journal", database);
  DeleteFileA(journal);
  make_database(database, "CREATE TABLE t (v); INSERT INTO t VALUES (1)");
  make_file(journal, 0);
  rc = run_on(database, "UPDATE t SET v = 2");
  if( rc!=SQLITE_OK ) fail("a journal on a volume without lists", sqlite3_errstr(rc));
  if( run_on(database, "PRAGMA journal_mode = WAL; UPDATE t SET v = 3")!=SQLITE_OK ) fail("a log on a volume without lists", database);
  DeleteFileA(journal);
  DeleteFileA(database);
}

/* The folder whose identity is serial:index, from where it was, or "(null)" or the message. */
static int where_is(sqlite3 *finder, const char *was_at, unsigned serial, unsigned long long index, char *out, size_t room){
  sqlite3_stmt *statement = 0;
  int rc;
  out[0] = 0;
  if( sqlite3_prepare_v2(finder, "SELECT sqlite_explorer_folder_where(?, ?, ?)", -1, &statement, 0)!=SQLITE_OK ){
    fail("prepare", sqlite3_errmsg(finder));
    return SQLITE_ERROR;
  }
  sqlite3_bind_text(statement, 1, was_at, -1, SQLITE_TRANSIENT);
  sqlite3_bind_int64(statement, 2, (sqlite3_int64) serial);
  sqlite3_bind_int64(statement, 3, (sqlite3_int64) index);
  rc = sqlite3_step(statement);
  if( rc==SQLITE_ROW ){
    const unsigned char *value = sqlite3_column_text(statement, 0);
    snprintf(out, room, "%s", value ? (const char *) value : "(null)");
    rc = SQLITE_OK;
  }else{
    snprintf(out, room, "%s", sqlite3_errmsg(finder));
  }
  sqlite3_finalize(statement);
  return rc;
}

/* The path Windows gives the folder or file at path, without "\\?\". */
static void final_path(const char *path, char *out, size_t room){
  HANDLE handle = CreateFileA(path, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, 0,
    OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, 0);
  char whole[1024];
  DWORD length;
  out[0] = 0;
  if( handle==INVALID_HANDLE_VALUE ) return;
  length = GetFinalPathNameByHandleA(handle, whole, sizeof whole, 0);
  CloseHandle(handle);
  if( length==0 || length>=sizeof whole ) return;
  snprintf(out, room, "%s", strncmp(whole, "\\\\?\\", 4)==0 ? whole + 4 : whole);
}

/* What GetFinalPathNameByHandle gives for the folder at path, without its
** "\\?\" (and "\\?\UNC\" as "\\"), as the extension host spells the paths it
** opens; path itself where it cannot be read. */
static void own_spelling(const char *path, char *out, size_t room){
  HANDLE handle = CreateFileA(path, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, 0,
    OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, 0);
  char found[1024];
  DWORD length = handle==INVALID_HANDLE_VALUE ? 0 : GetFinalPathNameByHandleA(handle, found, sizeof found, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
  if( handle!=INVALID_HANDLE_VALUE ) CloseHandle(handle);
  if( !length || length>=sizeof found ){ snprintf(out, room, "%s", path); return; }
  if( strncmp(found, "\\\\?\\UNC\\", 8)==0 ) snprintf(out, room, "\\\\%s", found + 8);
  else if( strncmp(found, "\\\\?\\", 4)==0 ) snprintf(out, room, "%s", found + 4);
  else snprintf(out, room, "%s", found);
}

/* Points the junction at link, an empty folder made where there is none, to
** target (a whole path, or an object folder such as "\RPC Control" when raw). */
static int point_junction(const char *link, const char *target, int raw){
  union {
    struct { DWORD tag; WORD length, reserved, substituteOffset, substituteLength, printOffset, printLength; WCHAR path[2100]; } data;
    unsigned char bytes[4400];
  } buffer;
  WCHAR wide[1024];
  int count = MultiByteToWideChar(CP_UTF8, 0, target, -1, wide, 1024) - 1, prefix = raw ? 0 : 4;
  DWORD returned = 0;
  HANDLE handle;
  int ok;
  if( count<=0 ) return 0;
  CreateDirectoryA(link, 0);
  handle = CreateFileA(link, GENERIC_WRITE, 0, 0, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, 0);
  if( handle==INVALID_HANDLE_VALUE ) return 0;
  memset(&buffer, 0, sizeof buffer);
  buffer.data.tag = IO_REPARSE_TAG_MOUNT_POINT;
  if( prefix ) memcpy(buffer.data.path, L"\\??\\", 4 * sizeof(WCHAR));
  memcpy(buffer.data.path + prefix, wide, (size_t) count * sizeof(WCHAR));
  buffer.data.substituteLength = (WORD) ((count + prefix) * sizeof(WCHAR));
  /* A NUL after the name to use, then the name to show and its NUL. */
  buffer.data.printOffset = (WORD) (buffer.data.substituteLength + sizeof(WCHAR));
  memcpy(buffer.data.path + count + prefix + 1, wide, (size_t) count * sizeof(WCHAR));
  buffer.data.printLength = (WORD) (count * sizeof(WCHAR));
  buffer.data.length = (WORD) (8 + buffer.data.printOffset + buffer.data.printLength + sizeof(WCHAR));
  ok = DeviceIoControl(handle, FSCTL_SET_REPARSE_POINT, &buffer, 8u + buffer.data.length, 0, 0, &returned, 0);
  CloseHandle(handle);
  return ok;
}

/*
** The path a database is opened by (path_refusal in beside_open): SQLite
** finds its journal, log and log index by that name while it is open, so it
** must be the file's own path, one that passes through no link.
** And a link at the name of a journal or log index is
** opened as itself: it is refused, and nothing is made where it leads.
*/
static void path_checks(sqlite3 *copier, const char *directory){
  char real[1024], through[1024], elsewhere[1024], database[1024], by_link[1024], journal[1024], moved[1024];
  char spelled[1024], target[1024], log_db[1024], index[1024], source[1024], text[512];
  sqlite3 *db = 0;
  int rc;
  snprintf(real, sizeof real, "%s\\real", directory);
  snprintf(through, sizeof through, "%s\\through", directory);
  snprintf(elsewhere, sizeof elsewhere, "%s\\elsewhere", directory);
  if( !CreateDirectoryA(real, 0) || !CreateDirectoryA(elsewhere, 0) ){ fail("make a folder", real); return; }
  snprintf(database, sizeof database, "%s\\p.db", real);
  snprintf(journal, sizeof journal, "%s-journal", database);
  make_database(database, "PRAGMA journal_mode = DELETE; CREATE TABLE t (v); INSERT INTO t VALUES (1)");

  /* By its own path: the journal beside it, gone at the end. */
  if( sqlite3_open_v2(database, &db, SQLITE_OPEN_READWRITE, 0)!=SQLITE_OK ) fail("open a database by its own path", sqlite3_errmsg(db));
  exec_or_fail(db, "BEGIN; UPDATE t SET v = 2");
  if( !exists(journal) ) fail("a journal is made beside its database", journal);
  exec_or_fail(db, "COMMIT");
  if( exists(journal) ) fail("a journal is removed at the end of its transaction", journal);
  sqlite3_close(db);
  db = 0;
  /* The same path in another case names the same file, but not as the host spells it. */
  snprintf(spelled, sizeof spelled, "%s", database);
  for( char *at = spelled + strlen(spelled) - 4; *at; at++ ) if( *at>='a' && *at<='z' ) *at = (char) (*at - 'a' + 'A');
  rc = sqlite3_open_v2(spelled, &db, SQLITE_OPEN_READWRITE, 0);
  if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("a database by a spelling of its path that is not its own", sqlite3_errstr(rc));
  sqlite3_close(db);
  db = 0;

  /* Through a junction: not opened, as it is not the
  ** database's own path. */
  if( !point_junction(through, real, 0) ){ fail("make a junction", through); return; }
  snprintf(by_link, sizeof by_link, "%s\\p.db", through);
  snprintf(moved, sizeof moved, "%s\\p.db-journal", elsewhere);
  rc = sqlite3_open_v2(by_link, &db, SQLITE_OPEN_READWRITE, 0);
  if( rc==SQLITE_OK ){
    fail("a database opened by a path through a junction", by_link);
    if( !point_junction(through, elsewhere, 0) ) fail("point a junction elsewhere", through);
    sqlite3_exec(db, "BEGIN; UPDATE t SET v = 3", 0, 0, 0);
    if( exists(moved) ) fail("a journal made where a junction on its database's path now leads", moved);
    sqlite3_exec(db, "ROLLBACK", 0, 0, 0);
  }else if( (rc & 0xff)!=SQLITE_CANTOPEN ){
    fail("a database by a path through a junction fails as one not opened", sqlite3_errstr(rc));
  }
  sqlite3_close(db);
  db = 0;
  RemoveDirectoryA(through);
  if( exists(moved) ) fail("nothing is left where a junction led", moved);

  /* A link at a journal's name that leads to no file: replaced, and the file it names is not made. */
  snprintf(target, sizeof target, "%s\\made-by-a-link.txt", elsewhere);
  if( !CreateSymbolicLinkA(journal, target, 0x2) ){
    fail("make a symbolic link (needs the right to make one)", journal);
  }else{
    LARGE_INTEGER wrote, changed, wrote_after, changed_after;
    if( !folder_times(elsewhere, &wrote, &changed) ) fail("read a folder's times", elsewhere);
    rc = run_on(database, "UPDATE t SET v = 4");
    if( rc!=SQLITE_OK ) fail("a journal's name that is a link to no file is replaced", sqlite3_errstr(rc));
    replaced_is(copier, "\\p.db-journal", "", "the link to no file replaced is said");
    if( exists(target) ) fail("a link at a journal's name makes no file where it leads", target);
    if( !folder_times(elsewhere, &wrote_after, &changed_after)
     || wrote.QuadPart!=wrote_after.QuadPart || changed.QuadPart!=changed_after.QuadPart ){
      fail("a link at a journal's name makes nothing where it leads, even for a moment", elsewhere);
    }
    /* A copy into that database: the link replaced as well, and nothing made where it leads. */
    if( !CreateSymbolicLinkA(journal, target, 0x2) ) fail("make a symbolic link again", journal);
    snprintf(source, sizeof source, "%s\\s.db", real);
    make_database(source, "CREATE TABLE s (v); INSERT INTO s VALUES (1)");
    if( !folder_times(elsewhere, &wrote, &changed) ) fail("read a folder's times", elsewhere);
    call(copier, "sqlite_explorer_copy_open", database, text, sizeof text);
    if( call(copier, "sqlite_explorer_copy_from", source, text, sizeof text)!=SQLITE_OK ) fail("a copy beside a journal's name that is a link to no file", text);
    replaced_is(copier, "\\p.db-journal", "", "the copy's link replaced is said");
    if( exists(target) ) fail("a copy makes no file where a link at its journal's name leads", target);
    if( !folder_times(elsewhere, &wrote_after, &changed_after)
     || wrote.QuadPart!=wrote_after.QuadPart || changed.QuadPart!=changed_after.QuadPart ){
      fail("a copy makes nothing where a link at its journal's name leads, even for a moment", elsewhere);
    }
    tables_are(database, "s");
    DeleteFileA(source);
    DeleteFileA(journal);
  }
  /* The same at a log index's name, which SQLite opens itself. */
  snprintf(log_db, sizeof log_db, "%s\\l.db", real);
  snprintf(index, sizeof index, "%s-shm", log_db);
  make_database(log_db, "PRAGMA journal_mode = WAL; CREATE TABLE t (v); INSERT INTO t VALUES (1)");
  snprintf(target, sizeof target, "%s\\index-by-a-link.txt", elsewhere);
  if( !CreateSymbolicLinkA(index, target, 0x2) ){
    fail("make a symbolic link (needs the right to make one)", index);
  }else{
    rc = run_on(log_db, "UPDATE t SET v = 2");
    if( rc!=SQLITE_OK ) fail("a log index's name that is a link to no file is replaced", sqlite3_errstr(rc));
    replaced_is(copier, "\\l.db-shm", "", "the log index's link replaced is said");
    if( exists(target) ) fail("a link at a log index's name makes no file where it leads", target);
    DeleteFileA(index);
  }
  DeleteFileA(log_db);
  snprintf(index, sizeof index, "%s-wal", log_db);
  DeleteFileA(index);
  DeleteFileA(database);
  RemoveDirectoryA(real);
  RemoveDirectoryA(elsewhere);
}

/*
** sqlite_explorer_folder_where: a folder moved with the folder above it is
** found where it is now; nothing is found for another volume's serial, for a
** file's identity or for a folder that is gone; the answer has no "\\?\"; and
** the folder is let go before the answer, so the folders above it can be
** renamed again.
*/
static void where_checks(const char *directory){
  char top[1024], inner[1024], moved[1024], again[1024], file_path[1024], text[1024], expected[1024], id[64];
  unsigned serial = 0, file_serial = 0;
  unsigned long long index = 0, file_index = 0;
  int directory_flag = 0, rc;
  sqlite3 *finder = 0;
  char *error = 0;
  if( sqlite3_open(":memory:", &finder)!=SQLITE_OK ) fail("open the finder", 0);
  rc = sqlite3_sqliteexplorerfile_init(finder, &error, &sqlite3Apis);
  if( rc!=SQLITE_OK && rc!=SQLITE_OK_LOAD_PERMANENTLY ) fail("register the file functions", error);
  sqlite3_free(error);
  snprintf(top, sizeof top, "%s\\where", directory);
  snprintf(inner, sizeof inner, "%s\\where\\inner", directory);
  snprintf(moved, sizeof moved, "%s\\where-moved", directory);
  snprintf(again, sizeof again, "%s\\where-again", directory);
  snprintf(file_path, sizeof file_path, "%s\\where-moved\\f.bin", directory);
  if( !CreateDirectoryA(top, 0) || !CreateDirectoryA(inner, 0) ){ fail("make a folder", inner); return; }
  identity_of(inner, id, sizeof id, &serial, &index, &directory_flag);
  if( !id[0] || !directory_flag ) fail("read a folder's identity", inner);
  if( !MoveFileA(top, moved) ) fail("move a folder", top);
  snprintf(text, sizeof text, "%s\\inner", moved);
  final_path(text, expected, sizeof expected);
  if( where_is(finder, inner, serial, index, text, sizeof text)!=SQLITE_OK || strcmp(text, expected)!=0 ){
    fail("a moved folder is found where it is", text);
  }
  if( strncmp(text, "\\\\?\\", 4)==0 ) fail("the answer has no prefix", text);
  if( !MoveFileA(moved, again) ) fail("the folder found is let go", moved);
  else MoveFileA(again, moved);
  if( where_is(finder, inner, serial + 1, index, text, sizeof text)!=SQLITE_OK || strcmp(text, "(null)")!=0 ){
    fail("another serial finds nothing", text);
  }
  make_file(file_path, 1);
  identity_of(file_path, id, sizeof id, &file_serial, &file_index, &directory_flag);
  if( where_is(finder, inner, file_serial, file_index, text, sizeof text)!=SQLITE_OK || strcmp(text, "(null)")!=0 ){
    fail("a file's identity finds nothing", text);
  }
  DeleteFileA(file_path);
  snprintf(text, sizeof text, "%s\\inner", moved);
  RemoveDirectoryA(text);
  if( where_is(finder, inner, serial, index, text, sizeof text)!=SQLITE_OK || strcmp(text, "(null)")!=0 ){
    fail("a folder that is gone is not found", text);
  }
  RemoveDirectoryA(moved);
  sqlite3_close(finder);
}

/* What an open for removal (DELETE) of folder gets, as a rename by another
** client asks for one: 0 where it is opened, else the error. */
static DWORD open_for_removal(const char *folder){
  HANDLE handle = CreateFileA(folder, DELETE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, 0, OPEN_EXISTING,
    FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, 0);
  DWORD error = handle==INVALID_HANDLE_VALUE ? GetLastError() : 0;
  if( handle!=INVALID_HANDLE_VALUE ) CloseHandle(handle);
  return error;
}

/*
** A database on a remote volume (remote: a folder of a share, by its UNC
** name) holds each folder on its way while it is open, from the share's root
** down to its own: each refuses an open for removal then, and takes one
** again once the database is closed. Its journal is made and removed beside
** it as on a local volume. A database on the local volume (local) holds none.
*/
/* The one text a statement with at most one text argument answers, or 0 for
** NULL or an error; kept until the next call. */
static const char *text_of(sqlite3 *db, const char *sql, const char *argument){
  static char answer[256];
  sqlite3_stmt *statement = 0;
  const char *got = 0;
  if( sqlite3_prepare_v2(db, sql, -1, &statement, 0)==SQLITE_OK ){
    if( argument ) sqlite3_bind_text(statement, 1, argument, -1, SQLITE_TRANSIENT);
    if( sqlite3_step(statement)==SQLITE_ROW && sqlite3_column_type(statement, 0)!=SQLITE_NULL ){
      snprintf(answer, sizeof answer, "%s", (const char *) sqlite3_column_text(statement, 0));
      got = answer;
    }
  }
  sqlite3_finalize(statement);
  return got;
}

static void remote_hold_checks(sqlite3 *copier, const char *remote, const char *local){
  char top[1024], middle[1024], own[1024], root[1024], database[1100], spelled[1100], journal[1200], here[1024], text[256];
  const char *levels[3];
  sqlite3 *db = 0;
  DWORD before_root, error;
  int slashes = 0, at = 0;
  snprintf(top, sizeof top, "%s\\held-top", remote);
  snprintf(middle, sizeof middle, "%s\\middle", top);
  snprintf(own, sizeof own, "%s\\own", middle);
  levels[0] = top; levels[1] = middle; levels[2] = own;
  /* "\\server\share\": the share's root. */
  for( ; remote[at] && at < (int) sizeof root - 2; at++ ){
    if( remote[at]=='\\' && ++slashes==4 ) break;
    root[at] = remote[at];
  }
  root[at] = '\\'; root[at + 1] = 0;
  for( int level = 0; level < 3; level++ ) CreateDirectoryA(levels[level], 0);
  snprintf(database, sizeof database, "%s\\held.db", own);
  DeleteFileA(database);
  make_database(database, "PRAGMA journal_mode = DELETE; CREATE TABLE t (v); INSERT INTO t VALUES (1)");
  own_spelling(database, spelled, sizeof spelled);
  snprintf(journal, sizeof journal, "%s-journal", spelled);
  for( int level = 0; level < 3; level++ ){
    if( (error = open_for_removal(levels[level]))!=0 ){
      snprintf(text, sizeof text, "%s (%lu)", levels[level], (unsigned long) error);
      fail("a remote folder takes an open for removal while no database in it is open", text);
    }
  }
  before_root = open_for_removal(root);
  if( sqlite3_open_v2(spelled, &db, SQLITE_OPEN_READWRITE, 0)!=SQLITE_OK ) fail("open a database on a remote volume", sqlite3_errmsg(db));
  exec_or_fail(db, "SELECT count(*) FROM t");
  for( int level = 0; level < 3; level++ ){
    if( (error = open_for_removal(levels[level]))!=ERROR_SHARING_VIOLATION ){
      snprintf(text, sizeof text, "%s (%lu)", levels[level], (unsigned long) error);
      fail("a folder on the way to an open database on a remote volume refuses an open for removal", text);
    }
  }
  /* The share's root, where it takes an open for removal at all. */
  if( before_root==0 && (error = open_for_removal(root))!=ERROR_SHARING_VIOLATION ){
    snprintf(text, sizeof text, "%s (%lu)", root, (unsigned long) error);
    fail("the share's root is held while a database in it is open", text);
  }
  if( before_root!=0 ) printf("note: the share's root %s takes no open for removal (%lu); not checked\n", root, (unsigned long) before_root);
  exec_or_fail(db, "BEGIN; UPDATE t SET v = 2");
  if( !exists(journal) ) fail("a journal is made beside a database on a remote volume", journal);
  exec_or_fail(db, "COMMIT");
  if( exists(journal) ) fail("a journal is removed beside a database on a remote volume", journal);
  {
    sqlite3_stmt *statement = 0;
    /* A function of the library's, on the connection that registered it. */
    if( sqlite3_prepare_v2(copier, "SELECT sqlite_explorer_folders_unheld()", -1, &statement, 0)!=SQLITE_OK ){
      fail("ask which database's folders were not held", sqlite3_errmsg(copier));
    }else if( sqlite3_step(statement)!=SQLITE_ROW || sqlite3_column_type(statement, 0)!=SQLITE_NULL ){
      fail("every folder on the way is held", (const char *) sqlite3_column_text(statement, 0));
    }
    sqlite3_finalize(statement);
  }
  /* Its handle's value taken by another file (its own closed and a file
  ** opened in its place), as when a read of the handle tells nothing of the
  ** database: other databases opened then take no entry from it, and its
  ** folders stay held. SQLite's close then closes that other file. */
  {
    /* Windows hands a value it freed out again only after the values freed
    ** before it, so a few files are not always enough: 64 were not in one run
    ** of ten. */
    static HANDLE tried[4096];
    HANDLE handle = 0, other = INVALID_HANDLE_VALUE;
    int tries = 0, opened = 0;
    char elsewhere[1100];
    sqlite3 *others[64];
    snprintf(here, sizeof here, "%s\\reuse-held", local);
    CreateDirectoryA(here, 0);
    snprintf(elsewhere, sizeof elsewhere, "%s\\other.bin", here);
    make_database(elsewhere, "CREATE TABLE t (v)");
    if( sqlite3_file_control(db, "main", SQLITE_FCNTL_WIN32_GET_HANDLE, &handle)!=SQLITE_OK || !handle ){
      fail("the handle of an open database", 0);
    }else{
      CloseHandle(handle);
      /* Files opened until one takes the value; the others are closed after. */
      while( tries < (int) (sizeof tried / sizeof tried[0]) ){
        other = CreateFileA(elsewhere, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, 0, OPEN_EXISTING, 0, 0);
        if( other==INVALID_HANDLE_VALUE || other==handle ) break;
        tried[tries++] = other;
      }
      for( int at = 0; at < tries; at++ ) CloseHandle(tried[at]);
      /* Where no file took it, a read of the handle fails, which tells nothing
      ** of the database either: the check below holds all the same. */
      if( other!=handle ) printf("note: no file took the handle's value (%p, %p); its entry is checked with the handle closed\n", (void *) handle, (void *) other);
      snprintf(database, sizeof database, "%s\\reuse.db", here);
      DeleteFileA(database);
      make_database(database, "CREATE TABLE t (v)");
      own_spelling(database, spelled, sizeof spelled);
      /* A database opened takes the entry of a database closed since that had
      ** the handle value it got, else the first entry of one closed since,
      ** else a new entry: which entry depends on the values Windows hands out.
      ** So databases are opened, and kept open, until every entry of a
      ** database closed since is taken. The table has 8 entries here (seen)
      ** and grows only when every entry is of a database still open. */
      while( opened < (int) (sizeof others / sizeof others[0]) ){
        others[opened] = 0;
        if( sqlite3_open_v2(spelled, &others[opened], SQLITE_OPEN_READWRITE, 0)!=SQLITE_OK ){
          fail("open another database", sqlite3_errmsg(others[opened]));
          sqlite3_close(others[opened]);
          break;
        }
        exec_or_fail(others[opened++], "SELECT count(*) FROM t");
      }
      for( int level = 0; level < 3; level++ ){
        if( (error = open_for_removal(levels[level]))!=ERROR_SHARING_VIOLATION ){
          snprintf(text, sizeof text, "%s (%lu)", levels[level], (unsigned long) error);
          fail("the folders of an open database stay held when other databases take entries", text);
        }
      }
      for( int at = 0; at < opened; at++ ) sqlite3_close(others[at]);
    }
  }
  sqlite3_close(db);
  db = 0;
  for( int level = 0; level < 3; level++ ){
    if( (error = open_for_removal(levels[level]))!=0 ){
      snprintf(text, sizeof text, "%s (%lu)", levels[level], (unsigned long) error);
      fail("a remote folder is let go once the database in it is closed", text);
    }
  }
  /* The same folders held for a save, by a call of the library's, and let go. */
  {
    const char *answer;
    snprintf(database, sizeof database, "%s\\held.db", levels[2]);
    own_spelling(database, spelled, sizeof spelled);
    answer = text_of(copier, "SELECT sqlite_explorer_hold_folders(?1)", spelled);
    if( !answer || strncmp(answer, "held ", 5)!=0 || !strstr(answer, " missed 0") ){
      fail("the folders on the way to a save's file on a remote volume are held", answer ? answer : sqlite3_errmsg(copier));
    }
    for( int level = 0; level < 3; level++ ){
      if( (error = open_for_removal(levels[level]))!=ERROR_SHARING_VIOLATION ){
        snprintf(text, sizeof text, "%s (%lu)", levels[level], (unsigned long) error);
        fail("a folder on the way to a save's file on a remote volume refuses an open for removal", text);
      }
    }
    answer = text_of(copier, "SELECT sqlite_explorer_let_folders_go()", 0);
    if( !answer || atoi(answer) < 3 ) fail("the folders held for a save are counted when let go", answer ? answer : sqlite3_errmsg(copier));
    for( int level = 0; level < 3; level++ ){
      if( (error = open_for_removal(levels[level]))!=0 ){
        snprintf(text, sizeof text, "%s (%lu)", levels[level], (unsigned long) error);
        fail("a folder held for a save is let go when asked", text);
      }
    }
    snprintf(database, sizeof database, "%s\\local-held\\held.db", local);
    answer = text_of(copier, "SELECT sqlite_explorer_hold_folders(?1)", database);
    if( answer ) fail("nothing is held for a save's file on a local volume", answer);
    text_of(copier, "SELECT sqlite_explorer_let_folders_go()", 0);
  }
  /* On the local volume nothing is held. */
  snprintf(here, sizeof here, "%s\\local-held", local);
  CreateDirectoryA(here, 0);
  snprintf(database, sizeof database, "%s\\held.db", here);
  DeleteFileA(database);
  make_database(database, "CREATE TABLE t (v)");
  own_spelling(database, spelled, sizeof spelled);
  if( sqlite3_open_v2(spelled, &db, SQLITE_OPEN_READWRITE, 0)!=SQLITE_OK ) fail("open a local database", sqlite3_errmsg(db));
  exec_or_fail(db, "SELECT count(*) FROM t");
  if( (error = open_for_removal(here))!=0 ){
    snprintf(text, sizeof text, "%s (%lu)", here, (unsigned long) error);
    fail("a local folder is not held", text);
  }
  sqlite3_close(db);
}

/*
** A copy recovers from a hot journal beside the database it writes into only
** as the extension host lets SQLite recover from one (assertJournalRecoverable
** in src/pagedWritableSave.ts): not one whose record names a super-journal,
** unless the name is one SQLite gives a super-journal in the database's own
** folder and nothing is there. The journal is opened shared with no writer:
** one another handle has open to write is refused too (7).
*/
static void journal_naming(const char *path, int first, const char *name, size_t length, int magic){
  static const unsigned char sqlite_magic[8] = { 0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7 };
  unsigned char start[512], tail[16];
  unsigned sum = 0;
  FILE *file = fopen(path, "wb");
  if( !file ){ fail("make a journal", path); return; }
  memset(start, 0, sizeof start);
  start[0] = (unsigned char) first;
  for( size_t at=0; at<length; at++ ) sum += (unsigned char) name[at];
  for( int at=0; at<4; at++ ){
    tail[at] = (unsigned char) (length >> (24 - 8*at));
    tail[4 + at] = (unsigned char) (sum >> (24 - 8*at));
  }
  for( int at=0; at<8; at++ ) tail[8 + at] = magic ? sqlite_magic[at] : 0;
  fwrite(start, 1, sizeof start, file);
  if( length ) fwrite(name, 1, length, file);
  fwrite(tail, 1, sizeof tail, file);
  fclose(file);
}

static long long size_of(const char *path){
  WIN32_FILE_ATTRIBUTE_DATA data;
  if( !GetFileAttributesExA(path, GetFileExInfoStandard, &data) ) return -1;
  return ((long long) data.nFileSizeHigh << 32) | data.nFileSizeLow;
}

static void forget_refusal(sqlite3 *copier){
  sqlite3_exec(copier, "SELECT sqlite_explorer_refused_file()", 0, 0, 0);
}

/* A copy into database beside a journal whose record names name: refused (7), the journal left; or made. */
static void recovery_case(sqlite3 *copier, const char *database, const char *source, const char *name, size_t length,
                          int first, int magic, int refused, const char *what){
  char journal[1100], text[512];
  long long size;
  int rc;
  snprintf(journal, sizeof journal, "%s-journal", database);
  make_database(database, "PRAGMA journal_mode = DELETE; CREATE TABLE old (v)");
  journal_naming(journal, first, name, length, magic);
  size = size_of(journal);
  forget_refusal(copier);
  if( call(copier, "sqlite_explorer_copy_open", database, text, sizeof text)!=SQLITE_OK ) fail("open a database to copy into", text);
  rc = call(copier, "sqlite_explorer_copy_from", source, text, sizeof text);
  if( refused ){
    if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail(what, text);
    refused_is(copier, '7', "\\t.db-journal", what);
    if( size_of(journal)!=size ) fail(what, "the journal is left as it was");
  }else{
    if( rc!=SQLITE_OK ) fail(what, text);
    refused_is(copier, 0, 0, what);
  }
  if( exists(journal) ) remove_file(journal);
  tables_are(database, refused ? "old" : "fresh");
  remove_file(database);
}

static void recovery_checks(sqlite3 *copier, const char *directory){
  char folder[1024], elsewhere[1024], database[1024], journal[1100], source[1024], present[1100], text[512];
  static char name[6000];
  size_t length;
  HANDLE other;
  int rc;
  snprintf(folder, sizeof folder, "%s\\recovery", directory);
  snprintf(elsewhere, sizeof elsewhere, "%s\\elsewhere", folder);
  if( !CreateDirectoryA(folder, 0) || !CreateDirectoryA(elsewhere, 0) ){ fail("make a folder", folder); return; }
  snprintf(database, sizeof database, "%s\\t.db", folder);
  snprintf(journal, sizeof journal, "%s-journal", database);
  snprintf(source, sizeof source, "%s\\s.db", folder);
  make_database(source, "CREATE TABLE fresh (v); INSERT INTO fresh VALUES (1)");

  /* A record naming a file in another folder: refused, and both files left. Controls: the same record in a cleared journal, and a hot journal with no record. */
  snprintf(name, sizeof name, "%s\\notes.txt", elsewhere);
  make_file(name, 5);
  recovery_case(copier, database, source, name, strlen(name), 1, 1, 1, "a journal naming a file in another folder is not recovered from");
  if( !unchanged(name, 5) ) fail("the file a journal names is left", name);
  recovery_case(copier, database, source, name, strlen(name), 0, 1, 0, "a cleared journal with a record is used");
  recovery_case(copier, database, source, name, strlen(name), 1, 0, 0, "a hot journal with no record is recovered from");
  remove_file(name);

  /* A super-journal of the name SQLite gives one, in the database's folder: missing, recovered from, in either case and after either separator; there, not. */
  snprintf(name, sizeof name, "%s\\t.db-mj0123459AB", folder);
  recovery_case(copier, database, source, name, strlen(name), 1, 1, 0, "a journal naming a missing super-journal beside the database is recovered from");
  snprintf(present, sizeof present, "%s", name);
  make_file(present, 1);
  recovery_case(copier, database, source, name, strlen(name), 1, 1, 1, "a journal naming a super-journal that is there is not recovered from");
  if( !unchanged(present, 1) ) fail("the super-journal a journal names is left", present);
  remove_file(present);
  snprintf(name, sizeof name, "%s\\t.db-MJ0123459ab", folder);
  recovery_case(copier, database, source, name, strlen(name), 1, 1, 0, "the case of a super-journal's name does not decide");
  snprintf(name, sizeof name, "%s/t.db-mj0123459AB", folder);
  recovery_case(copier, database, source, name, strlen(name), 1, 1, 0, "a forward slash before a super-journal's name");
  snprintf(name, sizeof name, "%s\\\\t.db-mj0123459AB", folder);
  recovery_case(copier, database, source, name, strlen(name), 1, 1, 1, "a doubled separator names another folder");
  snprintf(name, sizeof name, "%s\\t.db-mj0123459AB", elsewhere);
  recovery_case(copier, database, source, name, strlen(name), 1, 1, 1, "a missing super-journal in another folder");
  snprintf(name, sizeof name, "%s\\t.db-mj0123458AB", folder);
  recovery_case(copier, database, source, name, strlen(name), 1, 1, 1, "a missing file of a name SQLite gives no super-journal");

  /* Names not read as one: past 4096 bytes, not UTF-8, with a NUL. */
  memset(name, 'a', 5000);
  recovery_case(copier, database, source, name, 5000, 1, 1, 1, "a name past 4096 bytes");
  snprintf(name, sizeof name, "%s\\\xff-mj0123459AB", folder);
  recovery_case(copier, database, source, name, strlen(name), 1, 1, 1, "a name that is not UTF-8");
  snprintf(name, sizeof name, "%s\\t.db", folder);
  length = strlen(name);
  memcpy(name + length + 1, "-mj0123459AB", 12);
  recovery_case(copier, database, source, name, length + 13, 1, 1, 1, "a name with a NUL in it");

  /* A hot journal with no record that another handle has open to write: refused; open to read only: recovered from. */
  make_database(database, "PRAGMA journal_mode = DELETE; CREATE TABLE old (v)");
  journal_naming(journal, 1, "", 0, 0);
  other = CreateFileA(journal, GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, 0, OPEN_EXISTING, 0, 0);
  if( other==INVALID_HANDLE_VALUE ) fail("open a journal to write", journal);
  forget_refusal(copier);
  call(copier, "sqlite_explorer_copy_open", database, text, sizeof text);
  rc = call(copier, "sqlite_explorer_copy_from", source, text, sizeof text);
  if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("a journal another handle has open to write is not recovered from", text);
  refused_is(copier, '7', "\\t.db-journal", "a journal another handle has open to write is refused");
  if( other!=INVALID_HANDLE_VALUE ) CloseHandle(other);
  remove_file(journal);
  tables_are(database, "old");
  make_database(database, "PRAGMA journal_mode = DELETE; CREATE TABLE old (v)");
  journal_naming(journal, 1, "", 0, 0);
  other = CreateFileA(journal, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, 0, OPEN_EXISTING, 0, 0);
  if( other==INVALID_HANDLE_VALUE ) fail("open a journal to read", journal);
  forget_refusal(copier);
  call(copier, "sqlite_explorer_copy_open", database, text, sizeof text);
  rc = call(copier, "sqlite_explorer_copy_from", source, text, sizeof text);
  if( rc!=SQLITE_OK ) fail("a journal another handle has open to read is recovered from", text);
  refused_is(copier, 0, 0, "a journal another handle has open to read is not refused");
  if( other!=INVALID_HANDLE_VALUE ) CloseHandle(other);
  if( exists(journal) ) remove_file(journal);
  tables_are(database, "fresh");
  remove_file(database);

  /* A journal whose first byte is cleared after SQLite looked at it and before it opens it to recover from it is
  ** judged by its record all the same: refused with one that names a super-journal that is there, which stays.
  ** Control: used with no record. */
  snprintf(present, sizeof present, "%s\\t.db-mj0123459AB", folder);
  for( int record=0; record<2; record++ ){
    FILE *list = fopen(present, "wb");
    if( !list ) fail("make a super-journal", present);
    else{ fwrite(journal, 1, strlen(journal) + 1, list); fclose(list); }
    make_database(database, "PRAGMA journal_mode = DELETE; CREATE TABLE old (v)");
    journal_naming(journal, 1, present, strlen(present), record);
    clear_at_open(journal);
    forget_refusal(copier);
    call(copier, "sqlite_explorer_copy_open", database, text, sizeof text);
    rc = call(copier, "sqlite_explorer_copy_from", source, text, sizeof text);
    if( cleared!=1 ) fail("the journal's first byte is cleared before SQLite opens it to recover from it", journal);
    if( record ){
      if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("a journal cleared before it is recovered from is judged by its record", text);
      refused_is(copier, '7', "\\t.db-journal", "a journal cleared before it is recovered from is refused for its record");
    }else{
      if( rc!=SQLITE_OK ) fail("a journal with no record cleared before it is recovered from is used", text);
      refused_is(copier, 0, 0, "a journal with no record cleared before it is recovered from is not refused");
    }
    if( !exists(present) ) fail("the super-journal beside a journal cleared before it is recovered from is left", present);
    cleared_name[0] = 0;
    if( exists(journal) ) remove_file(journal);
    if( exists(present) ) remove_file(present);
    tables_are(database, record ? "old" : "fresh");
    remove_file(database);
  }
  remove_file(source);
  RemoveDirectoryA(elsewhere);
  RemoveDirectoryA(folder);
}

/* Makes the super-journal at path, listing the journals given, each by its whole name. */
static void super_journal(const char *path, const char *first, const char *second){
  FILE *file = fopen(path, "wb");
  if( !file ){ fail("make a super-journal", path); return; }
  fwrite(first, 1, strlen(first) + 1, file);
  if( second ) fwrite(second, 1, strlen(second) + 1, file);
  fclose(file);
}

/* A read on db, open since before the journal beside it was there, whose record names name (none where 0):
** refused (9) with name and the journal left, and the read after it, with the journal cleared, made; or made. */
static void lookup_case(sqlite3 *copier, sqlite3 *db, const char *journal, const char *name, int refused, const char *what){
  int rc;
  long long size;
  journal_naming(journal, 1, name ? name : "", name ? strlen(name) : 0, name!=0);
  size = size_of(journal);
  forget_refusal(copier);
  looked_up = 0;
  rc = sqlite3_exec(db, "SELECT v FROM t", 0, 0, 0);
  if( rc!=SQLITE_OK ) rc = sqlite3_extended_errcode(db);
  if( looked_up ) fail(what, "a name in another folder is looked up");
  if( refused ){
    if( rc!=SQLITE_IOERR_ACCESS ) fail(what, sqlite3_errstr(rc));
    refused_is(copier, '9', name, what);
    if( size_of(journal)!=size ) fail(what, "the journal is left as it was");
    if( exists(journal) ) journal_naming(journal, 0, "", 0, 0);
    rc = sqlite3_exec(db, "SELECT v FROM t", 0, 0, 0);
    if( rc!=SQLITE_OK ) fail(what, "the next read, with the journal cleared");
  }else{
    if( rc!=SQLITE_OK ) fail(what, sqlite3_errstr(rc));
    refused_is(copier, 0, 0, what);
  }
}

/* While late_link names a file: once SQLite has removed the journal it recovered from, that file is made a link to
** late_target. SQLite looked it up before, and opens it after. */
static const char *late_link, *late_target;
static BOOL (WINAPI *late_real_delete)(LPCWSTR);

static BOOL WINAPI late_delete(LPCWSTR path){
  BOOL done = late_real_delete(path);
  DWORD error = GetLastError();
  if( done && late_link ){
    if( !DeleteFileA(late_link) || !CreateSymbolicLinkA(late_link, late_target, 0x2) ) fail("make a super-journal a link", late_link);
    late_link = 0;
  }
  SetLastError(error);
  return done;
}

/*
** What SQLite looks up to recover a database: names in the folder of a
** database that is open, under which there is no link. A record that names
** another fails the read, and that name is not looked up; one in the folder,
** however its path is spelled, is as SQLite takes it.
*/
static void lookup_checks(sqlite3 *copier, const char *directory){
  static const char *const modes[] = { "DELETE", "PERSIST", "TRUNCATE" };
  char folder[1024], elsewhere[1024], database[1024], journal[1100], name[1200], target[1200], prefixed[1100], sql[200], what[300];
  sqlite3 *db = 0;
  int rc;
  /* Two folders whose paths are as long as each other. */
  snprintf(folder, sizeof folder, "%s\\watcher", directory);
  snprintf(elsewhere, sizeof elsewhere, "%s\\watched", directory);
  if( !CreateDirectoryA(folder, 0) || !CreateDirectoryA(elsewhere, 0) ){ fail("make a folder", folder); return; }
  snprintf(database, sizeof database, "%s\\t.db", folder);
  snprintf(journal, sizeof journal, "%s-journal", database);
  wcscpy(watched_part, L"\\watched\\");
  for( int m=0; m<3; m++ ){
    make_database(database, "CREATE TABLE t (v); INSERT INTO t VALUES (1)");
    if( sqlite3_open_v2(database, &db, SQLITE_OPEN_READWRITE, 0)!=SQLITE_OK ) fail("open a database", database);
    /* PERSIST and TRUNCATE: the journal stays open between transactions. */
    snprintf(sql, sizeof sql, "PRAGMA journal_mode = %s; UPDATE t SET v = 2", modes[m]);
    exec_or_fail(db, sql);

    snprintf(what, sizeof what, "in mode %s a journal naming a super-journal on another host", modes[m]);
    lookup_case(copier, db, journal, "\\\\sqlite-explorer.invalid\\watched\\t.db-mj0123459AB", 1, what);
    snprintf(what, sizeof what, "in mode %s a journal naming a super-journal in another folder", modes[m]);
    snprintf(name, sizeof name, "%s\\t.db-mj0123459AB", elsewhere);
    super_journal(name, journal, 0);
    lookup_case(copier, db, journal, name, 1, what);
    if( !exists(name) ) fail(what, "that super-journal is left");
    else remove_file(name);

    /* Controls: as SQLite recovers from each. */
    snprintf(what, sizeof what, "in mode %s a journal with no record", modes[m]);
    lookup_case(copier, db, journal, 0, 0, what);
    snprintf(what, sizeof what, "in mode %s a journal naming a super-journal of its folder that is gone", modes[m]);
    snprintf(name, sizeof name, "%s-mj0123459AB", database);
    lookup_case(copier, db, journal, name, 0, what);
    for( int spelled=0; spelled<3; spelled++ ){
      static const char *const how[] = { "", ", in another case", ", with a prefix" };
      snprintf(what, sizeof what, "in mode %s a journal naming a super-journal of its folder%s", modes[m], how[spelled]);
      snprintf(target, sizeof target, "%s-mj0123459AB", database);
      super_journal(target, journal, 0);
      snprintf(name, sizeof name, "%s%s", spelled==2 ? "\\\\?\\" : "", target);
      if( spelled==1 ) for( char *at=name; at<name+strlen(folder); at++ ) if( *at>='a' && *at<='z' ) *at = (char) (*at - 'a' + 'A');
      lookup_case(copier, db, journal, name, 0, what);
      if( exists(target) ){ fail(what, "the super-journal is done with"); remove_file(target); }
    }
    if( sqlite3_exec(db, "UPDATE t SET v = 3", 0, 0, 0)!=SQLITE_OK ) fail("an edit after the journals recovered from", sqlite3_errmsg(db));
    sqlite3_close(db);
    db = 0;
    if( value_of(database)!=3 ) fail("the edit after the journals recovered from", database);
    if( exists(journal) ) remove_file(journal);
    remove_file(database);
  }

  /* A super-journal of the folder that lists a journal of another folder too: that one is not looked up,
  ** and the super-journal stays for it. The read after it is made. */
  make_database(database, "PRAGMA journal_mode = DELETE; CREATE TABLE t (v); INSERT INTO t VALUES (1)");
  snprintf(target, sizeof target, "%s-mj0123459AB", database);
  snprintf(name, sizeof name, "%s\\u.db-journal", elsewhere);
  make_file(name, 5);
  super_journal(target, name, journal);
  journal_naming(journal, 1, target, strlen(target), 1);
  forget_refusal(copier);
  looked_up = 0;
  if( sqlite3_open_v2(database, &db, SQLITE_OPEN_READWRITE, 0)!=SQLITE_OK ) fail("open a database", database);
  sqlite3_exec(db, "SELECT v FROM t", 0, 0, 0);
  if( looked_up ) fail("a journal of another folder that a super-journal lists", "it is looked up");
  refused_is(copier, '9', "\\watched\\u.db-journal", "a journal of another folder that a super-journal lists");
  if( !exists(target) ) fail("a super-journal that lists a journal of another folder is left", target);
  rc = sqlite3_exec(db, "UPDATE t SET v = 2", 0, 0, 0);
  if( rc!=SQLITE_OK ) fail("an edit after a super-journal that lists a journal of another folder", sqlite3_errstr(rc));
  if( exists(target) ) remove_file(target);

  /* A link at the super-journal's name: refused, and what it leads to is left alone. */
  snprintf(name, sizeof name, "%s\\linked", elsewhere);
  super_journal(name, journal, 0);
  if( !CreateSymbolicLinkA(target, name, 0x2) ){
    fail("make a symbolic link (needs the right to make one)", target);
  }else{
    lookup_case(copier, db, journal, target, 1, "a journal naming a super-journal of its folder that is a link");
    if( GetFileAttributesA(target)==INVALID_FILE_ATTRIBUTES ) fail("a link at a super-journal's name is left", target);
    else DeleteFileA(target);
  }

  /* One made a link after it was looked up: what the link leads to, here a pipe, is not opened. */
  {
    static const char late[] = "a super-journal made a link after it was looked up";
    sqlite3_vfs *win = sqlite3_vfs_find("win32");
    char pipe[128];
    HANDLE server;
    snprintf(pipe, sizeof pipe, "\\\\.\\pipe\\sqlite-explorer-%lu", (unsigned long) GetCurrentProcessId());
    server = CreateNamedPipeA(pipe, PIPE_ACCESS_DUPLEX, PIPE_TYPE_BYTE | PIPE_NOWAIT, 1, 16, 16, 0, 0);
    if( server==INVALID_HANDLE_VALUE ) fail("make a pipe", pipe);
    super_journal(target, journal, 0);
    journal_naming(journal, 1, target, strlen(target), 1);
    forget_refusal(copier);
    late_real_delete = (BOOL (WINAPI *)(LPCWSTR)) win->xGetSystemCall(win, "DeleteFileW");
    win->xSetSystemCall(win, "DeleteFileW", (sqlite3_syscall_ptr) late_delete);
    late_target = pipe;
    late_link = target;
    rc = sqlite3_exec(db, "SELECT v FROM t", 0, 0, 0);
    win->xSetSystemCall(win, "DeleteFileW", 0);
    if( late_link ) fail(late, "SQLite removed no journal");
    late_link = 0;
    if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail(late, sqlite3_errstr(rc));
    refused_is(copier, '4', "-mj0123459AB", late);
    if( !ConnectNamedPipe(server, 0) && GetLastError()!=ERROR_PIPE_LISTENING ) fail(late, "what the link leads to is opened");
    CloseHandle(server);
    DeleteFileA(target);
  }
  sqlite3_close(db);
  db = 0;
  if( exists(journal) ) remove_file(journal);

  /* The database opened by its name with a prefix, the record without it, and the other way round (above). */
  snprintf(prefixed, sizeof prefixed, "\\\\?\\%s", database);
  if( sqlite3_open_v2(prefixed, &db, SQLITE_OPEN_READWRITE, 0)!=SQLITE_OK ) fail("open a database by its name with a prefix", prefixed);
  exec_or_fail(db, "UPDATE t SET v = 4");
  lookup_case(copier, db, journal, target, 0, "beside a database opened by its name with a prefix, a journal naming a super-journal of its folder that is gone");
  snprintf(name, sizeof name, "%s\\t.db-mj0123459AB", elsewhere);
  lookup_case(copier, db, journal, name, 1, "beside a database opened by its name with a prefix, a journal naming a super-journal in another folder");
  sqlite3_close(db);
  watched_part[0] = 0;
}
#endif

#if !defined(_WIN32)
/*
** A save's copy made through its directory's descriptor
** (sqlite_explorer_output_make): made only in the directory the caller made,
** never where a file already is, and SQLite then writes it, and the journal
** beside it, through what was kept. Another directory at the path
** gets nothing; another name in the directory is not made; a log there is
** not read. The directory's path goes through a link, which SQLite would
** otherwise resolve by name.
*/
/* With a seventh argument where shared is 0 or more (a folder other files are in). */
static int make_output_with(sqlite3 *copier, const char *directory, const struct stat *made, int bump, const char *name, int mode, int shared, char *text, size_t room){
  sqlite3_stmt *statement = 0;
  char device[32], inode[32], owner[32];
  int rc;
  snprintf(device, sizeof device, "%llu", (unsigned long long) made->st_dev);
  snprintf(inode, sizeof inode, "%llu", (unsigned long long) made->st_ino + (unsigned long long) bump);
  snprintf(owner, sizeof owner, "%llu", (unsigned long long) made->st_uid);
  text[0] = 0;
  if( sqlite3_prepare_v2(copier, shared<0 ? "SELECT sqlite_explorer_output_make(?, ?, ?, ?, ?, ?)" : "SELECT sqlite_explorer_output_make(?, ?, ?, ?, ?, ?, ?)", -1, &statement, 0)!=SQLITE_OK ){
    fail("prepare", sqlite3_errmsg(copier));
    return SQLITE_ERROR;
  }
  sqlite3_bind_text(statement, 1, directory, -1, SQLITE_TRANSIENT);
  sqlite3_bind_text(statement, 2, device, -1, SQLITE_TRANSIENT);
  sqlite3_bind_text(statement, 3, inode, -1, SQLITE_TRANSIENT);
  sqlite3_bind_text(statement, 4, owner, -1, SQLITE_TRANSIENT);
  sqlite3_bind_text(statement, 5, name, -1, SQLITE_TRANSIENT);
  sqlite3_bind_int(statement, 6, mode);
  if( shared>=0 ) sqlite3_bind_int(statement, 7, shared);
  rc = sqlite3_step(statement);
  if( rc==SQLITE_ROW ){
    const unsigned char *value = sqlite3_column_text(statement, 0);
    snprintf(text, room, "%s", value ? (const char *) value : "(null)");
    rc = SQLITE_OK;
  }else{
    snprintf(text, room, "%s", sqlite3_errmsg(copier));
    rc = sqlite3_extended_errcode(copier);
  }
  sqlite3_finalize(statement);
  return rc;
}

static int make_output(sqlite3 *copier, const char *directory, const struct stat *made, int bump, const char *name, int mode, char *text, size_t room){
  return make_output_with(copier, directory, made, bump, name, mode, -1, text, room);
}

/* VACUUM INTO path from source on a new connection; its result code. */
static int vacuum_into(const char *source, const char *path){
  sqlite3 *db = 0;
  sqlite3_stmt *statement = 0;
  int rc = sqlite3_open_v2(source, &db, SQLITE_OPEN_READONLY, 0);
  if( rc==SQLITE_OK ) rc = sqlite3_prepare_v2(db, "VACUUM main INTO ?", -1, &statement, 0);
  if( rc==SQLITE_OK ){
    sqlite3_bind_text(statement, 1, path, -1, SQLITE_TRANSIENT);
    rc = sqlite3_step(statement);
    if( rc==SQLITE_DONE ) rc = SQLITE_OK;
    else rc = sqlite3_extended_errcode(db);
  }
  sqlite3_finalize(statement);
  sqlite3_close(db);
  return rc;
}

static int exists(const char *path){
  struct stat stats;
  return lstat(path, &stats)==0;
}

static void output_checks(sqlite3 *copier, const char *directory, const char *source){
  char real[1024], via[1024], made[1024], moved[1024], copy[1024], file[1024], text[256], expected[64];
  struct stat stats, own;
  mode_t mask;
  int rc;
  snprintf(real, sizeof real, "%s/output-real", directory);
  /* Outputs can be made here, before any is. */
  if( call(copier, "sqlite_explorer_output_done", "", text, sizeof text)!=SQLITE_OK || strcmp(text, "0")!=0 ) fail("outputs ready", text);
  snprintf(via, sizeof via, "%s/output-via", directory);
  if( mkdir(real, 0700)!=0 || symlink(real, via)!=0 ){ fail("make the folders for the copies", real); return; }

  /* Told of another directory, a name with a "/", a name already there, a link at the directory: nothing made. */
  snprintf(made, sizeof made, "%s/first", via);
  if( mkdir(made, 0700)!=0 || stat(made, &own)!=0 ){ fail("make a directory", made); return; }
  snprintf(file, sizeof file, "%s/snapshot.db", made);
  if( make_output(copier, made, &own, 1, "snapshot.db", 0600, text, sizeof text)!=SQLITE_OK || strcmp(text, "changed")!=0 ) fail("a directory not the one made", text);
  if( exists(file) ) fail("nothing made in a directory not the one made", file);
  if( make_output(copier, made, &own, 0, "a/snapshot.db", 0600, text, sizeof text)==SQLITE_OK ) fail("a name with a folder in it", text);
  snprintf(file, sizeof file, "%s/taken.db", made);
  make_file(file, 7);
  if( make_output(copier, made, &own, 0, "taken.db", 0600, text, sizeof text)!=SQLITE_OK || strcmp(text, "changed")!=0 ) fail("a name already there", text);
  if( !unchanged(file, 7) ) fail("a file already there left as it was", file);
  snprintf(file, sizeof file, "%s/link", real);
  if( symlink(made, file)!=0 ) fail("make a link", file);
  if( make_output(copier, file, &own, 0, "snapshot.db", 0600, text, sizeof text)!=SQLITE_OK || strcmp(text, "changed")!=0 ) fail("a link at the directory", text);
  snprintf(file, sizeof file, "%s/snapshot.db", made);
  if( exists(file) ) fail("nothing made through a link at the directory", file);

  /* The copy, with another directory put at the path. */
  if( make_output(copier, made, &own, 0, "snapshot.db", 0600, text, sizeof text)!=SQLITE_OK ){ fail("make a copy", text); return; }
  if( stat(file, &stats)!=0 ) fail("the copy made", file);
  snprintf(expected, sizeof expected, "%llu:%llu", (unsigned long long) stats.st_dev, (unsigned long long) stats.st_ino);
  if( strcmp(text, expected)!=0 ) fail("the file the copy is on", text);
  if( (stats.st_mode & 0777)!=0600 ) fail("the copy made owner-only", file);
  snprintf(moved, sizeof moved, "%s/first-moved", real);
  if( rename(made, moved)!=0 || mkdir(made, 0700)!=0 ) fail("put another directory at the path", made);
  rc = vacuum_into(source, file);
  if( rc!=SQLITE_OK ) fail("VACUUM INTO the copy", sqlite3_errstr(rc));
  snprintf(copy, sizeof copy, "%s/snapshot.db", moved);
  tables_are(copy, "fresh");
  if( exists(file) ) fail("no copy in the other directory at the path", file);
  snprintf(file, sizeof file, "%s/snapshot.db-journal", made);
  if( exists(file) ) fail("no journal in the other directory at the path", file);
  snprintf(file, sizeof file, "%s/snapshot.db-journal", moved);
  if( exists(file) ) fail("no journal left beside the copy", file);
  snprintf(file, sizeof file, "%s/snapshot.db", made);
  if( call(copier, "sqlite_explorer_output_done", file, text, sizeof text)!=SQLITE_OK || strcmp(text, "1")!=0 ) fail("the copy let go", text);
  if( call(copier, "sqlite_explorer_output_done", file, text, sizeof text)!=SQLITE_OK || strcmp(text, "0")!=0 ) fail("a copy let go once", text);

  /* Another name in the directory is not made; a log there is not read. */
  snprintf(made, sizeof made, "%s/second", via);
  if( mkdir(made, 0700)!=0 || stat(made, &own)!=0 ){ fail("make a directory", made); return; }
  snprintf(file, sizeof file, "%s/snapshot.db-wal", made);
  make_file(file, 9);
  if( make_output(copier, made, &own, 0, "snapshot.db", 0644, text, sizeof text)!=SQLITE_OK ){ fail("make a copy", text); return; }
  snprintf(file, sizeof file, "%s/snapshot.db", made);
  mask = umask(0);
  umask(mask);
  if( stat(file, &stats)!=0 || (stats.st_mode & 0777)!=(0644 & ~mask) ) fail("a copy made with the mode it is given", file);
  snprintf(file, sizeof file, "%s/other.db", made);
  if( vacuum_into(source, file)==SQLITE_OK ) fail("VACUUM INTO another name in the directory", file);
  if( exists(file) ) fail("no other name made in the directory", file);
  snprintf(file, sizeof file, "%s/snapshot.db", made);
  rc = vacuum_into(source, file);
  if( rc!=SQLITE_OK ) fail("VACUUM INTO the copy beside a log", sqlite3_errstr(rc));
  tables_are(file, "fresh");
  snprintf(file, sizeof file, "%s/snapshot.db-wal", made);
  if( !unchanged(file, 9) ) fail("a log in the directory left as it was", file);
  snprintf(file, sizeof file, "%s/snapshot.db", made);
  call(copier, "sqlite_explorer_output_done", file, text, sizeof text);

  /* A link at the journal's name: what it leads to is left as it was. */
  snprintf(made, sizeof made, "%s/third", via);
  if( mkdir(made, 0700)!=0 || stat(made, &own)!=0 ){ fail("make a directory", made); return; }
  snprintf(copy, sizeof copy, "%s/elsewhere.bin", directory);
  make_file(copy, 11);
  snprintf(file, sizeof file, "%s/snapshot.db-journal", made);
  if( symlink(copy, file)!=0 ) fail("make a link", file);
  if( make_output(copier, made, &own, 0, "snapshot.db", 0600, text, sizeof text)!=SQLITE_OK ){ fail("make a copy", text); return; }
  snprintf(file, sizeof file, "%s/snapshot.db", made);
  vacuum_into(source, file);
  if( !unchanged(copy, 11) ) fail("the file a link at the journal's name leads to left as it was", copy);
  call(copier, "sqlite_explorer_output_done", file, text, sizeof text);
}

/*
** A save's copy made in a folder other files are in, its destination's own
** (output_make's seventh argument): only the copy's own names are taken as
** for a copy in a directory of its own. Databases open in the folder by their
** bare names keep their journal, log and log index where they were opened,
** under the rule for files beside a database; the copy's log is never looked
** at or removed; its journal is made only where no file is; and its whole
** name, in the working folder too, leads to the file made.
*/
static void shared_output_checks(sqlite3 *copier, const char *directory, const char *source){
  char folder[1024], here[1024], file[1024], moved[1024], other[1024], elsewhere[1024], text[256], expected[64];
  struct stat own, stats;
  sqlite3 *db = 0, *logged = 0;
  sqlite3_vfs *unix_vfs = sqlite3_vfs_find("unix");
  int rc;
  if( !getcwd(here, sizeof here) ){ fail("read the working folder", 0); return; }
  snprintf(folder, sizeof folder, "%s/shared", directory);
  if( !unix_vfs || mkdir(folder, 0700)!=0 || stat(folder, &own)!=0 || chdir(folder)!=0 ){ fail("enter a folder", folder); return; }
  /* Its path as the working folder's whole names spell it (macOS: /private/var). */
  if( !getcwd(folder, sizeof folder) ){ fail("read the working folder", 0); if( chdir(here)!=0 ) fail("leave the folder", here); return; }
  /* Open by their bare names, as the worker opens its database. */
  if( sqlite3_open("open.db", &db)!=SQLITE_OK ) fail("open by a bare name", sqlite3_errmsg(db));
  exec_or_fail(db, "CREATE TABLE t (v); INSERT INTO t VALUES (1)");
  if( sqlite3_open("logged.db", &logged)!=SQLITE_OK ) fail("open by a bare name", sqlite3_errmsg(logged));
  exec_or_fail(logged, "PRAGMA journal_mode = WAL; CREATE TABLE w (v); INSERT INTO w VALUES (1)");
  chmod("open.db", 0644);
  snprintf(file, sizeof file, "%s/copy.db", folder);

  /* Told of other files by anything but 0 or 1: nothing made. */
  if( make_output_with(copier, folder, &own, 0, "copy.db", 0600, 2, text, sizeof text)==SQLITE_OK ) fail("a seventh argument other than 0 or 1", text);
  if( exists(file) ) fail("nothing made for a seventh argument other than 0 or 1", file);
  if( make_output_with(copier, folder, &own, 0, "copy.db", 0600, 1, text, sizeof text)!=SQLITE_OK ){
    fail("make a copy in a folder of other files", text);
    sqlite3_close(db);
    sqlite3_close(logged);
    if( chdir(here)!=0 ) fail("leave the folder", here);
    return;
  }
  if( stat(file, &stats)!=0 ) fail("the copy made in a folder of other files", file);
  snprintf(expected, sizeof expected, "%llu:%llu", (unsigned long long) stats.st_dev, (unsigned long long) stats.st_ino);
  if( strcmp(text, expected)!=0 ) fail("the file the copy in a folder of other files is on", text);

  /* The databases open there, while the copy is kept: their files where they were opened. */
  exec_or_fail(db, "UPDATE t SET v = 2");
  snprintf(other, sizeof other, "%s/open.db-journal", folder);
  if( exists(other) ) fail("the journal of a database beside a copy removed after its commit", other);
  exec_or_fail(logged, "INSERT INTO w VALUES (2)");
  snprintf(other, sizeof other, "%s/logged.db-wal", folder);
  if( stat(other, &stats)!=0 || stats.st_size==0 ) fail("the log of a database beside a copy written where it was opened", other);
  /* And the rule for files beside a database still decides for them. */
  fake_stats(unix_vfs);
  snprintf(other, sizeof other, "%s/open.db-journal", folder);
  make_file(other, 32);
  stat(other, &stats);
  foreign_inode = stats.st_ino;
  rc = sqlite3_exec(db, "UPDATE t SET v = 3", 0, 0, 0);
  if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("another account's journal beside a database beside a copy is not used", sqlite3_errstr(rc));
  refused_is(copier, '1', "/open.db-journal", "the refusal names the journal beside a copy");
  foreign_inode = 0;
  unlink(other);
  make_database("indexed.db", "PRAGMA journal_mode = WAL; CREATE TABLE w (v); INSERT INTO w VALUES (1)");
  chmod("indexed.db", 0644);
  make_file("indexed.db-shm", 0);
  stat("indexed.db-shm", &stats);
  foreign_inode = stats.st_ino;
  hook_fcntl(unix_vfs);
  refused_exclusive = 1;
  rc = run_on("indexed.db", "SELECT count(*) FROM w");
  refused_exclusive = 0;
  if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("another account's log index beside a copy is not used", sqlite3_errstr(rc));
  refused_is(copier, '1', "/indexed.db-shm", "the refusal names the log index beside a copy");
  foreign_inode = 0;
  real_stats(unix_vfs);

  /* The copy by its whole name in the working folder, with another file
  ** put at its name and a log beside it: the file made is written, the others
  ** are left as they were, and its journal is removed from the folder. */
  snprintf(moved, sizeof moved, "%s/copy-moved.db", folder);
  if( rename(file, moved)!=0 ) fail("move the copy", moved);
  make_file(file, 7);
  snprintf(other, sizeof other, "%s/copy.db-wal", folder);
  make_file(other, 9);
  rc = vacuum_into(source, file);
  if( rc!=SQLITE_OK ) fail("VACUUM INTO a copy in a folder of other files", sqlite3_errstr(rc));
  tables_are(moved, "fresh");
  if( !unchanged(file, 7) ) fail("another file at a copy's name left as it was", file);
  if( !unchanged(other, 9) ) fail("a log at a copy's name left as it was", other);
  snprintf(other, sizeof other, "%s/copy.db-journal", folder);
  if( exists(other) ) fail("no journal left beside a copy in a folder of other files", other);
  if( call(copier, "sqlite_explorer_output_done", file, text, sizeof text)!=SQLITE_OK || strcmp(text, "1")!=0 ) fail("a copy in a folder of other files let go", text);

  /* A link at the journal's name: what it leads to is left as it was. */
  snprintf(elsewhere, sizeof elsewhere, "%s/shared-elsewhere.bin", directory);
  make_file(elsewhere, 11);
  if( make_output_with(copier, folder, &own, 0, "linked.db", 0600, 1, text, sizeof text)!=SQLITE_OK ) fail("make a copy in a folder of other files", text);
  snprintf(other, sizeof other, "%s/linked.db-journal", folder);
  if( symlink(elsewhere, other)!=0 ) fail("make a link", other);
  snprintf(file, sizeof file, "%s/linked.db", folder);
  vacuum_into(source, file);
  if( !unchanged(elsewhere, 11) ) fail("the file a link at the journal's name of a copy in a folder of other files leads to left as it was", elsewhere);
  call(copier, "sqlite_explorer_output_done", file, text, sizeof text);

  sqlite3_close(db);
  sqlite3_close(logged);
  if( chdir(here)!=0 ) fail("leave the folder", here);
}
#endif

#if defined(__APPLE__) || defined(__linux__)
/*
** Whether a directory is empty, read through its descriptor: "." and ".."
** only count for nothing, two calls on one descriptor answer alike, a
** directory this account can no longer list by name is read all the same,
** and a descriptor that cannot be read is an error.
*/
#include <dirent.h>

int sqlite3_sqliteexplorerentries_init(sqlite3 *db, char **error, const sqlite3_api_routines *api);

static int empty_call(sqlite3 *db, int fd, int *answer){
  sqlite3_stmt *statement = 0;
  int rc;
  *answer = -1;
  if( sqlite3_prepare_v2(db, "SELECT sqlite_explorer_directory_empty(?1)", -1, &statement, 0)!=SQLITE_OK ) fail("prepare", sqlite3_errmsg(db));
  sqlite3_bind_int(statement, 1, fd);
  rc = sqlite3_step(statement);
  if( rc==SQLITE_ROW && sqlite3_column_type(statement, 0)==SQLITE_INTEGER ){
    *answer = sqlite3_column_int(statement, 0);
    rc = SQLITE_OK;
  }
  sqlite3_finalize(statement);
  return rc;
}

static void empty_checks(sqlite3 *db, const char *directory){
  char folder[1024], inside[1024], other[1024];
  char *error = 0;
  int fd, answer;
  if( sqlite3_sqliteexplorerentries_init(db, &error, &sqlite3Apis)!=SQLITE_OK ) fail("register the directory functions", error);
  sqlite3_free(error);
  snprintf(folder, sizeof folder, "%s/empty-folder", directory);
  snprintf(inside, sizeof inside, "%s/x", folder);
  snprintf(other, sizeof other, "%s/...", folder);
  rmdir(inside); unlink(inside); unlink(other); rmdir(folder);
  if( mkdir(folder, 0700)!=0 ) fail("make a directory", folder);
  fd = open(folder, O_RDONLY | O_DIRECTORY);
  if( fd<0 ) fail("open a directory", folder);
  if( empty_call(db, fd, &answer)!=SQLITE_OK || answer!=1 ) fail("an empty directory", folder);
  if( empty_call(db, fd, &answer)!=SQLITE_OK || answer!=1 ) fail("an empty directory, read again", folder);
  close(open(inside, O_RDWR | O_CREAT | O_EXCL, 0600));
  if( empty_call(db, fd, &answer)!=SQLITE_OK || answer!=0 ) fail("a directory with a file", folder);
  /* The first call stopped at the file: the second starts from the top again. */
  if( empty_call(db, fd, &answer)!=SQLITE_OK || answer!=0 ) fail("a directory with a file, read again", folder);
  unlink(inside);
  if( mkdir(inside, 0700)!=0 ) fail("make a directory in a directory", inside);
  if( empty_call(db, fd, &answer)!=SQLITE_OK || answer!=0 ) fail("a directory with a directory", folder);
  rmdir(inside);
  close(open(other, O_RDWR | O_CREAT | O_EXCL, 0600));
  if( empty_call(db, fd, &answer)!=SQLITE_OK || answer!=0 ) fail("a directory with a file named with dots", folder);
  unlink(other);
  /* Listed by name no more, read through the descriptor all the same. */
  if( chmod(folder, 0300)!=0 ) fail("take the right to list off a directory", folder);
  if( geteuid()!=0 ){
    DIR *by_name = opendir(folder);
    if( by_name ){ closedir(by_name); fail("a directory this account cannot list by name", folder); }
  }
  if( empty_call(db, fd, &answer)!=SQLITE_OK || answer!=1 ) fail("an empty directory this account cannot list by name", folder);
  chmod(folder, 0700);
  close(fd);
  if( empty_call(db, 1000000, &answer)==SQLITE_OK ) fail("a directory of a descriptor not open", 0);
#if defined(__linux__)
  fd = open(folder, 010000000 /* O_PATH */ | O_DIRECTORY);
  if( fd<0 ) fail("open a directory only by name", folder);
  if( empty_call(db, fd, &answer)==SQLITE_OK ) fail("a directory open only by name", folder);
  close(fd);
#endif
  rmdir(folder);
}
#endif


#if defined(__APPLE__) || defined(__linux__)
/*
** The database's list on the files SQLite makes beside it (open_beside):
** beside a database whose stored list goes past its mode, each journal, log
** and log index is made for this account alone and with nothing handed down,
** gets the database's list, and only then the database's mode; an empty file
** of this account's already at the name gets the list before its mode; a
** list that cannot be set leaves the mode SQLite gives, and
** sqlite_explorer_beside_list_missed() names that file, as a copy's answer
** does; a database without such a list is opened as SQLite opens it. The
** calls that make a file with a list and set a list are the driver's own,
** handed to the library through the unix VFS's xDlSym before it registers,
** so that each file is looked at as its list is set and its mode changed.
*/
#include <errno.h>
#include <fcntl.h>
#if defined(__APPLE__)
#include <membership.h>
#include <sys/acl.h>
#else
#include <sys/xattr.h>
#endif

static void (*(*list_real_dlsym)(sqlite3_vfs *, void *, const char *))(void);
static int (*list_real_fchmod)(int, mode_t);
static char list_folder[PATH_MAX];      /* the folder whose files are watched (realpath writes up to PATH_MAX) */
static unsigned char list_wanted[4096]; /* the database's list, as read */
static long list_wanted_length = -1;    /* -1: the database has none */
static int list_fail;                   /* the next list set fails */
/* With writers_unread 1 a watched file's list, with 2 the database's (d.db in the watched folder), cannot be read. */
static int writers_unread;
static int list_sets, list_mode_changes, list_born_with_entries;

/* Whether fd is a journal, log or log index in the watched folder. */
static int list_watched(int fd){
  char path[1024];
  size_t length = strlen(list_folder), size;
#if defined(__APPLE__)
  if( fcntl(fd, F_GETPATH, path)!=0 ) return 0;
#else
  char link[64];
  ssize_t got;
  snprintf(link, sizeof link, "/proc/self/fd/%d", fd);
  got = readlink(link, path, sizeof path - 1);
  if( got<=0 ) return 0;
  path[got] = 0;
#endif
  if( !length || strncmp(path, list_folder, length)!=0 || path[length]!='/' ) return 0;
  size = strlen(path);
  return (size>8 && strcmp(path + size - 8, "-journal")==0)
      || (size>4 && (strcmp(path + size - 4, "-wal")==0 || strcmp(path + size - 4, "-shm")==0));
}

/* The stored list of the file open at fd in bytes: its length, or -1 for none. */
static long list_read(int fd, unsigned char *out, long room){
#if defined(__APPLE__)
  acl_t list = acl_get_fd_np(fd, ACL_TYPE_EXTENDED);
  ssize_t size;
  long written;
  if( !list ) return -1;
  size = acl_size(list);
  written = size>0 && size<=room ? (long) acl_copy_ext_native(out, list, size) : -1;
  acl_free(list);
  /* A list of no entries is none. */
  return written>44 ? written : -1;
#else
  long got = (long) fgetxattr(fd, "system.posix_acl_access", out, (size_t) room);
  return got>0 ? got : -1;
#endif
}

/* The file at fd as the library is about to set its list: only its owner may open it. */
static void list_before_set(int fd){
  struct stat stats;
  if( !list_watched(fd) ) return;
  list_sets++;
  if( fstat(fd, &stats)!=0 || (stats.st_mode & 077)!=0 ){
    fail("a file beside the database is only its owner's until it has the database's list", 0);
  }
}

#if defined(__APPLE__)
static int list_set_fd(int fd, acl_t list, acl_type_t kind){
  list_before_set(fd);
  if( list_watched(fd) && list_fail ){
    errno = EPERM;
    return -1;
  }
  return acl_set_fd_np(fd, list, kind);
}

static int list_openx(const char *path, int flags, filesec_t security){
  unsigned char bytes[4096];
  int fd = openx_np(path, flags, security);
  if( fd>=0 && list_watched(fd) && list_read(fd, bytes, sizeof bytes)>=0 ) list_born_with_entries++;
  return fd;
}

/* With writers_entries_on, a watched file's list reads as writers_entries (the external form). */
static int writers_entries_on;
static unsigned char writers_entries[44 + 4*24];
static int list_is_database(int fd){
  char path[1024];
  size_t length = strlen(list_folder);
  if( fcntl(fd, F_GETPATH, path)!=0 ) return 0;
  return length && strncmp(path, list_folder, length)==0 && strcmp(path + length, "/d.db")==0;
}
static acl_t list_get_fd(int fd, acl_type_t kind){
  if( (writers_unread==1 && list_watched(fd)) || (writers_unread==2 && list_is_database(fd)) ){
    errno = EIO;
    return 0;
  }
  if( writers_entries_on && list_watched(fd) ){
    acl_t list = acl_copy_int_native(writers_entries);
    if( !list ) fail("make a list for a file beside a database", strerror(errno));
    return list;
  }
  return acl_get_fd_np(fd, kind);
}
#else
/* A list in the kernel's form with nothing for its group class (the mask, or
** the file's group where it has none) and others: 1 where `bytes` is so. */
static int list_masked(const unsigned char *bytes, long length){
  int has_mask = 0;
  for( long at=4; at+8<=length; at+=8 ) if( (bytes[at] | bytes[at+1]<<8)==0x10 ) has_mask = 1;
  for( long at=4; at+8<=length; at+=8 ){
    unsigned tag = bytes[at] | bytes[at+1]<<8;
    if( (tag==0x10 || tag==0x20 || (tag==0x04 && !has_mask)) && (bytes[at+2] | bytes[at+3])!=0 ) return 0;
  }
  return 1;
}

/* The database's list as the library first gives it to a file beside it. */
static void list_mask(const unsigned char *in, unsigned char *out, long length){
  int has_mask = 0;
  memcpy(out, in, (size_t) length);
  for( long at=4; at+8<=length; at+=8 ) if( (out[at] | out[at+1]<<8)==0x10 ) has_mask = 1;
  for( long at=4; at+8<=length; at+=8 ){
    unsigned tag = out[at] | out[at+1]<<8;
    if( tag==0x10 || tag==0x20 || (tag==0x04 && !has_mask) ) out[at+2] = out[at+3] = 0;
  }
}

/* With writers_nfs4, the files beside a database in the watched folder and
** that database (d.db) read as on a volume that keeps an NFSv4 list instead
** of an access ACL: the file's list and the database's below. A set of such a
** file's list is refused with writers_nfs4_set_error, kept with another last
** byte with writers_nfs4_set_altered, and followed by the mode the server
** shows for it with writers_nfs4_set_mode; with writers_nfs4_follow, a change
** of such a file's mode gives it the list that mode stands for, as a server
** does. */
static int writers_nfs4, writers_nfs4_set_error, writers_nfs4_set_altered, writers_nfs4_follow;
static mode_t writers_nfs4_set_mode;
static unsigned char writers_nfs4_file[64], writers_nfs4_base[64];
static long writers_nfs4_file_length, writers_nfs4_base_length;
static long nfs4_one(unsigned char *out, const char *who, unsigned rights);

static int list_set_attribute(int fd, const char *name, const void *value, size_t size, int flags){
  if( writers_nfs4 && list_watched(fd) && strcmp(name, "system.nfs4_acl")==0 ){
    if( writers_nfs4_set_error ){ errno = writers_nfs4_set_error; return -1; }
    if( size>sizeof writers_nfs4_file ){ errno = E2BIG; return -1; }
    memcpy(writers_nfs4_file, value, size);
    writers_nfs4_file_length = (long) size;
    if( writers_nfs4_set_altered && size>0 ) writers_nfs4_file[size-1] ^= 1;
    if( writers_nfs4_set_mode ) fchmod(fd, writers_nfs4_set_mode);
    return 0;
  }
  if( strcmp(name, "system.posix_acl_access")==0 ){
    list_before_set(fd);
    if( list_watched(fd) && list_fail ){
      errno = EPERM;
      return -1;
    }
    /* Some filesystems give a file the mode a list implies before the list is in place. */
    if( list_watched(fd) && list_wanted_length>=0 && !list_masked(value, (long) size) ){
      fail("a file beside the database gets its list with nothing for its group class and others first", 0);
    }
  }
  return fsetxattr(fd, name, value, size, flags);
}

static int list_is_database(int fd){
  char path[1024], link[64];
  ssize_t got;
  size_t length = strlen(list_folder);
  snprintf(link, sizeof link, "/proc/self/fd/%d", fd);
  got = readlink(link, path, sizeof path - 1);
  if( got<=0 ) return 0;
  path[got] = 0;
  return length && strncmp(path, list_folder, length)==0 && strcmp(path + length, "/d.db")==0;
}
static ssize_t list_get_attribute(int fd, const char *name, void *value, size_t size){
  int beside = writers_nfs4 && list_watched(fd), base = writers_nfs4 && !beside && list_is_database(fd);
  if( strcmp(name, "system.posix_acl_access")==0
      && ((writers_unread==1 && list_watched(fd)) || (writers_unread==2 && list_is_database(fd))) ){
    errno = EIO;
    return -1;
  }
  if( beside || base ){
    const unsigned char *list = beside ? writers_nfs4_file : writers_nfs4_base;
    long length = beside ? writers_nfs4_file_length : writers_nfs4_base_length;
    if( strcmp(name, "system.posix_acl_access")==0 ){ errno = EOPNOTSUPP; return -1; }
    if( strcmp(name, "system.nfs4_acl")==0 ){
      if( size==0 ) return length;
      if( size<(size_t) length ){ errno = ERANGE; return -1; }
      memcpy(value, list, (size_t) length);
      return length;
    }
  }
  return fgetxattr(fd, name, value, size);
}

/* With list_remove_fail, what a file beside a database was handed cannot be taken off it. */
static int list_remove_fail;
static int list_remove_attribute(int fd, const char *name){
  if( list_remove_fail && list_watched(fd) ){ errno = EPERM; return -1; }
  return fremovexattr(fd, name);
}
#endif

static void (*list_dlsym(sqlite3_vfs *vfs, void *program, const char *name))(void){
#if defined(__APPLE__)
  if( strcmp(name, "acl_set_fd_np")==0 ) return (void (*)(void)) list_set_fd;
  if( strcmp(name, "openx_np")==0 ) return (void (*)(void)) list_openx;
  if( strcmp(name, "acl_get_fd_np")==0 ) return (void (*)(void)) list_get_fd;
#else
  if( strcmp(name, "fsetxattr")==0 ) return (void (*)(void)) list_set_attribute;
  if( strcmp(name, "fremovexattr")==0 ) return (void (*)(void)) list_remove_attribute;
  if( strcmp(name, "fgetxattr")==0 ) return (void (*)(void)) list_get_attribute;
#endif
  return list_real_dlsym(vfs, program, name);
}

/* SQLite's and the library's fchmod: a watched file beside a database with a
** list has that list by the time its mode is changed. */
static int list_change_mode(int fd, mode_t mode){
  unsigned char bytes[4096];
  long length;
  if( list_watched(fd) ){
    list_mode_changes++;
    /* Not where the file is made owner-only before its list is given. */
    if( list_wanted_length>=0 && !list_fail && (mode & 077) ){
      unsigned char wanted[4096];
      length = list_read(fd, bytes, sizeof bytes);
#if defined(__APPLE__)
      memcpy(wanted, list_wanted, (size_t) list_wanted_length);
#else
      list_mask(list_wanted, wanted, list_wanted_length);
#endif
      if( length!=list_wanted_length || memcmp(bytes, wanted, (size_t) length)!=0 ){
        char where[1100];
#if defined(__APPLE__)
        if( fcntl(fd, F_GETPATH, where)!=0 ) where[0] = 0;
#else
        char link[64];
        ssize_t got;
        snprintf(link, sizeof link, "/proc/self/fd/%d", fd);
        got = readlink(link, where, sizeof where - 1);
        where[got>0 ? got : 0] = 0;
#endif
        snprintf(where + strlen(where), sizeof where - strlen(where), " [case %s, wanted %ld, read %ld, mode %o]", list_folder, list_wanted_length, length, (unsigned) mode);
        fail("a file beside the database has the database's list before its mode", where);
      }
    }
  }
#if defined(__linux__)
  if( writers_nfs4 && writers_nfs4_follow && list_watched(fd) ){
    struct stat before, after;
    int rc, known = fstat(fd, &before)==0;
    rc = list_real_fchmod(fd, mode);
    if( known && fstat(fd, &after)==0 && (after.st_mode & 0777)!=(before.st_mode & 0777) ){
      writers_nfs4_file_length = nfs4_one(writers_nfs4_file, (after.st_mode & 022) ? "GROUP@" : "OWNER@", 0x6);
    }
    return rc;
  }
#endif
  return list_real_fchmod(fd, mode);
}

/* Before the library registers: its calls for lists go through the driver. */
static void list_watch_calls(void){
  sqlite3_vfs *unix_vfs = sqlite3_vfs_find("unix");
  if( !unix_vfs ){ fail("find the unix VFS", 0); return; }
  list_real_dlsym = unix_vfs->xDlSym;
  unix_vfs->xDlSym = list_dlsym;
}

/* Gives the database at path a list past its mode that refuses "nobody" reading it. */
static int list_give_database(const char *path){
  int fd = open(path, O_RDONLY), rc;
#if defined(__APPLE__)
  unsigned char external[44 + 24], id[16];
  unsigned flags[1] = { 2 /* deny */ }, rights[1] = { 1u << 1 /* read */ };
  acl_t list;
  if( mbr_uid_to_uuid((uid_t) -2, id)!=0 ){ close(fd); return -1; }
  make_list(external, 0x012cc16d, 1, 1, id, flags, rights);
  list = acl_copy_int_native(external);
  rc = list ? acl_set_fd_np(fd, list, ACL_TYPE_EXTENDED) : -1;
  if( list ) acl_free(list);
#else
  /* Owner rw, the account 65534 nothing, group r, mask r, others r. */
  unsigned char bytes[4 + 5*8];
  const unsigned short tags[5] = { 0x01, 0x02, 0x04, 0x10, 0x20 }, rights[5] = { 6, 0, 4, 4, 4 };
  const unsigned ids[5] = { 0xffffffffu, 65534u, 0xffffffffu, 0xffffffffu, 0xffffffffu };
  memset(bytes, 0, sizeof bytes);
  bytes[0] = 2;
  for( int i=0; i<5; i++ ){
    unsigned char *at = bytes + 4 + i*8;
    at[0] = tags[i] & 0xff; at[1] = tags[i] >> 8;
    at[2] = rights[i] & 0xff; at[3] = rights[i] >> 8;
    at[4] = ids[i] & 0xff; at[5] = (ids[i] >> 8) & 0xff; at[6] = (ids[i] >> 16) & 0xff; at[7] = ids[i] >> 24;
  }
  rc = fsetxattr(fd, "system.posix_acl_access", bytes, sizeof bytes, 0);
#endif
  if( rc==0 ){
    list_wanted_length = list_read(fd, list_wanted, sizeof list_wanted);
    if( list_wanted_length<0 ) rc = -1;
  }
  close(fd);
  return rc;
}

#if defined(__APPLE__)
/* A list in the external form of COUNT entries, each its own id, flags and rights. */
static int make_entries(unsigned char *out, int count, const unsigned char ids[][16], const unsigned *flags, const unsigned *rights){
  memset(out, 0, 44);
  put_word(out, 0x012cc16d);
  put_word(out + 36, (unsigned) count);
  for( int i=0; i<count; i++ ){
    memcpy(out + 44 + i*24, ids[i], 16);
    put_word(out + 44 + i*24 + 16, flags[i]);
    put_word(out + 44 + i*24 + 20, rights[i]);
  }
  return 44 + count*24;
}

static int list_set_entries(const char *path, int count, const unsigned char ids[][16], const unsigned *flags, const unsigned *rights){
  unsigned char external[44 + 4*24];
  acl_t list;
  int fd = open(path, O_RDONLY), rc;
  make_entries(external, count, ids, flags, rights);
  list = acl_copy_int_native(external);
  rc = list && fd>=0 ? acl_set_fd_np(fd, list, ACL_TYPE_EXTENDED) : -1;
  if( list ) acl_free(list);
  if( fd>=0 ) close(fd);
  return rc;
}

/* Gives the database at path a list whose entries refuse its removal, and the
** file REFERENCE the list a file beside it is to get (list_wanted):
**   1  everyone deny delete; nobody deny read, delete      -> nobody deny read
**   2  this account allow read and write; everyone deny generic_write
**                                                          -> everyone deny the write rights but delete
**   3  this account allow read and write; everyone deny generic_all
**                                                          -> everyone deny every right but delete */
static int list_give_database_refusing_removal(const char *path, const char *reference, int kind){
  static const unsigned char everyone[16] = { 0xab, 0xcd, 0xef, 0xab, 0xcd, 0xef, 0xab, 0xcd, 0xef, 0xab, 0xcd, 0xef, 0, 0, 0, 0x0c };
  const unsigned read_rights = 0xa82u, write_rights = 0x1574u, deleting = 1u << 4;
  const unsigned own_rights = (1u << 1) | (1u << 2) | (1u << 5) | (1u << 7) | (1u << 8) | (1u << 9) | (1u << 10) | (1u << 11) | (1u << 12);
  unsigned char ids[2][16];
  unsigned flags[2] = { 2, 2 }, given[2], wanted[2];
  int fd = open(reference, O_RDWR | O_CREAT | O_EXCL, 0644);
  if( fd<0 ) return -1;
  close(fd);
  if( kind==1 ){
    if( mbr_uid_to_uuid((uid_t) -2, ids[1])!=0 ) return -1;
    memcpy(ids[0], everyone, 16);
    given[0] = deleting; given[1] = (1u << 1) | deleting;
    if( list_set_entries(path, 2, (const unsigned char (*)[16]) ids, flags, given)!=0 ) return -1;
    wanted[0] = 1u << 1;
    if( list_set_entries(reference, 1, (const unsigned char (*)[16]) ids + 1, flags + 1, wanted)!=0 ) return -1;
  }else{
    if( mbr_uid_to_uuid(geteuid(), ids[0])!=0 ) return -1;
    memcpy(ids[1], everyone, 16);
    flags[0] = 1 /* allow */;
    given[0] = own_rights; given[1] = kind==2 ? 1u << 23 : 1u << 21;
    if( list_set_entries(path, 2, (const unsigned char (*)[16]) ids, flags, given)!=0 ) return -1;
    wanted[0] = own_rights;
    wanted[1] = (kind==2 ? write_rights : read_rights | write_rights | (1u << 3)) & ~deleting;
    if( list_set_entries(reference, 2, (const unsigned char (*)[16]) ids, flags, wanted)!=0 ) return -1;
  }
  fd = open(reference, O_RDONLY);
  if( fd<0 ) return -1;
  list_wanted_length = list_read(fd, list_wanted, sizeof list_wanted);
  close(fd);
  return list_wanted_length<0 ? -1 : 0;
}
#endif

/* Makes the folder hand down to new files an entry that lets "nobody" read them. */
static int list_folder_hands_down(const char *folder){
#if defined(__APPLE__)
  unsigned char external[44 + 24], id[16];
  unsigned flags[1] = { 1 /* allow */ | (1u << 5) /* file_inherit */ }, rights[1] = { 1u << 1 };
  acl_t list;
  int fd = open(folder, O_RDONLY), rc;
  if( mbr_uid_to_uuid((uid_t) -2, id)!=0 ){ close(fd); return -1; }
  make_list(external, 0x012cc16d, 1, 1, id, flags, rights);
  list = acl_copy_int_native(external);
  rc = list ? acl_set_fd_np(fd, list, ACL_TYPE_EXTENDED) : -1;
  if( list ) acl_free(list);
  close(fd);
  return rc;
#else
  /* Default entries: owner rwx, the account 65534 r, group rx, mask rx, others rx. */
  unsigned char bytes[4 + 5*8];
  const unsigned short tags[5] = { 0x01, 0x02, 0x04, 0x10, 0x20 }, rights[5] = { 7, 4, 5, 5, 5 };
  const unsigned ids[5] = { 0xffffffffu, 65534u, 0xffffffffu, 0xffffffffu, 0xffffffffu };
  int fd = open(folder, O_RDONLY), rc;
  memset(bytes, 0, sizeof bytes);
  bytes[0] = 2;
  for( int i=0; i<5; i++ ){
    unsigned char *at = bytes + 4 + i*8;
    at[0] = tags[i] & 0xff; at[1] = tags[i] >> 8;
    at[2] = rights[i] & 0xff; at[3] = rights[i] >> 8;
    at[4] = ids[i] & 0xff; at[5] = (ids[i] >> 8) & 0xff; at[6] = (ids[i] >> 16) & 0xff; at[7] = ids[i] >> 24;
  }
  rc = fsetxattr(fd, "system.posix_acl_default", bytes, sizeof bytes, 0);
  close(fd);
  return rc;
#endif
}

/* The file at path: its mode, and whether its list is the database's (1), none (0) or another (-1). */
static int list_on(const char *path, mode_t *mode){
  unsigned char bytes[4096];
  struct stat stats;
  long length;
  int fd = open(path, O_RDONLY);
  if( fd<0 ) return -2;
  fstat(fd, &stats);
  *mode = stats.st_mode & 0777;
  length = list_read(fd, bytes, sizeof bytes);
  close(fd);
  if( length<0 ) return 0;
  return length==list_wanted_length && memcmp(bytes, list_wanted, (size_t) length)==0 ? 1 : -1;
}

static void list_missed_is(sqlite3 *copier, const char *suffix, const char *what){
  char text[1200];
  sqlite3_stmt *statement = 0;
  snprintf(text, sizeof text, "(null)");
  if( sqlite3_prepare_v2(copier, "SELECT sqlite_explorer_beside_list_missed()", -1, &statement, 0)!=SQLITE_OK ){
    fail("prepare", sqlite3_errmsg(copier));
  }else if( sqlite3_step(statement)==SQLITE_ROW && sqlite3_column_text(statement, 0) ){
    snprintf(text, sizeof text, "%s", (const char *) sqlite3_column_text(statement, 0));
  }
  sqlite3_finalize(statement);
  if( suffix==0 ? strcmp(text, "(null)")!=0
      : (strlen(text)<strlen(suffix) || strcmp(text + strlen(text) - strlen(suffix), suffix)!=0) ){
    fail(what, text);
  }
}

/* A connection to the database at path through the default VFS, in a write
** transaction that has written a page, so its journal or log is there. */
static sqlite3 *list_in_transaction(const char *path, const char *sql){
  sqlite3 *db = 0;
  char *error = 0;
  if( sqlite3_open(path, &db)!=SQLITE_OK ){ fail("open a database", path); return db; }
  if( sqlite3_exec(db, sql, 0, 0, &error)!=SQLITE_OK ) fail(sql, error);
  sqlite3_free(error);
  return db;
}

static void list_case(sqlite3 *copier, const char *directory, const char *name, int wal, int has_list,
                      int placeholder, int handed_down, int failing, int refusing_removal){
  char folder[1024], database[1024], beside[3][1100], reference[1100];
  const char *suffixes[3] = { "-journal", "-wal", "-shm" };
  sqlite3 *db;
  mode_t mode;
  int on;
  snprintf(folder, sizeof folder, "%s/lists-%s", directory, name);
  snprintf(database, sizeof database, "%s/d.db", folder);
  if( mkdir(folder, 0700)!=0 ){ fail("make a folder", folder); return; }
  if( realpath(folder, list_folder)==0 ){ fail("resolve a folder", folder); return; }
  for( int i=0; i<3; i++ ) snprintf(beside[i], sizeof beside[i], "%s%s", database, suffixes[i]);
  /* Before the database is made: its own journal is made beside it, without a list. */
  list_wanted_length = -1;
  make_database(database, wal ? "PRAGMA journal_mode = WAL; CREATE TABLE t (v); INSERT INTO t VALUES (1)"
                              : "CREATE TABLE t (v); INSERT INTO t VALUES (1)");
  chmod(database, 0644);
  snprintf(reference, sizeof reference, "%s/reference", folder);
#if defined(__APPLE__)
  if( refusing_removal && list_give_database_refusing_removal(database, reference, refusing_removal)!=0 ){
    fail("give the database a list that refuses its removal", strerror(errno));
    return;
  }
#else
  (void) refusing_removal;
#endif
  if( has_list && !refusing_removal && list_give_database(database)!=0 ){ fail("give the database a list", strerror(errno)); return; }
  if( handed_down && list_folder_hands_down(folder)!=0 ){ fail("make the folder hand down an entry", strerror(errno)); return; }
  if( placeholder ){
    int fd = open(beside[0], O_RDWR | O_CREAT | O_EXCL, 0600);
    if( fd<0 ) fail("make an empty journal", beside[0]);
    else{
      /* 2: with the database's mode, and what the folder hands down. */
      if( placeholder==2 && fchmod(fd, 0644)!=0 ) fail("give an empty journal the database's mode", beside[0]);
      close(fd);
    }
  }
  list_sets = list_mode_changes = list_born_with_entries = 0;
  list_fail = failing;
  list_missed_is(copier, 0, "nothing missed before");
  db = list_in_transaction(database, "BEGIN; UPDATE t SET v = v + 1");
  for( int i=0; i<(wal ? 3 : 1); i++ ){
    int index = wal ? i : 0;
    if( wal && index==0 ) continue;
    on = list_on(beside[index], &mode);
    if( on==-2 ){ fail("a file beside the database during a write", beside[index]); continue; }
    if( mode!=0644 ) fail("a file beside the database has the database's mode", beside[index]);
    if( has_list && !failing && on!=1 ) fail("a file beside the database has the database's list", beside[index]);
    if( (!has_list || failing) && on!=0 ) fail("a file beside the database without its list has none, also where its folder hands one down", beside[index]);
  }
  if( list_born_with_entries ) fail("a file beside the database is made with nothing handed down", 0);
  if( !has_list && !placeholder && list_sets ) fail("a database without a list: no list is given to its files", 0);
  if( has_list && !failing && list_sets!=(wal ? 2 : 1) ) fail("each file beside the database gets the list once", 0);
  if( failing ) list_missed_is(copier, wal ? "/d.db-shm" : "/d.db-journal", "a file made without the database's list is named");
  else list_missed_is(copier, 0, "nothing missed");
  list_missed_is(copier, 0, "a missed list is named once");
  exec_or_fail(db, "COMMIT");
  sqlite3_close(db);
  list_fail = 0;
  for( int i=0; i<3; i++ ){
    if( access(beside[i], F_OK)==0 ) fail("a file beside the database is removed once its last connection closes", beside[i]);
  }
#if defined(__APPLE__)
  /* The folder can be removed again, also where a file beside the database was left. */
  if( refusing_removal ){
    acl_t none = acl_init(0);
    if( !none || acl_set_file(database, ACL_TYPE_EXTENDED, none)!=0 ) fail("take the list off the database", database);
    for( int i=0; none && i<3; i++ ){
      if( access(beside[i], F_OK)==0 ) acl_set_file(beside[i], ACL_TYPE_EXTENDED, none);
    }
    if( none ) acl_free(none);
  }
#endif
}

/* What sqlite_explorer_beside_rights_missed() says: NULL where `suffix` is
** 0, else a name ending in `suffix`, a tab and words holding `words`. */
static void rights_missed_is(sqlite3 *copier, const char *suffix, const char *words, const char *what){
  char text[1600];
  sqlite3_stmt *statement = 0;
  const char *tab;
  snprintf(text, sizeof text, "(null)");
  if( sqlite3_prepare_v2(copier, "SELECT sqlite_explorer_beside_rights_missed()", -1, &statement, 0)!=SQLITE_OK ){
    fail("prepare", sqlite3_errmsg(copier));
  }else if( sqlite3_step(statement)==SQLITE_ROW && sqlite3_column_text(statement, 0) ){
    snprintf(text, sizeof text, "%s", (const char *) sqlite3_column_text(statement, 0));
  }
  sqlite3_finalize(statement);
  tab = strchr(text, '\t');
  if( suffix==0 ){
    if( strcmp(text, "(null)")!=0 ) fail(what, text);
  }else if( !tab || tab - text < (long) strlen(suffix) || strncmp(tab - strlen(suffix), suffix, strlen(suffix))!=0 || !strstr(tab, words) ){
    fail(what, text);
  }
}

/* fstat and fchown for the library while a group case runs: with
** group_fake set a watched file reads as of another group than its own, and
** with 2 its group cannot be changed. */
static int group_fake, group_changes;
static int (*group_real_fstat)(int, struct stat *);
static int (*group_real_fchown)(int, uid_t, gid_t);
static int group_fstat(int fd, struct stat *stats){
  int rc = group_real_fstat(fd, stats);
  if( rc==0 && group_fake && S_ISREG(stats->st_mode) && list_watched(fd) ) stats->st_gid += 1;
  return rc;
}
static int group_fchown(int fd, uid_t owner, gid_t group){
  /* The library's call: SQLite's own (as root) gives an owner too. */
  if( owner==(uid_t) -1 && list_watched(fd) ){
    group_changes++;
    if( group_fake==2 ){ errno = EPERM; return -1; }
  }
  return group_real_fchown(fd, owner, group);
}

/* A database of mode 0644 without a list, in a write transaction; its
** journal, or its log and log index, are then looked at: their mode, their
** group, and what the library says. `fake`: 0
** none, 1 the files beside read as of another group, 2 and that group cannot
** be changed. `group`: where not -1, the database's group. */
static void group_case(sqlite3 *copier, const char *directory, const char *name, int wal, int fake, gid_t group){
  char folder[1024], database[1024], beside[3][1100];
  const char *suffixes[3] = { "-journal", "-wal", "-shm" };
  sqlite3_vfs *unix_vfs = sqlite3_vfs_find("unix");
  sqlite3 *db;
  struct stat stats;
  snprintf(folder, sizeof folder, "%s/group-%s", directory, name);
  snprintf(database, sizeof database, "%s/d.db", folder);
  if( !unix_vfs || mkdir(folder, 0700)!=0 || realpath(folder, list_folder)==0 ){ fail("make a folder", folder); return; }
  for( int i=0; i<3; i++ ) snprintf(beside[i], sizeof beside[i], "%s%s", database, suffixes[i]);
  list_wanted_length = -1;
  make_database(database, wal ? "PRAGMA journal_mode = WAL; CREATE TABLE t (v); INSERT INTO t VALUES (1)"
                              : "CREATE TABLE t (v); INSERT INTO t VALUES (1)");
  chmod(database, 0644);
  if( group!=(gid_t) -1 && chown(database, (uid_t) -1, group)!=0 ){ fail("give the database another group", strerror(errno)); return; }
  if( stat(database, &stats)!=0 ){ fail("stat the database", database); return; }
  group_real_fstat = (int (*)(int, struct stat *)) unix_vfs->xGetSystemCall(unix_vfs, "fstat");
  group_real_fchown = (int (*)(int, uid_t, gid_t)) unix_vfs->xGetSystemCall(unix_vfs, "fchown");
  unix_vfs->xSetSystemCall(unix_vfs, "fstat", (sqlite3_syscall_ptr) group_fstat);
  unix_vfs->xSetSystemCall(unix_vfs, "fchown", (sqlite3_syscall_ptr) group_fchown);
  group_fake = fake;
  group_changes = 0;
  rights_missed_is(copier, 0, 0, "nothing said before a group case");
  db = list_in_transaction(database, "BEGIN; UPDATE t SET v = v + 1");
  group_fake = 0;
  if( fake && group_changes<(wal ? 2 : 1) ) fail("a file beside the database read as of another group is given the database's group", database);
  for( int i=wal ? 1 : 0; i<(wal ? 3 : 1); i++ ){
    struct stat file;
    if( stat(beside[i], &file)!=0 ){ fail("a file beside the database during a write", beside[i]); continue; }
    if( fake==2 ){
      if( (file.st_mode & 0777)!=0604 ) fail("a file beside the database that cannot be given its group gives that group nothing", beside[i]);
    }else{
      if( (file.st_mode & 0777)!=0644 ) fail("a file beside the database has the database's mode", beside[i]);
      if( file.st_gid!=stats.st_gid ) fail("a file beside the database has the database's group", beside[i]);
    }
  }
  if( fake==2 ) rights_missed_is(copier, wal ? "/d.db-shm" : "/d.db-journal", "could not be given the database's group", "a file that cannot be given the database's group is named");
  else rights_missed_is(copier, 0, 0, "a file given the database's group is not named");
  exec_or_fail(db, "COMMIT");
  sqlite3_close(db);
  unix_vfs->xSetSystemCall(unix_vfs, "fstat", (sqlite3_syscall_ptr) group_real_fstat);
  unix_vfs->xSetSystemCall(unix_vfs, "fchown", (sqlite3_syscall_ptr) group_real_fchown);
}

static void group_checks(sqlite3 *copier, const char *directory){
  gid_t groups[64], other = (gid_t) -1;
  struct stat folder;
  int count = getgroups(64, groups);
  /* What earlier checks left: beside_checks reads its database as of a group this account is not in. */
  sqlite3_exec(copier, "SELECT sqlite_explorer_beside_rights_missed()", 0, 0, 0);
  group_case(copier, directory, "given", 0, 1, (gid_t) -1);
  group_case(copier, directory, "refused", 0, 2, (gid_t) -1);
  group_case(copier, directory, "refused-log", 1, 2, (gid_t) -1);
  /* A real group of this account's other than the one a file made in the folder gets (macOS: the folder's). */
  if( stat(directory, &folder)!=0 ){ fail("stat a folder", directory); return; }
  for( int i=0; i<count; i++ ){
    if( groups[i]!=folder.st_gid && groups[i]!=getegid() ){ other = groups[i]; break; }
  }
#if defined(__APPLE__)
  if( other==(gid_t) -1 ) fail("find a second group of this account's", 0);
  else group_case(copier, directory, "real", 0, 0, other);
#else
  /* Root may give any group; another account here may have no second one. */
  if( geteuid()==0 ) group_case(copier, directory, "real", 0, 0, 4242);
  else if( other!=(gid_t) -1 ) group_case(copier, directory, "real", 0, 0, other);
  /* Where what a default ACL gave the journal cannot be taken off, its group class gets nothing. */
  {
    char folder[1024], database[1100], journal[1200];
    sqlite3 *db;
    mode_t mode;
    snprintf(folder, sizeof folder, "%s/group-kept", directory);
    snprintf(database, sizeof database, "%s/d.db", folder);
    snprintf(journal, sizeof journal, "%s-journal", database);
    if( mkdir(folder, 0700)!=0 || realpath(folder, list_folder)==0 ){ fail("make a folder", folder); return; }
    list_wanted_length = -1;
    make_database(database, "CREATE TABLE t (v); INSERT INTO t VALUES (1)");
    chmod(database, 0644);
    if( list_folder_hands_down(folder)!=0 ){ fail("make the folder hand down an entry", strerror(errno)); return; }
    list_remove_fail = 1;
    db = list_in_transaction(database, "BEGIN; UPDATE t SET v = v + 1");
    list_remove_fail = 0;
    if( list_on(journal, &mode)==-2 ) fail("a file beside the database during a write", journal);
    else if( mode!=0604 ) fail("a file beside the database that keeps what its folder hands down gives its group class nothing", journal);
    rights_missed_is(copier, "/d.db-journal", "could not be taken off", "a file that keeps what its folder hands down is named");
    exec_or_fail(db, "COMMIT");
    sqlite3_close(db);
  }
#endif
}

#if defined(__linux__)
#include <sys/mman.h>
#include <sys/vfs.h>
#include <sys/wait.h>
/*
** On tmpfs the kernel gives a file the mode an access ACL implies before the
** ACL is in place. Root: three processes of the account 65534, which the
** database's list refuses, try to open its journal while transactions make
** it again and again; none of them may.
*/
static void list_while_given_checks(void){
  char folder[256], database[300], journal[320];
  struct statfs volume;
  volatile long *opened;
  pid_t readers[3];
  sqlite3 *db = 0;
  long total = 0;
  if( geteuid()!=0 || statfs("/dev/shm", &volume)!=0 || volume.f_type!=0x01021994 /* TMPFS_MAGIC */ ) return;
  snprintf(folder, sizeof folder, "/dev/shm/sqlite-explorer-given-%d", (int) getpid());
  snprintf(database, sizeof database, "%s/r.db", folder);
  snprintf(journal, sizeof journal, "%s-journal", database);
  if( mkdir(folder, 0755)!=0 || chmod(folder, 0755)!=0 ){ fail("make a folder on tmpfs", folder); return; }
  list_folder[0] = 0;
  make_database(database, "CREATE TABLE t (v); INSERT INTO t VALUES (1)");
  chmod(database, 0644);
  if( list_give_database(database)!=0 ){ fail("give the database a list", strerror(errno)); return; }
  opened = mmap(0, 4096, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
  if( opened==MAP_FAILED ){ fail("share a page", strerror(errno)); return; }
  for( int i=0; i<3; i++ ){
    readers[i] = fork();
    if( readers[i]==0 ){
      long got = 0;
      if( setgid(65534)!=0 || setuid(65534)!=0 ) _exit(2);
      while( !opened[0] ){
        int fd = open(journal, O_RDONLY);
        if( fd>=0 ){ got++; close(fd); }
      }
      opened[1 + i] = got;
      _exit(0);
    }
  }
  if( sqlite3_open(database, &db)!=SQLITE_OK ) fail("open the database", database);
  for( int i=0; i<5000; i++ ) exec_or_fail(db, "BEGIN; UPDATE t SET v = v + 1; COMMIT");
  sqlite3_close(db);
  opened[0] = 1;
  for( int i=0; i<3; i++ ){
    waitpid(readers[i], 0, 0);
    total += opened[1 + i];
  }
  if( total ){
    char text[64];
    snprintf(text, sizeof text, "%ld opens", total);
    fail("no other account opens a file beside a database while it is given the database's list (tmpfs)", text);
  }
  munmap((void *) opened, 4096);
  unlink(journal);
  unlink(database);
  rmdir(folder);
}
#endif

/*
** Who may change a file beside a database, against who may change the
** database (writers_beyond in query-plan.c): a journal, log or log index that
** lets an account change it that the database does not let change the
** database is replaced where it holds nothing SQLite would recover, and
** refused otherwise (8). The files the library makes, and narrower ones,
** are used. Modes and lists model the accounts; fstat models another group.
*/
static unsigned long long file_hash(const char *path){
  unsigned long long hash = 1469598103934665603ull;
  FILE *file = fopen(path, "rb");
  int c;
  if( !file ) return 0;
  while( (c = fgetc(file))!=EOF ) hash = (hash ^ (unsigned) c) * 1099511628211ull;
  fclose(file);
  return hash;
}

static void be32(unsigned char *at, unsigned value){
  at[0] = (unsigned char) (value >> 24); at[1] = (unsigned char) (value >> 16);
  at[2] = (unsigned char) (value >> 8); at[3] = (unsigned char) value;
}

/* A journal SQLite plays back into the database at path: one record of its
** page 2 with a byte of the page's free space changed, its checksum right. */
static void make_hot_journal(const char *journal, const char *database, mode_t mode){
  static const unsigned char magic[8] = { 0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7 };
  static unsigned char record[4 + 65536 + 4];
  unsigned char head[100], header[512];
  unsigned size, pages, sum = 0x2468ace0u;
  int fd = open(database, O_RDONLY), out;
  if( fd<0 || pread(fd, head, 100, 0)!=100 ){ fail("read a database's header", database); if( fd>=0 ) close(fd); return; }
  size = (unsigned) (head[16] << 8 | head[17]);
  if( size==1 ) size = 65536;
  pages = (unsigned) head[28] << 24 | (unsigned) head[29] << 16 | (unsigned) head[30] << 8 | head[31];
  be32(record, 2);
  if( pread(fd, record + 4, size, size)!=(ssize_t) size ){ fail("read a database's second page", database); close(fd); return; }
  close(fd);
  record[4 + size / 2] ^= 0x5a;
  for( unsigned at=size - 200; at>0 && at<size; at-=200 ) sum += record[4 + at];
  be32(record + 4 + size, sum);
  memset(header, 0, sizeof header);
  memcpy(header, magic, 8);
  be32(header + 8, 1);
  be32(header + 12, 0x2468ace0u);
  be32(header + 16, pages);
  be32(header + 20, 512);
  be32(header + 24, size);
  unlink(journal);
  out = open(journal, O_WRONLY | O_CREAT | O_EXCL, 0600);
  if( out<0 || write(out, header, 512)!=512 || write(out, record, 8 + size)!=(ssize_t) (8 + size) || fchmod(out, mode)!=0 ){
    fail("make a journal", journal);
  }
  if( out>=0 ) close(out);
}

/* A read of the database beside the journal make_hot_journal made: played
** back (used), or refused for who may change it (8) with the journal kept. */
static void hot_is(sqlite3 *copier, const char *database, const char *journal, int used, const char *what){
  unsigned long long before = file_hash(database), kept = file_hash(journal);
  int rc = run_on(database, "SELECT count(*) FROM t");
  if( used ){
    if( rc!=SQLITE_OK ) fail(what, sqlite3_errstr(rc));
    refused_is(copier, 0, 0, what);
    if( file_hash(database)==before ) fail(what, "the journal was not played back");
  }else{
    if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail(what, sqlite3_errstr(rc));
    refused_is(copier, '8', "/d.db-journal", what);
    if( file_hash(database)!=before ) fail(what, "the database changed");
    if( file_hash(journal)!=kept ) fail(what, "the journal changed");
  }
  beside_replaced_is(copier, 0, 0, what);
  unlink(journal);
}

/* A folder writers-NAME holding the database d.db of mode MODE, and the names beside it. */
static void writers_folder(const char *directory, const char *name, int wal, mode_t mode, char *database, char *journal, char *log, char *index){
  char folder[1024];
  snprintf(folder, sizeof folder, "%s/writers-%s", directory, name);
  if( mkdir(folder, 0700)!=0 || realpath(folder, list_folder)==0 ){ fail("make a folder", folder); return; }
  snprintf(database, 1100, "%s/d.db", list_folder);
  snprintf(journal, 1100, "%s-journal", database);
  snprintf(log, 1100, "%s-wal", database);
  snprintf(index, 1100, "%s-shm", database);
  list_wanted_length = -1;
  make_database(database, wal ? "PRAGMA journal_mode = WAL; CREATE TABLE t (v); INSERT INTO t VALUES (1)"
                              : "CREATE TABLE t (v); INSERT INTO t VALUES (1)");
  chmod(database, mode);
}

/* A log of the WAL database at path with frames past its pages, and its log
** index, both left there: written through the unix VFS, without a checkpoint
** at the close. */
static void leave_frames(const char *database){
  sqlite3 *db = 0;
  if( sqlite3_open_v2(database, &db, SQLITE_OPEN_READWRITE, "unix")!=SQLITE_OK ){ fail("open a database", database); return; }
  sqlite3_db_config(db, SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, 1, (int *) 0);
  exec_or_fail(db, "UPDATE t SET v = 2");
  sqlite3_close(db);
}

#if defined(__linux__)
/* Sets the access ACL of the file at path: entries of tag, rights and id in the kernel's order. */
static int set_access(const char *path, int count, const unsigned short *tags, const unsigned short *rights, const unsigned *ids){
  unsigned char bytes[4 + 8*8];
  int fd = open(path, O_RDONLY), rc;
  memset(bytes, 0, sizeof bytes);
  bytes[0] = 2;
  for( int i=0; i<count; i++ ){
    unsigned char *at = bytes + 4 + i*8;
    at[0] = tags[i] & 0xff; at[1] = tags[i] >> 8;
    at[2] = rights[i] & 0xff; at[3] = rights[i] >> 8;
    at[4] = ids[i] & 0xff; at[5] = (ids[i] >> 8) & 0xff; at[6] = (ids[i] >> 16) & 0xff; at[7] = ids[i] >> 24;
  }
  rc = fd>=0 ? fsetxattr(fd, "system.posix_acl_access", bytes, (size_t) (4 + 8*count), 0) : -1;
  if( fd>=0 ) close(fd);
  return rc;
}

/* An NFSv4 list as the client gives it (system.nfs4_acl): one allow entry for WHO with RIGHTS. */
static long nfs4_one(unsigned char *out, const char *who, unsigned rights){
  long length = (long) strlen(who), padded = (length + 3) / 4 * 4;
  memset(out, 0, (size_t) (20 + padded));
  be32(out, 1);
  be32(out + 4, 0);
  be32(out + 8, 0);
  be32(out + 12, rights);
  be32(out + 16, (unsigned) length);
  memcpy(out + 20, who, (size_t) length);
  return 20 + padded;
}
#endif

/* What sqlite_explorer_private_groups answers for `ids` (NULL: SQL NULL; `length`
** as for sqlite3_bind_text), or -2 where it gives no whole number. */
static int private_groups_set(sqlite3 *copier, const char *ids, int length){
  sqlite3_stmt *statement = 0;
  int answer = -2;
  if( sqlite3_prepare_v2(copier, "SELECT sqlite_explorer_private_groups(?)", -1, &statement, 0)==SQLITE_OK ){
    if( ids ) sqlite3_bind_text(statement, 1, ids, length, SQLITE_TRANSIENT);
    if( sqlite3_step(statement)==SQLITE_ROW && sqlite3_column_type(statement, 0)==SQLITE_INTEGER ) answer = sqlite3_column_int(statement, 0);
  }
  sqlite3_finalize(statement);
  return answer;
}

/* The accounts whose id is also a group no other account is in: each text the
** function takes, with how many it keeps, and each it refuses, which then
** leaves none. */
static void private_groups_checks(sqlite3 *copier){
  static const struct { const char *ids; int length; int answer; } cases[] = {
    { "", -1, 0 }, { "0", -1, 1 }, { "1,2,4294967295", -1, 3 },
    { "1,,2", -1, -1 }, { "1,a", -1, -1 }, { " 1", -1, -1 }, { "1 ", -1, -1 }, { "+1", -1, -1 }, { "-1", -1, -1 },
    { "1;2", -1, -1 }, { "1,", -1, -1 }, { ",1", -1, -1 }, { "4294967296", -1, -1 }, { "99999999999999999999", -1, -1 },
    { "1\0002", 3, -1 },
  };
  char *many = sqlite3_malloc(4097 * 6);
  char what[160];
  int answer;
  for( unsigned c=0; c<sizeof cases / sizeof cases[0]; c++ ){
    answer = private_groups_set(copier, cases[c].ids, cases[c].length);
    snprintf(what, sizeof what, "the private groups \"%s\" answer %d where %d is wanted", cases[c].ids, answer, cases[c].answer);
    if( answer!=cases[c].answer ) fail(what, 0);
  }
  if( (answer = private_groups_set(copier, 0, -1))!=-1 ) fail("no private groups given as NULL", 0);
  {
    sqlite3_stmt *statement = 0;
    answer = -2;
    if( sqlite3_prepare_v2(copier, "SELECT sqlite_explorer_private_groups(4242)", -1, &statement, 0)==SQLITE_OK
        && sqlite3_step(statement)==SQLITE_ROW ) answer = sqlite3_column_int(statement, 0);
    sqlite3_finalize(statement);
    if( answer!=-1 ) fail("private groups given as a number are refused", 0);
  }
  if( !many ){ fail("room for many ids", 0); return; }
  for( int count=4096; count<=4097; count++ ){
    size_t at = 0, room = 4097 * 6;
    for( int id=0; id<count; id++ ){
      int wrote = snprintf(many + at, room - at, id ? ",%d" : "%d", id + 1000);
      if( wrote<0 || (size_t) wrote>=room - at ){ fail("room for many ids", 0); break; }
      at += (size_t) wrote;
    }
    answer = private_groups_set(copier, many, -1);
    if( answer!=(count==4096 ? 4096 : -1) ) fail(count==4096 ? "4,096 private groups are kept" : "4,097 private groups are refused", 0);
  }
  sqlite3_free(many);
  if( private_groups_set(copier, "", -1)!=0 ) fail("no private groups", 0);
}

static void writers_checks(sqlite3 *copier, const char *directory){
  char database[1100], journal[1100], log[1100], index[1100];
  sqlite3_vfs *unix_vfs = sqlite3_vfs_find("unix");
  struct stat stats;
  sqlite3 *db;
  int rc;
  if( !unix_vfs ){ fail("find the unix VFS", 0); return; }
  fake_stats(unix_vfs);
  hook_fcntl(unix_vfs);
  sqlite3_exec(copier, "SELECT sqlite_explorer_refused_file(), sqlite_explorer_beside_replaced()", 0, 0, 0);
  private_groups_checks(copier);

  /* A journal SQLite would play back: by its mode and group. */
  writers_folder(directory, "mode", 0, 0644, database, journal, log, index);
  make_hot_journal(journal, database, 0644);
  hot_is(copier, database, journal, 1, "a journal its mode lets no other account change is played back (control)");
  make_hot_journal(journal, database, 0600);
  hot_is(copier, database, journal, 1, "a journal only its owner may change is played back (control)");
  make_hot_journal(journal, database, 0666);
  hot_is(copier, database, journal, 0, "a journal everyone may change beside a database only its owner may is refused");
  make_hot_journal(journal, database, 0664);
  hot_is(copier, database, journal, 0, "a journal its group may change beside a database only its owner may is refused");
  chmod(database, 0664);
  make_hot_journal(journal, database, 0664);
  hot_is(copier, database, journal, 1, "a journal its group may change beside a database the same group may is played back (control)");
  make_hot_journal(journal, database, 0664);
  group_inode = inode_of(journal);
  group_gid = 4243;
  hot_is(copier, database, journal, 0, "a journal its group may change, of another group than the database's, is refused");
  /* Everyone may change it: an account in the database's group then may too. */
  chmod(database, 0646);
  make_hot_journal(journal, database, 0606);
  group_inode = inode_of(journal);
  hot_is(copier, database, journal, 0, "a journal everyone may change, of another group, beside a database its group may not change is refused");
  chmod(database, 0666);
  make_hot_journal(journal, database, 0606);
  group_inode = inode_of(journal);
  hot_is(copier, database, journal, 1, "a journal everyone may change, of another group, beside a database everyone may change is played back (control)");
  group_inode = 0;

  /* A journal that holds nothing to recover: replaced, its owner said, the edit made. */
  chmod(database, 0644);
  make_zeroed(journal, 512);
  chmod(journal, 0666);
  {
    ino_t theirs = inode_of(journal);
    rc = run_on(database, "UPDATE t SET v = 2");
    if( rc!=SQLITE_OK ) fail("an edit beside a finished journal everyone may change", sqlite3_errstr(rc));
    uid_replaced_is(copier, "/d.db-journal", (unsigned) geteuid(), "a finished journal everyone may change is replaced, and said");
    refused_is(copier, 0, 0, "nothing refused where a journal was replaced");
    if( inode_of(journal)==theirs ) fail("a finished journal everyone may change is no longer at its name", journal);
    if( value_of(database)!=2 ) fail("the edit beside a replaced journal", 0);
  }
  /* Empty, and open to write elsewhere: replaced, not made narrower where it is. */
  make_zeroed(journal, 0);
  chmod(journal, 0666);
  {
    int held = open(journal, O_WRONLY);
    db = list_in_transaction(database, "BEGIN; UPDATE t SET v = 3");
    if( held<0 || fstat(held, &stats)!=0 || stats.st_nlink!=0 ) fail("an empty journal everyone may change is replaced, not used with a narrower mode", journal);
    exec_or_fail(db, "COMMIT");
    sqlite3_close(db);
    if( held>=0 ) close(held);
    uid_replaced_is(copier, "/d.db-journal", (unsigned) geteuid(), "an empty journal everyone may change is replaced, and said");
  }

  /* The library's own files, used again: a persistent journal, one whose
  ** group cannot be given, one whose list cannot be given. */
  for( int listed=0; listed<2; listed++ ){
    writers_folder(directory, listed ? "own-listed" : "own", 0, 0664, database, journal, log, index);
    if( listed && list_give_database(database)!=0 ){ fail("give the database a list", strerror(errno)); continue; }
    /* Its group may write it (on Linux the list's mask). */
    chmod(database, 0664);
    if( sqlite3_open(database, &db)!=SQLITE_OK ) fail("open a database", database);
    exec_or_fail(db, "PRAGMA journal_mode = PERSIST");
    for( int round=0; round<3; round++ ) exec_or_fail(db, "BEGIN; UPDATE t SET v = v + 1; COMMIT");
    sqlite3_close(db);
    if( run_on(database, "UPDATE t SET v = v + 1")!=SQLITE_OK ) fail("an edit beside this library's persistent journal", database);
    beside_replaced_is(copier, 0, 0, "this library's persistent journal is used again");
    refused_is(copier, 0, 0, "this library's persistent journal is not refused");
    unlink(journal);
  }
  {
    int (*was_fstat)(int, struct stat *) = (int (*)(int, struct stat *)) unix_vfs->xGetSystemCall(unix_vfs, "fstat");
    int (*was_fchown)(int, uid_t, gid_t) = (int (*)(int, uid_t, gid_t)) unix_vfs->xGetSystemCall(unix_vfs, "fchown");
    mode_t mode;
    writers_folder(directory, "own-groupless", 0, 0646, database, journal, log, index);
    group_real_fstat = was_fstat;
    group_real_fchown = was_fchown;
    unix_vfs->xSetSystemCall(unix_vfs, "fstat", (sqlite3_syscall_ptr) group_fstat);
    unix_vfs->xSetSystemCall(unix_vfs, "fchown", (sqlite3_syscall_ptr) group_fchown);
    group_fake = 2;
    if( sqlite3_open(database, &db)!=SQLITE_OK ) fail("open a database", database);
    exec_or_fail(db, "PRAGMA journal_mode = PERSIST");
    exec_or_fail(db, "BEGIN; UPDATE t SET v = v + 1");
    if( list_on(journal, &mode)==-2 || mode!=0604 ) fail("a journal without the database's group gives everyone no more than the database's group", journal);
    exec_or_fail(db, "COMMIT");
    exec_or_fail(db, "BEGIN; UPDATE t SET v = v + 1; COMMIT");
    sqlite3_close(db);
    group_fake = 0;
    unix_vfs->xSetSystemCall(unix_vfs, "fstat", (sqlite3_syscall_ptr) was_fstat);
    unix_vfs->xSetSystemCall(unix_vfs, "fchown", (sqlite3_syscall_ptr) was_fchown);
    beside_replaced_is(copier, 0, 0, "a journal without the database's group is used again");
    refused_is(copier, 0, 0, "a journal without the database's group is not refused");
    sqlite3_exec(copier, "SELECT sqlite_explorer_beside_rights_missed()", 0, 0, 0);
    unlink(journal);
  }
  {
    mode_t mode;
    writers_folder(directory, "own-missed", 0, 0664, database, journal, log, index);
    if( list_give_database(database)!=0 ){ fail("give the database a list", strerror(errno)); return; }
    chmod(database, 0664);
    list_wanted_length = -1;
    list_fail = 1;
    if( sqlite3_open(database, &db)!=SQLITE_OK ) fail("open a database", database);
    exec_or_fail(db, "PRAGMA journal_mode = PERSIST");
    exec_or_fail(db, "BEGIN; UPDATE t SET v = v + 1");
    if( list_on(journal, &mode)==-2 || mode!=0644 ) fail("a journal without the database's list lets no account but its owner change it", journal);
    exec_or_fail(db, "COMMIT");
    list_fail = 0;
    exec_or_fail(db, "BEGIN; UPDATE t SET v = v + 1; COMMIT");
    sqlite3_close(db);
    beside_replaced_is(copier, 0, 0, "a journal without the database's list is used again");
    refused_is(copier, 0, 0, "a journal without the database's list is not refused");
    sqlite3_exec(copier, "SELECT sqlite_explorer_beside_list_missed()", 0, 0, 0);
    unlink(journal);
  }
  /* Narrower than a database with a list: used. */
  writers_folder(directory, "narrow", 0, 0664, database, journal, log, index);
  if( list_give_database(database)!=0 ){ fail("give the database a list", strerror(errno)); return; }
  list_wanted_length = -1;
  make_hot_journal(journal, database, 0600);
  hot_is(copier, database, journal, 1, "a journal only its owner may change beside a database with a list is played back");

  /* A log: with frames refused, without replaced; and its log index. */
  for( int frames=0; frames<2; frames++ ){
    writers_folder(directory, frames ? "log-frames" : "log-none", 1, 0644, database, journal, log, index);
    if( frames ){
      leave_frames(database);
      if( value_of(database)!=2 ) fail("a log with frames is read (control)", log);
      chmod(log, 0666);
      {
        unsigned long long kept = file_hash(log);
        rc = run_on(database, "SELECT v FROM t");
        if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("a log with frames everyone may change is refused", sqlite3_errstr(rc));
        refused_is(copier, '8', "/d.db-wal", "the refusal names the log everyone may change");
        if( file_hash(log)!=kept ) fail("a log with frames everyone may change stays as it was", log);
      }
      chmod(log, 0644);
      if( value_of(database)!=2 ) fail("a log with frames only its owner may change is read", log);
      chmod(index, 0666);
      /* By a connection that may write: one opened read-only cannot take the lock a replacement takes. */
      rc = run_on(database, "SELECT v FROM t");
      if( rc!=SQLITE_OK || value_of(database)!=2 ) fail("a log index everyone may change beside a log with frames is replaced", sqlite3_errstr(rc));
      uid_replaced_is(copier, "/d.db-shm", (unsigned) geteuid(), "a log index everyone may change is replaced, and said");
      /* Beside a connection of another process, which refuses the lock a replacement takes. */
      chmod(index, 0664);
      refused_exclusive = 1;
      rc = run_on(database, "SELECT v FROM t");
      refused_exclusive = 0;
      if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("a log index its group may change beside a connection of another process is refused", sqlite3_errstr(rc));
      refused_is(copier, '8', "/d.db-shm", "the refusal names the log index its group may change");
    }else{
      make_file(log, 100);
      chmod(log, 0666);
      rc = run_on(database, "SELECT v FROM t");
      if( rc!=SQLITE_OK ) fail("a read beside a log without frames everyone may change", sqlite3_errstr(rc));
      uid_replaced_is(copier, "/d.db-wal", (unsigned) geteuid(), "a log without frames everyone may change is replaced, and said");
    }
    unlink(log);
    unlink(index);
  }
  /* The library's own log and log index, opened again by a second connection. */
  {
    sqlite3 *second = 0;
    writers_folder(directory, "own-log", 1, 0664, database, journal, log, index);
    if( list_give_database(database)!=0 ){ fail("give the database a list", strerror(errno)); return; }
    chmod(database, 0664);
    list_wanted_length = -1;
    db = list_in_transaction(database, "BEGIN; UPDATE t SET v = v + 1");
    exec_or_fail(db, "COMMIT");
    if( sqlite3_open(database, &second)!=SQLITE_OK ) fail("open a second connection", database);
    exec_or_fail(second, "SELECT v FROM t");
    sqlite3_close(second);
    sqlite3_close(db);
    beside_replaced_is(copier, 0, 0, "this library's log and log index are used again");
    refused_is(copier, 0, 0, "this library's log and log index are not refused");
  }

  /* Unread: a journal whose list, or whose database's list, cannot be read is refused. */
  writers_folder(directory, "unread", 0, 0664, database, journal, log, index);
  make_hot_journal(journal, database, 0644);
  writers_unread = 1;
  hot_is(copier, database, journal, 0, "a journal whose list cannot be read is refused");
  writers_unread = 0;
  make_hot_journal(journal, database, 0644);
  hot_is(copier, database, journal, 1, "a journal whose list is read is played back (control)");
  make_hot_journal(journal, database, 0664);
  writers_unread = 2;
  hot_is(copier, database, journal, 0, "a journal its group may change beside a database whose list cannot be read is refused");
  writers_unread = 0;
  make_hot_journal(journal, database, 0664);
  hot_is(copier, database, journal, 1, "a journal its group may change beside a database whose list is read is played back (control)");

  /* Two databases go by the name, the file at the path replaced while the
  ** first stays open: a journal is used only where each lets write it every
  ** account the journal lets. Both orders. */
  for( int order=0; order<2; order++ ){
    sqlite3 *first = 0;
    char moved[1200];
    writers_folder(directory, order ? "two-narrow-first" : "two-wide-first", 0, 0644, database, journal, log, index);
    chmod(database, order ? 0644 : 0666);
    if( sqlite3_open(database, &first)!=SQLITE_OK ) fail("open a database", database);
    exec_or_fail(first, "SELECT v FROM t");
    snprintf(moved, sizeof moved, "%s.moved", database);
    if( rename(database, moved)!=0 ) fail("move a database aside", moved);
    make_database(database, "CREATE TABLE t (v); INSERT INTO t VALUES (1)");
    chmod(database, order ? 0666 : 0644);
    make_hot_journal(journal, database, 0666);
    hot_is(copier, database, journal, 0, order ? "a journal everyone may change, beside a database everyone may change while another of its name only its owner may is open, is refused"
                                               : "a journal everyone may change, beside a database only its owner may while another of its name everyone may is open, is refused");
    sqlite3_close(first);
    unlink(moved);
  }

  /* The library's own journal beside a database of its group: everyone gets what the database gives everyone. */
  {
    mode_t mode;
    writers_folder(directory, "own-everyone", 0, 0646, database, journal, log, index);
    if( sqlite3_open(database, &db)!=SQLITE_OK ) fail("open a database", database);
    exec_or_fail(db, "PRAGMA journal_mode = PERSIST");
    exec_or_fail(db, "BEGIN; UPDATE t SET v = v + 1");
    if( list_on(journal, &mode)==-2 || mode!=0646 ) fail("a journal with the database's group gets what the database gives everyone", journal);
    exec_or_fail(db, "COMMIT");
    sqlite3_close(db);
    unlink(journal);
  }

  /* A database every account may change: a file of another group that every account may change is used. */
  writers_folder(directory, "everyone-group", 0, 0666, database, journal, log, index);
  make_hot_journal(journal, database, 0666);
  group_inode = inode_of(journal);
  group_gid = 4243;
  hot_is(copier, database, journal, 1, "a journal its group and everyone may change, of another group, beside a database every account may change is played back");
  chmod(database, 0664);
  make_hot_journal(journal, database, 0666);
  group_inode = inode_of(journal);
  hot_is(copier, database, journal, 0, "a journal its group and everyone may change, of another group, beside a database everyone may not change is refused (control)");
  group_inode = 0;
#if defined(__APPLE__)
  /* A database of mode 0666 whose list refuses an account something. */
  chmod(database, 0666);
  if( list_give_database(database)!=0 ) fail("give the database a list", strerror(errno));
  list_wanted_length = -1;
  make_hot_journal(journal, database, 0666);
  group_inode = inode_of(journal);
  hot_is(copier, database, journal, 0, "a journal its group and everyone may change, of another group, beside a database of mode 0666 with a list is refused");
  group_inode = 0;
#endif

#if defined(__APPLE__)
  /* Lists: the file's entries are the ones the database's give it. */
  {
    unsigned char ids[1][16];
    unsigned allow[1] = { 1 }, changes[1] = { (1u << 1) | (1u << 2) }, deny[1] = { 2 };
    if( mbr_uid_to_uuid((uid_t) -2, ids[0])!=0 ){ fail("an id for nobody", 0); return; }
    writers_folder(directory, "list", 0, 0664, database, journal, log, index);
    if( list_give_database(database)!=0 ){ fail("give the database a list", strerror(errno)); return; }
    list_wanted_length = -1;
    {
      /* The database's own entry: nobody may not read. */
      unsigned refused[1] = { 1u << 1 };
      make_hot_journal(journal, database, 0664);
      if( list_set_entries(journal, 1, (const unsigned char (*)[16]) ids, deny, refused)!=0 ) fail("give a journal a list", journal);
      hot_is(copier, database, journal, 1, "a journal with the database's entries and mode is played back (control)");
    }
    make_hot_journal(journal, database, 0644);
    if( list_set_entries(journal, 1, (const unsigned char (*)[16]) ids, allow, changes)!=0 ) fail("give a journal a list", journal);
    hot_is(copier, database, journal, 0, "a journal whose entry lets nobody change it, beside a database whose list does not, is refused");
    make_hot_journal(journal, database, 0664);
    hot_is(copier, database, journal, 0, "a journal its group may change without the database's list is refused");
    /* Beside a database without a list: entries that only refuse narrow it. */
    writers_folder(directory, "list-none", 0, 0664, database, journal, log, index);
    {
      unsigned refused[1] = { 1u << 4 };
      make_hot_journal(journal, database, 0664);
      if( list_set_entries(journal, 1, (const unsigned char (*)[16]) ids, deny, refused)!=0 ) fail("give a journal a list", journal);
      hot_is(copier, database, journal, 1, "a journal whose entries only refuse beside a database without a list is played back");
    }
    make_hot_journal(journal, database, 0644);
    if( list_set_entries(journal, 1, (const unsigned char (*)[16]) ids, allow, changes)!=0 ) fail("give a journal a list", journal);
    hot_is(copier, database, journal, 0, "a journal whose entry lets nobody change it beside a database without a list is refused");
    /* Each right that changes a file, alone in an entry that allows it (the list as read; a stored
    ** list need not be one the system would make), and reading alone (control). */
    {
      static const unsigned rights[] = { 1u << 2, 1u << 4, 1u << 5, 1u << 6, 1u << 8, 1u << 10, 1u << 12, 1u << 13, 1u << 23, 1u << 21, 1u << 1 };
      char what[160];
      for( unsigned r=0; r<sizeof rights / sizeof rights[0]; r++ ){
        /* Reading, and removing a child, which the kernel asks for on a directory only. */
        int used = rights[r]==(1u << 1) || rights[r]==(1u << 6);
        make_entries(writers_entries, 1, (const unsigned char (*)[16]) ids, allow, &rights[r]);
        writers_entries_on = 1;
        make_hot_journal(journal, database, 0644);
        snprintf(what, sizeof what, used ? "a journal whose entry lets nobody right %#x alone, which changes nothing of a file, is played back (control)"
                                         : "a journal whose entry lets nobody right %#x alone is refused", rights[r]);
        hot_is(copier, database, journal, used, what);
        writers_entries_on = 0;
      }
    }
  }
  /* Beside a database without a list: an entry that lets an account change
  ** the file is used where it names an account that may change the database,
  ** or the database's group where the database's mode lets that group write,
  ** and lets change only the file's data, its attributes and its removal.
  ** nobody is in the group everyone (12), not in staff (20); wheel is 0. */
  {
    unsigned char ids[1][16];
    static const unsigned char unplaced[1][16] = { { 0x6b, 0x1e, 0x2c, 0x34, 0x9a, 0x0f, 0x4d, 0x7e, 0x8c, 0x21, 0x5f, 0x3a, 0x9b, 0x0d, 0x4e, 0x77 } };
    unsigned allow[1] = { 1 }, data[1] = { (1u << 2) | (1u << 5) };
    /* journal_gid: the group the journal is given, 0 to leave it its folder's. */
    static const struct { int group; unsigned gid; mode_t mode; unsigned owner_gid; int used; const char *what; unsigned journal_gid; } groups[] = {
      { 0, 0, 0664, 12, 1, "a journal whose entry lets nobody write it, beside a database without a list whose group nobody is in may write, is played back", 0 },
      { 0, 0, 0644, 12, 0, "a journal whose entry lets nobody write it, beside a database without a list whose group nobody is in may only read, is refused", 0 },
      { 0, 0, 0664, 20, 0, "a journal whose entry lets nobody write it, beside a database without a list of a group nobody is not in, is refused", 0 },
      { 1, 20, 0664, 20, 1, "a journal whose entry lets the database's group write it, beside a database without a list whose group may write, is played back", 0 },
      { 1, 20, 0644, 20, 0, "a journal whose entry lets the database's group write it, beside a database without a list whose group may only read, is refused", 0 },
      { 1, 12, 0664, 20, 0, "a journal whose entry lets a group other than the database's write it is refused", 0 },
      { 1, 12, 0664, 20, 0, "a journal whose entry lets its own group write it, beside a database of another group, is refused", 12 },
      { 1, 0, 0664, 20, 0, "a journal whose entry lets the group wheel write it, beside a database of another group, is refused", 0 },
      { 2, 0, 0664, 12, 0, "a journal whose entry names no account or group the system knows is refused", 0 },
    };
    writers_folder(directory, "entries-none", 0, 0664, database, journal, log, index);
    for( unsigned c=0; c<sizeof groups / sizeof groups[0]; c++ ){
      int named = groups[c].group==2 ? 0 : groups[c].group ? mbr_gid_to_uuid((gid_t) groups[c].gid, ids[0]) : mbr_uid_to_uuid((uid_t) -2, ids[0]);
      if( named!=0 ){ fail("an id for an entry", groups[c].what); continue; }
      if( chown(database, (uid_t) -1, (gid_t) groups[c].owner_gid)!=0 ) fail("give the database a group", strerror(errno));
      chmod(database, groups[c].mode);
      make_hot_journal(journal, database, 0644);
      if( groups[c].journal_gid && chown(journal, (uid_t) -1, (gid_t) groups[c].journal_gid)!=0 ) fail("give the journal a group", strerror(errno));
      if( list_set_entries(journal, 1, groups[c].group==2 ? unplaced : (const unsigned char (*)[16]) ids, allow, data)!=0 ) fail("give a journal a list", journal);
      hot_is(copier, database, journal, groups[c].used, groups[c].what);
    }
    /* Each right that changes a file, alone for nobody beside a database nobody
    ** may change: data, append, delete, attributes, extended attributes used;
    ** removing a child, which changes nothing of a file, too. */
    {
      static const unsigned rights[] = { 1u << 2, 1u << 4, 1u << 5, 1u << 6, 1u << 8, 1u << 10, 1u << 12, 1u << 13, 1u << 23, 1u << 21 };
      char what[200];
      if( mbr_uid_to_uuid((uid_t) -2, ids[0])!=0 ){ fail("an id for nobody", 0); return; }
      if( chown(database, (uid_t) -1, 12)!=0 ) fail("give the database a group", strerror(errno));
      chmod(database, 0664);
      for( unsigned r=0; r<sizeof rights / sizeof rights[0]; r++ ){
        int used = (rights[r] & 0x534u)!=0 || rights[r]==(1u << 6);
        make_entries(writers_entries, 1, (const unsigned char (*)[16]) ids, allow, &rights[r]);
        writers_entries_on = 1;
        make_hot_journal(journal, database, 0644);
        snprintf(what, sizeof what, used ? "a journal whose entry lets nobody right %#x alone, beside a database nobody may change, is played back"
                                         : "a journal whose entry lets nobody right %#x alone, beside a database nobody may change, is refused", rights[r]);
        hot_is(copier, database, journal, used, what);
        writers_entries_on = 0;
      }
    }
    /* An entry naming root, the file's owner or this account: used whatever it
    ** lets change. The journal and the database read as 4242's where the
    ** entry names the owner or this account, so that the two are not one. */
    {
      static const unsigned changes[1] = { (1u << 2) | (1u << 12) | (1u << 13) };
      static const char *const whom[] = {
        "a journal whose entry lets root change its list and owner is played back",
        "a journal whose entry lets its owner change its list and owner is played back",
        "a journal whose entry lets this account change its list and owner is played back",
      };
      if( chown(database, (uid_t) -1, 20)!=0 ) fail("give the database a group", strerror(errno));
      chmod(database, 0644);
      for( int w=0; w<3; w++ ){
        if( mbr_uid_to_uuid(w==0 ? 0 : w==1 ? 4242 : geteuid(), ids[0])!=0 ){ fail("an id for an entry", whom[w]); continue; }
        make_hot_journal(journal, database, 0644);
        if( list_set_entries(journal, 1, (const unsigned char (*)[16]) ids, allow, changes)!=0 ) fail("give a journal a list", journal);
        if( w>0 ){
          foreign_uid = 4242;
          foreign_inode = inode_of(journal);
          foreign_inode_too = inode_of(database);
        }
        hot_is(copier, database, journal, 1, whom[w]);
        foreign_inode = foreign_inode_too = 0;
      }
      /* nobody's journal whose entry names nobody, beside a database nobody may
      ** change: its owner's entry, not the database owner's. */
      if( mbr_uid_to_uuid((uid_t) -2, ids[0])!=0 ){ fail("an id for nobody", 0); return; }
      if( chown(database, (uid_t) -1, 12)!=0 ) fail("give the database a group", strerror(errno));
      chmod(database, 0664);
      make_hot_journal(journal, database, 0644);
      if( list_set_entries(journal, 1, (const unsigned char (*)[16]) ids, allow, changes)!=0 ) fail("give a journal a list", journal);
      foreign_uid = (unsigned) -2;
      foreign_inode = inode_of(journal);
      hot_is(copier, database, journal, 1, "a journal of nobody's whose entry lets nobody change its list and owner, beside a database nobody may change, is played back");
      foreign_inode = 0;
      foreign_uid = 4242;
      if( chown(database, (uid_t) -1, 20)!=0 ) fail("give the database a group", strerror(errno));
      chmod(database, 0644);
      /* The same entry for nobody, who may not change the database (control). */
      if( mbr_uid_to_uuid((uid_t) -2, ids[0])!=0 ){ fail("an id for nobody", 0); return; }
      make_hot_journal(journal, database, 0644);
      if( list_set_entries(journal, 1, (const unsigned char (*)[16]) ids, allow, changes)!=0 ) fail("give a journal a list", journal);
      hot_is(copier, database, journal, 0, "a journal whose entry lets nobody change its list and owner is refused (control)");
    }
  }
#else
  /* Access ACLs: each entry that lets the file be written, within its mask,
  ** lets the database be written. */
  {
    const unsigned short tags[5] = { 0x01, 0x02, 0x04, 0x10, 0x20 };
    const unsigned ids[5] = { 0xffffffffu, 65534u, 0xffffffffu, 0xffffffffu, 0xffffffffu };
    const unsigned others[5] = { 0xffffffffu, 65533u, 0xffffffffu, 0xffffffffu, 0xffffffffu };
    const unsigned short writes[5] = { 6, 6, 4, 6, 4 }, masked[5] = { 6, 6, 4, 4, 4 };
    writers_folder(directory, "list", 0, 0644, database, journal, log, index);
    if( set_access(database, 5, tags, writes, ids)!=0 ){ fail("give the database a list", strerror(errno)); return; }
    make_hot_journal(journal, database, 0644);
    if( set_access(journal, 5, tags, writes, ids)!=0 ) fail("give a journal a list", journal);
    hot_is(copier, database, journal, 1, "a journal with the database's list is played back (control)");
    make_hot_journal(journal, database, 0644);
    if( set_access(journal, 5, tags, writes, others)!=0 ) fail("give a journal a list", journal);
    hot_is(copier, database, journal, 0, "a journal whose list lets another account write it is refused");
    if( list_give_database(database)!=0 ) fail("give the database a list", strerror(errno));
    list_wanted_length = -1;
    make_hot_journal(journal, database, 0644);
    if( set_access(journal, 5, tags, writes, ids)!=0 ) fail("give a journal a list", journal);
    hot_is(copier, database, journal, 0, "a journal whose list lets an account write it that the database's refuses is refused");
    /* Beside a database without a list: an account's entry beyond the mask lets it nothing. */
    writers_folder(directory, "list-masked", 0, 0644, database, journal, log, index);
    make_hot_journal(journal, database, 0644);
    if( set_access(journal, 5, tags, masked, ids)!=0 ) fail("give a journal a list", journal);
    hot_is(copier, database, journal, 1, "a journal whose account entry is beyond its mask is played back");
    make_hot_journal(journal, database, 0644);
    if( set_access(journal, 5, tags, writes, ids)!=0 ) fail("give a journal a list", journal);
    hot_is(copier, database, journal, 0, "a journal whose list lets an account write it beside a database without a list is refused");
  }
  /* The library's own journal, whose group cannot be given, beside a database whose list lets
  ** everyone write and its group entry only read: everyone may not write it, and it is used again. */
  {
    const unsigned short tags[5] = { 0x01, 0x02, 0x04, 0x10, 0x20 }, rights[5] = { 6, 6, 4, 6, 6 };
    const unsigned ids[5] = { 0xffffffffu, 65534u, 0xffffffffu, 0xffffffffu, 0xffffffffu };
    int (*was_fstat)(int, struct stat *) = (int (*)(int, struct stat *)) unix_vfs->xGetSystemCall(unix_vfs, "fstat");
    int (*was_fchown)(int, uid_t, gid_t) = (int (*)(int, uid_t, gid_t)) unix_vfs->xGetSystemCall(unix_vfs, "fchown");
    mode_t mode;
    writers_folder(directory, "own-group-entry", 0, 0644, database, journal, log, index);
    if( set_access(database, 5, tags, rights, ids)!=0 ){ fail("give the database a list", strerror(errno)); return; }
    list_wanted_length = -1;
    group_real_fstat = was_fstat;
    group_real_fchown = was_fchown;
    unix_vfs->xSetSystemCall(unix_vfs, "fstat", (sqlite3_syscall_ptr) group_fstat);
    unix_vfs->xSetSystemCall(unix_vfs, "fchown", (sqlite3_syscall_ptr) group_fchown);
    group_fake = 2;
    if( sqlite3_open(database, &db)!=SQLITE_OK ) fail("open a database", database);
    exec_or_fail(db, "PRAGMA journal_mode = PERSIST");
    exec_or_fail(db, "BEGIN; UPDATE t SET v = v + 1");
    if( list_on(journal, &mode)==-2 || (mode & 07)!=04 ) fail("a journal without the database's group gives everyone no more than the database's group entry", journal);
    exec_or_fail(db, "COMMIT");
    exec_or_fail(db, "BEGIN; UPDATE t SET v = v + 1; COMMIT");
    sqlite3_close(db);
    group_fake = 0;
    unix_vfs->xSetSystemCall(unix_vfs, "fstat", (sqlite3_syscall_ptr) was_fstat);
    unix_vfs->xSetSystemCall(unix_vfs, "fchown", (sqlite3_syscall_ptr) was_fchown);
    beside_replaced_is(copier, 0, 0, "a journal without the database's group, beside a database whose group entry only reads, is used again");
    refused_is(copier, 0, 0, "a journal without the database's group, beside a database whose group entry only reads, is not refused");
    sqlite3_exec(copier, "SELECT sqlite_explorer_beside_rights_missed()", 0, 0, 0);
    unlink(journal);
  }
  /* NFSv4 lists, where no access ACL is kept: the database's, byte for byte, once one lets another write. */
  {
    writers_folder(directory, "nfs4", 0, 0664, database, journal, log, index);
    writers_nfs4 = 1;
    writers_nfs4_base_length = nfs4_one(writers_nfs4_base, "OWNER@", 0x6);
    writers_nfs4_file_length = nfs4_one(writers_nfs4_file, "OWNER@", 0x6);
    make_hot_journal(journal, database, 0664);
    hot_is(copier, database, journal, 1, "a journal whose NFSv4 list lets only its owner write is played back");
    writers_nfs4_file_length = nfs4_one(writers_nfs4_file, "GROUP@", 0x6);
    make_hot_journal(journal, database, 0664);
    hot_is(copier, database, journal, 0, "a journal whose NFSv4 list lets its group write, beside a database whose list does not, is refused");
    writers_nfs4_base_length = nfs4_one(writers_nfs4_base, "GROUP@", 0x6);
    make_hot_journal(journal, database, 0664);
    hot_is(copier, database, journal, 1, "a journal with the database's NFSv4 list is played back (control)");
    writers_nfs4_file_length = nfs4_one(writers_nfs4_file, "EVERYONE@", 0x2);
    make_hot_journal(journal, database, 0664);
    hot_is(copier, database, journal, 0, "a journal whose NFSv4 list lets everyone write it is refused");
    {
      /* Each NFSv4 right that changes a file alone, and reading alone (control). */
      static const unsigned rights[] = { 0x4, 0x40000, 0x80000, 0x1 };
      char what[160];
      for( unsigned r=0; r<sizeof rights / sizeof rights[0]; r++ ){
        writers_nfs4_file_length = nfs4_one(writers_nfs4_file, "EVERYONE@", rights[r]);
        make_hot_journal(journal, database, 0664);
        snprintf(what, sizeof what, rights[r]==0x1 ? "a journal whose NFSv4 list lets everyone right %#x alone is played back (control)"
                                                    : "a journal whose NFSv4 list lets everyone right %#x alone is refused", rights[r]);
        hot_is(copier, database, journal, rights[r]==0x1, what);
      }
    }
    /* The database's NFSv4 list, of another group than the database's. */
    writers_nfs4_file_length = nfs4_one(writers_nfs4_file, "GROUP@", 0x6);
    make_hot_journal(journal, database, 0664);
    group_inode = inode_of(journal);
    group_gid = 4243;
    hot_is(copier, database, journal, 0, "a journal with the database's NFSv4 list, of another group than the database's, is refused");
    group_inode = 0;

    /* The library's own journal there gets the database's NFSv4 list through
    ** its descriptor, read back by its bytes, and keeps it: SQLite's own mode
    ** change right after the open is not made where the server shows another
    ** mode for it. Where the list is refused, or reads back otherwise, the
    ** journal lets no account but its owner change it, and is named. */
    writers_folder(directory, "nfs4-own", 0, 0664, database, journal, log, index);
    writers_nfs4_base_length = nfs4_one(writers_nfs4_base, "4302", 0x6);
    writers_nfs4_file_length = nfs4_one(writers_nfs4_file, "OWNER@", 0x6);
    writers_nfs4_follow = 1;
    sqlite3_exec(copier, "SELECT sqlite_explorer_beside_list_missed(), sqlite_explorer_beside_rights_missed()", 0, 0, 0);
    rc = run_on(database, "UPDATE t SET v = v + 1");
    if( rc!=SQLITE_OK ) fail("an edit beside a database whose NFSv4 list lets another account write it", sqlite3_errstr(rc));
    if( writers_nfs4_file_length!=writers_nfs4_base_length || memcmp(writers_nfs4_file, writers_nfs4_base, (size_t) writers_nfs4_base_length)!=0 ){
      fail("the library's journal has the database's NFSv4 list", 0);
    }
    list_missed_is(copier, 0, "a journal given the database's NFSv4 list is not named");
    {
      mode_t mode;
      writers_nfs4_file_length = nfs4_one(writers_nfs4_file, "OWNER@", 0x6);
      writers_nfs4_set_mode = 0660;
      db = list_in_transaction(database, "BEGIN; UPDATE t SET v = v + 1");
      writers_nfs4_set_mode = 0;
      if( list_on(journal, &mode)==-2 || mode!=0660 ) fail("a journal given the database's NFSv4 list keeps the mode the server shows for it", journal);
      if( writers_nfs4_file_length!=writers_nfs4_base_length || memcmp(writers_nfs4_file, writers_nfs4_base, (size_t) writers_nfs4_base_length)!=0 ){
        fail("a journal given the database's NFSv4 list keeps it where the server shows another mode for it", 0);
      }
      exec_or_fail(db, "COMMIT");
      sqlite3_close(db);
      list_missed_is(copier, 0, "a journal that keeps the database's NFSv4 list is not named");
    }
    for( int how=0; how<2; how++ ){
      mode_t mode;
      writers_nfs4_set_error = how==0 ? EPERM : 0;
      writers_nfs4_set_altered = how==1;
      db = list_in_transaction(database, "BEGIN; UPDATE t SET v = v + 1");
      if( list_on(journal, &mode)==-2 || mode!=0644 ){
        fail(how==0 ? "a journal whose NFSv4 list is refused lets no account but its owner change it"
                    : "a journal whose NFSv4 list reads back otherwise lets no account but its owner change it", journal);
      }
      exec_or_fail(db, "COMMIT");
      sqlite3_close(db);
      list_missed_is(copier, "/d.db-journal", how==0 ? "a journal whose NFSv4 list is refused is named" : "a journal whose NFSv4 list reads back otherwise is named");
    }
    writers_nfs4_set_error = writers_nfs4_set_altered = 0;
    /* One that cannot be given the database's group gets no list. */
    {
      int (*was_fstat)(int, struct stat *) = (int (*)(int, struct stat *)) unix_vfs->xGetSystemCall(unix_vfs, "fstat");
      int (*was_fchown)(int, uid_t, gid_t) = (int (*)(int, uid_t, gid_t)) unix_vfs->xGetSystemCall(unix_vfs, "fchown");
      group_real_fstat = was_fstat;
      group_real_fchown = was_fchown;
      unix_vfs->xSetSystemCall(unix_vfs, "fstat", (sqlite3_syscall_ptr) group_fstat);
      unix_vfs->xSetSystemCall(unix_vfs, "fchown", (sqlite3_syscall_ptr) group_fchown);
      group_fake = 2;
      rc = run_on(database, "UPDATE t SET v = v + 1");
      group_fake = 0;
      unix_vfs->xSetSystemCall(unix_vfs, "fstat", (sqlite3_syscall_ptr) was_fstat);
      unix_vfs->xSetSystemCall(unix_vfs, "fchown", (sqlite3_syscall_ptr) was_fchown);
      if( rc!=SQLITE_OK ) fail("an edit where the journal cannot be given the database's group, beside a database whose NFSv4 list lets another account write it", sqlite3_errstr(rc));
      list_missed_is(copier, "/d.db-journal", "a journal that cannot be given the database's group is named");
      sqlite3_exec(copier, "SELECT sqlite_explorer_beside_rights_missed()", 0, 0, 0);
    }
    writers_nfs4_follow = 0;
    writers_nfs4 = 0;
  }

  /* A file of another group than the database's whose group may write it:
  ** used only where that group is this account's own, which the host says no
  ** other account is in (sqlite_explorer_own_group). */
  if( geteuid()==0 ){
    /* As root SQLite gives a journal it opens the database's group before it is judged. */
  }else if( getegid()==geteuid() ){
    writers_folder(directory, "own-group-file", 0, 0664, database, journal, log, index);
    sqlite3_exec(copier, "SELECT sqlite_explorer_own_group(0)", 0, 0, 0);
    make_hot_journal(journal, database, 0664);
    group_inode = inode_of(database);
    group_gid = 4244;
    hot_is(copier, database, journal, 0, "a journal its group may change, of this account's group, beside a database of another group is refused where the group is not known to be this account's own (control)");
    sqlite3_exec(copier, "SELECT sqlite_explorer_own_group(1)", 0, 0, 0);
    make_hot_journal(journal, database, 0664);
    group_inode = inode_of(database);
    hot_is(copier, database, journal, 1, "a journal its group may change, of this account's own group, beside a database of another group is played back");
    sqlite3_exec(copier, "SELECT sqlite_explorer_own_group(0)", 0, 0, 0);
    group_inode = 0;
  }else{
    fail("the account's own group case needs the account's group id to be its id", 0);
  }
  /* A file of another group than the database's whose group may write it,
  ** where that group has its owner's id: used where the host says no other
  ** account is in it (sqlite_explorer_private_groups) and its owner may change
  ** the database. The journal reads as 4242's (its group 4242 or 4243), the
  ** database as 4242's, of its own group, mode 0644. */
  {
    static const struct { const char *ids; unsigned gid; int used; const char *what; } owners[] = {
      { "4242", 4242, 1, "a journal its group may change, of its owner's own group, beside a database its owner may change, is played back" },
      { "", 4242, 0, "a journal its group may change, of its owner's group, is refused where the group is not known to be its owner's own (control)" },
      { "4243", 4242, 0, "a journal its group may change, of its owner's group, is refused where the host names another group" },
      { "4242,4243", 4243, 0, "a journal its group may change, of a group that is not its owner's, is refused" },
      { "4242,a", 4242, 0, "a journal its group may change, of its owner's group, is refused where the host's list cannot be read" },
    };
    for( unsigned c=0; c<sizeof owners / sizeof owners[0]; c++ ){
      char name[32];
      snprintf(name, sizeof name, "owner-group-%u", c);
      writers_folder(directory, name, 0, 0644, database, journal, log, index);
      make_hot_journal(journal, database, 0664);
      foreign_uid = 4242;
      foreign_inode = inode_of(journal);
      foreign_inode_too = inode_of(database);
      group_inode = inode_of(journal);
      group_gid = owners[c].gid;
      private_groups_set(copier, owners[c].ids, -1);
      hot_is(copier, database, journal, owners[c].used, owners[c].what);
      foreign_inode = foreign_inode_too = group_inode = 0;
    }
    /* This account's own file of its own group, where that group is said to be
    ** its owner's alone: used only where this account may change the database
    ** (as root it may change any). */
    if( geteuid()!=0 && getegid()==geteuid() ){
      char ids[24];
      snprintf(ids, sizeof ids, "%u", (unsigned) geteuid());
      for( int writable=0; writable<2; writable++ ){
        writers_folder(directory, writable ? "own-private-group-writable" : "own-private-group", 0, writable ? 0646 : 0644, database, journal, log, index);
        make_hot_journal(journal, database, 0664);
        foreign_uid = 4242;
        foreign_inode_too = inode_of(database);
        group_inode = inode_of(database);
        group_gid = 4244;
        private_groups_set(copier, ids, -1);
        hot_is(copier, database, journal, writable, writable ? "a journal its group may change, of this account's private group, beside a database of another account this account may change, is played back (control)"
                                                                : "a journal its group may change, of this account's private group, beside a database of another account this account may only read, is refused");
        foreign_inode_too = group_inode = 0;
      }
    }
    private_groups_set(copier, "", -1);
  }
  /* Every class may write the database, and its list does not let one account write it. */
  {
    const unsigned short tags[5] = { 0x01, 0x02, 0x04, 0x10, 0x20 }, rights[5] = { 6, 4, 6, 6, 6 };
    const unsigned ids[5] = { 0xffffffffu, 65534u, 0xffffffffu, 0xffffffffu, 0xffffffffu };
    writers_folder(directory, "everyone-but", 0, 0666, database, journal, log, index);
    if( set_access(database, 5, tags, rights, ids)!=0 ) fail("give the database a list", strerror(errno));
    list_wanted_length = -1;
    make_hot_journal(journal, database, 0666);
    group_inode = inode_of(journal);
    group_gid = 4243;
    hot_is(copier, database, journal, 0, "a journal its group and everyone may change, of another group, beside a database whose list lets one account only read it is refused");
    group_inode = 0;
  }
  /* As root, SQLite changes the mode of any account's empty file at the name:
  ** one of the database's owner that everyone may change is replaced all the same. */
  if( geteuid()==0 ){
    unsigned other_uid, other_gid;
    if( other_account(&other_uid, &other_gid) ){
      writers_folder(directory, "root-owners", 0, 0644, database, journal, log, index);
      if( chown(database, other_uid, other_gid)!=0 ) fail("give the database another owner", strerror(errno));
      make_zeroed(journal, 0);
      chmod(journal, 0666);
      if( chown(journal, other_uid, other_gid)!=0 ) fail("give the journal another owner", strerror(errno));
      rc = run_on(database, "UPDATE t SET v = 2");
      if( rc!=SQLITE_OK ) fail("an edit as root beside an empty journal everyone may change, of the database's owner", sqlite3_errstr(rc));
      uid_replaced_is(copier, "/d.db-journal", other_uid, "an empty journal everyone may change, of the database's owner, is replaced as root, not made narrower where it is");
      unlink(journal);
    }
  }
#endif
  list_folder[0] = 0;
  real_stats(unix_vfs);
}

/* stat as the unix VFS looks it up, with `name_swapped_for` renamed to
** `name_swapped` while one look at that name is made, after `swap_after` others. */
static int (*swap_real_stat)(const char *, struct stat *);
static char name_swapped[1100], name_swapped_for[1100];
static int swap_after = -1, swaps_made;
static int swapping_stat(const char *path, struct stat *stats){
  char aside[1200];
  int rc;
  if( swap_after<0 || strcmp(path, name_swapped)!=0 || swap_after-->0 ) return swap_real_stat(path, stats);
  snprintf(aside, sizeof aside, "%s.aside", name_swapped);
  if( rename(name_swapped, aside)!=0 || rename(name_swapped_for, name_swapped)!=0 ) fail("swap two files", name_swapped);
  rc = swap_real_stat(path, stats);
  if( rename(name_swapped, name_swapped_for)!=0 || rename(aside, name_swapped)!=0 ) fail("swap two files back", name_swapped);
  swaps_made++;
  return rc;
}

/* The journal and the log SQLite makes beside an open database have that
** database's mode, whatever file has its name as SQLite looks the mode up. */
static void made_mode_checks(const char *directory){
  static const mode_t modes[][2] = { { 0600, 0644 }, { 0644, 0600 }, { 0600, 0600 }, { 0640, 0640 } };
  sqlite3_vfs *unix_vfs = sqlite3_vfs_find("unix");
  char folder[1024], made[1200];
  snprintf(folder, sizeof folder, "%s/made-mode", directory);
  snprintf(name_swapped, sizeof name_swapped, "%s/m.db", folder);
  snprintf(name_swapped_for, sizeof name_swapped_for, "%s/other", folder);
  if( mkdir(folder, 0700)!=0 || !unix_vfs ){ fail("make a folder", folder); return; }
  swap_real_stat = (int (*)(const char *, struct stat *)) unix_vfs->xGetSystemCall(unix_vfs, "stat");
  unix_vfs->xSetSystemCall(unix_vfs, "stat", (sqlite3_syscall_ptr) swapping_stat);
  for( int wal=0; wal<2; wal++ ) for( size_t i=0; i<sizeof modes/sizeof modes[0]; i++ ){
    int swapped = modes[i][0]!=modes[i][1];
    char what[128];
    struct stat stats;
    sqlite3 *db = 0;
    make_database(name_swapped, wal ? "PRAGMA journal_mode = WAL; CREATE TABLE t (v); INSERT INTO t VALUES (1)" : "CREATE TABLE t (v); INSERT INTO t VALUES (1)");
    make_file(name_swapped_for, 1);
    if( chmod(name_swapped, modes[i][0])!=0 || chmod(name_swapped_for, modes[i][1])!=0 ) fail("set a file's mode", folder);
    snprintf(made, sizeof made, "%s-%s", name_swapped, wal ? "wal" : "journal");
    snprintf(what, sizeof what, "the %s beside a database of mode %03o has that mode%s", wal ? "log" : "journal", (unsigned) modes[i][0],
      swapped ? " where another file has its name as it is made" : "");
    if( sqlite3_open_v2(name_swapped, &db, SQLITE_OPEN_READWRITE, 0)!=SQLITE_OK ) fail("open a database", name_swapped);
    if( !wal ) exec_or_fail(db, "SELECT count(*) FROM t");
    swaps_made = 0;
    /* Before it makes a journal SQLite looks whether the database is still at its name. */
    swap_after = swapped ? (wal ? 0 : 1) : -1;
    exec_or_fail(db, "BEGIN; UPDATE t SET v = v + 1");
    swap_after = -1;
    if( swaps_made!=swapped ) fail(what, "the names were not changed as it was made");
    if( stat(made, &stats)!=0 ) fail(what, strerror(errno));
    else if( (stats.st_mode & 0777)!=modes[i][0] ){
      snprintf(made, sizeof made, "mode %03o", (unsigned) stats.st_mode & 0777);
      fail(what, made);
    }
    exec_or_fail(db, "COMMIT");
    sqlite3_close(db);
    unlink(name_swapped_for);
  }
  unix_vfs->xSetSystemCall(unix_vfs, "stat", (sqlite3_syscall_ptr) swap_real_stat);
  unlink(name_swapped);
  rmdir(folder);
}

static void beside_list_checks(sqlite3 *copier, const char *directory){
  char database[1024], source[1024], text[256];
  sqlite3_vfs *unix_vfs = sqlite3_vfs_find("unix");
  mode_t was = umask(022);
  if( !unix_vfs ){ fail("find the unix VFS", 0); return; }
  list_real_fchmod = (int (*)(int, mode_t)) unix_vfs->xGetSystemCall(unix_vfs, "fchmod");
  unix_vfs->xSetSystemCall(unix_vfs, "fchmod", (sqlite3_syscall_ptr) list_change_mode);
  /*        name              wal list  empty handed fail removal */
  list_case(copier, directory, "journal", 0, 1, 0, 0, 0, 0);
  list_case(copier, directory, "log", 1, 1, 0, 0, 0, 0);
  list_case(copier, directory, "taken", 0, 1, 1, 0, 0, 0);
  list_case(copier, directory, "taken-open", 0, 1, 2, 0, 0, 0);
  list_case(copier, directory, "handed", 0, 1, 0, 1, 0, 0);
  list_case(copier, directory, "none", 0, 0, 0, 0, 0, 0);
  list_case(copier, directory, "none-log", 1, 0, 0, 0, 0, 0);
  /* Beside a database without a list in a folder that hands one down: none, also on an empty file of this account's at the name. */
  list_case(copier, directory, "none-handed", 0, 0, 0, 1, 0, 0);
  list_case(copier, directory, "none-handed-log", 1, 0, 0, 1, 0, 0);
  list_case(copier, directory, "held-handed", 0, 0, 2, 1, 0, 0);
  list_case(copier, directory, "failing", 0, 1, 0, 0, 1, 0);
  list_case(copier, directory, "failing-log", 1, 1, 0, 0, 1, 0);
#if defined(__APPLE__)
  /* A list that refuses removing the database: the files beside it are removed as SQLite removes them. */
  list_case(copier, directory, "removal", 0, 1, 0, 0, 0, 1);
  list_case(copier, directory, "removal-log", 1, 1, 0, 0, 0, 1);
  /* An entry that refuses a generic right holding removal, after one that lets this account read and write. */
  list_case(copier, directory, "removal-write", 0, 1, 0, 0, 0, 2);
  list_case(copier, directory, "removal-all", 0, 1, 0, 0, 0, 3);
  list_case(copier, directory, "removal-all-log", 1, 1, 0, 0, 0, 3);
#endif

  /* Two files under one name (the file at the path replaced while a connection
  ** keeps the first open): where they have lists, whose counts is not known,
  ** so none is given and the file made without it is named; where neither
  ** has one, the journal has the database's mode and no list. */
  for( int listed=1; listed>=0; listed-- ){
    char folder[1024], other[1100], journal[1100];
    sqlite3 *first = 0, *db;
    mode_t mode;
    snprintf(folder, sizeof folder, "%s/lists-several-%d", directory, listed);
    snprintf(database, sizeof database, "%s/d.db", folder);
    snprintf(other, sizeof other, "%s/o.db", folder);
    snprintf(journal, sizeof journal, "%s-journal", database);
    if( mkdir(folder, 0700)!=0 || realpath(folder, list_folder)==0 ) fail("make a folder", folder);
    list_wanted_length = -1;
    make_database(database, "CREATE TABLE t (v); INSERT INTO t VALUES (1)");
    make_database(other, "CREATE TABLE t (v); INSERT INTO t VALUES (2)");
    chmod(database, 0644);
    chmod(other, 0644);
    list_wanted_length = -1;
    if( listed && (list_give_database(other)!=0 || list_give_database(database)!=0) ) fail("give the databases a list", strerror(errno));
    /* Neither list is the one the file gets. */
    list_wanted_length = -1;
    if( sqlite3_open(database, &first)!=SQLITE_OK ) fail("open the first file", database);
    exec_or_fail(first, "SELECT count(*) FROM t");
    if( rename(other, database)!=0 ) fail("put another file at the path", database);
    list_sets = list_mode_changes = 0;
    list_missed_is(copier, 0, "nothing missed before two files of one name");
    db = list_in_transaction(database, "BEGIN; UPDATE t SET v = v + 1");
    if( list_on(journal, &mode)!=0 || mode!=0644 ) fail("beside two files of one name: the journal has the database's mode and no list", journal);
    if( list_sets ) fail("beside two files of one name: no list is given", 0);
    list_missed_is(copier, listed ? "/d.db-journal" : 0, listed ? "a file beside a database whose list is not known is named" : "beside two files of one name without lists nothing is named");
    exec_or_fail(db, "COMMIT");
    sqlite3_close(db);
    sqlite3_close(first);
  }

  /* A copy into a database with a list: 1, and 2 where a file beside it got none. */
  snprintf(database, sizeof database, "%s/lists-copy.db", directory);
  snprintf(source, sizeof source, "%s/lists-source.db", directory);
  if( realpath(directory, list_folder)==0 ) fail("resolve a folder", directory);
  make_database(database, "CREATE TABLE old (v)");
  make_database(source, "CREATE TABLE fresh (v); INSERT INTO fresh VALUES (1)");
  for( int failing=0; failing<2; failing++ ){
    list_wanted_length = -1;
    if( list_give_database(database)!=0 ) fail("give the database a list", strerror(errno));
    list_fail = failing;
    call(copier, "sqlite_explorer_copy_open", database, text, sizeof text);
    if( call(copier, "sqlite_explorer_copy_from", source, text, sizeof text)!=SQLITE_OK
     || strcmp(text, failing ? "2" : "1")!=0 ) fail(failing ? "a copy whose journal got no list says so" : "a copy whose journal got its list", text);
    list_missed_is(copier, failing ? "/lists-copy.db-journal" : 0, "the copy's missed list");
  }
  list_fail = 0;
  group_checks(copier, directory);
  writers_checks(copier, directory);
#if defined(__linux__)
  list_while_given_checks();
#endif
  unix_vfs->xSetSystemCall(unix_vfs, "fchmod", (sqlite3_syscall_ptr) list_real_fchmod);
  umask(was);
}
#endif

#if !defined(_WIN32)
/*
** A look beside a database without waiting and without following a link
** (sqlite_explorer_peek): a pipe at the name is answered at once, a link is not
** followed, and the bytes read are the regular file's that the identity is of.
*/
#include <signal.h>

static volatile sig_atomic_t peek_alarmed = 0;

static void peek_alarm(int number){
  (void) number;
  peek_alarmed = 1;
}

static void peek_is(sqlite3 *copier, const char *name, sqlite3_int64 offset, sqlite3_int64 length, const char *expected, const char *what){
  sqlite3_stmt *statement = 0;
  struct sigaction action, before;
  const char *got;
  memset(&action, 0, sizeof action);
  /* Without SA_RESTART, so that an open that waits is interrupted. */
  action.sa_handler = peek_alarm;
  sigemptyset(&action.sa_mask);
  if( sqlite3_prepare_v2(copier, "SELECT sqlite_explorer_peek(?, ?, ?)", -1, &statement, 0)!=SQLITE_OK ){
    fail("prepare a look", sqlite3_errmsg(copier));
    return;
  }
  sqlite3_bind_text(statement, 1, name, -1, SQLITE_TRANSIENT);
  sqlite3_bind_int64(statement, 2, offset);
  sqlite3_bind_int64(statement, 3, length);
  peek_alarmed = 0;
  sigaction(SIGALRM, &action, &before);
  alarm(5);
  if( sqlite3_step(statement)!=SQLITE_ROW ) fail(what, sqlite3_errmsg(copier));
  alarm(0);
  sigaction(SIGALRM, &before, 0);
  got = (const char *) sqlite3_column_text(statement, 0);
  if( peek_alarmed ) fail(what, "the look waited");
  else if( !got || strcmp(got, expected)!=0 ) fail(what, got ? got : "(null)");
  sqlite3_finalize(statement);
}

static void peek_checks(sqlite3 *copier, const char *directory){
  char folder[1024], plain[1024], fifo[1024], link_name[1024], missing[1024], here[1024], id[128], expected[256];
  struct stat stats;
  FILE *file;
  snprintf(folder, sizeof folder, "%s/peek", directory);
  snprintf(plain, sizeof plain, "%s/plain", folder);
  snprintf(fifo, sizeof fifo, "%s/fifo", folder);
  snprintf(link_name, sizeof link_name, "%s/link", folder);
  snprintf(missing, sizeof missing, "%s/missing", folder);
  if( mkdir(folder, 0700)!=0 ){ fail("make a folder", folder); return; }
  file = fopen(plain, "wb");
  if( !file ){ fail("make a file", plain); return; }
  fputs("0123456789", file);
  fclose(file);
  if( stat(plain, &stats)!=0 ){ fail("stat a file", plain); return; }
  snprintf(id, sizeof id, "%llu:%llu", (unsigned long long) stats.st_dev, (unsigned long long) stats.st_ino);

  snprintf(expected, sizeof expected, "file %s 10 ", id);
  peek_is(copier, plain, 0, 0, expected, "a look gives a regular file's identity and size");
  snprintf(expected, sizeof expected, "file %s 10 323334", id);
  peek_is(copier, plain, 2, 3, expected, "a look gives the bytes from an offset");
  snprintf(expected, sizeof expected, "file %s 10 3839", id);
  peek_is(copier, plain, 8, 5, expected, "a look gives the bytes up to the end");
  snprintf(expected, sizeof expected, "file %s 10 ", id);
  peek_is(copier, plain, 20, 2, expected, "a look past the end gives no bytes");
  peek_is(copier, plain, 0, 4097, "unknown", "a look past its bound is refused");
  peek_is(copier, plain, -1, 1, "unknown", "a look at a negative offset is refused");
  peek_is(copier, missing, 0, 1, "none", "a look at a name nothing has");
  peek_is(copier, folder, 0, 1, "other", "a look at a folder");

  if( mkfifo(fifo, 0600)!=0 ) fail("make a pipe", fifo);
  else peek_is(copier, fifo, 0, 1, "other", "a look at a pipe answers at once");
  if( symlink(plain, link_name)!=0 ) fail("make a link", link_name);
  else peek_is(copier, link_name, 0, 1, "other", "a look does not follow a link");

  /* A bare name is looked up in the working folder. */
  if( !getcwd(here, sizeof here) || chdir(folder)!=0 ) fail("enter a folder", folder);
  else {
    snprintf(expected, sizeof expected, "file %s 10 30", id);
    peek_is(copier, "plain", 0, 1, expected, "a look at a bare name in the working folder");
    peek_is(copier, "fifo", 0, 1, "other", "a look at a bare name that is a pipe");
    if( chdir(here)!=0 ) fail("leave the folder", here);
  }
  unlink(plain);
  unlink(fifo);
  unlink(link_name);
  rmdir(folder);
}
#endif

#if !defined(_WIN32)
/* The journal of an unfinished transaction of a database whose t holds `value`, written to `path`:
** a database SQLite recovers from it holds that. With `named`, it ends in a record naming that super-journal. */
static void make_unfinished_journal(const char *directory, const char *path, int value, const char *named){
  static const unsigned char magic[8] = { 0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7 };
  char database[1024], journal[1100], sql[128];
  sqlite3 *db = 0;
  FILE *from, *to;
  int c;
  snprintf(database, sizeof database, "%s/unfinished.db", directory);
  snprintf(journal, sizeof journal, "%s-journal", database);
  snprintf(sql, sizeof sql, "CREATE TABLE t (v); INSERT INTO t VALUES (%d)", value);
  make_database(database, sql);
  if( sqlite3_open(database, &db)!=SQLITE_OK ) fail("open a database", database);
  exec_or_fail(db, "PRAGMA synchronous = OFF; BEGIN; UPDATE t SET v = 100; CREATE TABLE pad (a)");
  from = fopen(journal, "rb");
  to = fopen(path, "wb");
  if( !from || !to ) fail("copy a journal", path);
  else{
    while( (c = fgetc(from))!=EOF ) fputc(c, to);
    if( named ){
      unsigned length = (unsigned) strlen(named), sum = 0, words[3];
      for( unsigned i=0; i<length; i++ ) sum += (unsigned) named[i];
      words[0] = 0x40000000/4096 + 1; words[1] = length; words[2] = sum;
      for( int at=3; at>=0; at-- ) fputc((int) (words[0]>>(8*at)) & 0xff, to);
      fwrite(named, 1, length, to);
      for( int w=1; w<3; w++ ) for( int at=3; at>=0; at-- ) fputc((int) (words[w]>>(8*at)) & 0xff, to);
      fwrite(magic, 1, sizeof magic, to);
    }
  }
  if( from ) fclose(from);
  if( to ) fclose(to);
  exec_or_fail(db, "ROLLBACK");
  sqlite3_close(db);
  unlink(database);
}

/* Says the file at `path` (NULL: none) is the journal judged, with its last bytes and `missing`. */
static void judge_journal(sqlite3 *copier, const char *path, int ending, const char *missing){
  sqlite3_stmt *statement = 0;
  unsigned char bytes[2048];
  struct stat stats;
  char number[3][32];
  if( sqlite3_prepare_v2(copier, "SELECT sqlite_explorer_journal_judged(?, ?, ?, ?, ?)", -1, &statement, 0)!=SQLITE_OK ){
    fail("prepare", sqlite3_errmsg(copier));
    return;
  }
  if( path ){
    int fd = open(path, O_RDONLY);
    if( fd<0 || fstat(fd, &stats)!=0 || pread(fd, bytes, (size_t) ending, stats.st_size - ending)!=ending ) fail("read a journal", path);
    if( fd>=0 ) close(fd);
    snprintf(number[0], sizeof number[0], "%llu", (unsigned long long) stats.st_dev);
    snprintf(number[1], sizeof number[1], "%llu", (unsigned long long) stats.st_ino);
    snprintf(number[2], sizeof number[2], "%llu", (unsigned long long) stats.st_size);
    for( int i=0; i<3; i++ ) sqlite3_bind_text(statement, i + 1, number[i], -1, SQLITE_STATIC);
    sqlite3_bind_blob(statement, 4, bytes, ending, SQLITE_STATIC);
  }
  if( missing ) sqlite3_bind_text(statement, 5, missing, -1, SQLITE_STATIC);
  if( sqlite3_step(statement)!=SQLITE_ROW ) fail("say which journal was judged", sqlite3_errmsg(copier));
  sqlite3_finalize(statement);
}

/* The value a read on `db` finds, after which the journal is gone; or 0 where it is refused (7) and the journal left. */
static int value_recovered(sqlite3 *copier, sqlite3 *db, const char *journal, const char *what){
  sqlite3_stmt *statement = 0;
  struct stat stats;
  int value = 0, rc = sqlite3_prepare_v2(db, "SELECT v FROM t", -1, &statement, 0);
  if( rc==SQLITE_OK && sqlite3_step(statement)==SQLITE_ROW ) value = sqlite3_column_int(statement, 0);
  sqlite3_finalize(statement);
  if( value ){
    refused_is(copier, 0, 0, what);
    if( lstat(journal, &stats)==0 ) fail(what, "the journal is still there");
  }else{
    if( (sqlite3_errcode(db) & 0xff)!=SQLITE_CANTOPEN ) fail(what, sqlite3_errmsg(db));
    refused_is(copier, '7', "/j.db-journal", what);
    if( lstat(journal, &stats)!=0 ) fail(what, "the journal is left");
  }
  return value;
}

/*
** SQLite recovers a database for which a journal was judged
** (sqlite_explorer_journal_judged) from that journal only, and takes the
** super-journal it names, missing then, for missing; a database opened later
** is recovered as any is.
*/
/* Set once SQLite reads the last bytes of the journal at this path: its last byte is then written, which completes
** the record there. The library reads a journal otherwise, so what it checked is the journal as it was before. */
static const char *completed_late;
static ssize_t (*late_real_read)(int, void *, size_t);
static ssize_t (*late_real_pread)(int, void *, size_t, off_t);

static void complete_late(int fd, off_t at){
  struct stat stats, its;
  int journal;
  if( !completed_late || fstat(fd, &stats)!=0 || at!=stats.st_size - 16 ) return;
  journal = open(completed_late, O_RDWR);
  if( journal<0 ) return;
  if( fstat(journal, &its)==0 && its.st_ino==stats.st_ino && pwrite(journal, "\xd7", 1, stats.st_size - 1)==1 ) completed_late = 0;
  close(journal);
}

static ssize_t late_read(int fd, void *into, size_t bytes){
  complete_late(fd, lseek(fd, 0, SEEK_CUR));
  return late_real_read(fd, into, bytes);
}

static ssize_t late_pread(int fd, void *into, size_t bytes, off_t at){
  complete_late(fd, at);
  return late_real_pread(fd, into, bytes, at);
}

static void judged_journal_checks(sqlite3 *copier, const char *directory){
  static const struct { const char *what; int judged, changed, ending, named, missing, there, value; } cases[] = {
    { "the journal judged is recovered from", 1, 0, 16, 0, 0, 0, 5 },
    { "a journal where none was judged is not recovered from", 0, 0, 0, 0, 0, 0, 0 },
    { "another file than the journal judged is not recovered from", 1, 1, 16, 0, 0, 0, 0 },
    { "the journal judged with another ending since is not recovered from", 1, 2, 16, 0, 0, 0, 0 },
    { "a journal whose ending was not judged is not recovered from", 1, 0, 0, 0, 0, 0, 0 },
    { "a journal naming a super-journal not judged missing is not recovered from", 1, 0, 16, 1, 0, 1, 0 },
    { "a journal naming a super-journal judged missing is taken for committed", 1, 0, 16, 1, 1, 0, 1 },
    { "a super-journal judged missing stays missing", 1, 0, 16, 1, 1, 1, 1 },
  };
  char folder[1024], database[1100], journal[1200], super[1200], aside[1200];
  sqlite3 *db = 0;
  snprintf(folder, sizeof folder, "%s/judged", directory);
  snprintf(database, sizeof database, "%s/j.db", folder);
  snprintf(journal, sizeof journal, "%s-journal", database);
  snprintf(super, sizeof super, "%s-mj0123459AB", database);
  snprintf(aside, sizeof aside, "%s/aside", folder);
  if( mkdir(folder, 0700)!=0 ){ fail("make a folder", folder); return; }
  /* What a check before this one was refused is not this one's. */
  exec_or_fail(copier, "SELECT sqlite_explorer_refused_file()");
  for( size_t i=0; i<sizeof cases/sizeof cases[0]; i++ ){
    int value;
    make_database(database, "CREATE TABLE t (v); INSERT INTO t VALUES (1)");
    make_unfinished_journal(folder, journal, 5, cases[i].named ? super : 0);
    if( cases[i].there ){
      FILE *file = fopen(super, "wb");
      if( file ){ fwrite(journal, 1, strlen(journal) + 1, file); fclose(file); }
    }
    if( sqlite3_open_v2(database, &db, SQLITE_OPEN_READWRITE, 0)!=SQLITE_OK ) fail("open a database", database);
    /* The journal of the case before is the one judged until this says otherwise. */
    judge_journal(copier, journal, 16, 0);
    judge_journal(copier, cases[i].judged ? journal : 0, cases[i].ending, cases[i].missing ? "j.db-mj0123459AB" : 0);
    if( cases[i].changed==1 ){
      /* The same bytes in another file. */
      FILE *from = fopen(journal, "rb"), *to = fopen(aside, "wb");
      if( !from || !to ) fail("copy a journal", aside);
      else for( int c; (c = fgetc(from))!=EOF; ) fputc(c, to);
      if( from ) fclose(from);
      if( to ) fclose(to);
      if( rename(aside, journal)!=0 ) fail("rename a file", journal);
    }else if( cases[i].changed==2 ){
      struct stat stats;
      int fd = open(journal, O_RDWR);
      if( fd<0 || fstat(fd, &stats)!=0 || pwrite(fd, "other", 5, stats.st_size - 5)!=5 ) fail("write a journal", journal);
      if( fd>=0 ) close(fd);
    }
    value = value_recovered(copier, db, journal, cases[i].what);
    if( value!=cases[i].value ) fail(cases[i].what, value ? "it was read" : "it was refused");
    if( cases[i].there && access(super, F_OK)!=0 ) fail(cases[i].what, "the super-journal is left");
    sqlite3_close(db);
    unlink(journal);
    unlink(super);
  }
  /* A record naming a super-journal that is there, completed in the same file after the library looked at it. */
  {
    static const char what[] = "a super-journal named after the journal was judged is not looked for";
    sqlite3_vfs *unix_vfs = sqlite3_vfs_find("unix");
    struct stat stats;
    FILE *file;
    int fd, rc;
    make_database(database, "CREATE TABLE t (v); INSERT INTO t VALUES (1)");
    make_unfinished_journal(folder, journal, 5, super);
    fd = open(journal, O_RDWR);
    if( fd<0 || fstat(fd, &stats)!=0 || pwrite(fd, "", 1, stats.st_size - 1)!=1 ) fail("write a journal", journal);
    if( fd>=0 ) close(fd);
    file = fopen(super, "wb");
    if( file ){ fwrite(journal, 1, strlen(journal) + 1, file); fclose(file); }
    if( sqlite3_open_v2(database, &db, SQLITE_OPEN_READWRITE, 0)!=SQLITE_OK ) fail("open a database", database);
    judge_journal(copier, journal, 16, 0);
    late_real_read = (ssize_t (*)(int, void *, size_t)) unix_vfs->xGetSystemCall(unix_vfs, "read");
    late_real_pread = (ssize_t (*)(int, void *, size_t, off_t)) unix_vfs->xGetSystemCall(unix_vfs, "pread");
    unix_vfs->xSetSystemCall(unix_vfs, "read", (sqlite3_syscall_ptr) late_read);
    if( late_real_pread ) unix_vfs->xSetSystemCall(unix_vfs, "pread", (sqlite3_syscall_ptr) late_pread);
    completed_late = journal;
    rc = sqlite3_exec(db, "SELECT v FROM t", 0, 0, 0);
    unix_vfs->xSetSystemCall(unix_vfs, "read", 0);
    if( late_real_pread ) unix_vfs->xSetSystemCall(unix_vfs, "pread", 0);
    if( completed_late ) fail(what, "the record was not completed");
    completed_late = 0;
    if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail(what, sqlite3_errstr(rc));
    refused_is(copier, '7', "/j.db-mj0123459AB", what);
    if( access(super, F_OK)!=0 ) fail(what, "the super-journal is left");
    if( access(journal, F_OK)!=0 ) fail(what, "the journal is left");
    sqlite3_close(db);
    unlink(journal);
    unlink(super);
  }
  /* Opened after what was judged for another. */
  make_database(database, "CREATE TABLE t (v); INSERT INTO t VALUES (1)");
  if( sqlite3_open_v2(database, &db, SQLITE_OPEN_READWRITE, 0)!=SQLITE_OK ) fail("open a database", database);
  judge_journal(copier, 0, 0, 0);
  sqlite3_close(db);
  make_unfinished_journal(folder, journal, 5, 0);
  if( sqlite3_open_v2(database, &db, SQLITE_OPEN_READWRITE, 0)!=SQLITE_OK ) fail("open a database", database);
  if( value_recovered(copier, db, journal, "a database opened later is recovered as any is")!=5 ) fail("a database opened later is recovered as any is", 0);
  sqlite3_close(db);
  unlink(journal);
  unlink(database);
  rmdir(folder);
}

/*
** A pipe at the name of a database's journal, met when SQLite opens the journal
** read-only to learn whether it is hot: refused at once, not waited on. Run in a
** child that an alarm ends, as an open that waits is tried again after a signal.
*/
#include <sys/wait.h>

static void pipe_beside_checks(const char *directory){
  char folder[1024], database[1024], journal[1024];
  pid_t child;
  int status = 0;
  snprintf(folder, sizeof folder, "%s/pipe-beside", directory);
  snprintf(database, sizeof database, "%s/p.db", folder);
  snprintf(journal, sizeof journal, "%s-journal", database);
  if( mkdir(folder, 0700)!=0 ){ fail("make a folder", folder); return; }
  make_database(database, "CREATE TABLE t (v); INSERT INTO t VALUES (1)");
  if( mkfifo(journal, 0600)!=0 ){ fail("make a pipe", journal); return; }
  fflush(stdout);
  fflush(stderr);
  child = fork();
  if( child==0 ){
    sqlite3 *db = 0;
    int rc;
    alarm(5);
    rc = sqlite3_open_v2(database, &db, SQLITE_OPEN_READWRITE, 0);
    if( rc==SQLITE_OK ) rc = sqlite3_exec(db, "BEGIN; SELECT count(*) FROM t; COMMIT", 0, 0, 0);
    _exit((rc & 0xff)==SQLITE_CANTOPEN ? 0 : 1);
  }
  if( child<0 ) fail("make a child", 0);
  else if( waitpid(child, &status, 0)!=child ) fail("wait for a child", 0);
  else if( WIFSIGNALED(status) ) fail("a pipe at a journal's name is refused at once", "the open waited");
  else if( !WIFEXITED(status) || WEXITSTATUS(status)!=0 ) fail("a pipe at a journal's name is not used", 0);
  {
    /* A database's own name opened read-only, as the second connection opens it. */
    char pipe_database[1024];
    snprintf(pipe_database, sizeof pipe_database, "%s/q.db", folder);
    if( mkfifo(pipe_database, 0600)!=0 ) fail("make a pipe", pipe_database);
    else{
      fflush(stdout);
      fflush(stderr);
      child = fork();
      if( child==0 ){
        sqlite3 *db = 0;
        alarm(5);
        if( sqlite3_open_v2(pipe_database, &db, SQLITE_OPEN_READONLY, 0)==SQLITE_OK ){
          sqlite3_exec(db, "SELECT count(*) FROM sqlite_schema", 0, 0, 0);
        }
        _exit(0);
      }
      if( child<0 ) fail("make a child", 0);
      else if( waitpid(child, &status, 0)!=child ) fail("wait for a child", 0);
      else if( WIFSIGNALED(status) ) fail("a pipe at a database's name opened read-only is answered at once", "the open waited");
      unlink(pipe_database);
    }
  }
  unlink(journal);
  unlink(database);
  rmdir(folder);
}


/* 1 where a descriptor of this process open on the file at `path` has
 * O_NONBLOCK, 0 where none has, -1 where none is open on it. */
static int nonblocking_open_of(const char *path){
  struct stat wanted, seen;
  int fd, found = 0;
  if( stat(path, &wanted)!=0 ) return -1;
  for(fd=0; fd<1024; fd++){
    if( fstat(fd, &seen)!=0 || seen.st_dev!=wanted.st_dev || seen.st_ino!=wanted.st_ino ) continue;
    found = 1;
    if( fcntl(fd, F_GETFL) & O_NONBLOCK ) return 1;
  }
  return found ? 0 : -1;
}

/*
** A database the VFS opened read-only, and a journal it opened for a write,
** are read and written with the flags SQLite opened them with.
*/
static void open_flags_checks(const char *directory){
  char folder[1024], database[1024], journal[1024];
  sqlite3 *db = 0;
  int seen;
  snprintf(folder, sizeof folder, "%s/open-flags", directory);
  snprintf(database, sizeof database, "%s/f.db", folder);
  snprintf(journal, sizeof journal, "%s-journal", database);
  if( mkdir(folder, 0700)!=0 ){ fail("make a folder", folder); return; }
  make_database(database, "CREATE TABLE t (v); INSERT INTO t VALUES (1)");
  if( sqlite3_open_v2(database, &db, SQLITE_OPEN_READONLY, 0)!=SQLITE_OK ) fail("open a database read-only", database);
  else{
    exec_or_fail(db, "SELECT count(*) FROM t");
    seen = nonblocking_open_of(database);
    if( seen<0 ) fail("a database opened read-only stays open", database);
    else if( seen ) fail("a database opened read-only is read with the flags SQLite opened it with", "O_NONBLOCK");
  }
  sqlite3_close(db);
  db = 0;
  if( sqlite3_open_v2(database, &db, SQLITE_OPEN_READWRITE, 0)!=SQLITE_OK ) fail("open a database", database);
  else{
    exec_or_fail(db, "BEGIN; INSERT INTO t VALUES (2)");
    seen = nonblocking_open_of(journal);
    if( seen<0 ) fail("a journal is open while its transaction is", journal);
    else if( seen ) fail("a journal is written with the flags SQLite opened it with", "O_NONBLOCK");
    exec_or_fail(db, "COMMIT");
  }
  sqlite3_close(db);
  unlink(journal);
  unlink(database);
  rmdir(folder);
}

#if defined(__linux__)
/*
** A lease another process holds on a file beside a database, the journal SQLite
** looks at before a read or the log a WAL database opens: the open is tried
** again for a while, so a holder that lets the lease go is waited for, and one
** that keeps it does not keep the statement waiting.
*/
#ifndef F_SETLEASE
#define F_SETLEASE 1024
#endif
static volatile sig_atomic_t lease_broken = 0;

static void lease_signal(int number){
  (void) number;
  lease_broken = 1;
}

/* 0: the statement went through; 1: it failed; 2: it waited; 3: no lease can be taken here. */
static int lease_arm(const char *directory, const char *name, int wal, int lets_go, int flags, const char *sql){
  char folder[1024], database[1024], beside[1024], zeros[512], answer = 0;
  int ready[2], status = 0, fd, outcome;
  pid_t holder, reader;
  snprintf(folder, sizeof folder, "%s/%s", directory, name);
  snprintf(database, sizeof database, "%s/l.db", folder);
  snprintf(beside, sizeof beside, wal ? "%s-wal" : "%s-journal", database);
  if( mkdir(folder, 0700)!=0 ){ fail("make a folder", folder); return 1; }
  make_database(database, wal ? "PRAGMA journal_mode=WAL; CREATE TABLE t (v); INSERT INTO t VALUES (1)"
                              : "CREATE TABLE t (v); INSERT INTO t VALUES (1)");
  /* A cleared journal, which SQLite opens to read its first byte, or an empty log. */
  memset(zeros, 0, sizeof zeros);
  unlink(beside);
  fd = open(beside, O_WRONLY | O_CREAT | O_EXCL, 0600);
  if( fd<0 || (!wal && write(fd, zeros, sizeof zeros)!=(ssize_t) sizeof zeros) ){ fail("make a file beside a database", beside); return 1; }
  close(fd);
  if( pipe(ready)!=0 ){ fail("make a pipe", 0); return 1; }
  fflush(stdout);
  fflush(stderr);
  holder = fork();
  if( holder==0 ){
    struct sigaction action;
    sigset_t blocked, waiting;
    int held;
    memset(&action, 0, sizeof action);
    action.sa_handler = lease_signal;
    sigemptyset(&action.sa_mask);
    sigaction(SIGIO, &action, 0);
    sigemptyset(&blocked);
    sigaddset(&blocked, SIGIO);
    sigprocmask(SIG_BLOCK, &blocked, &waiting);
    sigdelset(&waiting, SIGIO);
    held = open(beside, O_RDWR);
    answer = held>=0 && fcntl(held, F_SETLEASE, F_WRLCK)==0 ? 1 : 3;
    if( write(ready[1], &answer, 1)!=1 || answer!=1 ) _exit(0);
    alarm(20);
    while( !lease_broken ) sigsuspend(&waiting);
    if( lets_go ){
      usleep(100000);
      fcntl(held, F_SETLEASE, F_UNLCK);
      _exit(0);
    }
    /* Kept well past the while an open is tried again. */
    sleep(8);
    _exit(0);
  }
  close(ready[1]);
  if( holder<0 || read(ready[0], &answer, 1)!=1 ) answer = 3;
  close(ready[0]);
  if( answer!=1 ){
    if( holder>0 ) waitpid(holder, &status, 0);
    unlink(beside); unlink(database); rmdir(folder);
    return 3;
  }
  reader = fork();
  if( reader==0 ){
    sqlite3 *db = 0;
    int rc;
    alarm(5);
    rc = sqlite3_open_v2(database, &db, flags, 0);
    if( rc==SQLITE_OK ) rc = sqlite3_exec(db, sql, 0, 0, 0);
    _exit(rc==SQLITE_OK ? 0 : 1);
  }
  if( reader<0 || waitpid(reader, &status, 0)!=reader ) outcome = 1;
  else outcome = WIFSIGNALED(status) ? 2 : WIFEXITED(status) && WEXITSTATUS(status)==0 ? 0 : 1;
  kill(holder, SIGKILL);
  waitpid(holder, &status, 0);
  unlink(beside);
  {
    char shm[1100];
    snprintf(shm, sizeof shm, "%s-shm", database);
    unlink(shm);
  }
  unlink(database);
  rmdir(folder);
  return outcome;
}

static void lease_beside_checks(const char *directory){
  int outcome = lease_arm(directory, "lease-journal-let-go", 0, 1, SQLITE_OPEN_READONLY, "SELECT count(*) FROM t");
  if( outcome==3 ){
    printf("SKIP leases beside a database: no lease can be taken in %s\n", directory);
    return;
  }
  if( outcome!=0 ) fail("a journal whose lease is let go is read", outcome==2 ? "the open waited" : "the statement failed");
  if( lease_arm(directory, "lease-journal-kept", 0, 0, SQLITE_OPEN_READWRITE, "SELECT count(*) FROM t")==2 ){
    fail("a journal whose lease is kept does not keep a statement waiting", "the open waited");
  }
  outcome = lease_arm(directory, "lease-log-let-go", 1, 1, SQLITE_OPEN_READWRITE, "INSERT INTO t VALUES (2)");
  if( outcome!=0 ) fail("a log whose lease is let go is written", outcome==2 ? "the open waited" : "the statement failed");
  if( lease_arm(directory, "lease-log-kept", 1, 0, SQLITE_OPEN_READWRITE, "INSERT INTO t VALUES (2)")==2 ){
    fail("a log whose lease is kept does not keep a statement waiting", "the open waited");
  }
}
#endif
#endif

int main(int argc, char **argv){
  char target[1024], source[1024], missing[1024], plain[1024], expected[64], text[512];
  sqlite3 *copier = 0, *other = 0;
  struct stat stats;
  char *error = 0;
  FILE *file;
  int rc;
#if defined(_WIN32)
  /* The other process of replace_checks: a WAL connection that keeps its log open, truncated, until told to go on. */
  if( argc==5 && strcmp(argv[1], "--hold-wal")==0 ){
    sqlite3 *held = 0;
    FILE *mark;
    rc = sqlite3_open_v2(argv[2], &held, SQLITE_OPEN_READWRITE, "win32");
    if( rc==SQLITE_OK ) rc = sqlite3_exec(held, "PRAGMA journal_mode = WAL; INSERT INTO w VALUES (3); PRAGMA wal_checkpoint(TRUNCATE)", 0, 0, 0);
    if( rc==SQLITE_OK && (mark = fopen(argv[3], "wb"))!=0 ) fclose(mark);
    for( int waited=0; rc==SQLITE_OK && waited<1200 && !(mark = fopen(argv[4], "rb")); waited++ ) Sleep(50);
    if( mark ) fclose(mark);
    if( rc==SQLITE_OK ) rc = sqlite3_exec(held, "INSERT INTO w VALUES (4)", 0, 0, 0);
    sqlite3_close(held);
    return rc==SQLITE_OK ? 0 : 1;
  }
  /* A folder on a volume that keeps no lists, one of a share and three SIDs are optional. */
  if( argc<2 || argc>5 ){
    fprintf(stderr, "usage: %s DIRECTORY [FOLDER-WITHOUT-LISTS|-] [REMOTE-FOLDER|-] [MEMBER,GROUP,OUTSIDER]\n", argv[0]);
    return 2;
  }
  read_me();
  /* Before the library registers, which takes the CreateFileW it finds. */
  hook_create_file();
  {
    /* The paths the checks open are spelled as the extension host spells them. */
    static char spelled_one[1024], spelled_two[1024];
    own_spelling(argv[1], spelled_one, sizeof spelled_one);
    argv[1] = spelled_one;
    if( argc>=3 && strcmp(argv[2], "-")!=0 ){ own_spelling(argv[2], spelled_two, sizeof spelled_two); argv[2] = spelled_two; }
  }
#else
  driver_path = argv[0];
  {
    /* The checks make files with fopen and judge who may write them: they
    ** are written for the modes a umask of 022 gives. */
    mode_t was = umask(022);
    if( argc==2 ){
      printf("copy driver: uid %u, gid %u, umask was %03o", (unsigned) geteuid(), (unsigned) getegid(), (unsigned) was);
#if defined(__linux__)
      {
        struct statfs volume;
        if( statfs(argv[1], &volume)==0 ) printf(", volume kind %lx", (unsigned long) volume.f_type);
      }
#endif
      printf("\n");
    }
  }
  if( argc==4 && strcmp(argv[1], "--write")==0 ){
    sqlite3 *writer = 0;
    rc = sqlite3_open_v2(argv[2], &writer, SQLITE_OPEN_READWRITE, "unix");
    if( rc==SQLITE_OK ) rc = sqlite3_exec(writer, argv[3], 0, 0, 0);
    sqlite3_close(writer);
    return rc==SQLITE_OK ? 0 : 1;
  }
  if( argc!=2 ){
    fprintf(stderr, "usage: %s DIRECTORY\n", argv[0]);
    return 2;
  }
#endif
  snprintf(target, sizeof target, "%s/target.db", argv[1]);
  snprintf(source, sizeof source, "%s/source.db", argv[1]);
  snprintf(missing, sizeof missing, "%s/missing.db", argv[1]);
  snprintf(plain, sizeof plain, "%s/plain.db", argv[1]);
  unlink(missing);

  make_database(target, "PRAGMA page_size=4096; CREATE TABLE old(v); INSERT INTO old VALUES (1)");
  /* Another page size, and rows on overflow pages. */
  make_database(source, "PRAGMA page_size=8192; CREATE TABLE fresh(v);"
    "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<300)"
    " INSERT INTO fresh SELECT randomblob(i*40) FROM n");
  file = fopen(plain, "wb");
  if( file ){ for( int i=0; i<4096; i++ ) fputc('x', file); fclose(file); }

#if defined(__APPLE__) || defined(__linux__)
  list_watch_calls();
#endif
  if( sqlite3_open(":memory:", &copier)!=SQLITE_OK ) fail("open the copier", 0);
  /* SQLITE_OK_LOAD_PERMANENTLY: the VFS it registered keeps the library loaded. */
  rc = sqlite3_sqliteexplorercopy_init(copier, &error, &sqlite3Apis);
  if( rc!=SQLITE_OK && rc!=SQLITE_OK_LOAD_PERMANENTLY ) fail("register the copy", error);
  sqlite3_free(error);
#if defined(_WIN32) && defined(COPY_DRIVER_TIMEOUTS)
  /* Only these: every other check would meet contexts that time out. */
  timeout_checks(copier, argv[1]);
  sqlite3_close(copier);
  if( failures ) return 1;
  printf("timeout checks passed\n");
  return 0;
#endif

  /* Nothing open to copy into, no name, no file: each refused, nothing made. */
  if( call(copier, "sqlite_explorer_copy_from", source, text, sizeof text)==SQLITE_OK ) fail("a copy with nothing open", text);
  if( call(copier, "sqlite_explorer_copy_open", 0, text, sizeof text)==SQLITE_OK ) fail("an open without a name", text);
  rc = call(copier, "sqlite_explorer_copy_open", missing, text, sizeof text);
  if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("an open of a missing file", text);
  if( stat(missing, &stats)==0 ) fail("a missing file is not made", missing);
  if( call(copier, "sqlite_explorer_copy_from", source, text, sizeof text)==SQLITE_OK ) fail("a copy after a failed open", text);

  /* The open says which file the handle is on. */
#if defined(_WIN32)
  identity_of(target, expected, sizeof expected, 0, 0, 0);
#else
  if( stat(target, &stats)!=0 ) fail("stat the target", target);
  snprintf(expected, sizeof expected, "%llu:%llu", (unsigned long long) stats.st_dev, (unsigned long long) stats.st_ino);
#endif
  if( call(copier, "sqlite_explorer_copy_open", target, text, sizeof text)!=SQLITE_OK || strcmp(text, expected)!=0 ){
    fail("the file the open names", text);
  }

  /* Another connection's lock: refused as such, and the handle is let go. */
  if( sqlite3_open(target, &other)!=SQLITE_OK ) fail("open another connection", 0);
  exec_or_fail(other, "BEGIN; SELECT count(*) FROM old");
  rc = call(copier, "sqlite_explorer_copy_from", source, text, sizeof text);
  if( (rc & 0xff)!=SQLITE_BUSY ) fail("a copy beside another connection's lock", text);
  exec_or_fail(other, "COMMIT");
  sqlite3_close(other);
  snprintf(text, sizeof text, "%s-journal", target);
  if( stat(text, &stats)==0 ) fail("a copy refused by a lock leaves no journal", text);
  if( call(copier, "sqlite_explorer_copy_from", source, text, sizeof text)==SQLITE_OK ) fail("a second copy on a handle let go", text);
  tables_are(target, "old");

  /* An open replaces an earlier one; a source that is missing fails the copy and lets go. */
  call(copier, "sqlite_explorer_copy_open", target, text, sizeof text);
  call(copier, "sqlite_explorer_copy_open", target, text, sizeof text);
  rc = call(copier, "sqlite_explorer_copy_from", missing, text, sizeof text);
  if( (rc & 0xff)!=SQLITE_CANTOPEN ) fail("a copy from a missing file", text);
  if( call(copier, "sqlite_explorer_copy_from", source, text, sizeof text)==SQLITE_OK ) fail("a copy on a handle let go", text);

  /* The copy. */
  call(copier, "sqlite_explorer_copy_open", target, text, sizeof text);
  if( call(copier, "sqlite_explorer_copy_from", source, text, sizeof text)!=SQLITE_OK || strcmp(text, "1")!=0 ) fail("the copy", text);
  tables_are(target, "fresh");

  /* A file that is not a database. */
  call(copier, "sqlite_explorer_copy_open", plain, text, sizeof text);
  rc = call(copier, "sqlite_explorer_copy_from", source, text, sizeof text);
  if( (rc & 0xff)!=SQLITE_NOTADB ) fail("a copy into a file that is not a database", text);

#if defined(_WIN32)
  list_checks(copier, argv[1]);
  windows_beside_checks(copier, argv[1]);
  replace_checks(copier, argv[1]);
  writers_checks(copier, argv[1]);
  recovery_checks(copier, argv[1]);
  lookup_checks(copier, argv[1]);
  path_checks(copier, argv[1]);
  where_checks(argv[1]);
  if( argc>=3 && strcmp(argv[2], "-")!=0 ) unlisted_checks(argv[2]);
  if( argc>=4 && strcmp(argv[3], "-")!=0 ) remote_hold_checks(copier, argv[3], argv[1]);
  /* The SIDs of two local accounts and a local group only the first is in. */
  if( argc==5 ) account_checks(copier, argv[1], argv[4]);
  else printf("not run: the checks of accounts a database's list names through a group (no MEMBER,GROUP,OUTSIDER given)\n");
  kind_table_checks(copier, argv[1], argc==5 ? argv[4] : 0);
  sign_in_checks(copier, argv[1]);
  service_checks(copier, argv[1]);
  if( argc>=4 && strcmp(argv[3], "-")!=0 ) service_remote_checks(copier, argv[3]);
  unmodelled_refusal_checks(copier, argv[1]);
#else
  folder_checks(argv[1]);
  beside_checks(copier, argv[1]);
  replace_checks(copier, argv[1]);
  peek_checks(copier, argv[1]);
  judged_journal_checks(copier, argv[1]);
  pipe_beside_checks(argv[1]);
  open_flags_checks(argv[1]);
#if defined(__linux__)
  lease_beside_checks(argv[1]);
#endif
  output_checks(copier, argv[1], source);
  shared_output_checks(copier, argv[1], source);
#endif
#if defined(__APPLE__) || defined(__linux__)
  empty_checks(copier, argv[1]);
  made_mode_checks(argv[1]);
  beside_list_checks(copier, argv[1]);
#endif
#if defined(__APPLE__)
  entries_checks(copier, argv[1]);
  volume_checks(copier, argv[1]);
  entries_at_checks(copier, argv[1]);
  bare_checks(copier, argv[1]);
#elif defined(__linux__)
  defaults_checks(copier, argv[1]);
  set_entries_checks(copier, argv[1]);
  nfs4_copy_checks(copier, argv[1]);
#endif
  sqlite3_close(copier);
  if( failures ) return 1;
  printf("copy checks passed\n");
  return 0;
}
