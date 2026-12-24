/*
 * Bounded EXPLAIN QUERY PLAN reader and grid cell helpers, compiled into
 * sql.js and as a native loadable SQLite extension. Only this file owns plan
 * extraction: neither JavaScript binding has to materialize an unbounded
 * detail string or array.
 */
#include "sqlite3ext.h"
SQLITE_EXTENSION_INIT1

#ifndef SQLITE_EXPLORER_PLAN_MAX_ROWS
#define SQLITE_EXPLORER_PLAN_MAX_ROWS 1001
#endif
#ifndef SQLITE_EXPLORER_PLAN_MAX_DETAIL_BYTES
#define SQLITE_EXPLORER_PLAN_MAX_DETAIL_BYTES 65536
#endif
#define PLAN_MAX_JSON_BYTES (4 * 1024 * 1024)
#define PLAN_MAX_SQL_BYTES (4 * 65536)
#define PLAN_MAX_VDBE_OPS 100000

static int bounded_length(const char *text, int limit) {
    int length = 0;
    while (length < limit && text[length]) length++;
    return length;
}

static int empty_tail(const char *tail) {
    while (*tail == ' ' || *tail == '\n' || *tail == '\r' || *tail == '\t' || *tail == '\f') tail++;
    return *tail == 0;
}

/* Reserve the escaped size before appending any bytes to the result buffer. */
static int append_detail(sqlite3_str *output, const unsigned char *text, int length) {
    int escaped = 2;
    for (int index = 0; index < length; index++) {
        escaped += text[index] < 0x20 ? 6 : (text[index] == '"' || text[index] == '\\' ? 2 : 1);
    }
    if (escaped > PLAN_MAX_JSON_BYTES - sqlite3_str_length(output) - 2) return SQLITE_TOOBIG;
    sqlite3_str_appendchar(output, 1, '"');
    int start = 0;
    for (int index = 0; index < length; index++) {
        unsigned char value = text[index];
        if (value < 0x20 || value == '"' || value == '\\') {
            sqlite3_str_append(output, (const char *) text + start, index - start);
            if (value < 0x20) sqlite3_str_appendf(output, "\\u%04x", (unsigned) value);
            else { sqlite3_str_appendchar(output, 1, '\\'); sqlite3_str_appendchar(output, 1, value); }
            start = index + 1;
        }
    }
    sqlite3_str_append(output, (const char *) text + start, length - start);
    sqlite3_str_appendchar(output, 1, '"');
    return sqlite3_str_errcode(output);
}

static void query_plan(sqlite3_context *context, int argc, sqlite3_value **argv) {
    sqlite3 *db = sqlite3_context_db_handle(context);
    sqlite3_stmt *check = 0, *plan = 0;
    sqlite3_str *output = 0;
    char *wrapped = 0, *explained = 0, *json = 0;
    const char *tail = 0, *message = 0;
    char sqlite_message[4097];
    int rc = SQLITE_OK, rows = 0;
    int old_length = -1, old_sql_length = -1, old_ops = -1;

    if (argc < 1 || argc > 101 || sqlite3_value_type(argv[0]) != SQLITE_TEXT) {
        sqlite3_result_error(context, "Query plan requires SQL text and at most 100 positional parameters.", -1);
        return;
    }
    int sql_bytes = sqlite3_value_bytes(argv[0]);
    if (sql_bytes > PLAN_MAX_SQL_BYTES) {
        sqlite3_result_error(context, "Query plan SQL exceeds 262,144 UTF-8 bytes.", -1);
        return;
    }
    const char *sql = (const char *) sqlite3_value_text(argv[0]);
    if (!sql) { sqlite3_result_error_nomem(context); return; }
    if (bounded_length(sql, sql_bytes) != sql_bytes) {
        sqlite3_result_error(context, "Query plan SQL must not contain NUL characters.", -1);
        return;
    }

    /* Limit compilation as well as extraction. These connection limits are
     * restored on every exit, before SQLite returns to the caller's statement.
     * Never raise a stricter limit previously installed by the host. */
    old_length = sqlite3_limit(db, SQLITE_LIMIT_LENGTH, -1);
    sqlite3_limit(db, SQLITE_LIMIT_LENGTH, old_length < 1048576 ? old_length : 1048576);
    old_sql_length = sqlite3_limit(db, SQLITE_LIMIT_SQL_LENGTH, -1);
    sqlite3_limit(db, SQLITE_LIMIT_SQL_LENGTH, old_sql_length < 524288 ? old_sql_length : 524288);
    old_ops = sqlite3_limit(db, SQLITE_LIMIT_VDBE_OP, -1);
    sqlite3_limit(db, SQLITE_LIMIT_VDBE_OP, old_ops < PLAN_MAX_VDBE_OPS ? old_ops : PLAN_MAX_VDBE_OPS);

    /* Compile inside SELECT grammar before preparing the original text.
     * Some PRAGMAs have prepare-time effects, so readonly() alone is not an
     * adequate admission check for arbitrary input. No user SELECT is stepped. */
    wrapped = sqlite3_mprintf("SELECT * FROM (\n%s\n)", sql);
    if (!wrapped) { rc = SQLITE_NOMEM; goto cleanup; }
    rc = sqlite3_prepare_v2(db, wrapped, -1, &check, &tail);
    if (rc != SQLITE_OK) goto cleanup;
    if (!check || !empty_tail(tail) || !sqlite3_stmt_readonly(check)) {
        message = "Exactly one read query is required for a query plan."; goto cleanup;
    }
    if (sqlite3_bind_parameter_count(check) != argc - 1) {
        message = "Query plan positional parameter count does not match."; goto cleanup;
    }
    rc = sqlite3_finalize(check); check = 0;
    if (rc != SQLITE_OK) goto cleanup;

    explained = sqlite3_mprintf("EXPLAIN QUERY PLAN %s", sql);
    if (!explained) { rc = SQLITE_NOMEM; goto cleanup; }
    rc = sqlite3_prepare_v2(db, explained, -1, &plan, &tail);
    if (rc != SQLITE_OK) goto cleanup;
    if (!plan || !empty_tail(tail) || sqlite3_column_count(plan) != 4) {
        message = "SQLite returned an unsupported query plan."; goto cleanup;
    }
    for (int index = 1; index < argc; index++) {
        rc = sqlite3_bind_value(plan, index, argv[index]);
        if (rc != SQLITE_OK) goto cleanup;
    }
    output = sqlite3_str_new(0);
    if (!output) { rc = SQLITE_NOMEM; goto cleanup; }
    sqlite3_str_appendchar(output, 1, '[');
    while (rows < SQLITE_EXPLORER_PLAN_MAX_ROWS && (rc = sqlite3_step(plan)) == SQLITE_ROW) {
        /* Inspect SQLite-owned UTF-8 before copying it into a result string. */
        const unsigned char *detail = sqlite3_column_text(plan, 3);
        int length = sqlite3_column_bytes(plan, 3);
        if (!detail) { rc = SQLITE_NOMEM; goto cleanup; }
        if (length > SQLITE_EXPLORER_PLAN_MAX_DETAIL_BYTES) {
            message = "Query plan detail exceeds the 65,536-byte limit."; goto cleanup;
        }
        if (sqlite3_str_length(output) > PLAN_MAX_JSON_BYTES - 100) {
            message = "Query plan exceeds the 4 MiB result limit."; goto cleanup;
        }
        sqlite3_str_appendf(output, "%s[%d,%d,%d,", rows ? "," : "",
            sqlite3_column_int(plan, 0), sqlite3_column_int(plan, 1), sqlite3_column_int(plan, 2));
        rc = append_detail(output, detail, length);
        if (rc != SQLITE_OK) {
            if (rc == SQLITE_TOOBIG) message = "Query plan exceeds the 4 MiB result limit.";
            goto cleanup;
        }
        sqlite3_str_appendchar(output, 1, ']');
        rows++;
    }
    if (rc != SQLITE_DONE && rc != SQLITE_OK) goto cleanup;
    sqlite3_str_appendchar(output, 1, ']');
    rc = sqlite3_str_errcode(output);

cleanup:
    if (rc != SQLITE_OK && rc != SQLITE_DONE && !message) {
        const char *error = rc == SQLITE_NOMEM ? "Query plan compilation or allocation limit exceeded." : sqlite3_errmsg(db);
        int length = bounded_length(error, 4096);
        for (int index = 0; index < length; index++) sqlite_message[index] = error[index];
        sqlite_message[length] = 0;
        message = sqlite_message;
    }
    if (check) sqlite3_finalize(check);
    if (plan) sqlite3_finalize(plan);
    sqlite3_free(wrapped);
    sqlite3_free(explained);
    if (output) json = sqlite3_str_finish(output);
    if (old_length >= 0) sqlite3_limit(db, SQLITE_LIMIT_LENGTH, old_length);
    if (old_sql_length >= 0) sqlite3_limit(db, SQLITE_LIMIT_SQL_LENGTH, old_sql_length);
    if (old_ops >= 0) sqlite3_limit(db, SQLITE_LIMIT_VDBE_OP, old_ops);
    if (message) { sqlite3_free(json); sqlite3_result_error(context, message, -1); }
    else if (!json) sqlite3_result_error_nomem(context);
    else sqlite3_result_text(context, json, -1, sqlite3_free);
}

/*
 * Grid page cell helpers. Each replaces SQL that called typeof() and
 * octet_length() several times per cell. Engines call them only for UTF-8
 * databases, where sqlite3_value_text() and sqlite3_value_bytes() return the
 * stored bytes unconverted, and every scan stays inside those bytes.
 */
static int byte_limit(sqlite3_context *context, sqlite3_value *value, sqlite3_int64 *limit) {
    if (sqlite3_value_type(value) != SQLITE_INTEGER
        || (*limit = sqlite3_value_int64(value)) < 0 || *limit > 0x7fffffff) {
        sqlite3_result_error(context, "Grid cell helper limits must be integers from 0 to 2147483647.", -1);
        return 0;
    }
    return 1;
}

static int is_oversized(sqlite3_value *value, sqlite3_int64 limit) {
    int type = sqlite3_value_type(value);
    return (type == SQLITE_TEXT || type == SQLITE_BLOB) && sqlite3_value_bytes(value) > limit;
}

/* substr(value, 1, characters) as the bundled SQLite divides text: NUL ends
 * it, and any other byte above 0x7f starts a character that absorbs the
 * continuation bytes after it (tag-20260418-01 in sqlite3.c). SQLite leaves
 * that division of malformed UTF-8 unspecified, so the differential tests
 * compare this with substr() on every runtime build. */
static int text_prefix_bytes(const unsigned char *text, int length, sqlite3_int64 characters) {
    int index = 0;
    while (index < length && characters > 0) {
        unsigned char lead = text[index];
        if (!lead) break;
        index++;
        if (lead >= 0x80) {
            while (index < length && (text[index] & 0xc0) == 0x80) index++;
        }
        characters--;
    }
    return index;
}

/* The value, or a bounded prefix of TEXT or a BLOB longer than limit bytes. */
static void cell_preview(sqlite3_context *context, int argc, sqlite3_value **argv) {
    sqlite3_int64 limit, characters;
    (void) argc;
    if (!byte_limit(context, argv[1], &limit) || !byte_limit(context, argv[2], &characters)) return;
    int type = sqlite3_value_type(argv[0]);
    if (type == SQLITE_TEXT) {
        const unsigned char *text = sqlite3_value_text(argv[0]);
        int length = sqlite3_value_bytes(argv[0]);
        if (!text) { sqlite3_result_error_nomem(context); return; }
        if (length > limit) {
            sqlite3_result_text(context, (const char *) text,
                text_prefix_bytes(text, length, characters), SQLITE_TRANSIENT);
            return;
        }
    } else if (type == SQLITE_BLOB) {
        const void *blob = sqlite3_value_blob(argv[0]);
        if (sqlite3_value_bytes(argv[0]) > limit) {
            sqlite3_result_blob(context, blob, (int) limit, SQLITE_TRANSIENT);
            return;
        }
    }
    sqlite3_result_value(context, argv[0]);
}

/* NULL when no argument after the limit is oversized, otherwise one token
 * per argument joined by '|': empty, or t/b and the byte length. */
static void cell_metadata(sqlite3_context *context, int argc, sqlite3_value **argv) {
    sqlite3_int64 limit;
    if (argc < 2) {
        sqlite3_result_error(context, "Grid cell metadata requires a limit and at least one value.", -1);
        return;
    }
    if (!byte_limit(context, argv[0], &limit)) return;
    int index = 1;
    while (index < argc && !is_oversized(argv[index], limit)) index++;
    if (index == argc) return;
    sqlite3_str *output = sqlite3_str_new(0);
    for (index = 1; index < argc; index++) {
        if (index > 1) sqlite3_str_appendchar(output, 1, '|');
        if (is_oversized(argv[index], limit)) {
            sqlite3_str_appendf(output, "%c%d",
                sqlite3_value_type(argv[index]) == SQLITE_TEXT ? 't' : 'b',
                sqlite3_value_bytes(argv[index]));
        }
    }
    int rc = sqlite3_str_errcode(output);
    int length = sqlite3_str_length(output);
    char *tokens = sqlite3_str_finish(output);
    if (rc != SQLITE_OK || !tokens) {
        sqlite3_free(tokens);
        if (rc == SQLITE_TOOBIG) sqlite3_result_error_toobig(context);
        else sqlite3_result_error_nomem(context);
        return;
    }
    sqlite3_result_text(context, tokens, length, sqlite3_free);
}

/* Shortest-form UTF-8 scalar values with no NUL, no leading BOM and neither
 * U+FFFE nor U+FFFF. Both engines decode such bytes to a string that encodes
 * back to them; anything else needs the stored bytes. Returns the string's
 * UTF-16 length, or -1 when the bytes are not plain. */
static int plain_utf8_units(const unsigned char *text, int length) {
    if (length >= 3 && text[0] == 0xef && text[1] == 0xbb && text[2] == 0xbf) return -1;
    int index = 0, units = 0;
    while (index < length) {
        unsigned lead = text[index];
        if (lead < 0x80) {
            if (!lead) return -1;
            index++;
            units++;
            continue;
        }
        int extra = lead >= 0xc2 && lead <= 0xdf ? 1
            : lead >= 0xe0 && lead <= 0xef ? 2
            : lead >= 0xf0 && lead <= 0xf4 ? 3 : 0;
        if (!extra || length - index <= extra) return -1;
        unsigned point = lead & (0x3fu >> extra);
        for (int offset = 1; offset <= extra; offset++) {
            unsigned next = text[index + offset];
            if ((next & 0xc0) != 0x80) return -1;
            point = (point << 6) | (next & 0x3f);
        }
        if (extra == 2 && (point < 0x800 || (point >= 0xd800 && point <= 0xdfff) || point >= 0xfffe)) return -1;
        if (extra == 3 && (point < 0x10000 || point > 0x10ffff)) return -1;
        index += extra + 1;
        units += extra == 3 ? 2 : 1;
    }
    return units;
}

static int is_plain_utf8(const unsigned char *text, int length) {
    return plain_utf8_units(text, length) >= 0;
}

/* For TEXT of at most limit bytes: NULL when is_plain_utf8, else its bytes as
 * a BLOB. 0 for longer TEXT and NULL for other values, so the common cells
 * cost nothing to transport. */
static void cell_text_check(sqlite3_context *context, int argc, sqlite3_value **argv) {
    sqlite3_int64 limit;
    (void) argc;
    if (!byte_limit(context, argv[1], &limit)) return;
    if (sqlite3_value_type(argv[0]) != SQLITE_TEXT) return;
    const unsigned char *text = sqlite3_value_text(argv[0]);
    int length = sqlite3_value_bytes(argv[0]);
    if (!text) { sqlite3_result_error_nomem(context); return; }
    if (length > limit) sqlite3_result_int(context, 0);
    else if (!is_plain_utf8(text, length)) sqlite3_result_blob(context, text, length, SQLITE_TRANSIENT);
}

static unsigned char fold_ascii(unsigned char c) {
    return c >= 'A' && c <= 'Z' ? (unsigned char) (c | 0x20) : c;
}

static int contains_folded(const unsigned char *text, int length, const unsigned char *needle, int size) {
    for (int start = 0; start + size <= length; start++) {
        int index = 0;
        while (index < size && fold_ascii(text[start + index]) == fold_ascii(needle[index])) index++;
        if (index == size) return 1;
    }
    return 0;
}

/* An ASCII needle in NUL-terminated text, stopping at the first NUL as LIKE
 * does. The needle holds no NUL, so a compare never passes the text's. */
static int contains_ascii(const unsigned char *text, const unsigned char *needle, int size) {
    if (!size) return 1;
    unsigned char first = fold_ascii(needle[0]);
    for (const unsigned char *at = text; *at; at++) {
        if (fold_ascii(*at) != first) continue;
        int index = 1;
        while (index < size && fold_ascii(at[index]) == fold_ascii(needle[index])) index++;
        if (index == size) return 1;
    }
    return 0;
}

/* Whether any argument after the first matches LIKE '%needle%' ESCAPE '\'
 * with the first argument as the literal needle: 1, 0, or NULL when only
 * SQLite's LIKE can tell. LIKE folds ASCII case only and stops at a NUL.
 * Its UTF-8 reader returns every byte below 0x80 as itself and never decodes
 * other bytes to one, so an ASCII needle is searched in any text's bytes. A
 * non-ASCII needle is compared byte by byte only with plain UTF-8
 * (is_plain_utf8); other TEXT gives NULL unless a plain value matched. A
 * needle that is not plain, or that LIKE could refuse as too long, always
 * gives NULL. BLOBs never match LIKE in a LIKE_DOESNT_MATCH_BLOBS build and
 * are text in any other. INTEGER and REAL text holds only digits, '-', '+',
 * '.', 'e' and "Inf", so a needle with any other character never matches one
 * and skips its conversion. The caller must not use this under
 * PRAGMA case_sensitive_like. */
static void like_any(sqlite3_context *context, int argc, sqlite3_value **argv) {
    if (argc < 2) {
        sqlite3_result_error(context, "sqlite_explorer_like_any needs a needle and a value", -1);
        return;
    }
    if (sqlite3_value_type(argv[0]) != SQLITE_TEXT) return;
    const unsigned char *needle = sqlite3_value_text(argv[0]);
    int size = sqlite3_value_bytes(argv[0]);
    if (!needle) { sqlite3_result_error_nomem(context); return; }
    /* Escaping at most doubles the needle inside its two '%'. */
    int pattern_limit = sqlite3_limit(sqlite3_context_db_handle(context), SQLITE_LIMIT_LIKE_PATTERN_LENGTH, -1);
    if ((sqlite3_int64) size * 2 + 2 > pattern_limit) return;
    int ascii = 1, integer_text = 1, real_text = 1;
    for (int index = 0; index < size; index++) {
        unsigned char c = fold_ascii(needle[index]);
        int digit = c >= '0' && c <= '9';
        if (!c || c >= 0x80) ascii = 0;
        if (!digit && c != '-') integer_text = 0;
        if (!digit && c != '-' && c != '+' && c != '.' && c != 'e' && c != 'i' && c != 'n' && c != 'f') real_text = 0;
    }
    if (!ascii && !is_plain_utf8(needle, size)) return;
    int blobs_match = sqlite3_user_data(context) != 0;
    int undecided = 0;
    for (int index = 1; index < argc; index++) {
        int type = sqlite3_value_type(argv[index]);
        if (type == SQLITE_NULL
            || (type == SQLITE_INTEGER && !integer_text)
            || (type == SQLITE_FLOAT && !real_text)
            || (type == SQLITE_BLOB && !blobs_match)) continue;
        const unsigned char *text = sqlite3_value_text(argv[index]);
        int length = sqlite3_value_bytes(argv[index]);
        if (!text) {
            if (length) { sqlite3_result_error_nomem(context); return; }
            text = (const unsigned char *) "";
        }
        int found;
        if (ascii) {
            found = contains_ascii(text, needle, size);
        } else if ((type == SQLITE_TEXT || type == SQLITE_BLOB) && !is_plain_utf8(text, length)) {
            undecided = 1;
            continue;
        } else {
            found = contains_folded(text, length, needle, size);
        }
        if (found) {
            sqlite3_result_int(context, 1);
            return;
        }
    }
    if (!undecided) sqlite3_result_int(context, 0);
}

/* SQLite's text for each REAL argument after the first, as "index:text"
 * joined by '|', where index counts from the first argument's value. NULL
 * when no argument is REAL. The text comes from a copy of the value, so it is
 * exactly what CAST(value AS TEXT) produces. One packed column per row costs
 * a native row object far less than one mostly-NULL column per value. */
static void real_texts(sqlite3_context *context, int argc, sqlite3_value **argv) {
    sqlite3_int64 base;
    if (argc < 2) {
        sqlite3_result_error(context, "REAL text packing requires a base index and at least one value.", -1);
        return;
    }
    if (!byte_limit(context, argv[0], &base)) return;
    sqlite3_str *output = 0;
    for (int index = 1; index < argc; index++) {
        if (sqlite3_value_type(argv[index]) != SQLITE_FLOAT) continue;
        sqlite3_value *copy = sqlite3_value_dup(argv[index]);
        const unsigned char *text = copy ? sqlite3_value_text(copy) : 0;
        if (!text) {
            sqlite3_value_free(copy);
            sqlite3_free(output ? sqlite3_str_finish(output) : 0);
            sqlite3_result_error_nomem(context);
            return;
        }
        if (!output) output = sqlite3_str_new(0);
        else sqlite3_str_appendchar(output, 1, '|');
        sqlite3_str_appendf(output, "%lld:%s", base + index - 1, (const char *) text);
        sqlite3_value_free(copy);
    }
    if (!output) return;
    int rc = sqlite3_str_errcode(output);
    int length = sqlite3_str_length(output);
    char *packed = sqlite3_str_finish(output);
    if (rc != SQLITE_OK || !packed) {
        sqlite3_free(packed);
        if (rc == SQLITE_TOOBIG) sqlite3_result_error_toobig(context);
        else sqlite3_result_error_nomem(context);
        return;
    }
    sqlite3_result_text(context, packed, length, sqlite3_free);
}

/*
 * One BLOB per row chunk of at most 100 values carrying what the four helpers
 * above return for each value: cell_preview's value, cell_metadata's
 * oversized length, cell_text_check's verdict or bytes, and real_texts' text.
 * Every number is little-endian.
 *
 *   u8 version (1), u8 value count, u32 offset of the text area
 *   per value: u8 tag, then
 *     0 NULL
 *     1 INTEGER   i64
 *     2 REAL      f64, u8 length, SQLite's text for it
 *     3 TEXT      u32 UTF-16 length, u32 byte length; bytes in the text area
 *     4 TEXT      u32 byte length, bytes (not plain UTF-8)
 *     5 TEXT      u32 stored byte length, u32 UTF-16 length, u32 preview byte
 *                 length; preview bytes in the text area (oversized)
 *     6 TEXT      u32 stored byte length, u32 preview byte length, preview
 *                 bytes (oversized, preview not plain UTF-8)
 *     7 BLOB      u32 byte length, bytes
 *     8 BLOB      u32 stored byte length, u32 preview byte length, bytes
 *   text area: the plain UTF-8 bytes of tags 3 and 5, in value order, which
 *   the reader decodes with one call per chunk
 */
#define PACK_MAX_VALUES 100
#define PACK_MAX_REAL_TEXT 255
/* SQLite's text for a REAL below 2^53 in magnitude takes at most 24 bytes. */
#define PACK_REAL_TEXT_ROOM 32

struct pack_cell {
    int tag;
    const unsigned char *bytes;
    int length;   /* bytes carried: whole value or preview */
    int stored;   /* stored byte length of an oversized value */
    int units;    /* UTF-16 length of plain text */
    sqlite3_value *copy;
    char real[PACK_REAL_TEXT_ROOM];
};

static unsigned char *put_u32(unsigned char *out, sqlite3_uint64 value) {
    for (int index = 0; index < 4; index++) out[index] = (unsigned char) (value >> (8 * index));
    return out + 4;
}

static unsigned char *put_u64(unsigned char *out, sqlite3_uint64 value) {
    for (int index = 0; index < 8; index++) out[index] = (unsigned char) (value >> (8 * index));
    return out + 8;
}

static unsigned char *put_bytes(unsigned char *out, const unsigned char *bytes, int length) {
    for (int index = 0; index < length; index++) out[index] = bytes[index];
    return out + length;
}

static void cell_pack(sqlite3_context *context, int argc, sqlite3_value **argv) {
    sqlite3_int64 limit, characters;
    struct pack_cell cells[PACK_MAX_VALUES];
    int count = argc - 2;
    if (count < 1 || count > PACK_MAX_VALUES) {
        sqlite3_result_error(context, "Grid cell packing requires two limits and 1 to 100 values.", -1);
        return;
    }
    if (!byte_limit(context, argv[0], &limit) || !byte_limit(context, argv[1], &characters)) return;
    sqlite3_uint64 descriptors = 0, area = 0;
    int ready = 0, failed = 0;
    for (; ready < count; ready++) {
        sqlite3_value *value = argv[ready + 2];
        struct pack_cell *cell = &cells[ready];
        cell->copy = 0;
        int type = sqlite3_value_type(value);
        if (type == SQLITE_INTEGER) {
            cell->tag = 1;
            descriptors += 9;
        } else if (type == SQLITE_FLOAT) {
            cell->tag = 2;
            /* real_texts' text. SQLite writes a REAL as "%!.*g" with 17 digits
             * (the copy below has no connection, and neither engine changes a
             * connection's SQLITE_DBCONFIG_FP_DIGITS), but an integer it holds
             * as REAL (MEM_IntReal) as that integer and ".0"; no API tells the
             * two apart. They agree below 2^53 in magnitude, so such a value is
             * formatted here, without the copy and its allocations. */
            double real = sqlite3_value_double(value);
            cell->length = 0;
            if (real > -9007199254740992.0 && real < 9007199254740992.0) {
                sqlite3_snprintf(PACK_REAL_TEXT_ROOM, cell->real, "%!.*g", 17, real);
                while (cell->real[cell->length]) cell->length++;
                cell->bytes = (const unsigned char *) cell->real;
            }
            /* Any other value, or a text that could have been cut short, is
             * converted on a copy so the argument stays REAL. */
            if (cell->length < 1 || cell->length >= PACK_REAL_TEXT_ROOM - 1) {
                cell->copy = sqlite3_value_dup(value);
                cell->bytes = cell->copy ? sqlite3_value_text(cell->copy) : 0;
                if (!cell->bytes) { failed = SQLITE_NOMEM; ready++; break; }
                cell->length = sqlite3_value_bytes(cell->copy);
            }
            if (cell->length < 1 || cell->length > PACK_MAX_REAL_TEXT) { failed = SQLITE_ERROR; ready++; break; }
            descriptors += 10 + (sqlite3_uint64) cell->length;
        } else if (type == SQLITE_TEXT) {
            const unsigned char *text = sqlite3_value_text(value);
            int length = sqlite3_value_bytes(value);
            if (!text) { failed = SQLITE_NOMEM; break; }
            cell->bytes = text;
            if (length > limit) {
                cell->stored = length;
                cell->length = text_prefix_bytes(text, length, characters);
                cell->units = plain_utf8_units(text, cell->length);
                cell->tag = cell->units >= 0 ? 5 : 6;
            } else {
                cell->length = length;
                cell->units = plain_utf8_units(text, length);
                cell->tag = cell->units >= 0 ? 3 : 4;
            }
            if (cell->tag == 3) { descriptors += 9; area += (sqlite3_uint64) cell->length; }
            else if (cell->tag == 4) descriptors += 5 + (sqlite3_uint64) cell->length;
            else if (cell->tag == 5) { descriptors += 13; area += (sqlite3_uint64) cell->length; }
            else descriptors += 9 + (sqlite3_uint64) cell->length;
        } else if (type == SQLITE_BLOB) {
            const unsigned char *blob = sqlite3_value_blob(value);
            int length = sqlite3_value_bytes(value);
            if (!blob && length > 0) { failed = SQLITE_NOMEM; break; }
            cell->bytes = blob;
            if (length > limit) {
                cell->tag = 8;
                cell->stored = length;
                cell->length = (int) limit;
                descriptors += 9 + (sqlite3_uint64) limit;
            } else {
                cell->tag = 7;
                cell->length = length;
                descriptors += 5 + (sqlite3_uint64) length;
            }
        } else {
            cell->tag = 0;
            descriptors += 1;
        }
    }
    unsigned char *output = 0;
    sqlite3_uint64 total = 6 + descriptors + area;
    if (!failed && total > 0x7fffffff) failed = SQLITE_TOOBIG;
    if (!failed) {
        output = sqlite3_malloc64(total);
        if (!output) failed = SQLITE_NOMEM;
    }
    if (!failed) {
        unsigned char *out = output, *text = output + 6 + descriptors;
        *out++ = 1;
        *out++ = (unsigned char) count;
        out = put_u32(out, 6 + descriptors);
        for (int index = 0; index < count; index++) {
            struct pack_cell *cell = &cells[index];
            sqlite3_value *value = argv[index + 2];
            *out++ = (unsigned char) cell->tag;
            if (cell->tag == 1) {
                out = put_u64(out, (sqlite3_uint64) sqlite3_value_int64(value));
            } else if (cell->tag == 2) {
                union { double real; sqlite3_uint64 bits; } number;
                number.real = sqlite3_value_double(value);
                out = put_u64(out, number.bits);
                *out++ = (unsigned char) cell->length;
                out = put_bytes(out, cell->bytes, cell->length);
            } else if (cell->tag == 3) {
                out = put_u32(out, (sqlite3_uint64) cell->units);
                out = put_u32(out, (sqlite3_uint64) cell->length);
                text = put_bytes(text, cell->bytes, cell->length);
            } else if (cell->tag == 4 || cell->tag == 7) {
                out = put_u32(out, (sqlite3_uint64) cell->length);
                out = put_bytes(out, cell->bytes, cell->length);
            } else if (cell->tag == 5) {
                out = put_u32(out, (sqlite3_uint64) cell->stored);
                out = put_u32(out, (sqlite3_uint64) cell->units);
                out = put_u32(out, (sqlite3_uint64) cell->length);
                text = put_bytes(text, cell->bytes, cell->length);
            } else if (cell->tag == 6 || cell->tag == 8) {
                out = put_u32(out, (sqlite3_uint64) cell->stored);
                out = put_u32(out, (sqlite3_uint64) cell->length);
                out = put_bytes(out, cell->bytes, cell->length);
            }
        }
    }
    for (int index = 0; index < ready; index++) sqlite3_value_free(cells[index].copy);
    if (failed == SQLITE_NOMEM) sqlite3_result_error_nomem(context);
    else if (failed == SQLITE_TOOBIG) sqlite3_result_error_toobig(context);
    else if (failed) sqlite3_result_error(context, "Grid cell packing received unsupported REAL text.", -1);
    else sqlite3_result_blob64(context, output, total, sqlite3_free);
}

#ifdef _WIN32
__declspec(dllexport)
#endif
int sqlite3_sqliteexplorer_init(sqlite3 *db, char **error, const sqlite3_api_routines *api) {
    SQLITE_EXTENSION_INIT2(api);
    (void) error;
    /* DIRECTONLY keeps schema code (views, triggers, CHECK, DEFAULT,
     * generated columns, indexes) from calling any of these. */
    int rc = sqlite3_create_function_v2(db, "sqlite_explorer_query_plan", -1,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, query_plan, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_cell_preview", 3,
        SQLITE_UTF8 | SQLITE_DIRECTONLY | SQLITE_DETERMINISTIC, 0, cell_preview, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_cell_metadata", -1,
        SQLITE_UTF8 | SQLITE_DIRECTONLY | SQLITE_DETERMINISTIC, 0, cell_metadata, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_cell_text_check", 2,
        SQLITE_UTF8 | SQLITE_DIRECTONLY | SQLITE_DETERMINISTIC, 0, cell_text_check, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_real_texts", -1,
        SQLITE_UTF8 | SQLITE_DIRECTONLY | SQLITE_DETERMINISTIC, 0, real_texts, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_cell_pack", -1,
        SQLITE_UTF8 | SQLITE_DIRECTONLY | SQLITE_DETERMINISTIC, 0, cell_pack, 0, 0, 0);
    /* Non-NULL user data: this SQLite's LIKE can match a BLOB. */
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_like_any", -1,
        SQLITE_UTF8 | SQLITE_DIRECTONLY | SQLITE_DETERMINISTIC,
        sqlite3_compileoption_used("LIKE_DOESNT_MATCH_BLOBS") ? 0 : (void *) db, like_any, 0, 0, 0);
    return rc;
}

#ifndef SQLITE_CORE
/*
 * The file a new native connection's main database is open on, read from the
 * handle SQLite opened: device and inode from fstat() of its descriptor, or
 * on Windows the volume serial number and file index of its handle. Every
 * connection opened after sqlite3_sqliteexplorerfile_init records it at open,
 * and sqlite_explorer_opened_file() on the connection that loaded the library
 * returns the last record once. A statement on the new connection itself
 * would read its schema first, which another program's lock can refuse.
 * The worker opens its connections on one thread and reads each record right
 * after the open; the extension API offers no per-thread storage.
 */
#if defined(_WIN32)
#include <windows.h>
/* IO_STATUS_BLOCK and FILE_FS_VOLUME_INFORMATION, with room for a label. */
typedef struct { union { LONG status; void *pointer; } u; ULONG_PTR information; } opened_file_io;
typedef struct { LARGE_INTEGER created; ULONG serial, label_length; BOOLEAN objects; WCHAR label[34]; } opened_file_volume;
typedef LONG (WINAPI *opened_file_query)(HANDLE, opened_file_io *, void *, ULONG, int);

/*
 * GetFileInformationByHandle also asks the volume for its serial number and
 * can fail where a file system does not implement that query. Node's stat
 * (libuv) reads such a volume as device 0, and its stat by name does not ask
 * the volume at all; this records 0 for any failed volume query, for the host
 * to compare the file index alone.
 */
static int read_file_index(HANDLE handle, unsigned *serial, sqlite3_uint64 *index) {
    HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
    opened_file_query query_file = ntdll
        ? (opened_file_query) (sqlite3_syscall_ptr) GetProcAddress(ntdll, "NtQueryInformationFile") : 0;
    opened_file_query query_volume = ntdll
        ? (opened_file_query) (sqlite3_syscall_ptr) GetProcAddress(ntdll, "NtQueryVolumeInformationFile") : 0;
    opened_file_io io = {0};
    LARGE_INTEGER file_index;
    opened_file_volume volume;
    if (!query_file || !query_volume
        || query_file(handle, &io, &file_index, sizeof file_index, 6 /* FileInternalInformation */) < 0) return 0;
    *serial = ((ULONG) query_volume(handle, &io, &volume, sizeof volume, 1 /* FileFsVolumeInformation */) >> 30) == 3
        ? 0 /* an error; a warning still fills the serial */ : volume.serial;
    *index = (sqlite3_uint64) file_index.QuadPart;
    return 1;
}
#elif defined(__APPLE__)
#include <stddef.h>
#include <sys/stat.h>
/* SQLite's fstat (fstat$INODE64 on x86_64) fills the 64-bit inode layout. */
typedef struct stat opened_file_stat;
_Static_assert(sizeof(struct stat) == 144 && offsetof(struct stat, st_ino) == 8, "64-bit inode struct stat");
#elif defined(__linux__) && defined(__x86_64__)
/* The kernel's and glibc's struct stat; this build has no libc headers. It is
 * named stat: SQLite calls the "stat" this file gives it (folder_stat_call)
 * through a type that takes a struct stat, and a call through the type of
 * another struct is undefined behaviour. */
typedef struct stat { sqlite3_uint64 st_dev, st_ino, st_nlink; unsigned st_mode, st_uid, st_gid, pad; sqlite3_uint64 rest[13]; } opened_file_stat;
_Static_assert(sizeof(opened_file_stat) == 144, "x86_64 struct stat");
#elif defined(__linux__) && defined(__aarch64__)
typedef struct stat { sqlite3_uint64 st_dev, st_ino; unsigned st_mode, st_nlink, st_uid, st_gid; sqlite3_uint64 rest[12]; } opened_file_stat;
_Static_assert(sizeof(opened_file_stat) == 128, "aarch64 struct stat");
#else
#error "No struct stat layout for this target"
#endif

static char opened_file[48];
static int opened_file_known;

static int starts_with(const char *text, const char *prefix) {
    while (*prefix) if (*text++ != *prefix++) return 0;
    return 1;
}

static int read_opened_file(sqlite3 *db) {
    sqlite3_vfs *vfs = 0;
    sqlite3_file *file = 0;
    if (sqlite3_file_control(db, "main", SQLITE_FCNTL_VFS_POINTER, &vfs) != SQLITE_OK || !vfs || !vfs->zName) return 0;
    if (sqlite3_file_control(db, "main", SQLITE_FCNTL_FILE_POINTER, &file) != SQLITE_OK || !file || !file->pMethods) return 0;
#if defined(_WIN32)
    HANDLE handle = INVALID_HANDLE_VALUE;
    BY_HANDLE_FILE_INFORMATION info;
    unsigned serial;
    sqlite3_uint64 index;
    if (!starts_with(vfs->zName, "win32")
        || sqlite3_file_control(db, "main", SQLITE_FCNTL_WIN32_GET_HANDLE, &handle) != SQLITE_OK
        || !handle || handle == INVALID_HANDLE_VALUE) return 0;
    if (GetFileInformationByHandle(handle, &info)) {
        if (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) return 0;
        serial = (unsigned) info.dwVolumeSerialNumber;
        index = ((sqlite3_uint64) info.nFileIndexHigh << 32) | info.nFileIndexLow;
    } else if (!read_file_index(handle, &serial, &index)) return 0;
    sqlite3_snprintf((int) sizeof opened_file, opened_file, "%u:%llu", serial, index);
#else
    /* The unix VFS's file object begins with its methods, its VFS, its inode
     * record and the descriptor (struct unixFile in sqlite3.c); its VFS
     * pointer must be the connection's for that layout to be this one. */
    const struct { const sqlite3_io_methods *methods; sqlite3_vfs *vfs; void *inode; int descriptor; } *head = (void *) file;
    int (*file_stat)(int, opened_file_stat *) = 0;
    opened_file_stat stats;
    if (!starts_with(vfs->zName, "unix") || head->vfs != vfs || head->descriptor < 0
        || vfs->iVersion < 3 || !vfs->xGetSystemCall) return 0;
    file_stat = (int (*)(int, opened_file_stat *)) vfs->xGetSystemCall(vfs, "fstat");
    if (!file_stat || file_stat(head->descriptor, &stats) != 0 || (stats.st_mode & 0170000) != 0100000) return 0;
    sqlite3_snprintf((int) sizeof opened_file, opened_file, "%llu:%llu",
        (sqlite3_uint64) stats.st_dev, (sqlite3_uint64) stats.st_ino);
#endif
    return 1;
}

static int record_opened_file(sqlite3 *db, char **error, const sqlite3_api_routines *api) {
    (void) error; (void) api;
    opened_file_known = read_opened_file(db);
    return SQLITE_OK;
}

/* "device:inode" (Windows "serial:index") in decimal, or NULL when the last
 * open recorded none; either way the record is then cleared. */
static void opened_file_identity(sqlite3_context *context, int argc, sqlite3_value **argv) {
    (void) argc; (void) argv;
    if (opened_file_known) sqlite3_result_text(context, opened_file, -1, SQLITE_TRANSIENT);
    opened_file_known = 0;
}

/* What the VFS of either kind below (register_folder_vfs, register_beside_vfs)
 * keeps: the kinds of file beside a database it checks, why it did not use
 * one, and the lock that guards its tables. */
#define BESIDE_KINDS (SQLITE_OPEN_MAIN_JOURNAL | SQLITE_OPEN_WAL | SQLITE_OPEN_SUPER_JOURNAL)
#define REFUSED_OWNER 1
#define REFUSED_SECOND_NAME 2
#define REFUSED_NOT_FILE 3
#define REFUSED_LINK 4
#define REFUSED_UNCHECKED 5
#define REFUSED_HELD_FILE 6
#define REFUSED_NOT_RECOVERED 7
/* It lets an account change it that may not change the database. */
#define REFUSED_WRITERS 8
/* A name SQLite looks up that is not in the folder of a database this process has opened, or is a link there. */
#define REFUSED_ELSEWHERE 9

/* The last refusal, for sqlite_explorer_refused_file(). */
static char refused_name[1024];
static int refused_reason;

static sqlite3_mutex *folder_lock;

static int same_text(const char *one, const char *other) {
    if (!one || !other) return 0;
    while (*one && *one == *other) one++, other++;
    return *one == *other;
}

static char *copy_text(const char *text) {
    int length = 0;
    char *copy;
    while (text[length]) length++;
    if ((copy = sqlite3_malloc(length + 1)) != 0) {
        for (int at = 0; at <= length; at++) copy[at] = text[at];
    }
    return copy;
}

static void note_refusal(int reason, const char *name, const char *suffix) {
    int at = 0;
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    refused_reason = reason;
    for (; name && name[at] && at < (int) sizeof refused_name - 1; at++) refused_name[at] = name[at];
    for (; suffix && *suffix && at < (int) sizeof refused_name - 1; at++) refused_name[at] = *suffix++;
    refused_name[at] = 0;
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
}

/* sqlite_explorer_refused_file(): "<reason> <name>" of the last file beside a
 * database the VFS did not use (1 another account's, 2 another file's name
 * too, 3 not a regular file, 4 a link, 5 not checked, 6 a file this process
 * holds locks on under another name, 7 a journal a save's lock or copy would
 * recover from that the extension host does not let SQLite recover from, that
 * is not the one it judged, or that another process has open to write, 8 a
 * file that lets an account change it that may not change the database, 9 on
 * Windows a name SQLite looks up that is in another folder than the databases
 * open or is a link), or NULL; then forgotten. */
static void refused_file(sqlite3_context *context, int argc, sqlite3_value **argv) {
    (void) argc; (void) argv;
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    if (refused_reason) {
        char *text = sqlite3_mprintf("%d %s", refused_reason, refused_name);
        if (text) sqlite3_result_text(context, text, -1, sqlite3_free);
        else sqlite3_result_error_nomem(context);
    }
    refused_reason = 0;
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
}

/*
 * The files beside a database the VFS replaced instead of refusing, for
 * sqlite_explorer_beside_replaced(): a line for each, its whole name and its
 * owner (on Windows the owner's SID, elsewhere the owner's account id),
 * tab-separated; for a file moved aside that could not be put back under its
 * name, its name and "(moved to <the name it has>)".
 */
static char replaced_lines[4096];
static int replaced_length, replaced_dropped;

static void note_replaced_line(const char *name, const char *suffix, const char *owner) {
    char *line = sqlite3_mprintf("%s%s\t%s\n", name, suffix ? suffix : "", owner);
    int length = 0;
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    if (line) while (line[length]) length++;
    if (line && replaced_length + length < (int) sizeof replaced_lines) {
        for (int at = 0; at < length; at++) replaced_lines[replaced_length++] = line[at];
        replaced_lines[replaced_length] = 0;
    } else {
        replaced_dropped++;
    }
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
    sqlite3_free(line);
}

/* sqlite_explorer_beside_replaced(): one line for each file beside a database
 * the VFS replaced since the last call, as above, or NULL; then forgotten. */
static void beside_replaced(sqlite3_context *context, int argc, sqlite3_value **argv) {
    (void) argc;
    (void) argv;
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    if (replaced_length || replaced_dropped) {
        char *text = replaced_dropped
            ? sqlite3_mprintf("%.*s%d more files\t(not listed)", replaced_length, replaced_lines, replaced_dropped)
            : sqlite3_mprintf("%.*s", replaced_length - 1, replaced_lines);
        if (text) sqlite3_result_text(context, text, -1, sqlite3_free);
        else sqlite3_result_error_nomem(context);
    }
    replaced_length = 0;
    replaced_dropped = 0;
    replaced_lines[0] = 0;
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
}

static unsigned long little32(const unsigned char *at) {
    return at[0] | (unsigned long) at[1] << 8 | (unsigned long) at[2] << 16 | (unsigned long) at[3] << 24;
}

static unsigned long big32(const unsigned char *at) {
    return (unsigned long) at[0] << 24 | (unsigned long) at[1] << 16 | (unsigned long) at[2] << 8 | at[3];
}

/* SQLite's checksum of a log (walChecksumBytes), carried on in sums. */
static void log_checksum(int big, const unsigned char *bytes, unsigned length, unsigned long sums[2]) {
    unsigned long first = sums[0], second = sums[1];
    for (unsigned at = 0; at + 8 <= length; at += 8) {
        first = (first + (big ? big32(bytes + at) : little32(bytes + at)) + second) & 0xffffffffUL;
        second = (second + (big ? big32(bytes + at + 4) : little32(bytes + at + 4)) + first) & 0xffffffffUL;
    }
    sums[0] = first;
    sums[1] = second;
}

#if !defined(_WIN32)
/*
 * The runtime opens a database by its bare name from inside the database's
 * folder, held as its working folder (natives/native-worker.js and
 * natives/write-lock.js). SQLite names the files it keeps beside a database
 * (its rollback journal, write-ahead log and the log's index) from the whole
 * name the VFS makes at the open, and opens, looks up and removes them by
 * that name at each transaction; the unix VFS would then find them wherever
 * the folder's path leads by then. This VFS is the unix VFS with one change:
 * a name in the working folder's path, as a bare name's whole name gave it,
 * is opened, looked up and removed by its bare name, so in the working
 * folder, the folder the database was opened in. Whole names stay as SQLite
 * makes them (messages, PRAGMA database_list, a super-journal's list of
 * journals). A bare name that is a symbolic link leaves its whole name to
 * the unix VFS alone, which keeps the files beside the file it leads to.
 * File objects and every other method stay the unix VFS's own
 * (read_opened_file reads its file objects). The default VFS from the first
 * load on, for every connection this process opens afterwards.
 */
static sqlite3_vfs folder_vfs;
static sqlite3_vfs *folder_base;

#if defined(__APPLE__)
static int list_allows(int fd, unsigned rights);
static int list_settles(int fd, unsigned rights, sqlite3_uint64 owner, unsigned *allowed, unsigned *denied);
/* The KAUTH right to write a file's data, and with it those that let an
 * account give itself that right: the list itself, the owner. */
#define LIST_WRITE_DATA (1u << 2)
#define LIST_WRITES (LIST_WRITE_DATA | (1u << 12) | (1u << 13))
/* KAUTH rights: write, append, the list itself, the owner, and the generic all and write. */
#define LIST_CHANGES_A_FILE ((1u << 2) | (1u << 5) | (1u << 12) | (1u << 13) | (1u << 21) | (1u << 23))
/* For a folder also removing what is in it, and the folder itself. */
#define LIST_CHANGES_A_FOLDER (LIST_CHANGES_A_FILE | (1u << 4) | (1u << 6))
#endif

/* The databases this process has open through this VFS, one entry for each
 * open of one: its whole and opened names, the descriptor and the file it is
 * on, and the working folder it was opened in (an opened name without a "/"
 * is a file of that folder). An entry whose descriptor is no longer on its
 * file is of a database closed since and is taken for the next open; the
 * table grows only while every entry is of an open database. */
#define FOLDER_DATABASES_FIRST 8
struct folder_database {
    char *name, *opened;
    sqlite3_uint64 device, inode, folder_device, folder_inode;
    int descriptor;
    /* The name SQLite gave its open, which sqlite3_filename_database() of a
     * file beside it gives, and the file it opened (exclusive_beside). */
    const char *given;
    sqlite3_file *file;
    /* Whether SQLite recovers it only from the journal judged for it (journal_judged). */
    int judged;
#if defined(__linux__)
    /* The security descriptor of a file this account made beside it on an
     * SMB volume, learned for this open of it (smb_refused), or 0. */
    unsigned char *smb_own;
    unsigned smb_own_size;
#endif
};
static struct folder_database *folder_databases;
static int folder_database_room;

static int bare_name(const char *name) {
    if (!name) return 0;
    while (*name && *name != '/') name++;
    return !*name;
}

/* The paths the working folder has had, while it is the same folder. */
#define FOLDER_PATHS 8
static struct { char *path; int length; } folder_paths[FOLDER_PATHS];
static int folder_path_count;
static sqlite3_uint64 folder_device, folder_inode;

/* Whether the working folder's path is noted: one more path past the room is not. */
static int note_folder_path(const char *whole, int length) {
    int (*path_stat)(const char *, opened_file_stat *) =
        (int (*)(const char *, opened_file_stat *)) folder_base->xGetSystemCall(folder_base, "stat");
    opened_file_stat here;
    if (!path_stat || path_stat(".", &here) != 0) return 0;
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    if (folder_path_count && (folder_device != (sqlite3_uint64) here.st_dev || folder_inode != (sqlite3_uint64) here.st_ino)) {
        /* Another working folder: the paths of the last one name other files. */
        while (folder_path_count) sqlite3_free(folder_paths[--folder_path_count].path);
    }
    folder_device = (sqlite3_uint64) here.st_dev;
    folder_inode = (sqlite3_uint64) here.st_ino;
    int known = 0;
    for (int index = 0; index < folder_path_count && !known; index++) {
        known = folder_paths[index].length == length;
        for (int at = 0; known && at < length; at++) known = folder_paths[index].path[at] == whole[at];
    }
    char *copy = known || folder_path_count == FOLDER_PATHS ? 0 : sqlite3_malloc(length + 1);
    if (copy) {
        for (int at = 0; at < length; at++) copy[at] = whole[at];
        copy[length] = 0;
        folder_paths[folder_path_count].path = copy;
        folder_paths[folder_path_count++].length = length;
    }
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
    return known || copy != 0;
}

static int output_named(const char *name);

/* The bare name of a file in the working folder named by one of its paths,
 * else the name; a save's copy and the files beside it keep their whole name,
 * by which what output_make keeps is found. */
static const char *in_folder(const char *name) {
    const char *bare = name;
    if (!name || name[0] != '/' || output_named(name)) return name;
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    for (int index = 0; index < folder_path_count && bare == name; index++) {
        int length = folder_paths[index].length, at = 0;
        while (at < length && name[at] == folder_paths[index].path[at]) at++;
        if (at < length || name[length] != '/' || !name[length + 1]) continue;
        for (at = length + 1; name[at] && name[at] != '/'; at++) {}
        if (!name[at]) bare = name + length + 1;
    }
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
    return bare;
}

static int folder_full_pathname(sqlite3_vfs *vfs, const char *name, int room, char *out) {
    int (*link_stat)(const char *, opened_file_stat *);
    opened_file_stat stats;
    int length = 0, whole = 0, rc;
    (void) vfs;
    if (output_named(name)) {
        /* Taken as it is: a link on its way could lead into another directory. */
        int at = 0;
        for (; name[at] && at < room - 1; at++) out[at] = name[at];
        out[at] = 0;
        return name[at] ? SQLITE_CANTOPEN : SQLITE_OK;
    }
    rc = folder_base->xFullPathname(folder_base, name, room, out);
    while (name[length] && name[length] != '/') length++;
    if ((rc != SQLITE_OK && rc != SQLITE_OK_SYMLINK) || name[length] || length == 0
        || (name[0] == '.' && (length == 1 || (length == 2 && name[1] == '.')))) return rc;
    link_stat = (int (*)(const char *, opened_file_stat *)) folder_base->xGetSystemCall(folder_base, "lstat");
    if (!link_stat || (link_stat(name, &stats) == 0 && (stats.st_mode & 0170000) == 0120000)) return rc;
    while (out[whole]) whole++;
    /* The working folder's path, as the unix VFS made it, and then "/" and the name. */
    if (whole > length + 1 && out[whole - length - 1] == '/') {
        int same = 1;
        for (int at = 0; same && at < length; at++) same = out[whole - length + at] == name[at];
        if (same && note_folder_path(out, whole - length - 1)) return rc;
    }
    /* Not opened where its files would be looked up by a path this VFS does not know. */
    return SQLITE_CANTOPEN;
}

/*
 * SQLite takes the files it keeps beside a database (its rollback journal,
 * its write-ahead log and the log's index, a super-journal) as part of it.
 * Once the unix VFS has opened one, this checks the file that descriptor is
 * on: it must be a regular file whose owner may change the database itself
 * (this account, root, the database's owner, or any account where the
 * database's mode or its list lets others write it), and where accounts
 * other than this one and root can add names to its folder it must have no
 * other name. Otherwise, or when it cannot be checked, it is closed and the
 * open fails before SQLite reads a byte of it: a journal SQLite found there
 * is then taken as one it cannot recover, and the statement fails without
 * writing. The journal, the log and a super-journal are opened through
 * xOpen; the log index by the unix VFS's shared-memory code, through its
 * "open" system call, which this VFS replaces with one that checks a name
 * ending in "-shm" beside a database this process opened. The scripts check
 * the same before an open, by name, to word the refusal
 * (natives/native-worker.js, natives/write-lock.js).
 */
/* Set by sqlite_explorer_own_group(): this account's id is also that of a
 * group no other account is in (isOwnGroup in src/folderAccess.ts). */
static int own_group;
/* Set by sqlite_explorer_private_groups(): the accounts whose id is also that
 * of a group no other account is in, as the extension host read them from the
 * account files (privateGroupAccounts in src/folderAccess.ts); at most
 * PRIVATE_GROUPS_MOST. Written under folder_lock, which every judgement that
 * reads them holds. */
#define PRIVATE_GROUPS_MOST 4096
static unsigned private_groups[PRIVATE_GROUPS_MOST];
static int private_group_count;


typedef int (*path_stat_call)(const char *, opened_file_stat *);
typedef int (*fd_stat_call)(int, opened_file_stat *);
typedef int (*open_call)(const char *, int, int);
typedef int (*close_call)(int);
typedef unsigned (*euid_call)(void);
typedef int *(*errno_call)(void);

/* The unix VFS's "open" before this VFS replaced it, and the system's errno. */
static open_call real_open;
/* The unix VFS's "close" before this VFS replaced it (folder_close_call). */
static close_call real_close;
static errno_call errno_at;

static sqlite3_syscall_ptr base_call(const char *name) {
    return folder_base->xGetSystemCall(folder_base, name);
}

/*
 * A file a save's snapshot is written into by SQLite (VACUUM INTO), made
 * here and never in place of anything, in a directory the extension host
 * made: sqlite_explorer_output_make(directory, device, inode, owner, name,
 * mode) opens the directory without following a link, makes the file in it
 * with that mode only where that directory is the one the host made (its
 * device, number and owner, given as decimal text), and keeps both open.
 * With a seventh argument of 1 the directory is one other files are in (the
 * destination's own folder, which the host resolved): then only the file's
 * own name and the names that start with it and a "-" are taken as below,
 * and every other name there is left to the rest of this VFS, as when no
 * output is kept. SQLite then reaches the
 * file only through what is kept: the "open" system call this VFS gives the
 * unix VFS returns a copy of the file's descriptor for its exact path, makes
 * or opens the rollback journal beside it through the directory's descriptor,
 * and gives the directory's descriptor for the directory's own path; its
 * "stat" looks at the file and the directory through them; xAccess and
 * xDelete look at and remove that journal through the directory; and its path
 * is taken as it is, not through links. Any other name in that directory is
 * refused. The host looks at the directory and the file by name before
 * anything is written, so a file made through a directory a server resolves by
 * name is not written either. It answers "dev:ino" of the file made,
 * "changed" where the directory is not the one made or the name is taken, and
 * "unavailable" where this VFS's "open" is not in use.
 * sqlite_explorer_output_done(path) flushes the file, closes both and forgets
 * them: 1, or 0 for a path it does not keep; NULL where outputs cannot be
 * made at all, which output_done('') tells before any is.
 */
#define FOLDER_OUTPUTS 4
struct folder_output {
    char *directory, *name;
    int directory_length, held, file, shared;
};
static struct folder_output folder_outputs[FOLDER_OUTPUTS];
static int folder_output_count;

typedef int (*open_at_call)(int, const char *, int, ...);
typedef int (*unlink_at_call)(int, const char *, int);
typedef int (*duplicate_call)(int, int, ...);
typedef int (*sync_call)(int);
static open_at_call open_at;
static unlink_at_call unlink_at;
static sync_call sync_file;
typedef long (*read_at_call)(int, void *, unsigned long, long long);
static read_at_call read_at;

#if defined(__APPLE__)
#define OUTPUT_SIZE(stats) ((sqlite3_int64) (stats).st_size)
#define OUTPUT_DIRECTORY 0x100000
#define OUTPUT_NOFOLLOW 0x100
#define OUTPUT_CLOEXEC 0x1000000
#define OUTPUT_CREATE 0x200
#define OUTPUT_EXCLUSIVE 0x800
#define OUTPUT_NONBLOCK 0x4
#define OUTPUT_DUPLICATE 67 /* F_DUPFD_CLOEXEC */
#define OUTPUT_LOOP 62 /* ELOOP */
#else
#if defined(__aarch64__)
#define OUTPUT_SIZE(stats) ((sqlite3_int64) (stats).rest[2])
#define OUTPUT_DIRECTORY 040000
#define OUTPUT_NOFOLLOW 0100000
#else
#define OUTPUT_SIZE(stats) ((sqlite3_int64) (stats).rest[1])
#define OUTPUT_DIRECTORY 0200000
#define OUTPUT_NOFOLLOW 0400000
#endif
#define OUTPUT_CLOEXEC 02000000
#define OUTPUT_CREATE 0100
#define OUTPUT_EXCLUSIVE 0200
#define OUTPUT_NONBLOCK 04000
#define OUTPUT_DUPLICATE 1030 /* F_DUPFD_CLOEXEC */
#define OUTPUT_LOOP 40 /* ELOOP */
#endif

/* Whether rest is the name, or the name and then "-" and anything. */
static int output_own_name(const char *rest, const char *name) {
    while (*name && *rest == *name) rest++, name++;
    return !*name && (!*rest || *rest == '-');
}

/* The output whose directory the path names or is in, with what follows the
 * directory's path ("" for the directory itself) at *rest; -1 for none. In a
 * directory of other files, only the output's own names count.
 * Under folder_lock. */
static int output_of(const char *path, const char **rest) {
    for (int index = 0; path && folder_output_count && index < FOLDER_OUTPUTS; index++) {
        const struct folder_output *output = &folder_outputs[index];
        const char *after;
        int at = 0;
        if (!output->directory) continue;
        while (at < output->directory_length && path[at] == output->directory[at]) at++;
        if (at < output->directory_length || (path[at] && path[at] != '/')) continue;
        after = path[at] ? path + at + 1 : path + at;
        if (output->shared && *after && !output_own_name(after, output->name)) continue;
        *rest = after;
        return index;
    }
    return -1;
}

/* Whether rest is the name of the rollback journal of the output called name. */
static int output_journal(const char *rest, const char *name) {
    while (*name && *rest == *name) rest++, name++;
    return !*name && same_text(rest, "-journal");
}

/* -2 where the path is not in an output's directory; else what the unix
 * VFS's open of it gets: a descriptor, or -1 with errno set. */
static int output_open(const char *path, int flags) {
    duplicate_call duplicate = (duplicate_call) base_call("fcntl");
    const char *rest = 0;
    int fd = -2, index;
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    index = output_of(path, &rest);
    if (index >= 0) {
        const struct folder_output *output = &folder_outputs[index];
        if (!*rest) fd = duplicate(output->held, OUTPUT_DUPLICATE, 3);
        else if (same_text(rest, output->name)) fd = duplicate(output->file, OUTPUT_DUPLICATE, 3);
        else if (output_journal(rest, output->name)) {
            /* Made only where none is: one there already is not this copy's. */
            fd = open_at(output->held, rest, flags | (flags & OUTPUT_CREATE ? OUTPUT_EXCLUSIVE : 0) | OUTPUT_NOFOLLOW | OUTPUT_CLOEXEC, 0600);
        }
        else {
            /* Nothing else is made or opened there. */
            *errno_at() = 13 /* EACCES */;
            fd = -1;
        }
    }
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
    return fd;
}

/* -1 where the name is not in an output's directory; else whether the file
 * is there as xAccess asks (SQLITE_ACCESS_EXISTS: a file that is not empty,
 * or not a regular file). */
static int output_access(const char *name, int flags) {
    fd_stat_call fd_stat = (fd_stat_call) base_call("fstat");
    close_call close_fd = (close_call) base_call("close");
    opened_file_stat stats;
    const char *rest = 0;
    int answer = -1, index, fd = -1;
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    index = output_of(name, &rest);
    if (index >= 0) {
        const struct folder_output *output = &folder_outputs[index];
        answer = 0;
        if (same_text(rest, output->name)) fd = output->file;
        else if (output_journal(rest, output->name)) fd = open_at(output->held, rest, OUTPUT_NOFOLLOW | OUTPUT_NONBLOCK | OUTPUT_CLOEXEC, 0);
        if (fd >= 0) {
            answer = fd_stat(fd, &stats) == 0
                && (flags != SQLITE_ACCESS_EXISTS || (stats.st_mode & 0170000) != 0100000 || OUTPUT_SIZE(stats) > 0);
            if (fd != output->file) close_fd(fd);
        }
    }
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
    return answer;
}

/* -1 where the name is not in an output's directory; else SQLite's answer to its removal. */
static int output_delete(const char *name, int sync) {
    const char *rest = 0;
    int rc = -1, index;
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    index = output_of(name, &rest);
    if (index >= 0) {
        const struct folder_output *output = &folder_outputs[index];
        if (!output_journal(rest, output->name)) rc = SQLITE_IOERR_DELETE;
        else if (unlink_at(output->held, rest, 0) != 0) rc = *errno_at() == 2 /* ENOENT */ ? SQLITE_IOERR_DELETE_NOENT : SQLITE_IOERR_DELETE;
        else rc = (sync & 1) && sync_file(output->held) != 0 ? SQLITE_IOERR_DIR_FSYNC : SQLITE_OK;
    }
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
    return rc;
}

/* Whether the name is in an output's directory; SQLite then takes it as it is. */
static int output_named(const char *name) {
    const char *rest = 0;
    int index;
    if (!folder_output_count) return 0;
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    index = output_of(name, &rest);
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
    return index >= 0;
}

/* -2 where the path is neither an output nor its directory; else what fstat
 * of what is kept for it gives. */
static int output_stat(const char *path, opened_file_stat *stats) {
    fd_stat_call fd_stat = (fd_stat_call) base_call("fstat");
    const char *rest = 0;
    int rc = -2, index;
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    index = output_of(path, &rest);
    if (index >= 0 && !*rest) rc = fd_stat(folder_outputs[index].held, stats);
    else if (index >= 0 && same_text(rest, folder_outputs[index].name)) rc = fd_stat(folder_outputs[index].file, stats);
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
    return rc;
}

/* The unix VFS's "stat" before this VFS replaced it. */
static path_stat_call real_stat;

/* The database, by the name SQLite gave its open, whose journal or log the
 * unix VFS is opening (open_beside_file); under folder_lock. */
static const char *beside_given;
static int still_open(const struct folder_database *entry, opened_file_stat *stats);

/* The unix VFS's "stat" while this VFS is registered: an output and its
 * directory are looked at through what is kept (SQLite reads the mode a new
 * journal gets from the database's file, and whether that file was moved, by
 * name). For a journal or log being opened that file is the database SQLite
 * has open, through its descriptor: the mode and owner are that database's. */
static int folder_stat_call(const char *path, opened_file_stat *stats) {
    int rc;
    if (folder_output_count && (rc = output_stat(path, stats)) != -2) return rc;
    if ((rc = real_stat(path, stats)) != 0) return rc;
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    for (int index = 0; beside_given && index < folder_database_room; index++) {
        opened_file_stat own;
        if (folder_databases[index].given == beside_given && still_open(&folder_databases[index], &own)) *stats = own;
    }
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
    return rc;
}

/* The unix VFS's xOpen of the file `name`, by its opened name: a journal or log with folder_stat_call told its database. */
static int open_beside_file(sqlite3_vfs *vfs, sqlite3_filename name, const char *opened, sqlite3_file *file, int flags, int *out) {
    int rc;
    if (!name || !(flags & (SQLITE_OPEN_MAIN_JOURNAL | SQLITE_OPEN_WAL))) return folder_base->xOpen(vfs, opened, file, flags, out);
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    beside_given = sqlite3_filename_database(name);
    rc = folder_base->xOpen(vfs, opened, file, flags, out);
    beside_given = 0;
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
    return rc;
}

/* The unix VFS's "fchown" before this VFS replaced it. */
typedef int (*fd_chown_call)(int, unsigned, unsigned);
static fd_chown_call real_fchown;

/*
 * The unix VFS's "fchown" while this VFS is registered. Running as root,
 * SQLite gives each journal and log it opens, the hot journal it only reads
 * among them, the database's owner (robustFchown in unixOpen), before this
 * VFS judges the file by fstat.
 * So a file gets another owner only
 * where its owner is this process's account (one SQLite just made); any other
 * keeps its owner and is judged as it is, as is one whose owner cannot be
 * read. SQLite does not look at the result.
 */
static int folder_fchown_call(int fd, unsigned owner, unsigned group) {
    fd_stat_call fd_stat = (fd_stat_call) base_call("fstat");
    euid_call euid = (euid_call) base_call("geteuid");
    opened_file_stat stats;
    if (!fd_stat || !euid || fd_stat(fd, &stats) != 0 || (unsigned) stats.st_uid != euid()) return 0;
    return real_fchown(fd, owner, group);
}

/* Reads a whole number given as decimal text, as identities cross from the host. */
static int decimal_text(sqlite3_value *value, sqlite3_uint64 *number) {
    const unsigned char *text = sqlite3_value_type(value) == SQLITE_TEXT ? sqlite3_value_text(value) : 0;
    sqlite3_uint64 read = 0;
    if (!text || !*text || (text[0] == '0' && text[1])) return 0;
    for (; *text; text++) {
        if (*text < '0' || *text > '9' || read > (~(sqlite3_uint64) 0 - (sqlite3_uint64) (*text - '0')) / 10) return 0;
        read = read * 10 + (sqlite3_uint64) (*text - '0');
    }
    *number = read;
    return 1;
}

static int folder_open_call(const char *path, int flags, int mode);

/* Whether outputs can be made here: the calls they need, and this VFS's "open" in use. */
static int outputs_ready(void) {
    return folder_base && open_at && unlink_at && sync_file && errno_at && base_call("fcntl")
        && base_call("open") == (sqlite3_syscall_ptr) folder_open_call;
}

static void output_make(sqlite3_context *context, int argc, sqlite3_value **argv) {
    fd_stat_call fd_stat = (fd_stat_call) base_call("fstat");
    close_call close_fd = (close_call) base_call("close");
    const char *directory = (const char *) sqlite3_value_text(argv[0]), *name = (const char *) sqlite3_value_text(argv[4]);
    sqlite3_uint64 device, inode, owner;
    opened_file_stat stats;
    int held = -1, file = -1, length = 0, slot = -1, code;
    int mode = sqlite3_value_type(argv[5]) == SQLITE_INTEGER ? sqlite3_value_int(argv[5]) : -1;
    int shared = argc > 6 ? (sqlite3_value_type(argv[6]) == SQLITE_INTEGER ? sqlite3_value_int(argv[6]) : -1) : 0;
    char *text;
    if (!directory || directory[0] != '/' || !name || !name[0] || !bare_name(name) || same_text(name, ".") || same_text(name, "..")
        || !decimal_text(argv[1], &device) || !decimal_text(argv[2], &inode) || !decimal_text(argv[3], &owner)
        || mode < 0 || mode > 0777 || (shared != 0 && shared != 1)) {
        sqlite3_result_error(context, "sqlite_explorer_output_make takes a folder's whole path, its device, number and owner as decimal text, a bare name, a mode and whether other files are in the folder.", -1);
        return;
    }
    if (!outputs_ready() || !fd_stat || !close_fd) {
        sqlite3_result_text(context, "unavailable", -1, SQLITE_STATIC);
        return;
    }
    while (directory[length]) length++;
    while (length > 1 && directory[length - 1] == '/') length--;
    held = real_open(directory, OUTPUT_DIRECTORY | OUTPUT_NOFOLLOW | OUTPUT_CLOEXEC, 0);
    if (held < 0) {
        code = *errno_at();
        /* Gone, a link, or not a directory: not the one made. */
        if (code == 2 || code == 20 || code == OUTPUT_LOOP) sqlite3_result_text(context, "changed", -1, SQLITE_STATIC);
        else sqlite3_result_error(context, "The save's folder could not be opened.", -1);
        return;
    }
    if (fd_stat(held, &stats) != 0 || (stats.st_mode & 0170000) != 0040000 || (sqlite3_uint64) stats.st_dev != device
        || (sqlite3_uint64) stats.st_ino != inode || (sqlite3_uint64) stats.st_uid != owner) {
        close_fd(held);
        sqlite3_result_text(context, "changed", -1, SQLITE_STATIC);
        return;
    }
    file = open_at(held, name, 2 /* O_RDWR */ | OUTPUT_CREATE | OUTPUT_EXCLUSIVE | OUTPUT_NOFOLLOW | OUTPUT_CLOEXEC, mode);
    if (file < 0) {
        code = *errno_at();
        close_fd(held);
        /* A name there already, or the directory gone: not as the host made it. */
        if (code == 17 /* EEXIST */ || code == 2) sqlite3_result_text(context, "changed", -1, SQLITE_STATIC);
        else sqlite3_result_error(context, "The save's copy could not be made in its folder.", -1);
        return;
    }
    if (fd_stat(file, &stats) != 0 || (stats.st_mode & 0170000) != 0100000 || stats.st_nlink != 1) {
        close_fd(file);
        close_fd(held);
        sqlite3_result_text(context, "changed", -1, SQLITE_STATIC);
        return;
    }
    text = sqlite3_mprintf("%llu:%llu", (sqlite3_uint64) stats.st_dev, (sqlite3_uint64) stats.st_ino);
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    for (int index = 0; index < FOLDER_OUTPUTS && slot < 0; index++) if (!folder_outputs[index].directory) slot = index;
    if (slot >= 0 && text) {
        struct folder_output *output = &folder_outputs[slot];
        output->directory = sqlite3_malloc(length + 1);
        output->name = copy_text(name);
        if (output->directory && output->name) {
            for (int at = 0; at < length; at++) output->directory[at] = directory[at];
            output->directory[length] = 0;
            output->directory_length = length;
            output->held = held;
            output->file = file;
            output->shared = shared;
            folder_output_count++;
            held = file = -1;
        } else {
            sqlite3_free(output->directory);
            sqlite3_free(output->name);
            output->directory = output->name = 0;
        }
    }
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
    if (held >= 0) {
        close_fd(file);
        close_fd(held);
        sqlite3_free(text);
        if (slot < 0) sqlite3_result_error(context, "Too many saves' copies are being made at once.", -1);
        else sqlite3_result_error_nomem(context);
        return;
    }
    sqlite3_result_text(context, text, -1, sqlite3_free);
}

static void output_done(sqlite3_context *context, int argc, sqlite3_value **argv) {
    close_call close_fd = (close_call) base_call("close");
    const char *path = (const char *) sqlite3_value_text(argv[0]), *rest = 0;
    struct folder_output found = {0};
    int index, synced;
    (void) argc;
    if (!outputs_ready()) {
        sqlite3_result_null(context);
        return;
    }
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    index = output_of(path, &rest);
    if (index >= 0 && same_text(rest, folder_outputs[index].name)) {
        found = folder_outputs[index];
        folder_outputs[index].directory = folder_outputs[index].name = 0;
        folder_output_count--;
    }
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
    if (!found.directory) {
        sqlite3_result_int(context, 0);
        return;
    }
    synced = sync_file(found.file) == 0;
    close_fd(found.file);
    close_fd(found.held);
    sqlite3_free(found.directory);
    sqlite3_free(found.name);
    if (synced) sqlite3_result_int(context, 1);
    else sqlite3_result_error(context, "The save's copy could not be flushed.", -1);
}

/* The folder of the file at `name`, as a path: "." for a bare name. 0 when it does not fit. */
static int folder_of(const char *name, char *folder, int room) {
    int slash = -1, at = 0;
    for (; name[at]; at++) if (name[at] == '/') slash = at;
    if (slash < 0) folder[0] = '.', folder[1] = 0;
    else if (slash == 0) folder[0] = '/', folder[1] = 0;
    else if (slash < room) {
        for (at = 0; at < slash; at++) folder[at] = name[at];
        folder[slash] = 0;
    } else return 0;
    return 1;
}

#if defined(__linux__)
/* The extended attribute `name` of the folder open at fd, read as the
 * runtime's reader of entries reads it (handed_down), also through a
 * descriptor that only names the folder: its length, with the value in
 * `bytes` where `size` is not 0, or -1 with the system's error in *code
 * (-1 where the calls cannot be found). */
static long folder_attribute(int fd, const char *name, void *bytes, unsigned long size, int *code) {
    void *program = folder_base->xDlOpen && folder_base->xDlSym ? folder_base->xDlOpen(folder_base, 0) : 0;
    long (*get)(int, const char *, void *, unsigned long) = program
        ? (long (*)(int, const char *, void *, unsigned long)) folder_base->xDlSym(folder_base, program, "fgetxattr") : 0;
    long (*get_named)(const char *, const char *, void *, unsigned long) = program
        ? (long (*)(const char *, const char *, void *, unsigned long)) folder_base->xDlSym(folder_base, program, "getxattr") : 0;
    char named[40];
    long length;
    *code = -1;
    if (!get || !get_named || !errno_at) return -1;
    length = get(fd, name, bytes, size);
    /* EBADF: a descriptor that only names the folder (O_PATH). */
    if (length < 0 && *errno_at() == 9) {
        sqlite3_snprintf(sizeof named, named, "/proc/self/fd/%d", fd);
        length = get_named(named, name, bytes, size);
    }
    *code = length < 0 ? *errno_at() : 0;
    return length;
}

/* Whether the folder open at fd has no access-control entries past its mode:
 * neither of the attributes that hold them. 0 where that cannot be read. */
static int only_its_mode(int fd) {
    static const char *const kinds[] = { "system.posix_acl_access", "system.posix_acl_default" };
    int code;
    for (int index = 0; index < 2; index++) {
        if (folder_attribute(fd, kinds[index], 0, 0, &code) >= 0) return 0;
        /* ENODATA: none; EOPNOTSUPP: a filesystem without them. */
        if (code != 61 && code != 95) return 0;
    }
    return 1;
}

/* NFSv4 rights (RFC 7530, 6.2.1.3) that change a folder, those of
 * LIST_CHANGES_A_FOLDER on macOS: adding a file or a folder to it, removing
 * what is in it or the folder itself, setting its list or its owner. */
#define NFS4_CHANGES_A_FOLDER (0x2u | 0x4u | 0x40u | 0x10000u | 0x40000u | 0x80000u)
#define NFS4_LIST_BYTES 65536 /* XATTR_SIZE_MAX: the kernel gives no longer value */

static unsigned nfs4_word(const unsigned char *at) {
    return ((unsigned) at[0] << 24) | ((unsigned) at[1] << 16) | ((unsigned) at[2] << 8) | (unsigned) at[3];
}

static int nfs4_who_is(const unsigned char *who, unsigned long length, const char *name) {
    unsigned long index = 0;
    for (; name[index]; index++) {
        if (index >= length || who[index] != (unsigned char) name[index]) return 0;
    }
    return index == length;
}

/* Whom an NFSv4 access list lets have any of `rights` (NFS4_CHANGES_A_FOLDER:
 * change its folder) besides its owner: 2 where an entry allows one to another
 * principal (a named account or group, everyone, any other special
 * principal), 1 where only the group's entry does, 0 where none does, -1
 * where the list is not in its form. `numeric`: system.nfs4_acl_xdr, the list's flags, a count and
 * entries that name principals by number (struct nfsacl41i); else
 * system.nfs4_acl as the NFS client gives it, a count and entries that name
 * them by text. Entries that refuse, audit, or only pass rights down are
 * passed over. */
static int nfs4_changes_folder(const unsigned char *list, long length, int numeric, unsigned rights_asked) {
    unsigned long size = length < 0 ? 0 : (unsigned long) length, at = numeric ? 8 : 4, count;
    int group = 0;
    if (size < at) return -1;
    count = nfs4_word(list + at - 4);
    if (numeric && ((size - 8) % 20 != 0 || (size - 8) / 20 != count)) return -1;
    for (unsigned long index = 0; index < count; index++) {
        unsigned type, flags, rights, who_length;
        int owner, its_group;
        if (size - at < (numeric ? 20u : 16u)) return -1;
        type = nfs4_word(list + at);
        flags = nfs4_word(list + at + 4);
        if (numeric) {
            /* ACEI4_SPECIAL_WHO, then ACE4_SPECIAL_OWNER (1) or ACE4_SPECIAL_GROUP (2). */
            unsigned special = nfs4_word(list + at + 8) & 1u, who = nfs4_word(list + at + 16);
            rights = nfs4_word(list + at + 12);
            owner = special && who == 1;
            its_group = special && who == 2;
            at += 20;
        } else {
            rights = nfs4_word(list + at + 8);
            who_length = nfs4_word(list + at + 12);
            at += 16;
            if (who_length > size - at || ((unsigned long) who_length + 3) / 4 * 4 > size - at) return -1;
            owner = nfs4_who_is(list + at, who_length, "OWNER@");
            its_group = nfs4_who_is(list + at, who_length, "GROUP@");
            at += ((unsigned long) who_length + 3) / 4 * 4;
        }
        /* Allowed (0), not ACE4_INHERIT_ONLY_ACE (8). */
        if (type != 0 || (flags & 0x8u) || !(rights & rights_asked) || owner) continue;
        if (!its_group) return 2;
        group = 1;
    }
    return at == size ? group : -1;
}

/* Whether the NFSv4 access list of the folder open at fd lets a principal
 * other than its owner change it (nfs4_changes_folder), its group's entry
 * only where `group_counts`. No list, or a filesystem that keeps none, lets
 * no one; a list that cannot be read, or is not in its form, counts as one
 * that lets others. */
static int nfs4_lets_others_change(int fd, int group_counts) {
    static const char *const kinds[] = { "system.nfs4_acl", "system.nfs4_acl_xdr" };
    unsigned char *list = sqlite3_malloc(NFS4_LIST_BYTES);
    int code, verdict = 0;
    if (!list) return 1;
    for (int index = 0; index < 2; index++) {
        long length = folder_attribute(fd, kinds[index], list, NFS4_LIST_BYTES, &code);
        if (length >= 0) {
            verdict = nfs4_changes_folder(list, length, index, NFS4_CHANGES_A_FOLDER);
            verdict = verdict < 0 || verdict == 2 || (verdict == 1 && group_counts);
            break;
        }
        if (code != 61 && code != 95) {
            verdict = 1;
            break;
        }
    }
    sqlite3_free(list);
    return verdict;
}
#endif

/* Whether accounts other than this one and root can add names to the folder
 * at `folder`: its owner, everyone its mode lets write (sticky or not), on
 * macOS everyone an entry lets change it. On Linux its group's write does
 * not count when that group is this account's own and the folder has no
 * entries past its mode (hasOnlyItsMode in src/folderAccess.ts); an entry
 * that lets another account write shows in its group bits. On Linux an
 * NFSv4 access list that lets another principal change the folder counts
 * as well, its group's entry as its group's write does
 * (nfs4_lets_others_change). A folder that cannot be looked at counts as
 * one they can. */
static int others_add_names(const char *folder) {
    fd_stat_call fd_stat = (fd_stat_call) base_call("fstat");
    close_call close_fd = (close_call) base_call("close");
    euid_call euid = (euid_call) base_call("geteuid");
    opened_file_stat stats;
    unsigned me;
    int fd, others = 1;
    if (!real_open || !fd_stat || !close_fd || !euid) return 1;
#if defined(__linux__)
    /* O_PATH: also a folder this account may enter and not list. */
    if ((fd = real_open(folder, 010000000 /* O_PATH */, 0)) < 0) return 1;
#else
    if ((fd = real_open(folder, 0 /* O_RDONLY */, 0)) < 0) return 1;
#endif
    me = euid();
    if (fd_stat(fd, &stats) == 0 && ((unsigned) stats.st_uid == me || stats.st_uid == 0) && !(stats.st_mode & 0002)) {
#if defined(__APPLE__)
        others = (stats.st_mode & 0020) || list_allows(fd, LIST_CHANGES_A_FOLDER) != 0;
#else
        int own = own_group && (unsigned) stats.st_gid == me;
        others = ((stats.st_mode & 0020) && !(own && only_its_mode(fd)))
            || nfs4_lets_others_change(fd, !own);
#endif
    }
    close_fd(fd);
    return others;
}

/* Whether the account `owner` is in the group `gid`, as the system answers
 * it: on macOS by mbr_check_membership, which also counts the groups nested in
 * that group; elsewhere by the groups getgrouplist gives the account, its own
 * among them. 1 or 0, and -1 where the account or its groups cannot be read.
 * The library is built without the C library, so the calls are looked up in
 * the running program through the unix VFS. */
static int member_state(sqlite3_uint64 owner, unsigned gid) {
    void *program;
    int member = -1;
    if (owner > 0xffffffffu || !folder_base->xDlOpen || !folder_base->xDlSym
        || !(program = folder_base->xDlOpen(folder_base, 0))) return -1;
#if defined(__APPLE__)
    {
        int (*account_id)(unsigned, unsigned char *) = (int (*)(unsigned, unsigned char *))
            folder_base->xDlSym(folder_base, program, "mbr_uid_to_uuid");
        int (*group_id)(unsigned, unsigned char *) = (int (*)(unsigned, unsigned char *))
            folder_base->xDlSym(folder_base, program, "mbr_gid_to_uuid");
        int (*check)(const unsigned char *, const unsigned char *, int *) = (int (*)(const unsigned char *, const unsigned char *, int *))
            folder_base->xDlSym(folder_base, program, "mbr_check_membership");
        unsigned char account[16], group[16];
        int is = 0;
        if (account_id && group_id && check && account_id((unsigned) owner, account) == 0
            && group_id(gid, group) == 0 && check(account, group, &is) == 0) member = is == 1;
    }
#else
    {
        /* struct passwd as the C library lays it out on Linux. */
        struct account_entry { char *name; char *password; unsigned uid; unsigned gid; char *gecos; char *home; char *shell; } entry, *found = 0;
        int (*by_id)(unsigned, struct account_entry *, char *, unsigned long, struct account_entry **) =
            (int (*)(unsigned, struct account_entry *, char *, unsigned long, struct account_entry **))
            folder_base->xDlSym(folder_base, program, "getpwuid_r");
        int (*groups_of)(const char *, unsigned, unsigned *, int *) = (int (*)(const char *, unsigned, unsigned *, int *))
            folder_base->xDlSym(folder_base, program, "getgrouplist");
        char first_text[4096], *text = first_text;
        unsigned long room = sizeof first_text;
        int rc = by_id ? by_id((unsigned) owner, &entry, text, room, &found) : -1;
        /* ERANGE: an entry longer than the first room. */
        if (rc == 34 && (text = sqlite3_malloc64(room = 65536)) != 0) rc = by_id((unsigned) owner, &entry, text, room, &found);
        if (rc == 0 && found == &entry && groups_of) {
            unsigned first_groups[64], *groups = first_groups;
            int count = 64, got = groups_of(entry.name, entry.gid, groups, &count);
            if (got < 0 && count > 64 && count <= 65536
                && (groups = sqlite3_malloc64((sqlite3_uint64) count * sizeof *groups)) != 0) {
                got = groups_of(entry.name, entry.gid, groups, &count);
            }
            if (got >= 0 && groups) {
                member = 0;
                for (int at = 0; at < count && !member; at++) member = groups[at] == gid;
            }
            if (groups != first_groups) sqlite3_free(groups);
        }
        if (text != first_text) sqlite3_free(text);
    }
#endif
    if (folder_base->xDlClose) folder_base->xDlClose(folder_base, program);
    return member;
}

/* Whether the account `owner`, not the file's owner, may write the file by
 * its mode, as the system decides: by the first class that applies to it, its
 * group's where it is in the file's group, everyone else's otherwise. Where
 * its groups cannot be read, only where both classes let it. */
static int mode_lets(sqlite3_uint64 owner, const opened_file_stat *stats) {
    int group = (stats->st_mode & 0020) != 0, others = (stats->st_mode & 0002) != 0, member;
    if (group == others) return group;
    member = member_state(owner, (unsigned) stats->st_gid);
    return member < 0 ? 0 : member ? group : others;
}

#if defined(__linux__)
static unsigned access_half(const unsigned char *at) {
    return (unsigned) at[0] | (unsigned) at[1] << 8;
}

/*
 * Whether the account `owner`, not the file's owner, may write the file open
 * at fd by its access ACL (system.posix_acl_access, the kernel's form: version
 * 2, then a tag, rights and an id for each entry), as the kernel decides: the
 * entry that names that account; else, where it is in the file's group or a
 * group an entry names, those entries; else the entry for others. An entry of
 * an account or a group counts with the mask. Where it cannot be read whether
 * the account is in a group an entry is for, others' write counts only where
 * each such entry lets write too. -1 where the file has none, and its mode
 * decides; an ACL that cannot be read, or is not in its form, lets no one.
 */
static int access_list_lets(sqlite3_uint64 owner, int fd, const opened_file_stat *stats) {
    static const char *const name = "system.posix_acl_access";
    unsigned char first[4 + 8 * 32], *bytes = first;
    unsigned mask = 7, groups = 0, other = stats->st_mode & 7, matched = 0, unsure = 0, unsure_rights = 7;
    int code, decided = -2;
    long length = folder_attribute(fd, name, first, sizeof first, &code);
    /* ERANGE: longer than the first room. */
    if (length < 0 && code == 34) {
        long room = folder_attribute(fd, name, 0, 0, &code);
        unsigned char *more = room > 0 && room <= 65536 ? sqlite3_malloc64((sqlite3_uint64) room) : 0;
        length = -1;
        if (more) length = folder_attribute(fd, name, bytes = more, (unsigned long) room, &code);
        else code = -1;
    }
    /* ENODATA: none; EOPNOTSUPP: a filesystem without them. */
    if (length < 0 && (code == 61 || code == 95)) decided = -1;
    else if (length < 4 || (length - 4) % 8 != 0 || access_half(bytes) != 2 || access_half(bytes + 2) != 0) {
        decided = 0;
    } else {
        for (long at = 4; at < length; at += 8) if (access_half(bytes + at) == 0x10 /* ACL_MASK */) mask = access_half(bytes + at + 2);
        for (long at = 4; at < length && decided == -2; at += 8) {
            unsigned id = access_half(bytes + at + 4) | access_half(bytes + at + 6) << 16;
            /* ACL_USER */
            if (access_half(bytes + at) == 0x02 && (sqlite3_uint64) id == owner) decided = (access_half(bytes + at + 2) & mask & 2) != 0;
        }
        for (long at = 4; at < length && decided == -2; at += 8) {
            unsigned tag = access_half(bytes + at), rights = access_half(bytes + at + 2);
            unsigned id = access_half(bytes + at + 4) | access_half(bytes + at + 6) << 16;
            /* ACL_GROUP_OBJ, ACL_GROUP, ACL_OTHER */
            if (tag == 0x04 || tag == 0x08) {
                int member = member_state(owner, tag == 0x04 ? (unsigned) stats->st_gid : id);
                if (member > 0) {
                    matched = 1;
                    groups |= rights;
                } else if (member < 0) {
                    unsure = 1;
                    unsure_rights &= rights;
                }
            } else if (tag == 0x20) {
                other = rights;
            }
        }
        if (decided == -2) {
            decided = matched ? (groups & mask & 2) != 0
                : (other & 2) != 0 && (!unsure || (unsure_rights & mask & 2) != 0);
        }
    }
    if (bytes != first) sqlite3_free(bytes);
    return decided;
}
#endif

/* Whether the account `owner`, not the database's owner, may change the
 * database open at fd: by its mode (mode_lets); where the database has access
 * entries, by them first. On macOS each right is settled by the first entry of
 * its list, in order, that names that account or a group it is in, and what no
 * entry settles is the mode's; a list that cannot be read lets the account
 * nothing, since an entry of it might refuse it. On
 * Linux an access ACL decides in place of the mode's group bits, which are its
 * mask then (access_list_lets). */
static int lets_change(sqlite3_uint64 owner, int fd, const opened_file_stat *stats) {
#if defined(__APPLE__)
    unsigned allowed = 0, denied = 0;
    if (list_settles(fd, LIST_WRITES, owner, &allowed, &denied) < 0) return 0;
    if (allowed) return 1;
    /* Writing that no entry settles is the mode's. */
    return !(denied & LIST_WRITE_DATA) && mode_lets(owner, stats);
#else
    int by_list = access_list_lets(owner, fd, stats);
    return by_list >= 0 ? by_list : mode_lets(owner, stats);
#endif
}

/* The unix VFS's descriptor of a file it opened for this VFS, else -1. */
static int descriptor_of(sqlite3_file *file) {
    const struct { const sqlite3_io_methods *methods; sqlite3_vfs *vfs; void *inode; int descriptor; } *head = (void *) file;
    return head->vfs == &folder_vfs ? head->descriptor : -1;
}

/* Whether the entry is of a database still open: its descriptor is still on
 * its file, whose state goes to `stats`. */
static int still_open(const struct folder_database *entry, opened_file_stat *stats) {
    fd_stat_call fd_stat = (fd_stat_call) base_call("fstat");
    return entry->name && fd_stat && fd_stat(entry->descriptor, stats) == 0
        && (sqlite3_uint64) stats->st_dev == entry->device && (sqlite3_uint64) stats->st_ino == entry->inode;
}

/*
 * The log indexes SQLite opened beside databases (folder_open_call), by the
 * descriptor SQLite keeps and the file it is on: SQLite keeps this process's
 * locks of a WAL database there. And the descriptors this library opened and
 * found on a file of locked_here, kept open by let_go. An entry whose
 * descriptor is -1, or no longer on its file, is free; SQLite's close of a
 * descriptor takes its entries off (folder_close_call).
 */
struct held_file {
    int descriptor;
    sqlite3_uint64 device, inode;
};
static struct held_file *index_files, *kept_files;
static int index_file_room, kept_file_room;

static int held_still(const struct held_file *held) {
    fd_stat_call fd_stat = (fd_stat_call) base_call("fstat");
    opened_file_stat stats;
    return held->descriptor >= 0 && fd_stat && fd_stat(held->descriptor, &stats) == 0
        && (sqlite3_uint64) stats.st_dev == held->device && (sqlite3_uint64) stats.st_ino == held->inode;
}

/* Notes fd, on the file `stats` describes, in a free entry of *table, which
 * grows where it has none; 0 where it cannot. Under folder_lock. */
static int note_held(struct held_file **table, int *room, int fd, const opened_file_stat *stats) {
    int slot = -1;
    for (int index = 0; index < *room && slot < 0; index++) {
        if (!held_still(&(*table)[index])) slot = index;
    }
    if (slot < 0) {
        int grown_room = *room ? *room * 2 : 8;
        struct held_file *grown = sqlite3_realloc64(*table, (sqlite3_uint64) grown_room * sizeof *grown);
        if (!grown) return 0;
        for (int index = *room; index < grown_room; index++) grown[index].descriptor = -1;
        slot = *room;
        *table = grown;
        *room = grown_room;
    }
    (*table)[slot].descriptor = fd;
    (*table)[slot].device = (sqlite3_uint64) stats->st_dev;
    (*table)[slot].inode = (sqlite3_uint64) stats->st_ino;
    return 1;
}

/* Whether fd is one let_go keeps. Under folder_lock. */
static int kept_descriptor(int fd) {
    for (int index = 0; index < kept_file_room; index++) {
        if (kept_files[index].descriptor == fd) return 1;
    }
    return 0;
}

/* Whether this process holds SQLite's locks on the file of this device and
 * number through a descriptor SQLite keeps: a database open through this VFS
 * (its entry) or a log index SQLite opened beside one. Not through `except`
 * nor a descriptor let_go keeps, which may have taken the number of a
 * descriptor SQLite closed. Under folder_lock. */
static int locked_here_held(sqlite3_uint64 device, sqlite3_uint64 inode, int except) {
    opened_file_stat stats;
    for (int index = 0; index < folder_database_room; index++) {
        const struct folder_database *entry = &folder_databases[index];
        if (entry->device != device || entry->inode != inode || entry->descriptor == except || kept_descriptor(entry->descriptor)) continue;
        if (still_open(entry, &stats)) return 1;
    }
    for (int index = 0; index < index_file_room; index++) {
        const struct held_file *held = &index_files[index];
        if (held->device != device || held->inode != inode || held->descriptor == except || kept_descriptor(held->descriptor)) continue;
        if (held_still(held)) return 1;
    }
    return 0;
}

static int locked_here(sqlite3_uint64 device, sqlite3_uint64 inode, int except) {
    int locked;
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    locked = locked_here_held(device, inode, except);
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
    return locked;
}

/* Notes the log index SQLite has open at fd. */
static void note_index_file(int fd) {
    fd_stat_call fd_stat = (fd_stat_call) base_call("fstat");
    opened_file_stat stats;
    if (fd < 0 || !fd_stat || fd_stat(fd, &stats) != 0) return;
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    note_held(&index_files, &index_file_room, fd, &stats);
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
}

/* The unix VFS's "close", through which SQLite closes every descriptor it
 * opened, those of the databases open through this VFS and of the log
 * indexes beside them among them. Their entries are taken off before the
 * descriptor is closed: its number then goes to the next file opened, and
 * on a filesystem that gives a freed file's number to the next file made
 * (ext4), so do that file's device and number, and an entry left behind
 * would take that file for one this process holds (held_at_name).
 * folder_lock is recursive: the closes this library makes while it holds it
 * come here too. */
static int folder_close_call(int fd) {
    if (fd >= 0) {
        if (folder_lock) sqlite3_mutex_enter(folder_lock);
        for (int index = 0; index < index_file_room; index++) {
            if (index_files[index].descriptor == fd) index_files[index].descriptor = -1;
        }
        for (int index = 0; index < folder_database_room; index++) {
            if (folder_databases[index].descriptor == fd) folder_databases[index].descriptor = -1;
        }
        if (folder_lock) sqlite3_mutex_leave(folder_lock);
    }
    return real_close(fd);
}

/* Closes fd, a descriptor this library opened, unless its file is one of
 * locked_here: closing any descriptor of a file ends every lock the process
 * holds on that file (POSIX record locks). Such a descriptor is kept, and
 * closed by a later call once no lock of this process is on its file. */
static void let_go(int fd) {
    fd_stat_call fd_stat = (fd_stat_call) base_call("fstat");
    close_call close_fd = (close_call) base_call("close");
    opened_file_stat stats;
    int kept = 1;
    if (fd < 0 || !close_fd) return;
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    for (int index = 0; index < kept_file_room; index++) {
        struct held_file *held = &kept_files[index];
        if (held->descriptor >= 0 && !locked_here_held(held->device, held->inode, -1)) {
            close_fd(held->descriptor);
            held->descriptor = -1;
        }
    }
    /* One whose file cannot be read stays open. */
    if (fd_stat && fd_stat(fd, &stats) == 0) {
        kept = locked_here_held((sqlite3_uint64) stats.st_dev, (sqlite3_uint64) stats.st_ino, fd);
        /* Without room it stays open all the same. */
        if (kept) note_held(&kept_files, &kept_file_room, fd, &stats);
    }
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
    if (!kept) close_fd(fd);
}

/* SQLITE_OK once the database open in `file` has its entry; an error code
 * otherwise, and then the open fails. */
static int record_database(const char *name, const char *opened, sqlite3_file *file) {
    fd_stat_call fd_stat = (fd_stat_call) base_call("fstat");
    opened_file_stat stats;
    int slot = -1, fd = descriptor_of(file), recorded = 0;
    char *whole, *bare;
    if (fd < 0 || !fd_stat || fd_stat(fd, &stats) != 0) return SQLITE_CANTOPEN;
    whole = copy_text(name);
    bare = copy_text(opened);
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    /* The entry of this descriptor, whose database was closed since; else one
     * of another database closed since; else a new one. */
    for (int index = 0; index < folder_database_room && slot < 0; index++) {
        if (folder_databases[index].name && folder_databases[index].descriptor == fd) slot = index;
    }
    for (int index = 0; index < folder_database_room && slot < 0; index++) {
        opened_file_stat now;
        if (!still_open(&folder_databases[index], &now)) slot = index;
    }
    if (slot < 0 && whole && bare) {
        int room = folder_database_room ? folder_database_room * 2 : FOLDER_DATABASES_FIRST;
        struct folder_database *grown = sqlite3_realloc64(folder_databases, (sqlite3_uint64) room * sizeof *grown);
        if (grown) {
            for (int index = folder_database_room; index < room; index++) {
                grown[index].name = grown[index].opened = 0;
                grown[index].given = 0;
                grown[index].file = 0;
#if defined(__linux__)
                grown[index].smb_own = 0;
#endif
            }
            slot = folder_database_room;
            folder_databases = grown;
            folder_database_room = room;
        }
    }
    if (slot >= 0 && whole && bare) {
        struct folder_database *entry = &folder_databases[slot];
        sqlite3_free(entry->name);
        sqlite3_free(entry->opened);
#if defined(__linux__)
        sqlite3_free(entry->smb_own);
        entry->smb_own = 0;
#endif
        entry->name = whole;
        entry->opened = bare;
        whole = bare = 0;
        entry->device = (sqlite3_uint64) stats.st_dev;
        entry->inode = (sqlite3_uint64) stats.st_ino;
        entry->folder_device = folder_device;
        entry->folder_inode = folder_inode;
        entry->descriptor = fd;
        entry->given = name;
        entry->file = file;
        entry->judged = 0;
        /* A name SQLite gave an open of a database since closed is no longer that file's. */
        for (int index = 0; index < folder_database_room; index++) {
            if (index != slot && folder_databases[index].given == name) folder_databases[index].given = 0;
        }
        recorded = 1;
    }
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
    sqlite3_free(whole);
    sqlite3_free(bare);
    return recorded ? SQLITE_OK : SQLITE_NOMEM;
}

/* Whether an account may own a file beside `database` (by its whole name,
 * or by its opened name when `by_opened`; NULL: beside any database this
 * process has open). Each database is taken as it is now, through its
 * descriptor: its owner, and whether that account may change it. Where several open
 * databases have that name (the file at a path replaced while one was open),
 * every one of them must let the account; with NULL, one is enough. The whole
 * name of the first database found goes to `whole`, and to `found` whether
 * one was. */
static int owner_may(sqlite3_uint64 owner, const char *database, int by_opened, char *whole, int room, int *found_out) {
    int found = 0, any = 0, all = 1, may;
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    for (int index = 0; index < folder_database_room; index++) {
        const struct folder_database *entry = &folder_databases[index];
        opened_file_stat stats;
        if (!still_open(entry, &stats)) continue;
        if (database && !same_text(by_opened ? entry->opened : entry->name, database)) continue;
        /* A bare name is a file of the working folder, not one of the same name in another. */
        if (database && by_opened && bare_name(database)
            && (entry->folder_device != folder_device || entry->folder_inode != folder_inode)) continue;
        if (!found && whole) {
            int at = 0;
            for (; entry->name[at] && at < room - 1; at++) whole[at] = entry->name[at];
            whole[at] = 0;
        }
        found = 1;
        if ((sqlite3_uint64) stats.st_uid == owner || lets_change(owner, entry->descriptor, &stats)) any = 1;
        else all = 0;
    }
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
    if (found_out) *found_out = found;
    may = found && (database ? all : any);
    if (!found && database && !by_opened) {
        /* Not opened through this VFS, so with no descriptor to read its list
         * or its access entries through: by its name, its owner only. A file
         * SQLite opens beside a database opened through it never gets here. */
        path_stat_call path_stat = (path_stat_call) base_call("stat");
        opened_file_stat stats;
        may = path_stat && path_stat(in_folder(database), &stats) == 0 && (sqlite3_uint64) stats.st_uid == owner;
    }
    return may;
}

#if defined(__linux__)
/*
 * On an SMB volume a client can show one account as the owner of every file
 * (the uid= mount option), whoever made it. The security descriptor it reads
 * for a file through its descriptor (the attribute system.cifs_acl) names the
 * owner the server keeps.
 */
/* The kinds statfs gives an SMB volume: CIFS_MAGIC_NUMBER and SMB2_MAGIC_NUMBER. */
#define SMB_CIFS 0xFF534D42ul
#define SMB_SMB2 0xFE534D42ul
/* A descriptor's head, an owner and a group of at most 15 parts each, and a list of at most 65,535 bytes. */
#define SMB_DESCRIPTOR_MOST (20 + 2 * 68 + 65535)
/* st_size in the kernel's struct stat: after st_rdev, and on aarch64 a pad. */
#if defined(__x86_64__)
#define SMB_FILE_SIZE(stats) ((stats)->rest[1])
#else
#define SMB_FILE_SIZE(stats) ((stats)->rest[2])
#endif

struct smb_calls {
    int (*volume)(int, void *);
    long (*get)(int, const char *, void *, unsigned long);
};

/* Whether the system's calls for volumes and attributes were found. */
static int smb_calls_found(struct smb_calls *calls) {
    void *program = folder_base->xDlOpen && folder_base->xDlSym ? folder_base->xDlOpen(folder_base, 0) : 0;
    calls->volume = program ? (int (*)(int, void *)) folder_base->xDlSym(folder_base, program, "fstatfs") : 0;
    calls->get = program
        ? (long (*)(int, const char *, void *, unsigned long)) folder_base->xDlSym(folder_base, program, "fgetxattr") : 0;
    return calls->volume && calls->get;
}

/* 1 where the file at fd is on an SMB volume, 0 where it is not, -1 where that cannot be read. */
static int smb_volume(const struct smb_calls *calls, int fd) {
    long facts[32]; /* struct statfs, which starts with the volume's kind */
    if (calls->volume(fd, facts) != 0) return -1;
    return (unsigned long) facts[0] == SMB_CIFS || (unsigned long) facts[0] == SMB_SMB2;
}

/* The security descriptor the server keeps for the file at fd, in memory the
 * caller frees, with its length in *size; 0 where it cannot be read. One read
 * takes a descriptor of up to 4096 bytes; a longer one has its length asked,
 * and asked again where it grew in between. */
static unsigned char *smb_descriptor(const struct smb_calls *calls, int fd, unsigned *size) {
    long length = 4096;
    for (int attempt = 0; attempt < 3; attempt++) {
        unsigned char *sd;
        long got;
        if (length < 20 || length > SMB_DESCRIPTOR_MOST || !(sd = sqlite3_malloc((int) length))) return 0;
        got = calls->get(fd, "system.cifs_acl", sd, (unsigned long) length);
        if (got >= 20 && got <= length) {
            *size = (unsigned) got;
            return sd;
        }
        sqlite3_free(sd);
        /* ERANGE: longer than the memory given. */
        if (got >= 0 || !errno_at || *errno_at() != 34) return 0;
        length = calls->get(fd, "system.cifs_acl", 0, 0);
    }
    return 0;
}

static unsigned smb_u32(const unsigned char *at) {
    return at[0] | (unsigned) at[1] << 8 | (unsigned) at[2] << 16 | (unsigned) at[3] << 24;
}

/* The SID at `at`, within the first `size` bytes of `sd`, and its length; 0 where it does not fit. */
static const unsigned char *smb_sid(const unsigned char *sd, unsigned size, unsigned at, int *length) {
    unsigned count;
    /* Offsets come from the server: compared with what is left, so none can wrap. */
    if (at == 0 || at > size || size - at < 8) return 0;
    count = sd[at + 1];
    if (sd[at] != 1 || count > 15 || size - at < 8 + 4 * count) return 0;
    *length = (int) (8 + 4 * count);
    return sd + at;
}

/* The owner a descriptor names, or 0. */
static const unsigned char *smb_owner(const unsigned char *sd, unsigned size, int *length) {
    return size >= 20 ? smb_sid(sd, size, smb_u32(sd + 4), length) : 0;
}

static int smb_same_sid(const unsigned char *one, int one_length, const unsigned char *other, int other_length) {
    if (one_length != other_length) return 0;
    for (int at = 0; at < one_length; at++) if (one[at] != other[at]) return 0;
    return 1;
}

/* Whether `who` is SYSTEM, LOCAL SERVICE or NETWORK SERVICE (S-1-5-18 to S-1-5-20). */
static int smb_service_sid(const unsigned char *who, int length) {
    unsigned rid = length == 12 ? smb_u32(who + 8) : 0;
    return length == 12 && !who[2] && !who[3] && !who[4] && !who[5] && !who[6] && who[7] == 5 && rid >= 18 && rid <= 20;
}

/* Whether the descriptor's access list lets `sid`, everyone (S-1-1-0) or
 * every signed-in account (S-1-5-11) write the file. The list is read in its
 * order, as the server does: the first entry that applies to the file itself
 * and holds FILE_WRITE_DATA, GENERIC_WRITE or GENERIC_ALL decides. One that
 * denies, in any of its forms, decides whoever it names, except a plain one
 * naming a service account (smb_service_sid) other than `sid`; one that
 * allows decides only where it is a plain one naming `sid`, everyone or every
 * signed-in account. */
static int smb_lets_write(const unsigned char *sd, unsigned size, const unsigned char *sid, int sid_length) {
    static const unsigned char everyone[] = { 1, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0 };
    static const unsigned char signed_in[] = { 1, 1, 0, 0, 0, 0, 0, 5, 11, 0, 0, 0 };
    unsigned at = smb_u32(sd + 16), end, count;
    if (at == 0 || at > size || size - at < 8) return 0;
    end = at + (sd[at + 2] | (unsigned) sd[at + 3] << 8);
    count = sd[at + 4] | (unsigned) sd[at + 5] << 8;
    if (end > size) return 0;
    at += 8;
    for (unsigned index = 0; index < count && at + 8 <= end; index++) {
        unsigned entry_size = sd[at + 2] | (unsigned) sd[at + 3] << 8, type = sd[at];
        const unsigned char *who;
        int length = 0;
        if (entry_size < 8 || at + entry_size > end) return 0;
        if (!(sd[at + 1] & 0x08) && (smb_u32(sd + at + 4) & 0x50000002u)) {
            who = smb_sid(sd, at + entry_size, at + 8, &length);
            /* ACCESS_DENIED and its object, callback and callback object forms. */
            if (type == 1 || type == 6 || type == 10 || type == 12) {
                if (!(type == 1 && who && smb_service_sid(who, length) && !smb_same_sid(who, length, sid, sid_length))) return 0;
            } else if (type == 0 && who
                       && (smb_same_sid(who, length, sid, sid_length) || smb_same_sid(who, length, everyone, 12)
                           || smb_same_sid(who, length, signed_in, 12))) return 1;
        }
        at += entry_size;
    }
    return 0;
}

/* Whether the owner the server names for a file beside the database open at
 * database_fd may change that database: its own owner, one its access list
 * lets write it, or this account (`own`, the owner it has there, where
 * known). -1 where the database's descriptor cannot be read; 0 where the
 * file's owner is not known while the database's descriptor was read. */
static int smb_owner_may(const struct smb_calls *calls, const unsigned char *owner, int owner_length,
                         int database_fd, const unsigned char *own, int own_length) {
    unsigned size = 0;
    unsigned char *theirs = smb_volume(calls, database_fd) == 1 ? smb_descriptor(calls, database_fd, &size) : 0;
    const unsigned char *database_owner;
    int database_owner_length, may;
    if (!theirs) return -1;
    database_owner = smb_owner(theirs, size, &database_owner_length);
    may = database_owner && owner
        && (smb_same_sid(owner, owner_length, database_owner, database_owner_length)
            || smb_lets_write(theirs, size, owner, owner_length)
            || (own && smb_same_sid(owner, owner_length, own, own_length)));
    sqlite3_free(theirs);
    return may;
}

/* The owner the server gives a file this account makes in the working folder,
 * on the volume `device` (that of the database it is learned for, open by a
 * bare name in that folder, smb_learnable): a file made there by a
 * bare name of its own with O_RDWR | O_CREAT | O_EXCL and read through that
 * open: the client reads a file's descriptor through an open handle that can
 * read it, and by the file's name otherwise. Taken only where the name still
 * leads to that file after the read. Removed after. Its descriptor in memory
 * the caller frees, or 0. */
static unsigned char *smb_own_descriptor(const struct smb_calls *calls, sqlite3_uint64 device, unsigned *size) {
    fd_stat_call fd_stat = (fd_stat_call) base_call("fstat");
    close_call close_fd = (close_call) base_call("close");
    int (*remove_name)(const char *) = (int (*)(const char *)) base_call("unlink");
    int (*name_stat)(const char *, opened_file_stat *) = (int (*)(const char *, opened_file_stat *)) base_call("lstat");
    char probe[64];
    unsigned char random[8];
    unsigned char *sd = 0;
    opened_file_stat made, named;
    int fd;
    if (!real_open || !fd_stat || !close_fd || !remove_name || !name_stat) return 0;
    sqlite3_randomness((int) sizeof random, random);
    sqlite3_snprintf((int) sizeof probe, probe, ".sqlite-explorer-owner-%02x%02x%02x%02x%02x%02x%02x%02x",
        random[0], random[1], random[2], random[3], random[4], random[5], random[6], random[7]);
    /* O_RDWR | O_CREAT | O_EXCL: a name nothing had, open for reading. */
    fd = real_open(probe, 02 | 0100 | 0200, 0600);
    if (fd < 0) return 0;
    if (fd_stat(fd, &made) == 0 && (sqlite3_uint64) made.st_dev == device && SMB_FILE_SIZE(&made) == 0
        && smb_volume(calls, fd) == 1 && (sd = smb_descriptor(calls, fd, size)) != 0
        && (name_stat(probe, &named) != 0 || named.st_dev != made.st_dev || named.st_ino != made.st_ino)) {
        sqlite3_free(sd);
        sd = 0;
    }
    remove_name(probe);
    close_fd(fd);
    return sd;
}

/* Whether the entry's database was opened in the working folder. */
static int smb_working_folder(const struct folder_database *entry) {
    return entry->folder_device == folder_device && entry->folder_inode == folder_inode;
}

/* Whether the entry is one this account's owner on the server can be learned
 * for, in the working folder (smb_own_descriptor). */
static int smb_learnable(const struct folder_database *entry) {
    return !entry->smb_own && bare_name(entry->opened) && smb_working_folder(entry);
}

/* Whether the file beside a database at fd, opened by the name `opened`, is
 * refused by the owners an SMB server keeps: for each open database it is
 * beside (as owner_may finds them), its owner there must be one that may
 * change that database (smb_owner_may), whatever the file's size; a database
 * whose descriptor cannot be read lets it be. Without a database named (a
 * super-journal) one open database on the file's volume whose descriptor was
 * read must let it be. Its descriptor is taken only where `opened` still
 * leads to the file at fd after the read. This account's owner there is
 * learned only for a database named, where it refused the file without it,
 * once for each open of that database (folder_database.smb_own), and kept
 * only for the databases it was learned for. */
static int smb_refused(int fd, const char *opened, const char *database, int by_opened) {
    fd_stat_call fd_stat = (fd_stat_call) base_call("fstat");
    int (*name_stat)(const char *, opened_file_stat *) = (int (*)(const char *, opened_file_stat *)) base_call("lstat");
    struct smb_calls calls;
    unsigned char *journal = 0;
    unsigned journal_size = 0;
    const unsigned char *owner = 0;
    opened_file_stat held, named;
    int owner_length = 0, refused = 0, on_smb;
    if (!smb_calls_found(&calls) || (on_smb = smb_volume(&calls, fd)) == 0) return 0;
    if (!fd_stat || fd_stat(fd, &held) != 0) return 1;
    if (on_smb == 1 && (journal = smb_descriptor(&calls, fd, &journal_size)) != 0) {
        if (!opened || !name_stat || name_stat(opened, &named) != 0 || named.st_dev != held.st_dev || named.st_ino != held.st_ino) {
            sqlite3_free(journal);
            return 1;
        }
        owner = smb_owner(journal, journal_size, &owner_length);
    }
    for (int round = 0; round < 2; round++) {
        int found = 0, any = 0, all = 1, wanting = 0;
        sqlite3_uint64 device = 0;
        unsigned char *learned = 0;
        unsigned learned_size = 0;
        if (folder_lock) sqlite3_mutex_enter(folder_lock);
        for (int index = 0; index < folder_database_room; index++) {
            struct folder_database *entry = &folder_databases[index];
            opened_file_stat now;
            const unsigned char *own = 0;
            int own_length = 0, may;
            if (!still_open(entry, &now)) continue;
            if (database && !same_text(by_opened ? entry->opened : entry->name, database)) continue;
            if (database && by_opened && bare_name(database) && !smb_working_folder(entry)) continue;
            found = 1;
            if (entry->smb_own) own = smb_owner(entry->smb_own, entry->smb_own_size, &own_length);
            may = smb_owner_may(&calls, owner, owner_length, entry->descriptor, own, own_length);
            if (!database && (may < 0 || entry->device != (sqlite3_uint64) held.st_dev)) continue;
            if (may < 0) may = 1;
            if (!may && database && !wanting && smb_learnable(entry)) {
                wanting = 1;
                device = entry->device;
            }
            if (may) any = 1;
            else all = 0;
        }
        if (folder_lock) sqlite3_mutex_leave(folder_lock);
        refused = found && (database ? !all : !any);
        /* Learned outside the lock, and only for a file whose owner is known. */
        if (!refused || round == 1 || !wanting || !owner
            || !(learned = smb_own_descriptor(&calls, device, &learned_size))) break;
        if (folder_lock) sqlite3_mutex_enter(folder_lock);
        for (int index = 0; index < folder_database_room; index++) {
            struct folder_database *entry = &folder_databases[index];
            opened_file_stat now;
            if (!still_open(entry, &now) || !same_text(by_opened ? entry->opened : entry->name, database)
                || !smb_learnable(entry) || entry->device != device) continue;
            if ((entry->smb_own = sqlite3_malloc((int) learned_size)) != 0) {
                for (unsigned at = 0; at < learned_size; at++) entry->smb_own[at] = learned[at];
                entry->smb_own_size = learned_size;
            }
        }
        if (folder_lock) sqlite3_mutex_leave(folder_lock);
        sqlite3_free(learned);
    }
    sqlite3_free(journal);
    return refused;
}
#endif

static int writers_beyond(int fd, const opened_file_stat *file, const char *database, int by_opened);

/* Why the file beside a database open at fd, opened by the name `opened`, is
 * not used, or 0. `database` and `by_opened` as for owner_may. */
static int beside_refusal(int fd, const char *opened, const char *database, int by_opened) {
    fd_stat_call fd_stat = (fd_stat_call) base_call("fstat");
    euid_call euid = (euid_call) base_call("geteuid");
    opened_file_stat stats;
    char folder[1024];
    if (fd < 0 || !fd_stat || !euid || fd_stat(fd, &stats) != 0) return REFUSED_UNCHECKED;
    if ((stats.st_mode & 0170000) != 0100000) return REFUSED_NOT_FILE;
    if ((unsigned) stats.st_uid != euid() && stats.st_uid != 0
        && !owner_may((sqlite3_uint64) stats.st_uid, database, by_opened, 0, 0, 0)) return REFUSED_OWNER;
#if defined(__linux__)
    if (smb_refused(fd, opened, database, by_opened)) return REFUSED_OWNER;
#endif
    if (stats.st_nlink > 1 && (!folder_of(opened, folder, (int) sizeof folder) || others_add_names(folder))) {
        return REFUSED_SECOND_NAME;
    }
    if (writers_beyond(fd, &stats, database, by_opened)) return REFUSED_WRITERS;
    return 0;
}

/* Whether a file beside a database refused for `reason` is replaced
 * instead where it holds nothing SQLite would recover (below). */
static int replaced_where_empty(int reason) {
    return reason == REFUSED_OWNER || reason == REFUSED_SECOND_NAME || reason == REFUSED_WRITERS;
}

/* Notes a refusal when the name SQLite could not open as a file beside a database is a link. */
static void note_link(const char *opened, const char *name, const char *suffix) {
    path_stat_call link_stat = (path_stat_call) base_call("lstat");
    opened_file_stat stats;
    if (link_stat && link_stat(opened, &stats) == 0 && (stats.st_mode & 0170000) == 0120000) {
        note_refusal(REFUSED_LINK, name, suffix);
    }
}

/* Whether the regular file lstat finds at `path` is one this process holds
 * locks on through another descriptor (locked_here): a database open through
 * this VFS, or a log index SQLite opened beside one. */
static int held_at_name(const char *path) {
    path_stat_call link_stat = (path_stat_call) base_call("lstat");
    opened_file_stat stats;
    return link_stat && link_stat(path, &stats) == 0 && (stats.st_mode & 0170000) == 0100000
        && locked_here((sqlite3_uint64) stats.st_dev, (sqlite3_uint64) stats.st_ino, -1);
}

/*
 * A journal or log at the name of a file beside a database that the rules
 * above refuse (another account's, a second name where others can add names
 * to the folder, one that lets an account change it that may not change the
 * database, or a link) is replaced instead where it holds nothing
 * SQLite would recover, so that it does not
 * stop the database's edits. It is moved, without replacing anything, to a
 * name of its own beside it, and removed there only where that name then
 * leads to the file judged; otherwise it is put back under its name, again
 * without replacing anything, and where that name is taken it is
 * left under the other name, which sqlite_explorer_beside_replaced() gives.
 * Each file replaced is named there with its owner's account id.
 *
 * A journal is replaced where SQLite opens it to write (CREATE): SQLite then
 * holds the database's RESERVED lock, so no other connection writes a
 * journal there until it is let go, and it is replaced only while its first
 * byte is 0 or it is empty (pager hasHotJournal). Before that SQLite only
 * reads its first byte to learn whether it is hot (READONLY), which such a
 * file is opened for; one that is hot is then refused where SQLite opens it
 * to recover from it, as before. A link at the journal's name is no journal
 * SQLite would recover (it opens one without following a link), so xAccess
 * says none is there.
 *
 * A log, and a log index at the log's name with "-shm" for "-wal", are
 * replaced where SQLite opens the log, under SQLite's EXCLUSIVE lock on the
 * database, taken without waiting from the SHARED lock the connection holds
 * there and given back right after: every connection that has the log open
 * holds SHARED from before it opens the log until it closes it, so none has
 * it open while that lock is held, and none opens it meanwhile. A log is
 * replaced only where its header or its first frame does not pass SQLite's
 * checks (walIndexRecover); a log index holds nothing to recover. Where the
 * lock is not taken at once, both stay as they are and are refused as before.
 */
typedef int (*unlink_call)(const char *);
typedef int (*rename_flags_call)(int, const char *, int, const char *, unsigned);
typedef int (*link_at_call)(int, const char *, int, const char *, int);
static rename_flags_call rename_flags;
static link_at_call link_at;
#if defined(__APPLE__)
#define BESIDE_HERE (-2) /* AT_FDCWD */
#define BESIDE_KEEP_TAKEN 0x4u /* RENAME_EXCL */
#else
typedef long (*system_call_call)(long, ...);
static system_call_call system_call;
#define BESIDE_HERE (-100) /* AT_FDCWD */
#define BESIDE_KEEP_TAKEN 1u /* RENAME_NOREPLACE */
#if defined(__x86_64__)
#define BESIDE_RENAME_CALL 316 /* SYS_renameat2 */
#else
#define BESIDE_RENAME_CALL 276
#endif
#endif

/* Renames from to to in the working folder, or by their paths, without
 * replacing a file at to: 0, or -1. Where the filesystem has no such rename,
 * a link at to and the removal of from. */
static int rename_keeping(const char *from, const char *to) {
    unlink_call remove_name = (unlink_call) base_call("unlink");
    int rc = -1, code = 0;
#if defined(__APPLE__)
    if (rename_flags) {
        if ((rc = rename_flags(BESIDE_HERE, from, BESIDE_HERE, to, BESIDE_KEEP_TAKEN)) == 0) return 0;
        code = errno_at ? *errno_at() : 0;
        /* ENOTSUP, EINVAL: a filesystem without it. */
        if (code != 45 && code != 22) return -1;
    }
#else
    if (rename_flags) rc = rename_flags(BESIDE_HERE, from, BESIDE_HERE, to, BESIDE_KEEP_TAKEN);
    else if (system_call) rc = (int) system_call(BESIDE_RENAME_CALL, (long) BESIDE_HERE, from, (long) BESIDE_HERE, to, (long) BESIDE_KEEP_TAKEN);
    if (rc == 0) return 0;
    code = errno_at ? *errno_at() : 0;
    /* EINVAL, ENOSYS: a filesystem or a kernel without it. */
    if ((rename_flags || system_call) && code != 22 && code != 38) return -1;
#endif
    if (!link_at || !remove_name || link_at(BESIDE_HERE, from, BESIDE_HERE, to, 0) != 0) return -1;
    if (remove_name(from) != 0) {
        remove_name(to);
        return -1;
    }
    return 0;
}

/* length bytes at offset of the file open at fd; 1 where all were read. */
static int read_whole(int fd, void *into, long length, long long offset) {
    long got = 0;
    while (read_at && got < length) {
        long read = read_at(fd, (unsigned char *) into + got, (unsigned long) (length - got), offset + got);
        if (read < 0 && errno_at && *errno_at() == 4 /* EINTR */) continue;
        if (read <= 0) return 0;
        got += read;
    }
    return read_at != 0;
}

/* Whether the journal open at fd holds what SQLite would recover from it: a
 * first byte that is not 0. One that cannot be read is taken to. */
static int journal_holds(int fd) {
    fd_stat_call fd_stat = (fd_stat_call) base_call("fstat");
    opened_file_stat stats;
    unsigned char first = 1;
    if (!fd_stat || fd_stat(fd, &stats) != 0) return 1;
    if (OUTPUT_SIZE(stats) == 0) return 0;
    return !read_whole(fd, &first, 1, 0) || first != 0;
}

/* Whether the log open at fd holds what SQLite would recover from it: a
 * header and a first frame that pass SQLite's checks (walIndexRecover). One
 * that cannot be read is taken to. */
static int log_holds(int fd) {
    fd_stat_call fd_stat = (fd_stat_call) base_call("fstat");
    opened_file_stat stats;
    unsigned char header[32], frame[24], *page;
    unsigned long sums[2] = { 0, 0 }, magic, size;
    int big, valid;
    if (!fd_stat || fd_stat(fd, &stats) != 0) return 1;
    if (OUTPUT_SIZE(stats) < 32 + 24) return 0;
    if (!read_whole(fd, header, 32, 0)) return 1;
    magic = big32(header);
    size = big32(header + 8);
    if ((magic & ~1UL) != 0x377f0682UL || big32(header + 4) != 3007000UL || size < 512 || size > 65536 || (size & (size - 1))) return 0;
    big = (int) (magic & 1);
    log_checksum(big, header, 24, sums);
    if (sums[0] != big32(header + 24) || sums[1] != big32(header + 28)) return 0;
    if (OUTPUT_SIZE(stats) < 32 + 24 + (sqlite3_int64) size) return 0;
    if (!read_whole(fd, frame, 24, 32)) return 1;
    if (big32(frame) == 0) return 0;
    for (int at = 0; at < 8; at++) if (frame[8 + at] != header[16 + at]) return 0;
    if (!(page = sqlite3_malloc((int) size))) return 1;
    if (!read_whole(fd, page, (long) size, 56)) {
        valid = 1;
    } else {
        log_checksum(big, frame, 8, sums);
        log_checksum(big, page, (unsigned) size, sums);
        valid = big32(frame + 16) == sums[0] && big32(frame + 20) == sums[1];
    }
    sqlite3_free(page);
    return valid;
}

/* Says a file replaced: its whole name (name and suffix) and its owner. */
static void note_replaced_owner(const char *name, const char *suffix, sqlite3_uint64 owner) {
    char text[24];
    sqlite3_snprintf((int) sizeof text, text, "%llu", owner);
    note_replaced_line(name, suffix, text);
}

/* Says a file moved aside and left there: its whole name and the whole name
 * it now has, the opened name's tail after the name it was opened by. */
static void note_moved_aside(const char *name, const char *suffix, const char *opened, const char *aside) {
    int length = 0;
    char *text;
    while (opened[length]) length++;
    text = sqlite3_mprintf("(moved to %s%s%s)", name, suffix ? suffix : "", aside + length);
    if (text) note_replaced_line(name, suffix, text);
    sqlite3_free(text);
}

/*
 * Replaces the file at opened, judged as the file of this device and number:
 * moved to a name of its own beside it without replacing anything, removed
 * there where that name leads to the file judged, and otherwise put back.
 * 1 where the name is free, 2 where it is free and the file could not be
 * removed from the name it was moved to, 0 where it is as it was, -1 where it
 * could not be put back; the name it was moved to goes to aside.
 */
static int replace_beside(const char *opened, sqlite3_uint64 device, sqlite3_uint64 inode, char *aside, int room) {
    static const char digits[] = "0123456789abcdef";
    path_stat_call link_stat = (path_stat_call) base_call("lstat");
    unlink_call remove_name = (unlink_call) base_call("unlink");
    unsigned char random[8];
    opened_file_stat stats;
    int length = 0;
    while (opened[length]) length++;
    if (!link_stat || !remove_name || length + 17 + 16 + 10 > room) return 0;
    sqlite3_randomness((int) sizeof random, random);
    for (int at = 0; at < length; at++) aside[at] = opened[at];
    for (const char *tail = ".sqlite-explorer-"; *tail; tail++) aside[length++] = *tail;
    for (int byte = 0; byte < 8; byte++) {
        aside[length++] = digits[random[byte] >> 4];
        aside[length++] = digits[random[byte] & 15];
    }
    for (const char *tail = ".replaced"; *tail; tail++) aside[length++] = *tail;
    aside[length] = 0;
    if (rename_keeping(opened, aside) != 0) return 0;
    if (link_stat(aside, &stats) == 0 && (sqlite3_uint64) stats.st_dev == device && (sqlite3_uint64) stats.st_ino == inode) {
        return remove_name(aside) == 0 ? 1 : 2;
    }
    /* Another file: back under its name, and left where that name is taken. */
    return rename_keeping(aside, opened) == 0 ? 0 : -1;
}

/* Replaces and says it; 1 where the name is then free. */
static int replace_and_say(const char *name, const char *suffix, const char *opened,
        sqlite3_uint64 device, sqlite3_uint64 inode, sqlite3_uint64 owner) {
    char aside[1100];
    int replaced = replace_beside(opened, device, inode, aside, (int) sizeof aside);
    if (replaced == 1) note_replaced_owner(name, suffix, owner);
    else if (replaced != 0) note_moved_aside(name, suffix, opened, aside);
    return replaced > 0;
}

/* The lock SQLite holds on a file the unix VFS opened for this VFS: 0 none,
 * 1 SHARED, 2 RESERVED, 3 PENDING, 4 EXCLUSIVE; -1 for another file. */
static int lock_of(sqlite3_file *file) {
    const struct { const sqlite3_io_methods *methods; sqlite3_vfs *vfs; void *inode; int descriptor; unsigned char lock; } *head = (void *) file;
    return head->vfs == &folder_vfs ? head->lock : -1;
}

/*
 * SQLite's EXCLUSIVE lock on the database whose log is opened as name, taken
 * without waiting through the database's own file, which its open recorded
 * (record_database): the connection opening the log holds SHARED there, or
 * already EXCLUSIVE (*already). That file, to give back to SHARED, or 0
 * where it was not taken.
 */
static sqlite3_file *exclusive_beside(const char *name, int *already) {
    const char *database = sqlite3_filename_database(name);
    sqlite3_file *file = 0;
    int level;
    if (!database) return 0;
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    for (int index = 0; index < folder_database_room && !file; index++) {
        struct folder_database *entry = &folder_databases[index];
        opened_file_stat stats;
        if (entry->given == database && entry->file && still_open(entry, &stats)) file = entry->file;
    }
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
    if (!file || !file->pMethods || descriptor_of(file) < 0) return 0;
    level = lock_of(file);
    *already = level >= 4;
    if (*already) return file;
    if (level != 1) return 0;
    if (file->pMethods->xLock(file, SQLITE_LOCK_EXCLUSIVE) == SQLITE_OK) return file;
    /* Refused: a lock style that leaves PENDING behind (afp) would refuse every new reader. */
    file->pMethods->xUnlock(file, SQLITE_LOCK_SHARED);
    return 0;
}

static void give_back(sqlite3_file *file, int already) {
    if (file && !already) file->pMethods->xUnlock(file, SQLITE_LOCK_SHARED);
}

/* Whether the file at the name path, beside the database named database, is
 * one this VFS refuses and replaces: a link, or a regular file another
 * account owns, that has a second name where others can add names, or that
 * lets an account change it that may not change the database. Its
 * device, number and owner go to stats. One this process holds locks on is
 * not (held_at_name). */
static int foreign_at(const char *path, const char *database, opened_file_stat *stats) {
    path_stat_call link_stat = (path_stat_call) base_call("lstat");
    fd_stat_call fd_stat = (fd_stat_call) base_call("fstat");
    opened_file_stat opened;
    int fd, reason;
    if (!link_stat || !fd_stat || !real_open || link_stat(path, stats) != 0) return 0;
    if ((stats->st_mode & 0170000) == 0120000) return 1;
    if ((stats->st_mode & 0170000) != 0100000
        || locked_here((sqlite3_uint64) stats->st_dev, (sqlite3_uint64) stats->st_ino, -1)) return 0;
    fd = real_open(path, 0 /* O_RDONLY */ | OUTPUT_NOFOLLOW | OUTPUT_NONBLOCK | OUTPUT_CLOEXEC, 0);
    if (fd < 0) return 0;
    reason = fd_stat(fd, &opened) == 0 && opened.st_dev == stats->st_dev && opened.st_ino == stats->st_ino
        ? beside_refusal(fd, path, database, 0) : 0;
    let_go(fd);
    /* The owner the rule judged. */
    if (reason) stats->st_uid = opened.st_uid;
    return replaced_where_empty(reason);
}

/* A journal SQLite could not open to write because of what is at its name:
 * a link, or an empty file of another account's that the account may not
 * change the database through, which this account cannot open. 1 where it
 * was replaced. */
static int replace_unopened(const char *name, const char *opened) {
    path_stat_call link_stat = (path_stat_call) base_call("lstat");
    euid_call euid = (euid_call) base_call("geteuid");
    opened_file_stat stats;
    int type;
    if (!link_stat || !euid || link_stat(opened, &stats) != 0) return 0;
    type = stats.st_mode & 0170000;
    if (type != 0120000 && (type != 0100000 || OUTPUT_SIZE(stats) != 0 || (unsigned) stats.st_uid == euid() || stats.st_uid == 0
        || locked_here((sqlite3_uint64) stats.st_dev, (sqlite3_uint64) stats.st_ino, -1)
        || owner_may((sqlite3_uint64) stats.st_uid, sqlite3_filename_database(name), 0, 0, 0, 0))) return 0;
    return replace_and_say(name, 0, opened, (sqlite3_uint64) stats.st_dev, (sqlite3_uint64) stats.st_ino, (sqlite3_uint64) stats.st_uid);
}

/*
 * The log, opened by the unix VFS with result rc: judged as any file beside
 * a database, and replaced, with the log index beside it, as above.
 */
static int open_log(sqlite3_vfs *vfs, sqlite3_filename name, const char *opened, sqlite3_file *file, int flags, int *out, int rc) {
    const char *database = sqlite3_filename_database(name);
    fd_stat_call fd_stat = (fd_stat_call) base_call("fstat");
    path_stat_call link_stat = (path_stat_call) base_call("lstat");
    opened_file_stat stats, index_stats;
    char index[1024];
    sqlite3_file *held;
    int reason = 0, length = 0, log_foreign, index_foreign, already = 0;
    while (opened[length]) length++;
    if (rc == SQLITE_OK) reason = beside_refusal(descriptor_of(file), opened, database, 0);
    log_foreign = rc == SQLITE_OK ? replaced_where_empty(reason)
        : link_stat && link_stat(opened, &stats) == 0 && (stats.st_mode & 0170000) == 0120000;
    index_foreign = length > 4 && length < (int) sizeof index && same_text(opened + length - 4, "-wal");
    if (index_foreign) {
        for (int at = 0; at < length - 4; at++) index[at] = opened[at];
        for (int at = 0; at < 5; at++) index[length - 4 + at] = "-shm"[at];
        index_foreign = foreign_at(index, database, &index_stats);
    }
    if ((log_foreign || index_foreign) && (held = exclusive_beside(name, &already)) != 0) {
        /* No other connection has the log open, nor opens it, until given back. */
        if (log_foreign) {
            int fd = rc == SQLITE_OK ? descriptor_of(file) : -1;
            if (fd >= 0 ? fd_stat && fd_stat(fd, &stats) == 0 && !log_holds(fd)
                    : link_stat(opened, &stats) == 0 && (stats.st_mode & 0170000) == 0120000) {
                if (rc == SQLITE_OK) {
                    file->pMethods->xClose(file);
                    file->pMethods = 0;
                }
                if (replace_and_say(name, 0, opened, (sqlite3_uint64) stats.st_dev, (sqlite3_uint64) stats.st_ino,
                        (sqlite3_uint64) stats.st_uid)) {
                    rc = open_beside_file(vfs, name, opened, file, flags, out);
                    reason = rc == SQLITE_OK ? beside_refusal(descriptor_of(file), opened, database, 0) : 0;
                } else if (rc == SQLITE_OK) {
                    rc = SQLITE_CANTOPEN;
                }
            }
        }
        if (index_foreign) {
            replace_and_say(database, "-shm", index, (sqlite3_uint64) index_stats.st_dev, (sqlite3_uint64) index_stats.st_ino,
                (sqlite3_uint64) index_stats.st_uid);
        }
        give_back(held, already);
    }
    if (rc != SQLITE_OK) {
        /* The unix VFS opens these without following a link. */
        note_link(opened, name, 0);
        if (reason) note_refusal(reason, name, 0);
        return rc;
    }
    if (reason) {
        /* Refused, and not replaced. */
        note_refusal(reason, name, 0);
        if (file->pMethods) file->pMethods->xClose(file);
        file->pMethods = 0;
        return SQLITE_CANTOPEN;
    }
    return rc;
}

/*
 * What a save judged at the name of the journal beside the database it locks
 * or copies into (natives/write-lock.js, right before SQLite's first read of
 * that database): the file there by its device, number and size, and the bytes
 * it ends in, with the record that names a super-journal where it has one; and
 * that super-journal's bare name where none was there. SQLite recovers that
 * database from that file only, told by the descriptor SQLite opened to
 * recover from it, and that super-journal stays missing for SQLite. A record
 * whose super-journal was not missing is not recovered from.
 */
static struct {
    int found, length;
    sqlite3_uint64 device, inode, size;
    unsigned char *ending;
    char *missing;
    /* Whether the journal SQLite opened last to recover from is such a database's (not_as_judged). */
    int recovering;
} judged_journal;

/* sqlite_explorer_journal_judged(device, number, size, ending, missing): what
 * was judged, for the databases open now; the first three are decimal text,
 * NULL where no file was at the name, and missing is NULL where the record
 * names no missing super-journal. */
static void journal_judged(sqlite3_context *context, int argc, sqlite3_value **argv) {
    const unsigned char *ending = sqlite3_value_blob(argv[3]);
    const char *missing = (const char *) sqlite3_value_text(argv[4]);
    int length = ending ? sqlite3_value_bytes(argv[3]) : 0;
    opened_file_stat stats;
    (void) argc;
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    sqlite3_free(judged_journal.ending);
    sqlite3_free(judged_journal.missing);
    judged_journal.ending = length ? sqlite3_malloc(length) : 0;
    judged_journal.missing = missing ? copy_text(missing) : 0;
    judged_journal.length = judged_journal.ending ? length : 0;
    for (int at = 0; at < judged_journal.length; at++) judged_journal.ending[at] = ending[at];
    judged_journal.found = decimal_text(argv[0], &judged_journal.device) && decimal_text(argv[1], &judged_journal.inode)
        && decimal_text(argv[2], &judged_journal.size);
    for (int index = 0; index < folder_database_room; index++) {
        folder_databases[index].judged = still_open(&folder_databases[index], &stats);
    }
    judged_journal.recovering = 0;
    if ((length && !judged_journal.ending) || (missing && !judged_journal.missing)) sqlite3_result_error_nomem(context);
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
}

/* Whether the journal open at fd, from which SQLite is to recover the database
 * it opened by the name `database`, is another than the one judged for it. */
static int not_as_judged(int fd, const char *database) {
    static const unsigned char magic[8] = { 0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7 };
    fd_stat_call fd_stat = (fd_stat_call) base_call("fstat");
    const unsigned char *record;
    unsigned char *tail = 0;
    opened_file_stat stats;
    int judged = 0, other = 1, length;
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    for (int index = 0; index < folder_database_room; index++) {
        if (folder_databases[index].given == database && folder_databases[index].judged) judged = 1;
    }
    judged_journal.recovering = judged;
    length = judged_journal.length;
    if (judged && judged_journal.found && fd_stat && fd_stat(fd, &stats) == 0
        && (sqlite3_uint64) stats.st_dev == judged_journal.device && (sqlite3_uint64) stats.st_ino == judged_journal.inode
        && (sqlite3_uint64) OUTPUT_SIZE(stats) == judged_journal.size && (sqlite3_uint64) length <= judged_journal.size
        && (length >= 16 || judged_journal.size <= 16) && (!length || (tail = sqlite3_malloc(length)) != 0)
        && (!length || read_whole(fd, tail, length, (long long) judged_journal.size - length))) {
        other = 0;
        for (int at = 0; at < length; at++) if (tail[at] != judged_journal.ending[at]) other = 1;
        /* A record: a length that is not 0 and fits in the file before it, a checksum, SQLite's magic. */
        record = length >= 16 && !judged_journal.missing ? tail + length - 16 : 0;
        if (record && big32(record) != 0 && big32(record) <= judged_journal.size - 16) {
            int same = 1;
            for (int at = 0; at < 8; at++) if (record[8 + at] != magic[at]) same = 0;
            if (same) other = 1;
        }
    }
    sqlite3_free(tail);
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
    return judged && other;
}

/* Whether name, of length bytes, is the super-journal judged missing. */
static int judged_missing(const char *name, int length) {
    int size = 0, same;
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    while (judged_journal.missing && judged_journal.missing[size]) size++;
    same = size && length > size && name[length - size - 1] == '/' && same_text(name + length - size, judged_journal.missing);
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
    return same;
}

/* Whether name, of length bytes, is a super-journal's, as SQLite names one ("-mj"
 * and nine hexadecimal digits at its end), looked for to recover from the journal judged:
 * none but the one judged missing is, whatever the record says by now. */
static int super_journal_not_judged(const char *name, int length) {
    int recovering;
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    recovering = judged_journal.recovering;
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
    return recovering && length >= 12 && name[length - 12] == '-' && name[length - 11] == 'm' && name[length - 10] == 'j';
}

static int folder_open(sqlite3_vfs *vfs, sqlite3_filename name, sqlite3_file *file, int flags, int *out) {
    const char *opened = in_folder(name);
    int rc, reason;
    /* A journal, log or super-journal whose name leads to a file this process
     * holds locks on is not opened: it is not one, and closing a descriptor of
     * it, as the refusal below or SQLite would, ends every lock the process
     * holds on it (POSIX record locks). Any other file at the name
     * is opened and judged below. */
    if (name && (flags & BESIDE_KINDS) && held_at_name(opened)) {
        note_refusal(REFUSED_HELD_FILE, name, 0);
        file->pMethods = 0;
        return SQLITE_CANTOPEN;
    }
    rc = open_beside_file(vfs, name, opened, file, flags, out);
    if (!name || !(flags & (SQLITE_OPEN_MAIN_DB | BESIDE_KINDS))) return rc;
    if (flags & SQLITE_OPEN_WAL) return open_log(vfs, name, opened, file, flags, out, rc);
    if (rc != SQLITE_OK) {
        /* A journal opened to write: a link or another account's empty file there is replaced. */
        if ((flags & SQLITE_OPEN_MAIN_JOURNAL) && (flags & SQLITE_OPEN_CREATE) && replace_unopened(name, opened)) {
            rc = open_beside_file(vfs, name, opened, file, flags, out);
        }
        if (rc != SQLITE_OK) {
            /* The unix VFS opens these without following a link. */
            if (flags & BESIDE_KINDS) note_link(opened, name, 0);
            return rc;
        }
    }
    if (flags & SQLITE_OPEN_MAIN_DB) {
        /* Without its entry the files beside it would go unchecked. */
        if ((rc = record_database(name, opened, file)) != SQLITE_OK) {
            if (file->pMethods) file->pMethods->xClose(file);
            file->pMethods = 0;
        }
        return rc;
    }
    reason = beside_refusal(descriptor_of(file), opened,
        flags & SQLITE_OPEN_SUPER_JOURNAL ? 0 : sqlite3_filename_database(name), 0);
    if (replaced_where_empty(reason) && (flags & SQLITE_OPEN_MAIN_JOURNAL)) {
        fd_stat_call fd_stat = (fd_stat_call) base_call("fstat");
        opened_file_stat stats;
        /* SQLite reads its first byte, to learn whether it is hot, and closes it. */
        if ((flags & SQLITE_OPEN_READONLY) && !(flags & SQLITE_OPEN_CREATE)) return rc;
        /* Opened to write, under the database's RESERVED lock. */
        if ((flags & SQLITE_OPEN_CREATE) && fd_stat && fd_stat(descriptor_of(file), &stats) == 0
            && !journal_holds(descriptor_of(file))) {
            file->pMethods->xClose(file);
            file->pMethods = 0;
            if (!replace_and_say(name, 0, opened, (sqlite3_uint64) stats.st_dev, (sqlite3_uint64) stats.st_ino,
                    (sqlite3_uint64) stats.st_uid)) {
                note_refusal(reason, name, 0);
                return SQLITE_CANTOPEN;
            }
            if ((rc = open_beside_file(vfs, name, opened, file, flags, out)) != SQLITE_OK) return rc;
            reason = beside_refusal(descriptor_of(file), opened, sqlite3_filename_database(name), 0);
        }
    }
    /* Opened to recover from it (pagerSharedLock). */
    if (!reason && (flags & SQLITE_OPEN_MAIN_JOURNAL) && (flags & SQLITE_OPEN_READWRITE) && !(flags & SQLITE_OPEN_CREATE)
        && not_as_judged(descriptor_of(file), sqlite3_filename_database(name))) reason = REFUSED_NOT_RECOVERED;
    if (reason) {
        note_refusal(reason, name, 0);
        if (file->pMethods) file->pMethods->xClose(file);
        file->pMethods = 0;
        return SQLITE_CANTOPEN;
    }
    return rc;
}

/*
 * The files SQLite makes beside a database for its pages (its rollback
 * journal, write-ahead log and the log's index) get the database's mode from
 * SQLite, and what the folder hands down and the folder's group (macOS; on
 * Linux this account's, or a set-group folder's), but not the database's
 * stored access list or group. Beside a database open through this VFS, the
 * "open" this VFS gives the unix VFS makes such a file first with mode 0600
 * and nothing handed down (macOS: openx_np with a list that takes nothing
 * from the folder; Linux: what a default ACL gave it taken off through its
 * descriptor), puts the database's list on it through its descriptor where
 * the database has one past its mode (Linux: with nothing for its group
 * class and others, which the mode then gives), gives it the database's
 * group where the mode gives a group anything, and then gives it the
 * database's mode, before SQLite writes a byte of it. So the file never lets
 * an account in that the database does not. An empty file of this account's
 * with one name already there gets the same, first made owner-only, where
 * its mode, list or group is not the database's. Where the list cannot be
 * given the file gets the mode without it, and
 * sqlite_explorer_beside_list_missed() names it; so is a file made beside a
 * name several open databases go by where one of them has such a list, whose
 * list is not known. Where the file cannot be given the database's group, or
 * (Linux) what its folder handed down cannot be taken off, its group gets
 * nothing: the "fchmod" this VFS gives the unix VFS gives SQLite's own mode
 * change right after the open without the group's bits. Where (macOS) what
 * its folder handed down cannot be taken off, it keeps it. Either is named by
 * sqlite_explorer_beside_rights_missed(). Any other file is opened as the
 * unix VFS opens it. On macOS an entry of the
 * list that refuses something does not refuse removing the file, which SQLite
 * does at the end of a transaction or of the last connection (a generic right
 * that holds removal is given as the other rights it holds); an entry that
 * refuses nothing else is left out. Their folder decides who may remove them,
 * as for any file SQLite makes.
 */
#if defined(__APPLE__)
typedef unsigned short file_mode; /* mode_t */
typedef struct {
    void *(*get_fd)(int, int);                          /* acl_get_fd_np */
    int (*set_fd)(int, void *, int);                    /* acl_set_fd_np */
    long (*size)(void *);                               /* acl_size */
    void *(*from_external)(const void *);               /* acl_copy_int_native */
    int (*release)(void *);                             /* acl_free */
    int (*open_with)(const char *, int, void *);        /* openx_np */
    void *(*security_new)(void);                        /* filesec_init */
    int (*security_set)(void *, int, const void *);     /* filesec_set_property */
    void (*security_free)(void *);                      /* filesec_free */
    long (*to_external)(void *, void *, long);          /* acl_copy_ext_native */
} beside_list_calls;
#define BESIDE_LIST_KIND 0x100 /* ACL_TYPE_EXTENDED */
#define BESIDE_LIST_HEAD 44 /* the external form's head: no entry follows */
#define BESIDE_LIST_MAGIC 0x012cc16du /* KAUTH_FILESEC_MAGIC */
#define BESIDE_LIST_NOTHING_HANDED (1u << 17) /* ACL_FLAG_NO_INHERIT */
#define BESIDE_SECURITY_MODE 4 /* FILESEC_MODE */
#define BESIDE_SECURITY_LIST 5 /* FILESEC_ACL */
#define BESIDE_ENTRY_KIND 0xfu /* KAUTH_ACE_KINDMASK */
#define BESIDE_ENTRY_REFUSES 2u /* KAUTH_ACE_DENY */
#define BESIDE_RIGHT_REMOVE (1u << 4) /* KAUTH_VNODE_DELETE */
#define BESIDE_GENERIC_ALL (1u << 21) /* KAUTH_ACE_GENERIC_ALL */
#define BESIDE_GENERIC_WRITE (1u << 23) /* KAUTH_ACE_GENERIC_WRITE */
#define BESIDE_READ_RIGHTS 0xa82u /* KAUTH_VNODE_GENERIC_READ_BITS */
#define BESIDE_WRITE_RIGHTS 0x1574u /* KAUTH_VNODE_GENERIC_WRITE_BITS, removal among them */
#define BESIDE_EXECUTE_RIGHT (1u << 3) /* KAUTH_VNODE_GENERIC_EXECUTE_BITS */
#else
typedef unsigned file_mode;
typedef struct {
    long (*get)(int, const char *, void *, unsigned long);              /* fgetxattr */
    int (*set)(int, const char *, const void *, unsigned long, int);    /* fsetxattr */
    int (*remove)(int, const char *);                                   /* fremovexattr */
} beside_list_calls;
#define BESIDE_LIST_NAME "system.posix_acl_access"
#define BESIDE_LIST_BYTES 65536 /* XATTR_SIZE_MAX */
#endif
typedef int (*fd_mode_call)(int, file_mode);
static beside_list_calls list_calls;
static int list_calls_found;

/* A database's list, as read for a file beside it. */
typedef struct {
#if defined(__APPLE__)
    void *list;
#else
    unsigned char *bytes;
    long length;
    /* Its NFSv4 access list, where its volume keeps one in place of an access
     * ACL (nfs4: 1 in system.nfs4_acl, 2 in system.nfs4_acl_xdr), and whether
     * one could not be read or several databases go by the name on such a
     * volume (nfs4_unknown). */
    unsigned char *nfs4_bytes;
    long nfs4_length;
    int nfs4, nfs4_unknown;
#endif
} database_list;

static void release_database_list(database_list *held) {
#if defined(__APPLE__)
    if (held->list) list_calls.release(held->list);
    held->list = 0;
#else
    sqlite3_free(held->bytes);
    held->bytes = 0;
    sqlite3_free(held->nfs4_bytes);
    held->nfs4_bytes = 0;
#endif
}

/* The last file beside a database made without the database's list
 * (sqlite_explorer_beside_list_missed), and how many have been. */
static char list_missed_name[1024];
static int list_missed;
static unsigned list_misses;

static void note_list_missed(const char *name, const char *suffix) {
    int at = 0;
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    for (; name && name[at] && at < (int) sizeof list_missed_name - 1; at++) list_missed_name[at] = name[at];
    for (; suffix && *suffix && at < (int) sizeof list_missed_name - 1; at++) list_missed_name[at] = *suffix++;
    list_missed_name[at] = 0;
    list_missed = 1;
    list_misses++;
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
}

static unsigned list_misses_now(void) {
    unsigned misses;
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    misses = list_misses;
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
    return misses;
}

/* sqlite_explorer_beside_list_missed(): the whole name of the last file made
 * beside a database without that database's list, or NULL; then forgotten. */
static void beside_list_missed(sqlite3_context *context, int argc, sqlite3_value **argv) {
    (void) argc; (void) argv;
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    if (list_missed) sqlite3_result_text(context, list_missed_name, -1, SQLITE_TRANSIENT);
    list_missed = 0;
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
}

/* The length of "-journal", "-wal" or "-shm" where the path of `length`
 * bytes ends in one past at least one byte, else 0. */
static int beside_name_suffix(const char *path, int length) {
    static const char *const suffixes[] = { "-journal", "-wal", "-shm" };
    for (int kind = 0; path && kind < 3; kind++) {
        int size = 0;
        while (suffixes[kind][size]) size++;
        if (length > size && same_text(path + length - size, suffixes[kind])) return size;
    }
    return 0;
}

/* Whether the file open at fd has a stored list past its mode: 1, kept in
 * `held` where that is given; 0; or -1 where that cannot be read. */
static int read_database_list(int fd, database_list *held) {
    database_list kept = {0};
    database_list *into = held ? held : &kept;
    int code, has;
#if defined(__APPLE__)
    into->list = list_calls.get_fd(fd, BESIDE_LIST_KIND);
    code = into->list ? 0 : *errno_at();
    /* ENOENT: none; ENOTSUP and EOPNOTSUPP: a volume that keeps none. */
    if (!into->list) return code == 2 || code == 45 || code == 102 ? 0 : -1;
    has = list_calls.size(into->list) > BESIDE_LIST_HEAD;
#else
    if (!(into->bytes = sqlite3_malloc(BESIDE_LIST_BYTES))) return -1;
    into->length = list_calls.get(fd, BESIDE_LIST_NAME, into->bytes, BESIDE_LIST_BYTES);
    code = into->length < 0 ? *errno_at() : 0;
    /* ENODATA: none past the mode; EOPNOTSUPP: a filesystem that keeps none. */
    has = into->length > 0 ? 1 : into->length == 0 || code == 61 || code == 95 ? 0 : -1;
#endif
    if (has != 1 || !held) release_database_list(into);
    return has;
}

#if defined(__linux__)
/* Reads into `held` the NFSv4 access list of the database open at fd, where
 * its volume keeps one in place of an access ACL: 1 with it, 0 where there is
 * none, -1 where it cannot be read. Through the database's own descriptor, as
 * its access ACL is. */
static int nfs4_of_database(int fd, database_list *held) {
    static const char *const kinds[] = { "system.nfs4_acl", "system.nfs4_acl_xdr" };
    int code = 0;
    /* A volume that keeps access ACLs keeps no NFSv4 list (EOPNOTSUPP otherwise). */
    if (!errno_at || list_calls.get(fd, BESIDE_LIST_NAME, 0, 0) >= 0 || *errno_at() != 95) return 0;
    if (!(held->nfs4_bytes = sqlite3_malloc(NFS4_LIST_BYTES))) return -1;
    for (int kind = 0; kind < 2; kind++) {
        long length = folder_attribute(fd, kinds[kind], held->nfs4_bytes, NFS4_LIST_BYTES, &code);
        if (length >= 0) {
            held->nfs4_length = length;
            held->nfs4 = kind + 1;
            return 1;
        }
        /* ENODATA, EOPNOTSUPP: not in this attribute. */
        if (code != 61 && code != 95) break;
    }
    sqlite3_free(held->nfs4_bytes);
    held->nfs4_bytes = 0;
    return code == 61 || code == 95 ? 0 : -1;
}

/* Gives the file open at fd the database's NFSv4 list (`held`) through its
 * descriptor, and reads it back: 1 where it then has the same bytes. */
static int give_nfs4_list(int fd, const database_list *held) {
    static const char *const kinds[] = { "system.nfs4_acl", "system.nfs4_acl_xdr" };
    const char *kind = kinds[held->nfs4 == 2];
    unsigned char *back;
    long length;
    int code, same;
    if (!list_calls.set || list_calls.set(fd, kind, held->nfs4_bytes, (unsigned long) held->nfs4_length, 0) != 0) return 0;
    if (!(back = sqlite3_malloc(NFS4_LIST_BYTES))) return 0;
    length = folder_attribute(fd, kind, back, NFS4_LIST_BYTES, &code);
    same = length == held->nfs4_length;
    for (long at = 0; same && at < length; at++) same = back[at] == held->nfs4_bytes[at];
    sqlite3_free(back);
    return same;
}
#endif

/* What open_beside learns of the database a file beside it is made for:
 * whether one open through this VFS goes by the name with the mode SQLite
 * gives the file, and its group where that is known. */
typedef struct {
    int open;
    int group_known;
    unsigned group;
} beside_database;

/* Whether the database open through this VFS by the opened name `database`
 * (as owner_may finds it) has a stored list past its mode while its mode is
 * `mode`: 1 with the list in `held` and its whole name in `whole`; 0 where it
 * has none, has another mode, or is not open through this VFS; -1 where that
 * cannot be read, or where several files go by that name (the file at the
 * path replaced while one stays open) and one of them has a list. `about`
 * says whether it is open through this VFS with that mode, and its group:
 * not known where several files of other groups go by the name. Read
 * through each database's own descriptor, checked to be on its file before
 * the read and after it, and never through a copy: closing any descriptor of
 * a file ends every lock this process holds on that file (POSIX record
 * locks), and SQLite holds its locks on the database while it opens a
 * journal. */
static int list_of_database(const char *database, int mode, database_list *held, char *whole, int room, beside_database *about) {
    fd_stat_call fd_stat = (fd_stat_call) base_call("fstat");
    sqlite3_uint64 device = 0, inode = 0;
    opened_file_stat stats;
    unsigned group = 0;
    int fd = -1, found = 0, several = 0, others = 0, groups = 0, has;
    about->open = about->group_known = 0;
    if (!fd_stat) return -1;
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    for (int index = 0; index < folder_database_room; index++) {
        const struct folder_database *entry = &folder_databases[index];
        int at = 0;
        if (!still_open(entry, &stats) || !same_text(entry->opened, database)) continue;
        /* A bare name is a file of the working folder, not one of the same name in another. */
        if (bare_name(database) && (entry->folder_device != folder_device || entry->folder_inode != folder_inode)) continue;
        if (found) {
            if (entry->device != device || entry->inode != inode) {
                /* Another file under the name: whose list counts is not known, unless neither has one. */
                if (!list_calls_found || read_database_list(entry->descriptor, 0) != 0 || !still_open(entry, &stats)) others = 1;
                /* Nor whose group, unless they have one. */
                if ((unsigned) stats.st_gid != group) groups = 1;
                several = 1;
            }
            continue;
        }
        found = 1;
        device = entry->device;
        inode = entry->inode;
        group = (unsigned) stats.st_gid;
        fd = entry->descriptor;
        for (; entry->name[at] && at < room - 1; at++) whole[at] = entry->name[at];
        whole[at] = 0;
    }
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
    if (!found) return 0;
    about->open = 1;
    if (!list_calls_found || fd_stat(fd, &stats) != 0
        || (sqlite3_uint64) stats.st_dev != device || (sqlite3_uint64) stats.st_ino != inode) {
        return -1;
    }
    if ((stats.st_mode & 0777) != (unsigned) mode) {
        about->open = 0;
        return 0;
    }
    about->group = (unsigned) stats.st_gid;
    about->group_known = !groups && about->group == group;
    has = read_database_list(fd, several ? 0 : held);
#if defined(__linux__)
    if (has == 0) {
        database_list probe = {0};
        int nfs4 = nfs4_of_database(fd, several ? &probe : held);
        if (nfs4 < 0 || (nfs4 > 0 && several)) held->nfs4_unknown = 1;
        release_database_list(&probe);
    }
#endif
    if (fd_stat(fd, &stats) != 0 || (sqlite3_uint64) stats.st_dev != device || (sqlite3_uint64) stats.st_ino != inode) {
        if (!several) release_database_list(held);
        about->group_known = 0;
        return -1;
    }
    if (several) return has == 0 && !others ? 0 : -1;
    return has;
}

/* Makes the file at path, which must not be there, for this account alone:
 * mode 0600 and, on macOS, nothing handed down from its folder. Its
 * descriptor, or -1 with errno set. */
static int make_owner_only(const char *path, int flags) {
#if defined(__APPLE__)
    /* The external form of a list of no entries that takes nothing from the folder. */
    unsigned external[BESIDE_LIST_HEAD / 4] = { BESIDE_LIST_MAGIC };
    file_mode owner_only = 0600;
    void *nothing, *security;
    int fd = -1;
    external[10] = BESIDE_LIST_NOTHING_HANDED;
    nothing = list_calls.from_external(external);
    security = nothing ? list_calls.security_new() : 0;
    if (security && list_calls.security_set(security, BESIDE_SECURITY_MODE, &owner_only) == 0
        && list_calls.security_set(security, BESIDE_SECURITY_LIST, &nothing) == 0) {
        fd = list_calls.open_with(path, flags | OUTPUT_CREATE | OUTPUT_EXCLUSIVE, security);
    } else {
        *errno_at() = 12 /* ENOMEM */;
    }
    {
        /* The caller reads why the open failed (EEXIST: the name is taken). */
        int code = *errno_at();
        if (security) list_calls.security_free(security);
        if (nothing) list_calls.release(nothing);
        *errno_at() = code;
    }
    return fd;
#else
    return real_open(path, flags | OUTPUT_CREATE | OUTPUT_EXCLUSIVE, 0600);
#endif
}

#if defined(__APPLE__)
/* The external form of a list as a file beside a database gets the
 * database's list: a 44-byte head whose tenth word counts the entries, each
 * six words: whom it names (four), its kind and flags, its rights. In memory
 * the caller frees; 0 where it cannot be made. */
static unsigned *beside_form(void *list) {
    long size = list_calls.size(list);
    unsigned *external = size >= BESIDE_LIST_HEAD ? sqlite3_malloc64((sqlite3_uint64) size) : 0;
    unsigned count, kept = 0;
    if (!external) return 0;
    count = list_calls.to_external(external, list, size) == size ? external[9] : 0;
    if (count && (sqlite3_uint64) count * 24 + BESIDE_LIST_HEAD <= (sqlite3_uint64) size) {
        for (unsigned at = 0; at < count; at++) {
            unsigned *entry = external + BESIDE_LIST_HEAD / 4 + at * 6;
            if ((entry[4] & BESIDE_ENTRY_KIND) == BESIDE_ENTRY_REFUSES) {
                /* A generic right that holds removal stands for the rights it holds. */
                if (entry[5] & BESIDE_GENERIC_ALL) entry[5] = (entry[5] & ~BESIDE_GENERIC_ALL) | BESIDE_READ_RIGHTS | BESIDE_WRITE_RIGHTS | BESIDE_EXECUTE_RIGHT;
                if (entry[5] & BESIDE_GENERIC_WRITE) entry[5] = (entry[5] & ~BESIDE_GENERIC_WRITE) | BESIDE_WRITE_RIGHTS;
                entry[5] &= ~BESIDE_RIGHT_REMOVE;
                if (!entry[5]) continue;
            }
            for (int word = 0; kept != at && word < 6; word++) external[BESIDE_LIST_HEAD / 4 + kept * 6 + word] = entry[word];
            kept++;
        }
        external[9] = kept;
        return external;
    }
    sqlite3_free(external);
    return 0;
}
#endif

/* Puts the database's list on the file open at fd: 1, or 0 where it failed. */
static int give_database_list_to(int fd, const database_list *held) {
#if defined(__APPLE__)
    unsigned *external = beside_form(held->list);
    void *given;
    int done;
    if (!external) return 0;
    given = list_calls.from_external(external);
    done = given && list_calls.set_fd(fd, given, BESIDE_LIST_KIND) == 0;
    if (given) list_calls.release(given);
    sqlite3_free(external);
    return done;
#else
    /* The kernel's form: a four-byte version, then eight bytes for each entry:
     * its tag and its rights (two bytes each, little-endian), then its id.
     * Given with nothing for the group class (the mask, or the file's group
     * where there is none) and others (on some filesystems, tmpfs and btrfs
     * among them, the kernel gives the file the mode a list implies).
     * The mode the caller gives the
     * file next gives them their rights back. */
    unsigned char *bytes = held->length >= 4 ? sqlite3_malloc64((sqlite3_uint64) held->length) : 0;
    int done, masked = 0;
    if (!bytes) return 0;
    for (long at = 0; at < held->length; at++) bytes[at] = held->bytes[at];
    for (long at = 4; at + 8 <= held->length; at += 8) if ((bytes[at] | bytes[at + 1] << 8) == 0x10) masked = 1;
    for (long at = 4; at + 8 <= held->length; at += 8) {
        unsigned tag = bytes[at] | bytes[at + 1] << 8;
        if (tag == 0x20 /* ACL_OTHER */ || tag == 0x10 /* ACL_MASK */ || (tag == 0x04 /* ACL_GROUP_OBJ */ && !masked)) {
            bytes[at + 2] = 0;
            bytes[at + 3] = 0;
        }
    }
    done = list_calls.set(fd, BESIDE_LIST_NAME, bytes, (unsigned long) held->length, 0) == 0;
    sqlite3_free(bytes);
    return done;
#endif
}

/* Takes off the file open at fd every stored entry past its mode, such as
 * what its folder handed down: 1 where it has none afterwards. */
static int take_list_off(int fd) {
#if defined(__APPLE__)
    /* The external form of a list of no entries. */
    unsigned external[BESIDE_LIST_HEAD / 4] = { BESIDE_LIST_MAGIC };
    void *nothing;
    int done;
    if (read_database_list(fd, 0) == 0) return 1;
    nothing = list_calls.from_external(external);
    done = nothing && list_calls.set_fd(fd, nothing, BESIDE_LIST_KIND) == 0;
    if (nothing) list_calls.release(nothing);
    return done && read_database_list(fd, 0) == 0;
#else
    int code;
    if (!list_calls.remove) return read_database_list(fd, 0) == 0;
    if (list_calls.remove(fd, BESIDE_LIST_NAME) == 0) return 1;
    code = *errno_at();
    /* ENODATA: none; EOPNOTSUPP: a filesystem that keeps none. */
    return code == 61 || code == 95;
#endif
}

/* The last file beside a database whose rights could not be made the
 * database's (sqlite_explorer_beside_rights_missed): its whole name, a tab,
 * and what it has instead. */
static char rights_missed_text[1400];
static int rights_missed;

static void note_rights_missed(const char *name, const char *suffix, const char *what) {
    int at = 0;
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    for (; name && name[at] && at < 1100; at++) rights_missed_text[at] = name[at];
    for (; suffix && *suffix && at < 1110; at++) rights_missed_text[at] = *suffix++;
    rights_missed_text[at++] = '\t';
    for (; what && *what && at < (int) sizeof rights_missed_text - 1; at++) rights_missed_text[at] = *what++;
    rights_missed_text[at] = 0;
    rights_missed = 1;
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
}

/* sqlite_explorer_beside_rights_missed(): the whole name of the last such
 * file, a tab and what it has instead, or NULL; then forgotten. */
static void beside_rights_missed(sqlite3_context *context, int argc, sqlite3_value **argv) {
    (void) argc; (void) argv;
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    if (rights_missed) sqlite3_result_text(context, rights_missed_text, -1, SQLITE_TRANSIENT);
    rights_missed = 0;
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
}

/*
 * Whether the file beside a database open at fd (`file` its state, or 0 to
 * read it) lets an account other than its owner change it that may not
 * change the database named `database` (as owner_may finds it; every open
 * database by that name counts): 1 also where that cannot be told. Its owner
 * is judged by owner_may. A super-journal (no database) is not judged here.
 *
 * Whom each lets change it is compared, not worked out account by account
 * (the members of a group, the order of a list's entries), and what cannot
 * be compared counts as more. A file that lets no account but its owner
 * change it passes. Otherwise:
 * - Linux: each side's entries are its access ACL, or without one the three
 *   its mode gives. Leaving out the mask, the file and the database have the
 *   same entries (tag and id) in the same order, and each entry that lets
 *   the file be written, within its mask where the mask bounds the entry,
 *   lets the database be written within the database's. Where the file's
 *   group is not the database's, its group's entry lets write only a group
 *   that is one account's alone, which may change the database: this
 *   account's own (group_may_change), or the file owner's (gid and owner
 *   the same id, an id the extension host found to be a group no other
 *   account is in, owner_group_may_change); and its entry for everyone else
 *   only where the database's group entry lets that group write. On a
 *   volume that keeps an NFSv4 access list instead
 *   (no access ACL there), a list that lets a principal other than the
 *   file's owner write it is the database's, byte for byte, and the file has
 *   the database's group.
 * - macOS: the file's mode lets its group write only where the database's
 *   lets the same group, and everyone else only where the database's does,
 *   and the database's group too where the groups differ. Where the database
 *   has a list, the file has the one open_beside gives a file beside it, the
 *   same entries in the same order; where it has none, each entry of the
 *   file that lets an account change it names root, its owner or this
 *   account, or lets change only its data, attributes and removal and names
 *   an account that may change the database, or the database's group where
 *   its mode lets that group write (entries_admitted).
 * So every file open_beside makes passes. The database is read through its
 * own descriptor, still on its file before and after, as owner_may reads it.
 */
/* Whether the account may change the database open at dfd (`base` its
 * state): root, its owner, or one it lets write it (lets_change). */
static int account_may_change(sqlite3_uint64 account, int dfd, const opened_file_stat *base) {
    return account == 0 || account == (sqlite3_uint64) base->st_uid || lets_change(account, dfd, base);
}

#if defined(__APPLE__)
/* KAUTH_ACE_PERMIT, and the rights of an entry that let an account change a
 * file: the generic write bits, taking ownership, the generic rights. Not
 * removing a child (KAUTH_VNODE_DELETE_CHILD), which the kernel asks for on the
 * directory that holds a name, never on a file; a file made in a folder whose
 * entries hand down write to a folder gets it. */
#define BESIDE_ENTRY_ALLOWS 1u
#define BESIDE_DELETE_CHILD (1u << 6)
#define BESIDE_CHANGE_RIGHTS ((BESIDE_WRITE_RIGHTS & ~BESIDE_DELETE_CHILD) | (1u << 13) | BESIDE_GENERIC_WRITE | BESIDE_GENERIC_ALL)

/* The list of the file open at fd in the external form: 1 with it in
 * *entries, which the caller frees; 0 where it has none; -1 where it cannot
 * be read. */
static int own_entries(int fd, unsigned **entries) {
    void *list = list_calls.get_fd(fd, BESIDE_LIST_KIND);
    long size;
    int code = list ? 0 : *errno_at();
    *entries = 0;
    /* ENOENT: none; ENOTSUP and EOPNOTSUPP: a volume that keeps none. */
    if (!list) return code == 2 || code == 45 || code == 102 ? 0 : -1;
    size = list_calls.size(list);
    if (size <= BESIDE_LIST_HEAD) {
        list_calls.release(list);
        return size == BESIDE_LIST_HEAD ? 0 : -1;
    }
    *entries = sqlite3_malloc64((sqlite3_uint64) size);
    if (*entries && (list_calls.to_external(*entries, list, size) != size
                     || (sqlite3_uint64) (*entries)[9] * 24 + BESIDE_LIST_HEAD > (sqlite3_uint64) size)) {
        sqlite3_free(*entries);
        *entries = 0;
    }
    list_calls.release(list);
    return *entries ? 1 : -1;
}

/* Whether the entry, in the external form, allows a right that changes the file. */
static int entry_allows_change(const unsigned *entry) {
    return (entry[4] & BESIDE_ENTRY_KIND) == BESIDE_ENTRY_ALLOWS && (entry[5] & BESIDE_CHANGE_RIGHTS) != 0;
}

/* Whether an entry of the list in the external form allows a right that changes the file. */
static int entries_allow_change(const unsigned *entries) {
    for (unsigned at = 0; entries && at < entries[9]; at++) {
        if (entry_allows_change(entries + BESIDE_LIST_HEAD / 4 + at * 6)) return 1;
    }
    return 0;
}

/* The rights an entry beside a database without a list may hold, of those
 * that change a file, for an account that may change the database: its data,
 * appending to it, removing it, its attributes and extended attributes
 * (KAUTH_VNODE_WRITE_DATA, APPEND_DATA, DELETE, WRITE_ATTRIBUTES,
 * WRITE_EXTATTRIBUTES). Not its list or its owner, nor generic rights. */
#define BESIDE_PLAIN_CHANGES 0x534u

/* Whom the GUID that begins a list's entry in the external form names, as the
 * system answers it (mbr_uuid_to_id, looked up as member_state looks up its
 * calls): 1 with an account's id in *id, 2 with a group's, 0 where it does
 * not say. */
static int named_by(const unsigned *entry, unsigned *id) {
    void *program;
    int kind = 0;
    if (!folder_base->xDlOpen || !folder_base->xDlSym || !(program = folder_base->xDlOpen(folder_base, 0))) return 0;
    {
        int (*to_id)(const unsigned char *, unsigned *, int *) = (int (*)(const unsigned char *, unsigned *, int *))
            folder_base->xDlSym(folder_base, program, "mbr_uuid_to_id");
        unsigned found = 0;
        int type = -1;
        /* ID_TYPE_UID 0, ID_TYPE_GID 1. */
        if (to_id && to_id((const unsigned char *) entry, &found, &type) == 0 && (type == 0 || type == 1)) {
            *id = found;
            kind = type == 0 ? 1 : 2;
        }
    }
    if (folder_base->xDlClose) folder_base->xDlClose(folder_base, program);
    return kind;
}

/* Whether each entry of the list in the external form (or 0) of the file
 * (`file` its state) that allows a change of it names root, the file's owner
 * or this account, whatever it allows (root and the owner may change the
 * file's list in any case, and this account is the one that opens it); or
 * else allows no change but BESIDE_PLAIN_CHANGES and names an account that
 * may change the database open at dfd (`base` its state), which has no list,
 * or the database's group where the database's mode lets that group write.
 * An entry whose GUID the system does not place is not. */
static int entries_admitted(const opened_file_stat *file, const unsigned *entries, int dfd, const opened_file_stat *base) {
    euid_call euid = (euid_call) base_call("geteuid");
    for (unsigned at = 0; entries && at < entries[9]; at++) {
        const unsigned *entry = entries + BESIDE_LIST_HEAD / 4 + at * 6;
        unsigned id = 0;
        int kind;
        if (!entry_allows_change(entry)) continue;
        kind = named_by(entry, &id);
        if (kind == 1 && (id == 0 || id == (unsigned) file->st_uid || (euid && id == euid()))) continue;
        if (entry[5] & BESIDE_CHANGE_RIGHTS & ~BESIDE_PLAIN_CHANGES) return 0;
        if (kind == 1 && account_may_change((sqlite3_uint64) id, dfd, base)) continue;
        if (kind == 2 && id == (unsigned) base->st_gid && (base->st_mode & 020)) continue;
        return 0;
    }
    return 1;
}

/* Whether the database open at dfd (`base` its state) lets change it every
 * account the file (`file` its state, `entries` its list or 0) lets change it. */
static int admits_beside(const opened_file_stat *file, const unsigned *entries, int dfd, const opened_file_stat *base) {
    unsigned mode = (unsigned) file->st_mode, base_mode = (unsigned) base->st_mode;
    int same_group = file->st_gid == base->st_gid, has, admits;
    database_list held = {0};
    /* A database every account may write (its group and everyone, and no list): no account the file lets in may not. */
    if ((base_mode & 022) == 022 && read_database_list(dfd, 0) == 0) return 1;
    if ((mode & 020) && !(same_group && (base_mode & 020))) return 0;
    if ((mode & 002) && !((base_mode & 002) && (same_group || (base_mode & 020)))) return 0;
    has = read_database_list(dfd, &held);
    if (has < 0) return 0;
    if (has == 0) return entries_admitted(file, entries, dfd, base);
    {
        unsigned *wanted = beside_form(held.list);
        admits = entries && wanted && entries[9] == wanted[9];
        for (unsigned word = 0; admits && word < entries[9] * 6; word++) {
            admits = entries[BESIDE_LIST_HEAD / 4 + word] == wanted[BESIDE_LIST_HEAD / 4 + word];
        }
        sqlite3_free(wanted);
    }
    release_database_list(&held);
    return admits;
}
#else
/* NFSv4 rights that change a file: its data, its list, its owner. */
#define NFS4_CHANGES_A_FILE (0x2u | 0x4u | 0x40000u | 0x80000u)

/* A file's rights as writers_beyond compares them: its access ACL in the
 * kernel's form, or the three entries its mode gives (nfs4 0); or its NFSv4
 * list (nfs4 1: system.nfs4_acl, 2: system.nfs4_acl_xdr). */
typedef struct {
    unsigned char *bytes;
    long length;
    int nfs4;
} beside_rights;

static void put_entry(unsigned char *at, unsigned tag, unsigned rights) {
    at[0] = (unsigned char) tag;
    at[1] = 0;
    at[2] = (unsigned char) rights;
    at[3] = 0;
    /* ACL_UNDEFINED_ID */
    at[4] = at[5] = at[6] = at[7] = 0xff;
}

/* The rights of the file open at fd (`stats` its state): 0, or -1 where they
 * cannot be read or are not in their form. `into->bytes` is the caller's to free. */
static int rights_of(int fd, const opened_file_stat *stats, beside_rights *into) {
    static const char *const nfs4_kinds[] = { "system.nfs4_acl", "system.nfs4_acl_xdr" };
    unsigned mode = (unsigned) stats->st_mode;
    int code;
    into->nfs4 = 0;
    if (!(into->bytes = sqlite3_malloc(BESIDE_LIST_BYTES))) return -1;
    into->length = list_calls.get(fd, BESIDE_LIST_NAME, into->bytes, BESIDE_LIST_BYTES);
    code = into->length < 0 ? *errno_at() : 0;
    if (into->length > 0) {
        return into->length < 4 || (into->length - 4) % 8 != 0 || access_half(into->bytes) != 2
            || access_half(into->bytes + 2) != 0 ? -1 : 0;
    }
    /* ENODATA: none past the mode; EOPNOTSUPP: none kept, where an NFSv4 list may be. */
    if (into->length < 0 && code != 61 && code != 95) return -1;
    for (int kind = 0; code == 95 && kind < 2; kind++) {
        long length = folder_attribute(fd, nfs4_kinds[kind], into->bytes, NFS4_LIST_BYTES, &code);
        if (length >= 0) {
            into->length = length;
            into->nfs4 = kind + 1;
            return 0;
        }
        if (code != 61 && code != 95) return -1;
        code = 95;
    }
    into->length = 4 + 3 * 8;
    into->bytes[0] = 2;
    into->bytes[1] = into->bytes[2] = into->bytes[3] = 0;
    put_entry(into->bytes + 4, 0x01 /* ACL_USER_OBJ */, (mode >> 6) & 7);
    put_entry(into->bytes + 12, 0x04 /* ACL_GROUP_OBJ */, (mode >> 3) & 7);
    put_entry(into->bytes + 20, 0x20 /* ACL_OTHER */, mode & 7);
    return 0;
}

/* The rights the entry at `at` of an access ACL in the kernel's form gives,
 * within the ACL's mask where it bounds the entry (an account's, a group's). */
static unsigned entry_rights(const unsigned char *bytes, long length, long at) {
    unsigned tag = access_half(bytes + at), rights = access_half(bytes + at + 2), mask = 7;
    if (tag == 0x02 || tag == 0x04 || tag == 0x08) {
        for (long each = 4; each + 8 <= length; each += 8) if (access_half(bytes + each) == 0x10) mask = access_half(bytes + each + 2);
    }
    return rights & mask;
}

/* What the group entry of an access ACL in the kernel's form gives, within its mask. */
static unsigned list_group_rights(const unsigned char *bytes, long length) {
    for (long at = 4; at + 8 <= length; at += 8) if (access_half(bytes + at) == 0x04) return entry_rights(bytes, length, at);
    return 0;
}

/* Whether the rights let an account other than the file's owner change it. */
static int rights_let_others_write(const beside_rights *rights) {
    if (rights->nfs4) return nfs4_changes_folder(rights->bytes, rights->length, rights->nfs4 == 2, NFS4_CHANGES_A_FILE) != 0;
    for (long at = 4; at + 8 <= rights->length; at += 8) {
        unsigned tag = access_half(rights->bytes + at);
        if (tag != 0x01 && tag != 0x10 && (entry_rights(rights->bytes, rights->length, at) & 2)) return 1;
    }
    return 0;
}

/* Whether every account in the group `gid` may change the database open at
 * dfd: only this account's own group, which no other account is in
 * (sqlite_explorer_own_group), where this account may. */
static int group_may_change(unsigned gid, int dfd, const opened_file_stat *base) {
    euid_call euid = (euid_call) base_call("geteuid");
    return own_group && euid && gid == euid() && account_may_change(euid(), dfd, base);
}

/* Whether the extension host found the id to be that of an account and of a
 * group no other account is in (sqlite_explorer_private_groups). Read under
 * folder_lock, as writers_beyond holds it. */
static int private_group(unsigned id) {
    for (int at = 0; at < private_group_count; at++) if (private_groups[at] == id) return 1;
    return 0;
}

/* Whether every account in the group of the file (`file` its state) may
 * change the database open at dfd, where that group is its owner's alone: the
 * group has its owner's id, which the extension host found to be a group no
 * other account is in, and its owner may change the database. */
static int owner_group_may_change(const opened_file_stat *file, int dfd, const opened_file_stat *base) {
    return file->st_gid == file->st_uid && private_group((unsigned) file->st_uid)
        && account_may_change((sqlite3_uint64) file->st_uid, dfd, base);
}

/* Whether every account may write the file whose rights these are: each
 * entry but its owner's lets write, within the mask. Not for an NFSv4 list. */
static int every_account_writes(const beside_rights *rights) {
    if (rights->nfs4) return 0;
    for (long at = 4; at + 8 <= rights->length; at += 8) {
        unsigned tag = access_half(rights->bytes + at);
        if (tag != 0x01 && tag != 0x10 && !(entry_rights(rights->bytes, rights->length, at) & 2)) return 0;
    }
    return 1;
}

/* Whether the database open at dfd (`base` its state) lets write it every
 * account the file (`rights`, `file` its state) lets write it. The group entry
 * of a file of another group than the database's lets write only this
 * account's own group (group_may_change) or its owner's (owner_group_may_change). */
static int admits_beside(const beside_rights *rights, const opened_file_stat *file, int dfd, const opened_file_stat *base) {
    beside_rights held = {0};
    int same_group = file->st_gid == base->st_gid, admits = 0;
    if (rights_of(dfd, base, &held) != 0) {
        sqlite3_free(held.bytes);
        return 0;
    }
    /* A database every account may write: no account the file lets in may not. */
    if (every_account_writes(&held)) {
        admits = 1;
    } else if (rights->nfs4) {
        admits = same_group && held.nfs4 == rights->nfs4 && held.length == rights->length;
        for (long at = 0; admits && at < held.length; at++) admits = held.bytes[at] == rights->bytes[at];
    } else if (!held.nfs4) {
        unsigned group = list_group_rights(held.bytes, held.length);
        long at = 4, base_at = 4;
        admits = 1;
        for (;;) {
            unsigned tag;
            while (at < rights->length && access_half(rights->bytes + at) == 0x10) at += 8;
            while (base_at < held.length && access_half(held.bytes + base_at) == 0x10) base_at += 8;
            if (at >= rights->length || base_at >= held.length) {
                admits = at >= rights->length && base_at >= held.length;
                break;
            }
            tag = access_half(rights->bytes + at);
            if (tag != access_half(held.bytes + base_at) || access_half(rights->bytes + at + 4) != access_half(held.bytes + base_at + 4)
                || access_half(rights->bytes + at + 6) != access_half(held.bytes + base_at + 6)) {
                admits = 0;
                break;
            }
            if (tag != 0x01 && (entry_rights(rights->bytes, rights->length, at) & 2)) {
                int writes = (entry_rights(held.bytes, held.length, base_at) & 2) != 0;
                /* The file's group class: a group that is one account's alone,
                 * this account's or the file owner's.
                 * Everyone else: an account in the database's group is one of them. */
                if (!same_group && tag == 0x04) {
                    writes = group_may_change((unsigned) file->st_gid, dfd, base) || owner_group_may_change(file, dfd, base);
                } else if (!same_group && tag == 0x20 && !(group & 2)) writes = 0;
                if (!writes) {
                    admits = 0;
                    break;
                }
            }
            at += 8;
            base_at += 8;
        }
    }
    sqlite3_free(held.bytes);
    return admits;
}
#endif

static int writers_beyond(int fd, const opened_file_stat *file, const char *database, int by_opened) {
    fd_stat_call fd_stat = (fd_stat_call) base_call("fstat");
    opened_file_stat own;
    int found = 0, beyond = 0;
#if defined(__APPLE__)
    unsigned *entries = 0;
    int listed;
#else
    beside_rights rights = {0};
#endif
    if (!database) return 0;
    if (!file) {
        if (!fd_stat || fd_stat(fd, &own) != 0) return 1;
        file = &own;
    }
    /* Without the calls that read lists, by its mode, which may let in fewer than a list. */
    if (!list_calls_found) return (file->st_mode & 022) != 0;
#if defined(__APPLE__)
    if ((listed = own_entries(fd, &entries)) < 0) return 1;
    if (!(file->st_mode & 022) && !entries_allow_change(entries)) {
        sqlite3_free(entries);
        return 0;
    }
#else
    if (rights_of(fd, file, &rights) != 0) {
        sqlite3_free(rights.bytes);
        return 1;
    }
    if (!rights_let_others_write(&rights)) {
        sqlite3_free(rights.bytes);
        return 0;
    }
#endif
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    for (int index = 0; index < folder_database_room; index++) {
        const struct folder_database *entry = &folder_databases[index];
        opened_file_stat stats, after;
        if (!still_open(entry, &stats) || !same_text(by_opened ? entry->opened : entry->name, database)) continue;
        /* A bare name is a file of the working folder, not one of the same name in another. */
        if (by_opened && bare_name(database) && (entry->folder_device != folder_device || entry->folder_inode != folder_inode)) continue;
        found = 1;
#if defined(__APPLE__)
        if (!admits_beside(file, listed ? entries : 0, entry->descriptor, &stats)) beyond = 1;
#else
        if (!admits_beside(&rights, file, entry->descriptor, &stats)) beyond = 1;
#endif
        if (!still_open(entry, &after)) beyond = 1;
    }
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
#if defined(__APPLE__)
    sqlite3_free(entries);
#else
    sqlite3_free(rights.bytes);
#endif
    return found && beyond;
}

/* Files beside a database that get less than the database's mode
 * (open_beside), by device and number, with the bits they keep, until
 * SQLite's own mode change right after the open (robust_open in sqlite3.c
 * gives an empty file the database's mode): the "fchmod" this VFS gives the
 * unix VFS then leaves the other bits out. */
#define GROUPLESS_ROOM 8
/* As keep: a file to be replaced, whose mode SQLite's change does not change. */
#define GROUPLESS_AS_IT_IS 0x10000u
static struct { sqlite3_uint64 device, inode; unsigned keep; } groupless[GROUPLESS_ROOM];
static int groupless_next;
static fd_mode_call real_fchmod;

static void note_groupless(int fd, unsigned keep) {
    fd_stat_call fd_stat = (fd_stat_call) base_call("fstat");
    opened_file_stat stats;
    if (!fd_stat || fd_stat(fd, &stats) != 0) return;
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    groupless[groupless_next].device = (sqlite3_uint64) stats.st_dev;
    groupless[groupless_next].inode = (sqlite3_uint64) stats.st_ino;
    groupless[groupless_next].keep = keep;
    groupless_next = (groupless_next + 1) % GROUPLESS_ROOM;
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
}

static int folder_fchmod_call(int fd, file_mode mode) {
    fd_stat_call fd_stat = (fd_stat_call) base_call("fstat");
    opened_file_stat stats;
    int as_it_is = 0;
    if (fd_stat && fd_stat(fd, &stats) == 0) {
        if (folder_lock) sqlite3_mutex_enter(folder_lock);
        for (int at = 0; at < GROUPLESS_ROOM; at++) {
            if ((groupless[at].device || groupless[at].inode) && groupless[at].device == (sqlite3_uint64) stats.st_dev
                && groupless[at].inode == (sqlite3_uint64) stats.st_ino) {
                as_it_is = groupless[at].keep == GROUPLESS_AS_IT_IS;
                mode = (file_mode) (mode & groupless[at].keep);
                groupless[at].device = groupless[at].inode = 0;
                break;
            }
        }
        if (folder_lock) sqlite3_mutex_leave(folder_lock);
    }
    return as_it_is ? 0 : real_fchmod(fd, mode);
}

/* Whether the file open at fd is an empty regular file of this account's
 * with one name, such as one a save holds (holdBesideNames), whose mode,
 * list or group is not what open_beside gives a file it makes. */
static int held_name(int fd, int mode, int has, const beside_database *about) {
    fd_stat_call fd_stat = (fd_stat_call) base_call("fstat");
    euid_call euid = (euid_call) base_call("geteuid");
    opened_file_stat stats;
    if (!fd_stat || !euid || fd_stat(fd, &stats) != 0 || (stats.st_mode & 0170000) != 0100000
        || OUTPUT_SIZE(stats) != 0 || (unsigned) stats.st_uid != euid() || stats.st_nlink != 1) {
        return 0;
    }
    return (stats.st_mode & 0777) != (unsigned) mode || has != 0 || read_database_list(fd, 0) != 0
        || ((mode & 070) && (!about->group_known || (unsigned) stats.st_gid != about->group));
}

/* Gives the file open at fd beside the database (open_beside) the database's
 * list where it has one, its group where the mode gives a group anything,
 * and its mode. One not `made` here with mode 0600 is made owner-only first,
 * so that no other account may open it while its rights change; what was
 * handed down to one not made `bare` (macOS: with nothing handed down) is
 * taken off where it gets no list. */
static void give_database_rights(int fd, int mode, int has, const database_list *held, const beside_database *about,
                                 int made, int bare, const char *whole, const char *suffix) {
    fd_mode_call change_mode = (fd_mode_call) base_call("fchmod");
    fd_stat_call fd_stat = (fd_stat_call) base_call("fstat");
    /* The unix VFS's "fchown": this VFS's (folder_fchown_call), which gives a file of this account's another owner or group. */
    fd_chown_call change_group = (fd_chown_call) base_call("fchown");
    opened_file_stat stats;
    file_mode given = (file_mode) mode;
    const char *missed = 0;
    int listed, as_listed = 0;
    if (!made) change_mode(fd, 0600);
    listed = has > 0 && give_database_list_to(fd, held);
    if (has != 0 && !listed) note_list_missed(whole, suffix);
    if (!listed && !bare && !take_list_off(fd)) {
#if defined(__APPLE__)
        missed = "has entries its folder hands down, which could not be taken off it";
#else
        /* The entries left are within a mask the group's bits give. */
        given = (file_mode) (given & ~070);
        missed = "gives its group nothing: what its folder hands down could not be taken off it";
#endif
    }
    if (has != 0 && !listed) {
        /* Its mode alone may let in accounts the database's list refuses: it gives only its owner write. */
        given = (file_mode) (given & ~022);
    }
    if (mode & 070) {
        if (!about->group_known) {
            given = (file_mode) (given & ~070);
            if (!missed) missed = "gives its group nothing: the database's group is not known";
        } else if (!fd_stat || !change_group || fd_stat(fd, &stats) != 0
                   || ((unsigned) stats.st_gid != about->group && change_group(fd, (unsigned) -1, about->group) != 0)) {
            given = (file_mode) (given & ~070);
            if (!missed) missed = "gives its group nothing: it could not be given the database's group";
        }
    }
    {
        /* An account in the database's group that is not in the file's has
         * the file's rights for everyone else: no more than the database
         * gives its group. */
        unsigned group_rights = ((unsigned) mode >> 3) & 7;
#if !defined(__APPLE__)
        if (listed) group_rights &= list_group_rights(held->bytes, held->length);
#endif
        if ((given & 07 & ~group_rights) && (!about->group_known || !fd_stat || fd_stat(fd, &stats) != 0
                                             || (unsigned) stats.st_gid != about->group)) {
            given = (file_mode) (given & (~07u | group_rights));
        }
    }
    change_mode(fd, given);
#if defined(__linux__)
    if (held->nfs4 || held->nfs4_unknown) {
        /* On a volume that keeps an NFSv4 list in place of an access ACL the
         * file gets the database's, where it has the database's group, read
         * back by its bytes. Where it cannot, it lets no account but its
         * owner change it, as where a list is missed. */
        if (held->nfs4 && about->group_known && fd_stat && fd_stat(fd, &stats) == 0
            && (unsigned) stats.st_gid == about->group && give_nfs4_list(fd, held)) {
            as_listed = 1;
            /* The server shows the mode the list stands for; SQLite's own mode
             * change right after the open would give the file another list. */
            if (fd_stat(fd, &stats) == 0 && ((unsigned) stats.st_mode & 0777) != ((unsigned) mode & 0777)) {
                note_groupless(fd, GROUPLESS_AS_IT_IS);
            }
        } else {
            note_list_missed(whole, suffix);
            given = (file_mode) (given & ~022);
            change_mode(fd, given);
        }
    }
#endif
    /* SQLite gives the file the database's mode next where it differs. */
    if (given != (file_mode) mode && !as_listed) note_groupless(fd, given);
    if (missed) note_rights_missed(whole, suffix, missed);
}

/* The unix VFS's open of a file beside the database whose opened name is the
 * first `database_length` bytes of path, with the database's list, group
 * and mode (above). */
static int open_beside(const char *path, int database_length, int flags, int mode) {
    database_list held = {0};
    beside_database about;
    char database[1024], whole[1024];
    int fd = -1, has, made = 0, bare = 0;
    if (database_length >= (int) sizeof database || !base_call("fchmod") || !real_fchmod) return real_open(path, flags, mode);
    for (int at = 0; at < database_length; at++) database[at] = path[at];
    database[database_length] = 0;
    has = list_of_database(database, mode, &held, whole, (int) sizeof whole, &about);
    if (!about.open) return real_open(path, flags, mode);
    if (flags & OUTPUT_CREATE) {
        fd = make_owner_only(path, flags);
        made = fd >= 0;
#if defined(__APPLE__)
        bare = made;
        /* Where it cannot be made so (a volume that keeps no lists), as SQLite makes it, then made owner-only. */
        if (fd < 0 && *errno_at() != 17 /* EEXIST */) {
            fd = real_open(path, flags | OUTPUT_EXCLUSIVE, mode);
            made = 0;
            if (fd >= 0) {
                give_database_rights(fd, mode, has, &held, &about, 0, 0, whole, path + database_length);
                release_database_list(&held);
                return fd;
            }
        }
#endif
    }
    /* Taken, or not to be made: as the unix VFS opens it. */
    if (fd < 0) fd = real_open(path, flags, mode);
    if (fd >= 0 && !made) {
        fd_stat_call fd_stat = (fd_stat_call) base_call("fstat");
        opened_file_stat stats;
        /* An empty file at the name, whoever's, that lets more accounts change
         * it than the database is left as it is, also by SQLite's own mode
         * change right after this open (robust_open, which changes another
         * account's file too where it runs as root), and replaced instead
         * (beside_refusal).
         * SQLite changes the mode only where it is
         * not the one asked for, and only then takes the note back. */
        if (fd_stat && fd_stat(fd, &stats) == 0 && (stats.st_mode & 0170000) == 0100000 && OUTPUT_SIZE(stats) == 0
            && writers_beyond(fd, &stats, database, 1)) {
            if (((unsigned) stats.st_mode & 0777) != ((unsigned) mode & 0777)) note_groupless(fd, GROUPLESS_AS_IT_IS);
        } else if (held_name(fd, mode, has, &about)) {
            give_database_rights(fd, mode, has, &held, &about, 0, bare, whole, path + database_length);
        }
    } else if (fd >= 0) {
        give_database_rights(fd, mode, has, &held, &about, made, bare, whole, path + database_length);
    }
    release_database_list(&held);
    return fd;
}

#if defined(__linux__)
/* How long a read-only open beside a database waits for a lease another
 * process holds on the file, in steps of BESIDE_LEASE_STEP_MS. */
#define BESIDE_LEASE_WAIT_MS 1000
#define BESIDE_LEASE_STEP_MS 20
#endif

/* Takes the flags `added` that folder_open_call gave the open of fd off again. */
static void waits_again(int fd, int added) {
    duplicate_call control = (duplicate_call) base_call("fcntl");
    int now = control ? control(fd, 3 /* F_GETFL */) : -1;
    if (now >= 0 && (now & added)) control(fd, 4 /* F_SETFL */, now & ~added);
}

/* The unix VFS's "open" while this VFS is registered: a journal, log or log
 * index beside a database this process opened through this VFS gets that
 * database's list (open_beside), and the log index ("<opened name>-shm") is
 * checked as xOpen checks the journal; one not used is closed, and the open
 * fails with EACCES, which the shared-memory code reports as SQLITE_CANTOPEN. */
static int folder_open_call(const char *path, int flags, int mode) {
    int fd, length = 0, reason, suffix, added = 0, index;
    char database[1024], whole[1024];
    /* A save's copy and the files beside it, through what output_make keeps. */
    if (folder_output_count && (fd = output_open(path, flags)) != -2) return fd;
    while (path && path[length]) length++;
    suffix = beside_name_suffix(path, length);
    whole[0] = 0;
    index = path && length >= 5 && length - 4 < (int) sizeof database && same_text(path + length - 4, "-shm");
    if (index) {
        for (int at = 0; at < length - 4; at++) database[at] = path[at];
        database[length - 4] = 0;
        /* Any owner: only to learn whether the database is one this VFS opened, and its whole name. */
        owner_may((sqlite3_uint64) -1, database, 1, whole, (int) sizeof whole, 0);
    }
    /* The log index of such a database whose name leads to a file this process
     * holds locks on is not opened, as folder_open does for a journal. */
    if (whole[0] && held_at_name(path)) {
        note_refusal(REFUSED_HELD_FILE, whole, "-shm");
        *errno_at() = 13 /* EACCES */;
        return -1;
    }
    /* An open made here does not wait. A read-only one, where a pipe has the
     * name: SQLite opens a journal so to learn whether it is hot, and the
     * checks below refuse what is not a regular file. On Linux also any open
     * of a file beside a database, where another process holds a lease on it,
     * which refuses such an open (EWOULDBLOCK) and starts the lease's break:
     * the same open is tried again for up to BESIDE_LEASE_WAIT_MS, so a holder
     * that lets go in that time is waited for. A file it opens then has the
     * flags its open asked for (waits_again). */
    if ((flags & 3) == 0 /* O_RDONLY */) added = OUTPUT_NONBLOCK;
#if defined(__linux__)
    if (suffix) added = OUTPUT_NONBLOCK;
#endif
    added &= ~flags;
    flags |= added;
    fd = suffix ? open_beside(path, length - suffix, flags, mode) : real_open(path, flags, mode);
#if defined(__linux__)
    for (int waited = 0; fd < 0 && (flags & OUTPUT_NONBLOCK) && errno_at && *errno_at() == 11 /* EWOULDBLOCK */
         && waited < BESIDE_LEASE_WAIT_MS; waited += BESIDE_LEASE_STEP_MS) {
        sqlite3_sleep(BESIDE_LEASE_STEP_MS);
        fd = suffix ? open_beside(path, length - suffix, flags, mode) : real_open(path, flags, mode);
    }
#endif
    if (fd >= 0 && added) waits_again(fd, added);
    if (!index) return fd;
    if (!whole[0]) {
        note_index_file(fd);
        return fd;
    }
    if (fd < 0) {
        note_link(path, whole, "-shm");
        return fd;
    }
    reason = beside_refusal(fd, path, database, 1);
    if (!reason) {
        note_index_file(fd);
        return fd;
    }
    note_refusal(reason, whole, "-shm");
    ((close_call) base_call("close"))(fd);
    *errno_at() = 13 /* EACCES */;
    return -1;
}

/* sqlite_explorer_own_group(1): this account's id is also that of a group
 * no other account is in, as the extension host read it from the account
 * files; 0 says it is not. */
static void set_own_group(sqlite3_context *context, int argc, sqlite3_value **argv) {
    (void) argc;
    own_group = sqlite3_value_int(argv[0]) == 1;
    sqlite3_result_int(context, own_group);
}

/* sqlite_explorer_private_groups(ids): the accounts whose id is also that of
 * a group no other account is in, as the extension host read them from the
 * account files: decimal ids separated by single commas, "" for none. They
 * replace those given before. Anything else (NULL or not text, another
 * character, an empty field, an id past 4294967295, more than
 * PRIVATE_GROUPS_MOST ids) leaves none, and the answer is -1; otherwise it is
 * how many. Linux reads them (owner_group_may_change). */
static void set_private_groups(sqlite3_context *context, int argc, sqlite3_value **argv) {
    const unsigned char *text = sqlite3_value_type(argv[0]) == SQLITE_TEXT ? sqlite3_value_text(argv[0]) : 0;
    int length = text ? sqlite3_value_bytes(argv[0]) : 0, count = 0, bad = !text, at = 0;
    (void) argc;
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    private_group_count = 0;
    while (!bad && at < length) {
        sqlite3_uint64 value = 0;
        int digits = 0;
        for (; at < length && text[at] >= '0' && text[at] <= '9' && value <= 0xffffffffu; at++, digits++) {
            value = value * 10 + (sqlite3_uint64) (text[at] - '0');
        }
        /* Digits within range, then the end, or a comma and another id. */
        if (!digits || value > 0xffffffffu || count == PRIVATE_GROUPS_MOST || (at < length && (text[at] != ',' || at + 1 == length))) {
            bad = 1;
        } else {
            private_groups[count++] = (unsigned) value;
            at++;
        }
    }
    private_group_count = bad ? 0 : count;
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
    sqlite3_result_int(context, bad ? -1 : count);
}

/* sqlite_explorer_beside_rules(name): what decides about the files beside the
 * database at `name`: 1 when other accounts can add names to its folder. The
 * database itself is not opened: closing a descriptor of its file would end
 * every lock this process holds on it (POSIX record locks). */
static void beside_rules(sqlite3_context *context, int argc, sqlite3_value **argv) {
    const char *name = (const char *) sqlite3_value_text(argv[0]);
    char folder[1024];
    (void) argc;
    if (!name || !folder_of(name, folder, (int) sizeof folder)) {
        sqlite3_result_error(context, "The rules for files beside a database could not be read.", -1);
        return;
    }
    sqlite3_result_int(context, others_add_names(folder) ? 1 : 0);
}

/* sqlite_explorer_owner_may(name, uid): 1 where the account uid owns the
 * database at `name` or may change it (lets_change), as the library judges the
 * owner of a file beside it; 0 where it may not. A database this process has
 * open through the VFS by that name is judged through its own descriptor, as
 * the VFS judges a file beside it: closing another descriptor of its file
 * would end every lock this process holds on it (POSIX record locks). Any
 * other is opened without waiting, so a name that is not a regular file is
 * answered at once, with an error, as one that cannot be opened is, and so is
 * a file this process holds locks on found under another name (let_go). */
static void owner_may_function(sqlite3_context *context, int argc, sqlite3_value **argv) {
    const char *name = (const char *) sqlite3_value_text(argv[0]);
    sqlite3_int64 account = sqlite3_value_int64(argv[1]);
    fd_stat_call fd_stat = (fd_stat_call) base_call("fstat");
    path_stat_call link_stat = (path_stat_call) base_call("lstat");
    opened_file_stat stats;
    int fd, may = -1;
    (void) argc;
    int found = 0;
    if (name && sqlite3_value_type(argv[1]) == SQLITE_INTEGER && account >= 0 && account <= 0xffffffffLL) {
        may = owner_may((sqlite3_uint64) account, name, 1, 0, 0, &found);
        if (!found) may = owner_may((sqlite3_uint64) account, name, 0, 0, 0, &found);
        if (!found) may = -1;
    }
    /* A file this process holds locks on under another name is not opened,
     * and one found through the descriptor is kept open (let_go): no answer. */
    if (name && !found && sqlite3_value_type(argv[1]) == SQLITE_INTEGER && account >= 0 && account <= 0xffffffffLL
        && real_open && fd_stat && link_stat
        && !(link_stat(name, &stats) == 0 && locked_here((sqlite3_uint64) stats.st_dev, (sqlite3_uint64) stats.st_ino, -1))
        && (fd = real_open(name, 0 /* O_RDONLY */ | OUTPUT_NONBLOCK | OUTPUT_CLOEXEC, 0)) >= 0) {
        if (fd_stat(fd, &stats) == 0 && (stats.st_mode & 0170000) == 0100000
            && !locked_here((sqlite3_uint64) stats.st_dev, (sqlite3_uint64) stats.st_ino, fd)) {
            may = (sqlite3_int64) stats.st_uid == account || lets_change((sqlite3_uint64) account, fd, &stats);
        }
        let_go(fd);
    }
    if (may < 0) sqlite3_result_error(context, "Whether the account may change the database could not be read.", -1);
    else sqlite3_result_int(context, may);
}

/* At most this many bytes in one look of sqlite_explorer_peek. */
#define PEEK_MOST 4096

/* sqlite_explorer_peek(name, offset, length): what is at `name` (a bare name
 * is looked up in the working folder), opened without following a link and
 * without waiting, so that a pipe there opens at once: "none" where nothing
 * has that name, "other" where it is a link or not a regular file, "unknown"
 * where it could not be looked at or the request is out of bounds, and
 * otherwise "file DEVICE:INODE SIZE HEX", HEX being the bytes from `offset`,
 * `length` of them (PEEK_MOST at most) or fewer where the file ends first,
 * as read through the descriptor the device and inode are read from. A file
 * this process holds locks on (locked_here: a database open here, or its log
 * index) under another name is "other" too: it is not opened where a look by
 * name finds it, and its descriptor is kept open where the open does
 * (let_go). natives/write-lock.js looks beside a database it holds with it. */
static void peek_file(sqlite3_context *context, int argc, sqlite3_value **argv) {
    static const char digits[] = "0123456789abcdef";
    const char *name = (const char *) sqlite3_value_text(argv[0]);
    sqlite3_int64 offset = sqlite3_value_int64(argv[1]);
    sqlite3_int64 wanted = sqlite3_value_int64(argv[2]);
    fd_stat_call fd_stat = (fd_stat_call) base_call("fstat");
    path_stat_call link_stat = (path_stat_call) base_call("lstat");
    opened_file_stat stats;
    unsigned char bytes[PEEK_MOST];
    char hex[2 * PEEK_MOST + 1];
    sqlite3_int64 got = 0;
    const char *answer = 0;
    char *text;
    int fd, code, i;
    (void) argc;
    if (!name || !real_open || !errno_at || !read_at || !fd_stat || !link_stat
        || offset < 0 || wanted < 0 || wanted > PEEK_MOST) {
        sqlite3_result_text(context, "unknown", -1, SQLITE_STATIC);
        return;
    }
    if (link_stat(name, &stats) == 0 && locked_here((sqlite3_uint64) stats.st_dev, (sqlite3_uint64) stats.st_ino, -1)) {
        sqlite3_result_text(context, "other", -1, SQLITE_STATIC);
        return;
    }
    fd = real_open(name, 0 /* O_RDONLY */ | OUTPUT_NOFOLLOW | OUTPUT_NONBLOCK | OUTPUT_CLOEXEC, 0);
    if (fd < 0) {
        code = *errno_at();
        sqlite3_result_text(context, code == 2 /* ENOENT */ ? "none" : code == OUTPUT_LOOP ? "other" : "unknown", -1, SQLITE_STATIC);
        return;
    }
    if (fd_stat(fd, &stats) != 0) answer = "unknown";
    else if ((stats.st_mode & 0170000) != 0100000) answer = "other";
    else if (locked_here((sqlite3_uint64) stats.st_dev, (sqlite3_uint64) stats.st_ino, fd)) answer = "other";
    while (!answer && got < wanted) {
        long read = read_at(fd, bytes + got, (unsigned long) (wanted - got), (long long) (offset + got));
        if (read < 0 && *errno_at() == 4 /* EINTR */) continue;
        if (read < 0) answer = "unknown";
        else if (read == 0) break;
        else got += read;
    }
    let_go(fd);
    if (answer) {
        sqlite3_result_text(context, answer, -1, SQLITE_STATIC);
        return;
    }
    for (i = 0; i < (int) got; i++) {
        hex[2 * i] = digits[bytes[i] >> 4];
        hex[2 * i + 1] = digits[bytes[i] & 15];
    }
    hex[2 * got] = 0;
    text = sqlite3_mprintf("file %llu:%llu %lld %s", (sqlite3_uint64) stats.st_dev, (sqlite3_uint64) stats.st_ino,
        OUTPUT_SIZE(stats), hex);
    if (text) sqlite3_result_text(context, text, -1, sqlite3_free);
    else sqlite3_result_error_nomem(context);
}

static int folder_delete(sqlite3_vfs *vfs, const char *name, int sync) {
    int rc = folder_output_count ? output_delete(name, sync) : -1;
    return rc != -1 ? rc : folder_base->xDelete(vfs, in_folder(name), sync);
}

static int folder_access(sqlite3_vfs *vfs, const char *name, int flags, int *out) {
    int answer = folder_output_count ? output_access(name, flags) : -1;
    if (answer >= 0) {
        *out = answer;
        return SQLITE_OK;
    }
    /* A link at a journal's name is no journal SQLite would recover (see open_log). */
    if (flags == SQLITE_ACCESS_EXISTS && name) {
        path_stat_call link_stat = (path_stat_call) base_call("lstat");
        opened_file_stat stats;
        int length = 0;
        while (name[length]) length++;
        /* Nor is there a super-journal that was missing when the journal naming it was judged. */
        if (judged_missing(name, length)) {
            *out = 0;
            return SQLITE_OK;
        }
        if (super_journal_not_judged(name, length)) {
            note_refusal(REFUSED_NOT_RECOVERED, name, 0);
            return SQLITE_CANTOPEN;
        }
        if (length > 8 && same_text(name + length - 8, "-journal") && link_stat
            && link_stat(in_folder(name), &stats) == 0 && (stats.st_mode & 0170000) == 0120000) {
            *out = 0;
            return SQLITE_OK;
        }
    }
    return folder_base->xAccess(vfs, in_folder(name), flags, out);
}

/*
 * sqlite_explorer_beside_judges(): which files beside a database this VFS
 * judges on each open SQLite makes, and replaces where it refuses one that
 * holds nothing SQLite would recover: "journal,wal" while it is the default
 * VFS, and "journal,wal,shm" where the log index's open goes through it too
 * (folder_open_call); NULL where it is not the default, and where the process
 * runs as root and the "fchown" SQLite calls is not this VFS's
 * (folder_fchown_call). The scripts check by name the kinds it does not name.
 */
static void beside_judges(sqlite3_context *context, int argc, sqlite3_value **argv) {
    (void) argc;
    (void) argv;
    euid_call euid = folder_base ? (euid_call) base_call("geteuid") : 0;
    /* Running as root, a file judged after SQLite gave it the database's owner is not judged. */
    if (!folder_base || sqlite3_vfs_find(0) != &folder_vfs
        || ((!euid || euid() == 0) && base_call("fchown") != (sqlite3_syscall_ptr) folder_fchown_call)) {
        sqlite3_result_null(context);
        return;
    }
    sqlite3_result_text(context, base_call("open") == (sqlite3_syscall_ptr) folder_open_call
        ? "journal,wal,shm" : "journal,wal", -1, SQLITE_STATIC);
}

static int register_beside_functions(sqlite3 *db) {
    int rc = sqlite3_create_function_v2(db, "sqlite_explorer_refused_file", 0,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, refused_file, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_beside_rules", 1,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, beside_rules, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_owner_may", 2,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, owner_may_function, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_own_group", 1,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, set_own_group, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_private_groups", 1,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, set_private_groups, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_output_make", 6,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, output_make, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_output_make", 7,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, output_make, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_output_done", 1,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, output_done, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_peek", 3,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, peek_file, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_journal_judged", 5,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, journal_judged, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_beside_list_missed", 0,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, beside_list_missed, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_beside_rights_missed", 0,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, beside_rights_missed, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_beside_replaced", 0,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, beside_replaced, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_beside_judges", 0,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, beside_judges, 0, 0, 0);
    return rc;
}

static void register_folder_vfs(void) {
    sqlite3_vfs *base = sqlite3_vfs_find(0);
    void *program;
    if (folder_base || !base || base == &folder_vfs || !base->zName || !starts_with(base->zName, "unix")
        || base->iVersion < 3 || !base->xGetSystemCall || !base->xFullPathname) return;
    /* A build without mutexes hands an extension none, and runs one thread.
     * Recursive: a descriptor this library closes while it holds it goes
     * through SQLite's "close" (folder_close_call), which takes it too. */
    folder_lock = sqlite3_api->mutex_alloc ? sqlite3_mutex_alloc(SQLITE_MUTEX_RECURSIVE) : 0;
    if (!folder_lock && sqlite3_api->xthreadsafe && sqlite3_threadsafe()) return;
    /* Field by field: this build has no memcpy for a structure copy. */
    folder_vfs.iVersion = base->iVersion;
    folder_vfs.szOsFile = base->szOsFile;
    folder_vfs.mxPathname = base->mxPathname;
    folder_vfs.zName = "unix-sqlite-explorer";
    folder_vfs.pAppData = base->pAppData;
    folder_vfs.xOpen = folder_open;
    folder_vfs.xDelete = folder_delete;
    folder_vfs.xAccess = folder_access;
    folder_vfs.xFullPathname = folder_full_pathname;
    folder_vfs.xDlOpen = base->xDlOpen;
    folder_vfs.xDlError = base->xDlError;
    folder_vfs.xDlSym = base->xDlSym;
    folder_vfs.xDlClose = base->xDlClose;
    folder_vfs.xRandomness = base->xRandomness;
    folder_vfs.xSleep = base->xSleep;
    folder_vfs.xCurrentTime = base->xCurrentTime;
    folder_vfs.xGetLastError = base->xGetLastError;
    folder_vfs.xCurrentTimeInt64 = base->xCurrentTimeInt64;
    folder_vfs.xSetSystemCall = base->xSetSystemCall;
    folder_vfs.xGetSystemCall = base->xGetSystemCall;
    folder_vfs.xNextSystemCall = base->xNextSystemCall;
    real_open = (open_call) base->xGetSystemCall(base, "open");
    program = base->xDlOpen && base->xDlSym ? base->xDlOpen(base, 0) : 0;
#if defined(__APPLE__)
    errno_at = program ? (errno_call) base->xDlSym(base, program, "__error") : 0;
#else
    errno_at = program ? (errno_call) base->xDlSym(base, program, "__errno_location") : 0;
#endif
    open_at = program ? (open_at_call) base->xDlSym(base, program, "openat") : 0;
    unlink_at = program ? (unlink_at_call) base->xDlSym(base, program, "unlinkat") : 0;
    sync_file = program ? (sync_call) base->xDlSym(base, program, "fsync") : 0;
    read_at = program ? (read_at_call) base->xDlSym(base, program, "pread") : 0;
    link_at = program ? (link_at_call) base->xDlSym(base, program, "linkat") : 0;
#if defined(__APPLE__)
    rename_flags = program ? (rename_flags_call) base->xDlSym(base, program, "renameatx_np") : 0;
#else
    rename_flags = program ? (rename_flags_call) base->xDlSym(base, program, "renameat2") : 0;
    system_call = program ? (system_call_call) base->xDlSym(base, program, "syscall") : 0;
#endif
#if defined(__APPLE__)
    if (program) {
        list_calls.get_fd = (void *(*)(int, int)) base->xDlSym(base, program, "acl_get_fd_np");
        list_calls.set_fd = (int (*)(int, void *, int)) base->xDlSym(base, program, "acl_set_fd_np");
        list_calls.size = (long (*)(void *)) base->xDlSym(base, program, "acl_size");
        list_calls.from_external = (void *(*)(const void *)) base->xDlSym(base, program, "acl_copy_int_native");
        list_calls.release = (int (*)(void *)) base->xDlSym(base, program, "acl_free");
        list_calls.open_with = (int (*)(const char *, int, void *)) base->xDlSym(base, program, "openx_np");
        list_calls.security_new = (void *(*)(void)) base->xDlSym(base, program, "filesec_init");
        list_calls.security_set = (int (*)(void *, int, const void *)) base->xDlSym(base, program, "filesec_set_property");
        list_calls.security_free = (void (*)(void *)) base->xDlSym(base, program, "filesec_free");
        list_calls.to_external = (long (*)(void *, void *, long)) base->xDlSym(base, program, "acl_copy_ext_native");
    }
    list_calls_found = list_calls.get_fd && list_calls.set_fd && list_calls.size && list_calls.from_external
        && list_calls.release && list_calls.open_with && list_calls.security_new && list_calls.security_set
        && list_calls.security_free && list_calls.to_external && errno_at;
#else
    if (program) {
        list_calls.get = (long (*)(int, const char *, void *, unsigned long)) base->xDlSym(base, program, "fgetxattr");
        list_calls.set = (int (*)(int, const char *, const void *, unsigned long, int)) base->xDlSym(base, program, "fsetxattr");
        list_calls.remove = (int (*)(int, const char *)) base->xDlSym(base, program, "fremovexattr");
    }
    list_calls_found = list_calls.get && list_calls.set && errno_at;
#endif
    folder_base = base;
    if (sqlite3_vfs_register(&folder_vfs, 1) != SQLITE_OK) {
        folder_base = 0;
        return;
    }
    /* Where it cannot be replaced, or a refusal could not set errno, the log
     * index is left to the scripts' check by name. */
    if (real_open && errno_at && base->xSetSystemCall) {
        base->xSetSystemCall(base, "open", (sqlite3_syscall_ptr) folder_open_call);
    }
    real_stat = (path_stat_call) base->xGetSystemCall(base, "stat");
    if (real_stat && base->xSetSystemCall) base->xSetSystemCall(base, "stat", (sqlite3_syscall_ptr) folder_stat_call);
    /* Where it cannot be replaced, a process running as root says it judges no file beside a database (beside_judges). */
    real_fchown = (fd_chown_call) base->xGetSystemCall(base, "fchown");
    if (real_fchown && base->xSetSystemCall) base->xSetSystemCall(base, "fchown", (sqlite3_syscall_ptr) folder_fchown_call);
    /* Where it cannot be replaced, the files beside a database are opened as the unix VFS opens them (open_beside). */
    real_fchmod = (fd_mode_call) base->xGetSystemCall(base, "fchmod");
    if (real_fchmod && base->xSetSystemCall
        && base->xSetSystemCall(base, "fchmod", (sqlite3_syscall_ptr) folder_fchmod_call) != SQLITE_OK) {
        real_fchmod = 0;
    }
    /* Where it cannot be replaced, an entry stays until its descriptor is on another file. */
    real_close = (close_call) base->xGetSystemCall(base, "close");
    if (real_close && base->xSetSystemCall) base->xSetSystemCall(base, "close", (sqlite3_syscall_ptr) folder_close_call);
}
#endif

#if defined(_WIN32)
/*
 * Windows. The runtime opens a database by its whole path, and Windows does
 * not rename a folder while a file in it is open (measured on NTFS and
 * through an SMB share of it), so SQLite finds the files it keeps beside a
 * database in the folder it was opened in for as long as it is open. This
 * VFS is the win32 VFS with the check the unix one makes on those files
 * (folder_open above): once the win32 VFS has opened a journal, a log or a
 * super-journal, the file its handle is on must be a file on disk whose
 * owner may change the database, its name must not be a link, and where
 * accounts other than this one can add files to its folder it must have no
 * other name. An owner may change the database where it is this account,
 * the owner this account gives what it makes, SYSTEM, the Administrators
 * group or TrustedInstaller, owns the database, or the database's list lets
 * an account other than its owner and those write it and does not refuse
 * that owner. A volume that keeps no access lists (FAT, exFAT) lets every
 * account write every file, so there owners are not compared. Otherwise, or
 * when it cannot be checked, the file is closed and the open fails before
 * SQLite reads a byte of it. The log index is opened by the shared-memory
 * code through the "CreateFileW" system call, which this VFS replaces with
 * one that checks a name ending in "-shm" beside a database this process
 * opened. Every journal, log and log index SQLite makes beside such a
 * database goes through that call too, which makes it first with the
 * database's own list. Every other method, and the file objects, stay the
 * win32 VFS's own; the default VFS from the first load on.
 */
typedef HANDLE (WINAPI *create_file_call)(LPCWSTR, DWORD, DWORD, LPSECURITY_ATTRIBUTES, DWORD, DWORD, HANDLE);
typedef LONG (WINAPI *nt_security_call)(HANDLE, ULONG, void *, ULONG, ULONG *);
typedef LONG (WINAPI *nt_open_token_call)(HANDLE, ACCESS_MASK, HANDLE *);
typedef LONG (WINAPI *nt_token_call)(HANDLE, int, void *, ULONG, ULONG *);
typedef LONG (WINAPI *nt_close_call)(HANDLE);

static sqlite3_vfs beside_vfs;
static sqlite3_vfs *beside_base;
/* The win32 VFS's "CreateFileW" before this VFS replaced it. */
static create_file_call real_create_file;
static nt_security_call security_of;

/* A SID as Windows lays it out: revision 1, the count of its sub-authorities,
 * a six-byte authority, then each sub-authority as a little-endian word. */
#define SID_MOST 68
static unsigned char own_account[SID_MOST], own_default_owner[SID_MOST];
static const unsigned char sid_system[] = { 1, 1, 0, 0, 0, 0, 0, 5, 18, 0, 0, 0 };
static const unsigned char sid_administrators[] = { 1, 2, 0, 0, 0, 0, 0, 5, 32, 0, 0, 0, 0x20, 0x02, 0, 0 };
/* S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464 */
static const unsigned char sid_trusted_installer[] = { 1, 6, 0, 0, 0, 0, 0, 5, 80, 0, 0, 0,
    0xb5, 0x89, 0xfb, 0x38, 0x19, 0x84, 0xc2, 0xcb, 0x5c, 0x6c, 0x23, 0x6d, 0x57, 0x00, 0x77, 0x6e, 0xc0, 0x02, 0x64, 0x87 };
static const unsigned char sid_owner_rights[] = { 1, 1, 0, 0, 0, 0, 0, 3, 4, 0, 0, 0 };
static const unsigned char sid_everyone[] = { 1, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0 };

/* Write the data, append to it, change the list or the owner; generic all and write. */
#define CHANGES_THE_FILE (0x2ul | 0x4ul | 0x40000ul | 0x80000ul | 0x10000000ul | 0x40000000ul)
/* Add a file, change the list or the owner; generic all and write. */
#define ADDS_A_FILE (0x2ul | 0x40000ul | 0x80000ul | 0x10000000ul | 0x40000000ul)

static unsigned little16(const unsigned char *at) {
    return at[0] | (unsigned) at[1] << 8;
}

/* The length of the SID at sid, where it fits in room bytes; else 0. */
static unsigned long sid_length(const unsigned char *sid, unsigned long room) {
    unsigned long length;
    if (!sid || room < 8 || sid[0] != 1 || sid[1] > 15) return 0;
    length = 8ul + 4ul * sid[1];
    return length <= room ? length : 0;
}

/* Both SIDs must have been measured within their room already. */
static int same_sid(const unsigned char *one, const unsigned char *other) {
    unsigned long length = sid_length(one, SID_MOST);
    if (!length || length != sid_length(other, SID_MOST)) return 0;
    for (unsigned long at = 0; at < length; at++) if (one[at] != other[at]) return 0;
    return 1;
}

/* An account whose files beside a database count as this account's own. */
static int trusted_account(const unsigned char *sid) {
    return same_sid(sid, own_account) || same_sid(sid, own_default_owner) || same_sid(sid, sid_system)
        || same_sid(sid, sid_administrators) || same_sid(sid, sid_trusted_installer);
}

static void keep_sid(unsigned char *kept, const unsigned char *sid) {
    unsigned long length = sid_length(sid, SID_MOST);
    for (unsigned long at = 0; at < length; at++) kept[at] = sid[at];
}

/* This process's account and the owner it gives what it makes (TokenUser,
 * TokenOwner); each stays empty where it cannot be read. */
static void read_own_accounts(HMODULE ntdll) {
    nt_open_token_call open_token = (nt_open_token_call) (sqlite3_syscall_ptr) GetProcAddress(ntdll, "NtOpenProcessToken");
    nt_token_call query = (nt_token_call) (sqlite3_syscall_ptr) GetProcAddress(ntdll, "NtQueryInformationToken");
    nt_close_call close_handle = (nt_close_call) (sqlite3_syscall_ptr) GetProcAddress(ntdll, "NtClose");
    union { unsigned char bytes[256]; const unsigned char *sid; } answer;
    HANDLE token = 0;
    ULONG length = 0;
    if (!open_token || !query || !close_handle || open_token(GetCurrentProcess(), 0x0008 /* TOKEN_QUERY */, &token) < 0) return;
    /* TOKEN_USER and TOKEN_OWNER begin with a pointer to the SID, which the answer holds. */
    if (query(token, 1 /* TokenUser */, answer.bytes, sizeof answer.bytes, &length) >= 0) {
        keep_sid(own_account, answer.sid);
    }
    if (query(token, 4 /* TokenOwner */, answer.bytes, sizeof answer.bytes, &length) >= 0) {
        keep_sid(own_default_owner, answer.sid);
    }
    close_handle(token);
}

/* The owner and list of what a handle is open on, self-relative. */
typedef struct { unsigned char *bytes; unsigned long length; } beside_security;

static int read_security(HANDLE handle, beside_security *security) {
    ULONG needed = 0, size;
    security->bytes = 0;
    /* OWNER, GROUP and DACL_SECURITY_INFORMATION, as an access check reads them;
     * the first call says how long they are. */
    if (security_of(handle, 1 | 2 | 4, 0, 0, &needed) >= 0 || needed < 20
        || !(security->bytes = sqlite3_malloc64(size = needed))
        || security_of(handle, 1 | 2 | 4, security->bytes, size, &needed) < 0
        || !(security->bytes[3] & 0x80 /* SE_SELF_RELATIVE */)) {
        sqlite3_free(security->bytes);
        security->bytes = 0;
        return 0;
    }
    security->length = size;
    return 1;
}

static const unsigned char *security_owner(const beside_security *security) {
    unsigned long offset = little32(security->bytes + 4);
    return offset && offset < security->length && sid_length(security->bytes + offset, security->length - offset)
        ? security->bytes + offset : 0;
}

#define LIST_LETS 0
#define LIST_REFUSES 1
/*
 * Whether an entry of the list lets (LIST_LETS) an account other than
 * account, the trusted ones and OWNER RIGHTS have any of rights, or refuses
 * (LIST_REFUSES) account any of them. An entry that only passes on to what
 * is made inside does not count. A descriptor without a list lets every
 * account in; a list that cannot be read lets nobody and refuses nobody.
 */
static int list_has(const beside_security *security, int kind, unsigned long rights, const unsigned char *account) {
    const unsigned char *bytes = security->bytes;
    unsigned long offset = little32(bytes + 16), end, at;
    unsigned count;
    if (!(bytes[2] & 0x04 /* SE_DACL_PRESENT */) || offset == 0) return kind == LIST_LETS;
    if (offset > security->length || security->length - offset < 8) return 0;
    end = offset + little16(bytes + offset + 2);
    if (end > security->length) return 0;
    count = little16(bytes + offset + 4);
    at = offset + 8;
    for (unsigned entry = 0; entry < count; entry++) {
        unsigned type, flags;
        unsigned long size;
        const unsigned char *sid;
        if (at > end || end - at < 8) return 0;
        type = bytes[at];
        flags = bytes[at + 1];
        size = little16(bytes + at + 2);
        if (size < 8 || size > end - at) return 0;
        sid = bytes + at + 8;
        /* 0 and 9: allowed (plain, callback); 1 and 10: denied; 0x08: INHERIT_ONLY_ACE. */
        if (!(flags & 0x08) && (little32(bytes + at + 4) & rights) && sid_length(sid, size - 8)) {
            if (kind == LIST_LETS && (type == 0 || type == 9)
                && !same_sid(sid, account) && !trusted_account(sid) && !same_sid(sid, sid_owner_rights)) return 1;
            if (kind == LIST_REFUSES && (type == 1 || type == 10) && same_sid(sid, account)) return 1;
        }
        at += size;
    }
    return 0;
}

static WCHAR *wide_name(const char *name) {
    int length = name ? MultiByteToWideChar(CP_UTF8, 0, name, -1, 0, 0) : 0;
    WCHAR *wide = length > 0 ? sqlite3_malloc64((sqlite3_uint64) length * sizeof(WCHAR)) : 0;
    if (wide && MultiByteToWideChar(CP_UTF8, 0, name, -1, wide, length) != length) {
        sqlite3_free(wide);
        wide = 0;
    }
    return wide;
}

/* Opens what is at name, without following a link there, to look at it; or
 * the folder at name. INVALID_HANDLE_VALUE where it cannot be. */
static HANDLE open_to_look(const char *name, DWORD rights, DWORD how) {
    WCHAR *wide = wide_name(name);
    HANDLE handle = wide ? real_create_file(wide, rights, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, 0,
        OPEN_EXISTING, how | FILE_FLAG_BACKUP_SEMANTICS, 0) : INVALID_HANDLE_VALUE;
    sqlite3_free(wide);
    return handle;
}

/* Whether the handle is on a link: a reparse point that names another file
 * (a symbolic link or a junction), not one that keeps the file elsewhere. */
static int on_a_link(HANDLE handle) {
    FILE_ATTRIBUTE_TAG_INFO tag;
    return GetFileInformationByHandleEx(handle, FileAttributeTagInfo, &tag, sizeof tag)
        && (tag.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) && (tag.ReparseTag & 0x20000000 /* name surrogate */);
}

static int name_is_link(const char *name) {
    HANDLE at = open_to_look(name, FILE_READ_ATTRIBUTES, FILE_FLAG_OPEN_REPARSE_POINT);
    int link = at != INVALID_HANDLE_VALUE && on_a_link(at);
    if (at != INVALID_HANDLE_VALUE) CloseHandle(at);
    return link;
}

/* REFUSED_LINK where name is a link, REFUSED_UNCHECKED where the file under
 * name is not the one open at handle; 0 where it is, or where neither has a
 * number the volume gives. */
static int name_refusal(HANDLE handle, const char *name) {
    HANDLE at = open_to_look(name, FILE_READ_ATTRIBUTES, FILE_FLAG_OPEN_REPARSE_POINT);
    unsigned serial = 0, its_serial = 0;
    sqlite3_uint64 index = 0, its_index = 0;
    int refusal, numbered;
    if (at == INVALID_HANDLE_VALUE) return REFUSED_UNCHECKED;
    numbered = read_file_index(at, &serial, &index);
    if (on_a_link(at)) refusal = REFUSED_LINK;
    else if (numbered != read_file_index(handle, &its_serial, &its_index)) refusal = REFUSED_UNCHECKED;
    else refusal = index == its_index && serial == its_serial ? 0 : REFUSED_UNCHECKED;
    CloseHandle(at);
    return refusal;
}

/* Whether the two handles are on one file: the same volume and file number. */
static int same_open_file(HANDLE one, HANDLE other) {
    unsigned serial = 0, its_serial = 0;
    sqlite3_uint64 index = 0, its_index = 0;
    return read_file_index(one, &serial, &index) && read_file_index(other, &its_serial, &its_index)
        && serial == its_serial && index == its_index;
}

/* The path of the file open at handle, as GetFinalPathNameByHandleW gives
 * it and spelled as Node's fs.realpath.native spells it (libuv leaves off
 * "\\?\" and writes "\\?\UNC\" as "\\"), in UTF-8; 0 where the volume
 * gives none. */
static char *final_path_of(HANDLE handle) {
    DWORD length = GetFinalPathNameByHandleW(handle, 0, 0, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS), written;
    WCHAR *wide = length ? sqlite3_malloc64(((sqlite3_uint64) length + 1) * sizeof(WCHAR)) : 0;
    WCHAR *from;
    char *text = 0;
    int bytes;
    if (!wide) return 0;
    written = GetFinalPathNameByHandleW(handle, wide, length + 1, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
    if (written && written <= length) {
        from = wide;
        if (written > 8 && wide[0] == L'\\' && wide[1] == L'\\' && wide[2] == L'?' && wide[3] == L'\\'
            && wide[4] == L'U' && wide[5] == L'N' && wide[6] == L'C' && wide[7] == L'\\') {
            from = wide + 6;
            from[0] = L'\\';
        } else if (written > 4 && wide[0] == L'\\' && wide[1] == L'\\' && wide[2] == L'?' && wide[3] == L'\\') {
            from = wide + 4;
        }
        bytes = WideCharToMultiByte(CP_UTF8, 0, from, -1, 0, 0, 0, 0);
        if (bytes > 0 && (text = sqlite3_malloc(bytes)) && WideCharToMultiByte(CP_UTF8, 0, from, -1, text, bytes, 0, 0) != bytes) {
            sqlite3_free(text);
            text = 0;
        }
    }
    sqlite3_free(wide);
    return text;
}

/*
 * Whether name is not the path of the database open at handle, spelled as
 * the extension host spells the paths it opens (fs.realpath.native). SQLite
 * finds the database's journal, log and log index by that name for as long
 * as the database is open. A path that is the file's own passes through no
 * symbolic link or junction, and
 * no folder on it can be renamed or made a link while a file in it is open.
 * A path that is not the file's own
 * is not used.
 */
static int path_refusal(HANDLE handle, const char *name) {
    char *final = handle == INVALID_HANDLE_VALUE ? 0 : final_path_of(handle);
    int refused = 1;
    if (final && name) {
        if (starts_with(name, "\\\\?\\UNC\\")) refused = !starts_with(final, "\\\\") || !same_text(final + 2, name + 8);
        else if (starts_with(name, "\\\\?\\")) refused = !same_text(final, name + 4);
        else refused = !same_text(final, name);
    }
    sqlite3_free(final);
    return refused;
}

/* The databases this process has open through this VFS: their whole names,
 * their handles and the files those are on. An entry whose handle is no
 * longer on its file is of a database closed since. */
struct beside_database {
    char *name;
    HANDLE handle;
    unsigned serial;
    sqlite3_uint64 index;
    int numbered;
    /* On a remote volume, the folders on its way, held while it is open (hold_folders). */
    HANDLE *holds;
    int held;
    /* Open to write: who may write a file beside it is judged too (writers_refused). */
    int writable;
};
static struct beside_database *beside_databases;
static int beside_database_room;

static HANDLE handle_of(sqlite3_file *file) {
    HANDLE handle = INVALID_HANDLE_VALUE;
    if (!file || !file->pMethods || !file->pMethods->xFileControl
        || file->pMethods->xFileControl(file, SQLITE_FCNTL_WIN32_GET_HANDLE, &handle) != SQLITE_OK || !handle) {
        return INVALID_HANDLE_VALUE;
    }
    return handle;
}

static int database_still_open(const struct beside_database *entry) {
    unsigned serial;
    sqlite3_uint64 index;
    if (!entry->name) return 0;
    /* A volume that gives no file numbers gives none for its handles. */
    if (!read_file_index(entry->handle, &serial, &index)) return !entry->numbered && GetFileType(entry->handle) == FILE_TYPE_DISK;
    return entry->numbered && index == entry->index && serial == entry->serial;
}

/* Closes the handles hold_folders gave and frees their array. */
static void let_holds_go(HANDLE *holds, int held) {
    for (int at = 0; at < held; at++) CloseHandle(holds[at]);
    sqlite3_free(holds);
}

/* SQLITE_OK once the database open in file has its entry, which then keeps
 * the folders held for it (holds); else the open fails and the caller lets
 * them go. */
static int note_database(const char *name, sqlite3_file *file, HANDLE *holds, int held, int writable) {
    HANDLE handle = handle_of(file);
    struct beside_database *entry = 0;
    char *whole;
    if (handle == INVALID_HANDLE_VALUE) return SQLITE_CANTOPEN;
    if (!(whole = copy_text(name))) return SQLITE_NOMEM;
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    /* The entry of this handle, whose database was closed since; else one of
     * another database closed since; else a new one. */
    for (int slot = 0; slot < beside_database_room && !entry; slot++) {
        if (beside_databases[slot].name && !beside_databases[slot].held && beside_databases[slot].handle == handle) entry = &beside_databases[slot];
    }
    /* An entry that holds folders is its database's until that database is
     * closed (held_close), whatever its handle shows meanwhile: a read of
     * the handle that fails, or a handle value taken by another file, must
     * not let go of the folders of a database still open. */
    for (int slot = 0; slot < beside_database_room && !entry; slot++) {
        if (!beside_databases[slot].held && !database_still_open(&beside_databases[slot])) entry = &beside_databases[slot];
    }
    if (!entry) {
        int room = beside_database_room ? beside_database_room * 2 : 8;
        struct beside_database *grown = sqlite3_realloc64(beside_databases, (sqlite3_uint64) room * sizeof *grown);
        if (grown) {
            for (int slot = beside_database_room; slot < room; slot++) {
                grown[slot].name = 0;
                grown[slot].holds = 0;
                grown[slot].held = 0;
            }
            entry = &grown[beside_database_room];
            beside_databases = grown;
            beside_database_room = room;
        }
    }
    if (entry) {
        sqlite3_free(entry->name);
        entry->name = whole;
        whole = 0;
        entry->handle = handle;
        entry->writable = writable;
        entry->numbered = read_file_index(handle, &entry->serial, &entry->index);
        /* An entry taken here holds nothing: only held_close lets holds go. */
        entry->holds = holds;
        entry->held = held;
    }
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
    sqlite3_free(whole);
    return entry ? SQLITE_OK : SQLITE_NOMEM;
}

/* The rights by which an account changes a file: write or append to it,
 * change its list or its owner. */
#define MAY_CHANGE (0x2ul | 0x4ul | 0x40000ul | 0x80000ul)

/* The rights of MAY_CHANGE an entry's mask gives, generic ones mapped as for a file. */
static unsigned long changes_in(unsigned long mask) {
    unsigned long rights = mask & MAY_CHANGE;
    if (mask & 0x10000000ul /* GENERIC_ALL */) rights |= MAY_CHANGE;
    if (mask & 0x40000000ul /* GENERIC_WRITE */) rights |= 0x2ul | 0x4ul;
    return rights;
}

/* Groups any account can be in by the way it logs on, and the two every
 * signed-in account is in: Authenticated Users, NETWORK, INTERACTIVE, BATCH,
 * SERVICE, REMOTE INTERACTIVE, LOCAL and CONSOLE LOGON. On a remote volume
 * only the first two: the server sees every account through a network logon. */
static const unsigned char sid_authenticated[] = { 1, 1, 0, 0, 0, 0, 0, 5, 11, 0, 0, 0 };
static const unsigned char sid_network[] = { 1, 1, 0, 0, 0, 0, 0, 5, 2, 0, 0, 0 };
static const unsigned char sid_interactive[] = { 1, 1, 0, 0, 0, 0, 0, 5, 4, 0, 0, 0 };
static const unsigned char sid_batch[] = { 1, 1, 0, 0, 0, 0, 0, 5, 3, 0, 0, 0 };
static const unsigned char sid_service[] = { 1, 1, 0, 0, 0, 0, 0, 5, 6, 0, 0, 0 };
static const unsigned char sid_remote_interactive[] = { 1, 1, 0, 0, 0, 0, 0, 5, 14, 0, 0, 0 };
static const unsigned char sid_local[] = { 1, 1, 0, 0, 0, 0, 0, 2, 0, 0, 0, 0 };
static const unsigned char sid_console_logon[] = { 1, 1, 0, 0, 0, 0, 0, 2, 1, 0, 0, 0 };
static const unsigned char sid_anonymous[] = { 1, 1, 0, 0, 0, 0, 0, 5, 7, 0, 0, 0 };
static const unsigned char sid_null[] = { 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0 };
static const unsigned char *const logon_kinds[] = {
    sid_authenticated, sid_network, sid_interactive, sid_batch, sid_service, sid_remote_interactive, sid_local, sid_console_logon
};
#define REMOTE_LOGON_KINDS 2
#define LOGON_KINDS ((int) (sizeof logon_kinds / sizeof logon_kinds[0]))

/* LOCAL SERVICE and NETWORK SERVICE, and the groups every session of either
 * carries on this machine, as a service and as a scheduled task: Everyone,
 * Authenticated Users, SERVICE, LOCAL, CONSOLE LOGON and This Organization
 * (measured on Windows 11, in 20 sessions). Their sessions also carried
 * BUILTIN\Users, also with Authenticated Users taken out of Users, before
 * and after a restart, by a way not found; so no alias is counted for them
 * here, and Authz is asked about the rest (may_change). */
static const unsigned char sid_local_service[] = { 1, 1, 0, 0, 0, 0, 0, 5, 19, 0, 0, 0 };
static const unsigned char sid_network_service[] = { 1, 1, 0, 0, 0, 0, 0, 5, 20, 0, 0, 0 };
static const unsigned char sid_this_organization[] = { 1, 1, 0, 0, 0, 0, 0, 5, 15, 0, 0, 0 };
static const unsigned char *const service_carries[] = {
    sid_everyone, sid_authenticated, sid_service, sid_local, sid_console_logon, sid_this_organization
};
#define SERVICE_CARRIES ((int) (sizeof service_carries / sizeof service_carries[0]))

/*
 * The kinds of SID carried() tells apart as the account it is asked about.
 * KIND_LOOK_UP: one of a domain, of this machine or of Microsoft Entra ID
 * (S-1-5-21-..., S-1-12-1-...) that may be a user, a computer or a group,
 * which only Windows can tell (looked_up_kind, in a thread of its own).
 */
enum {
    KIND_OTHER,         /* a group, an alias of this machine, a well-known SID, one Windows does not know */
    KIND_USER,
    KIND_GUEST,         /* the Guest account, RID 501 of a domain or of this machine */
    KIND_COMPUTER,
    KIND_EVERYONE,
    KIND_AUTHENTICATED,
    KIND_ANONYMOUS,     /* ANONYMOUS LOGON and the NULL SID */
    KIND_NETWORK,
    KIND_LOGON,         /* the group of another way of signing in: INTERACTIVE, BATCH, SERVICE... */
    KIND_SERVICE,       /* LOCAL SERVICE and NETWORK SERVICE */
    KIND_LOOK_UP
};

/* The kind of account as its SID alone tells it (KIND_LOOK_UP where it does not). */
static int static_kind(const unsigned char *account) {
    unsigned long authority;
    if (same_sid(account, sid_everyone)) return KIND_EVERYONE;
    if (same_sid(account, sid_authenticated)) return KIND_AUTHENTICATED;
    if (same_sid(account, sid_anonymous) || same_sid(account, sid_null)) return KIND_ANONYMOUS;
    if (same_sid(account, sid_network)) return KIND_NETWORK;
    for (int kind = 2; kind < LOGON_KINDS; kind++) if (same_sid(account, logon_kinds[kind])) return KIND_LOGON;
    if (same_sid(account, sid_local_service) || same_sid(account, sid_network_service)) return KIND_SERVICE;
    if (!sid_length(account, SID_MOST) || account[1] < 1 || account[2] || account[3] || account[4] || account[5] || account[6]) return KIND_OTHER;
    authority = account[7];
    /* S-1-5-21-a-b-c-RID: five sub-authorities, the first 21. */
    if (authority == 5 && account[1] == 5 && little32(account + 8) == 21) {
        return little32(account + 24) == 501 ? KIND_GUEST : KIND_LOOK_UP;
    }
    /* S-1-12-1-a-b-c-d: Microsoft Entra ID. */
    if (authority == 12 && account[1] == 5 && little32(account + 8) == 1) return KIND_LOOK_UP;
    return KIND_OTHER;
}

/*
 * Whether sid is one every member of account (of kind) carries in a session
 * on this machine (on a remote volume, in a session the server sees), as
 * this table gives it; an account counts as one that may sign in each way
 * (but see by_a_right):
 *
 *   account              itself  Everyone  Auth. Users  NETWORK  INTERACTIVE and the other ways
 *   user                 yes     yes       yes          yes      yes (no on a remote volume)
 *   Guest                yes     yes       no           yes      yes (no on a remote volume)
 *   computer             yes     yes       yes          yes      no
 *   Authenticated Users  yes     yes       -            no       no
 *   LOCAL SERVICE,       yes     yes       yes          no       SERVICE, LOCAL and CONSOLE LOGON yes, the others no;
 *   NETWORK SERVICE                                              This Organization yes (on a remote volume: itself only)
 *   INTERACTIVE, ...     yes     yes       no           no       no
 *   NETWORK              yes     no        no           -        no
 *   Everyone             yes     -         no           no       no
 *   ANONYMOUS, NULL SID  yes     no        no           no       no
 *   any other: a group, an alias, a well-known SID, one Windows does not know
 *                        yes     no        no           no       no
 *
 * A guest's session carries no Authenticated Users. Windows leaves ANONYMOUS
 * LOGON out of Everyone unless told otherwise, and an anonymous session
 * carries NETWORK, so NETWORK is not taken as in Everyone either. A member of
 * a group or of a way of signing in need not carry the group of another
 * way, nor Authenticated Users where a guest may be among them. LOCAL
 * SERVICE and NETWORK SERVICE carry what every session of theirs was seen to
 * (service_carries), which a server need not see. Any other SID is "no": a
 * group's members are not known here.
 */
static int carried(const unsigned char *sid, const unsigned char *account, int kind, int remote) {
    int logon = -1;
    if (same_sid(sid, account)) return 1;
    for (int at = 0; at < LOGON_KINDS; at++) if (same_sid(sid, logon_kinds[at])) logon = at;
    switch (kind) {
    case KIND_USER:
    case KIND_GUEST:
    case KIND_COMPUTER:
        if (same_sid(sid, sid_everyone)) return 1; /* one account's every session */
        if (logon == 0) return kind != KIND_GUEST;
        if (logon < 0 || logon >= (remote ? REMOTE_LOGON_KINDS : LOGON_KINDS)) return 0;
        return kind != KIND_COMPUTER || logon == 1;
    case KIND_AUTHENTICATED:
    case KIND_LOGON:
        return same_sid(sid, sid_everyone);
    case KIND_SERVICE:
        if (remote) return 0;
        for (int at = 0; at < SERVICE_CARRIES; at++) if (same_sid(sid, service_carries[at])) return 1;
        return 0;
    default:
        return 0;
    }
}

/*
 * Whether sid, which account of kind carries, is the group of a way of
 * signing in that takes a right not every user has: as a batch job, as a
 * service, through Remote Desktop. Whether a user has it is not known here,
 * so a refusal of that group counts for the user, and what the group is let
 * do does not.
 */
static int by_a_right(const unsigned char *sid, int kind) {
    return (kind == KIND_USER || kind == KIND_GUEST)
        && (same_sid(sid, sid_batch) || same_sid(sid, sid_service) || same_sid(sid, sid_remote_interactive));
}

/*
 * Whether the database's list (security), walked in order as Windows walks
 * it, lets every member of account change the database through the SIDs it
 * carries (carried): an entry that refuses one of them takes those rights
 * away unless an earlier entry gave them, an entry that allows one, but one
 * of by_a_right, gives those not taken away. 1 only where that gives any of MAY_CHANGE and no
 * entry that could refuse them names a SID account may or may not be in
 * (another group, or an entry with a condition); otherwise 0, which only
 * says this walk cannot tell. A descriptor without a list lets everyone.
 */
static int carried_lets(const beside_security *security, const unsigned char *account, int kind, int remote) {
    const unsigned char *bytes = security->bytes;
    unsigned long offset = little32(bytes + 16), end, at, granted = 0, refused = 0;
    unsigned count;
    if (!(bytes[2] & 0x04 /* SE_DACL_PRESENT */) || offset == 0) return 1;
    if (offset > security->length || security->length - offset < 8) return 0;
    end = offset + little16(bytes + offset + 2);
    if (end > security->length) return 0;
    count = little16(bytes + offset + 4);
    at = offset + 8;
    for (unsigned entry = 0; entry < count; entry++) {
        unsigned type, flags;
        unsigned long size, rights;
        const unsigned char *sid;
        if (at > end || end - at < 8) return 0;
        type = bytes[at];
        flags = bytes[at + 1];
        size = little16(bytes + at + 2);
        if (size < 8 || size > end - at) return 0;
        sid = bytes + at + 8;
        rights = changes_in(little32(bytes + at + 4));
        at += size;
        /* 0x08: INHERIT_ONLY_ACE, which does not apply to the file. */
        if ((flags & 0x08) || !rights) continue;
        if (type == 0 /* ACCESS_ALLOWED */) {
            if (sid_length(sid, size - 8) && carried(sid, account, kind, remote) && !by_a_right(sid, kind)) granted |= rights & ~refused;
        } else if (type == 1 /* ACCESS_DENIED */ && sid_length(sid, size - 8) && carried(sid, account, kind, remote)) {
            refused |= rights & ~granted;
        } else if (type != 9 /* an allowed entry with a condition gives nothing here */) {
            /* A refusal for a SID account may be in, one with a condition, or one of a kind not read here. */
            return 0;
        }
    }
    return (granted & MAY_CHANGE) != 0;
}

/*
 * Authz, loaded from System32 the first time it is asked, and never let go:
 * a client context built from a SID holds the groups Windows finds that
 * account in (nested and domain groups included), and an access check of it
 * against the database's descriptor applies every entry as Windows does.
 */
typedef BOOL (WINAPI *authz_manager_call)(DWORD, PVOID, PVOID, PVOID, PCWSTR, PVOID *);
typedef BOOL (WINAPI *authz_from_sid_call)(DWORD, PSID, PVOID, PLARGE_INTEGER, LUID, PVOID, PVOID *);
typedef BOOL (WINAPI *authz_add_sids_call)(PVOID, PSID_AND_ATTRIBUTES, DWORD, PSID_AND_ATTRIBUTES, DWORD, PVOID *);
typedef struct { ACCESS_MASK desired; PSID self; PVOID types; DWORD type_count; PVOID arguments; } authz_request;
typedef struct { DWORD count; PACCESS_MASK granted; PDWORD sacl_results; PDWORD errors; } authz_reply;
typedef BOOL (WINAPI *authz_check_call)(DWORD, PVOID, authz_request *, PVOID, PSECURITY_DESCRIPTOR, PSECURITY_DESCRIPTOR *, DWORD, authz_reply *, PVOID *);
typedef BOOL (WINAPI *authz_free_call)(PVOID);
typedef BOOL (WINAPI *lookup_sid_call)(LPCWSTR, PSID, LPWSTR, LPDWORD, LPWSTR, LPDWORD, PSID_NAME_USE);
static struct {
    int tried;
    PVOID manager;
    lookup_sid_call lookup;
    authz_from_sid_call from_sid;
    authz_add_sids_call add_sids;
    authz_check_call check;
    authz_free_call free_context;
} authz;
static sqlite3_mutex *authz_lock;

/* How long a context is waited for: one built from a local account takes a
 * few milliseconds; one for a domain account asks a domain controller. */
#ifndef AUTHZ_WAIT_MS
#define AUTHZ_WAIT_MS 1000
#endif
/* Contexts kept, built or not, each for the life of the process. */
#define AUTHZ_ROOM 64
static struct authz_entry {
    unsigned char sid[SID_MOST];
    int remote;
    int state; /* 0 free, 1 built, 2 none: not one account, 3 none for now */
    int kind;
    PVOID context;
    ULONGLONG made;
} authz_cache[AUTHZ_ROOM];
/* A context built is used for 10 minutes, then built again: a session keeps
 * the groups of its logon, so one no staler than that is as Windows has it.
 * An account Windows gave no answer about in time, or no context for, is
 * asked about again after as long, so a slow domain controller costs one wait
 * per account in that time; one Windows said is not one account is not asked
 * about again. */
#ifndef AUTHZ_KEPT_MS
#define AUTHZ_KEPT_MS 600000ull
#endif
static int authz_next;

/*
 * One context being built in a thread of its own. The job owns all the
 * thread touches: a copy of the SID, the event, and the context it builds;
 * the resource manager and the functions of authz are never let go, and the
 * thread holds this library loaded by a reference of its own, which it lets
 * go as it exits. Two references to the job, the thread's and the asker's:
 * the asker takes the context (claimed) only where the thread has signalled
 * in time, and whichever lets go last frees the job, and the context too
 * where no one claimed it. So a thread that ends after the asker stopped
 * waiting touches nothing the asker or the cache owns.
 */
struct authz_job {
    volatile LONG references;
    volatile LONG claimed;
    HANDLE done;
    unsigned char sid[SID_MOST];
    int remote;
    /* What the thread found: the account's kind, whether Windows answered the
     * lookup, and its context where it is one account. */
    int kind;
    int known;
    PVOID context;
    /* This library, held for the thread by a reference of its own. */
    HMODULE module;
};

/* The kind of the account a SID of KIND_LOOK_UP is, as Windows looks it up:
 * a user, a computer, or KIND_OTHER (a group, one it does not know); known
 * is 0 where the lookup failed. It may ask a domain controller. */
static int looked_up_kind(const unsigned char *sid, int *known) {
    WCHAR name[257], domain[257];
    DWORD name_room = 257, domain_room = 257;
    SID_NAME_USE use;
    *known = authz.lookup(0, (PSID) sid, name, &name_room, domain, &domain_room, &use) != 0;
    if (!*known) return KIND_OTHER;
    return use == SidTypeUser ? KIND_USER : use == SidTypeComputer ? KIND_COMPUTER : KIND_OTHER;
}

static void let_job_go(struct authz_job *job) {
    if (InterlockedDecrement(&job->references) != 0) return;
    if (!job->claimed && job->context) authz.free_context(job->context);
    CloseHandle(job->done);
    HeapFree(GetProcessHeap(), 0, job);
}

static DWORD WINAPI build_context(LPVOID argument) {
    struct authz_job *job = argument;
    PVOID context = 0, with_logons = 0;
    LUID none = { 0, 0 };
    SID_AND_ATTRIBUTES logons[LOGON_KINDS + SERVICE_CARRIES];
    HMODULE module = job->module;
    int count = 0;
    /* A service account's kind comes from its SID (static_kind), which Windows looks up as a well-known group. */
    if (job->kind == KIND_SERVICE) job->known = 1;
    else job->kind = looked_up_kind(job->sid, &job->known);
    /* The groups every session of the account carries (carried): added, as a
     * context built from the account omits the groups of a logon; those of
     * by_a_right for the entries that refuse them only. */
    for (int kind = 0; kind < (job->remote ? REMOTE_LOGON_KINDS : LOGON_KINDS); kind++) {
        if (!carried(logon_kinds[kind], job->sid, job->kind, job->remote)) continue;
        logons[count].Sid = (PSID) logon_kinds[kind];
        logons[count++].Attributes = by_a_right(logon_kinds[kind], job->kind) ? SE_GROUP_USE_FOR_DENY_ONLY : SE_GROUP_ENABLED;
    }
    /* For a service account, the rest of what its sessions carry (service_carries). */
    for (int at = 0; job->kind == KIND_SERVICE && at < SERVICE_CARRIES; at++) {
        int listed = 0;
        for (int added = 0; added < count; added++) if (same_sid((const unsigned char *) logons[added].Sid, service_carries[at])) listed = 1;
        if (listed) continue;
        logons[count].Sid = (PSID) service_carries[at];
        logons[count++].Attributes = SE_GROUP_ENABLED;
    }
    /* Only one account is asked about: a context built from a group holds
     * the group alone, not its members, so an entry that refuses one of
     * them would not apply to it. LOCAL SERVICE and NETWORK SERVICE are one
     * account each. */
    if ((job->kind == KIND_USER || job->kind == KIND_COMPUTER || job->kind == KIND_SERVICE)
        && authz.from_sid(0, (PSID) job->sid, authz.manager, 0, none, 0, &context)) {
        if (!count) job->context = context;
        else {
            if (authz.add_sids(context, logons, (DWORD) count, 0, 0, &with_logons)) job->context = with_logons;
            authz.free_context(context);
        }
    }
    SetEvent(job->done);
    let_job_go(job);
    /* The library stays loaded until this thread is past its last instruction in it. */
    FreeLibraryAndExitThread(module, 0);
    return 0;
}

/* Loads Authz once; 0 where it cannot be. */
static int authz_ready(void) {
    if (!authz.tried) {
        HMODULE library = LoadLibraryExW(L"authz.dll", 0, LOAD_LIBRARY_SEARCH_SYSTEM32), advapi;
        authz_manager_call manager = library ? (authz_manager_call) (void *) GetProcAddress(library, "AuthzInitializeResourceManager") : 0;
        authz.tried = 1;
        authz.from_sid = library ? (authz_from_sid_call) (void *) GetProcAddress(library, "AuthzInitializeContextFromSid") : 0;
        authz.add_sids = library ? (authz_add_sids_call) (void *) GetProcAddress(library, "AuthzAddSidsToContext") : 0;
        authz.check = library ? (authz_check_call) (void *) GetProcAddress(library, "AuthzAccessCheck") : 0;
        authz.free_context = library ? (authz_free_call) (void *) GetProcAddress(library, "AuthzFreeContext") : 0;
        advapi = LoadLibraryExW(L"advapi32.dll", 0, LOAD_LIBRARY_SEARCH_SYSTEM32);
        authz.lookup = advapi ? (lookup_sid_call) (void *) GetProcAddress(advapi, "LookupAccountSidW") : 0;
        /* AUTHZ_RM_FLAG_NO_AUDIT */
        if (!manager || !authz.from_sid || !authz.add_sids || !authz.check || !authz.free_context || !authz.lookup
            || !manager(1, 0, 0, 0, 0, &authz.manager)) authz.manager = 0;
    }
    return authz.manager != 0;
}

/* The kind of account (a SID of KIND_LOOK_UP, or of KIND_SERVICE, which
 * *kind brings and keeps) and its context, looked up and built at its first
 * question and kept (AUTHZ_KEPT_MS); KIND_OTHER (or KIND_SERVICE) and no
 * context where neither came within AUTHZ_WAIT_MS. Under authz_lock. */
static PVOID context_for(const unsigned char *account, int remote, int *kind) {
    struct authz_entry *entry = 0;
    struct authz_job *job;
    HANDLE thread = 0;
    PVOID context = 0;
    int settled = 0;
    *kind = *kind == KIND_SERVICE ? KIND_SERVICE : KIND_OTHER;
    for (int slot = 0; slot < AUTHZ_ROOM; slot++) {
        if (authz_cache[slot].state && authz_cache[slot].remote == remote && same_sid(authz_cache[slot].sid, account)) {
            if ((authz_cache[slot].state == 1 || authz_cache[slot].state == 3)
                && GetTickCount64() - authz_cache[slot].made > AUTHZ_KEPT_MS) {
                if (authz_cache[slot].state == 1) authz.free_context(authz_cache[slot].context);
                authz_cache[slot].state = 0;
                authz_cache[slot].context = 0;
                entry = &authz_cache[slot];
                break;
            }
            *kind = authz_cache[slot].kind;
            return authz_cache[slot].state == 1 ? authz_cache[slot].context : 0;
        }
    }
    if (!authz_ready()) return 0;
    job = HeapAlloc(GetProcessHeap(), HEAP_ZERO_MEMORY, sizeof *job);
    if (job) {
        job->references = 2;
        keep_sid(job->sid, account);
        job->remote = remote;
        job->kind = *kind;
        job->done = CreateEventW(0, TRUE, FALSE, 0);
        if (job->done && !GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS, (LPCWSTR) (void *) build_context, &job->module)) {
            job->module = 0;
        }
        thread = job->module ? CreateThread(0, 0, build_context, job, 0, 0) : 0;
        if (!thread) {
            if (job->module) FreeLibrary(job->module);
            if (job->done) CloseHandle(job->done);
            HeapFree(GetProcessHeap(), 0, job);
            job = 0;
        } else {
            CloseHandle(thread);
            if (WaitForSingleObject(job->done, AUTHZ_WAIT_MS) == WAIT_OBJECT_0) {
                InterlockedExchange(&job->claimed, 1);
                context = job->context;
                *kind = job->kind;
                settled = job->known && job->kind != KIND_USER && job->kind != KIND_COMPUTER && job->kind != KIND_SERVICE;
            }
            let_job_go(job);
        }
    }
    /* Kept either way: a SID Windows said is not one account for the life of
     * the process, any other for AUTHZ_KEPT_MS. */
    if (!entry) {
        entry = &authz_cache[authz_next];
        authz_next = (authz_next + 1) % AUTHZ_ROOM;
    }
    if (entry->state == 1 && entry->context) authz.free_context(entry->context);
    keep_sid(entry->sid, account);
    entry->remote = remote;
    entry->state = context ? 1 : settled ? 2 : 3;
    entry->kind = *kind;
    entry->context = context;
    entry->made = GetTickCount64();
    return context;
}

static int sid_modelled(const unsigned char *sid, const unsigned char *account, int account_kind);

/*
 * Whether the database's list (security) has an entry that refuses any of
 * MAY_CHANGE and that a context built from a SID cannot apply as a session
 * of that account would: one for a SID such a context does not hold, though
 * a session may (Local account S-1-5-113, S-1-5-114, This Organization, an
 * authentication's, a logon session's, a service's, a capability...), or of
 * a kind other than a plain refusal. A context holds the account, Everyone,
 * the groups of the ways of signing in added to it, and the groups Windows
 * finds the account in (of a domain, of this machine, of Entra ID); a
 * refusal of any other SID is answered no before Authz is asked. For LOCAL
 * SERVICE and NETWORK SERVICE (account_kind KIND_SERVICE) only a refusal of
 * the account or of a SID it carries (service_carries) is left to Authz.
 */
static int refusal_unmodelled(const beside_security *security, const unsigned char *account, int account_kind) {
    const unsigned char *bytes = security->bytes;
    unsigned long offset = little32(bytes + 16), end, at;
    unsigned count;
    if (!(bytes[2] & 0x04 /* SE_DACL_PRESENT */) || offset == 0) return 0;
    if (offset > security->length || security->length - offset < 8) return 1;
    end = offset + little16(bytes + offset + 2);
    if (end > security->length) return 1;
    count = little16(bytes + offset + 4);
    at = offset + 8;
    for (unsigned entry = 0; entry < count; entry++) {
        unsigned type, flags;
        unsigned long size, rights;
        const unsigned char *sid;
        if (at > end || end - at < 8) return 1;
        type = bytes[at];
        flags = bytes[at + 1];
        size = little16(bytes + at + 2);
        if (size < 8 || size > end - at) return 1;
        sid = bytes + at + 8;
        rights = changes_in(little32(bytes + at + 4));
        at += size;
        if ((flags & 0x08 /* INHERIT_ONLY_ACE */) || !rights) continue;
        /* ACCESS_DENIED_OBJECT, _CALLBACK, _CALLBACK_OBJECT: not modelled here. */
        if (type == 6 || type == 10 || type == 12) return 1;
        if (type != 1 /* ACCESS_DENIED */) continue;
        if (!sid_length(sid, size - 8)) return 1;
        if (!sid_modelled(sid, account, account_kind)) return 1;
    }
    return 0;
}

/* Whether the account a refusal names is one an Authz context of account
 * answers for as a session would (refusal_unmodelled). A service account's
 * sessions carried an alias its context does not hold: only what it carries
 * counts for it. */
static int sid_modelled(const unsigned char *sid, const unsigned char *account, int account_kind) {
    if (account_kind == KIND_SERVICE) return carried(sid, account, account_kind, 0);
    if (same_sid(sid, account) || same_sid(sid, sid_everyone)) return 1;
    for (int kind = 0; kind < LOGON_KINDS; kind++) if (same_sid(sid, logon_kinds[kind])) return 1;
    if (sid[1] < 1 || sid[2] || sid[3] || sid[4] || sid[5] || sid[6]) return 0;
    /* S-1-5-21-... and S-1-5-32-...: groups of a domain and of this machine, which Windows finds the account in. */
    if (sid[7] == 5 && (little32(sid + 8) == 21 || (little32(sid + 8) == 32 && sid[1] == 2))) return 1;
    /* S-1-12-1-...: Microsoft Entra ID. */
    if (sid[7] == 12 && little32(sid + 8) == 1) return 1;
    return 0;
}

/* Whether Authz says the account whose context is context (from
 * context_for, under authz_lock; not null) may change a file whose
 * descriptor is security: it is granted any of MAY_CHANGE. 0 where the check
 * fails. */
static int authz_lets(const beside_security *security, PVOID context) {
    ACCESS_MASK granted = 0;
    DWORD error = 0;
    authz_request request = { 0x02000000ul /* MAXIMUM_ALLOWED */, 0, 0, 0, 0 };
    authz_reply reply = { 1, &granted, 0, &error };
    if (authz.check(0, context, &request, 0, (PSECURITY_DESCRIPTOR) security->bytes, 0, 0, &reply, 0) && error == 0) {
        return (granted & MAY_CHANGE) != 0;
    }
    return 0;
}

/*
 * Whether account may change the database whose owner and list are security
 * (on a remote volume where remote), and so own or change a file beside it:
 * (a) it is a trusted account or the database's owner; (b) the database's
 * list lets it in through the SIDs every member of it carries, by its kind
 * (carried_lets, carried); (c) it is one user or computer, as Windows looks
 * it up, or LOCAL SERVICE or NETWORK SERVICE on a volume of this machine,
 * and Authz grants a context built from its SID, with the groups it carries
 * added, any of MAY_CHANGE (authz_lets); (d) anything else, a group (b) does
 * not let in, a Guest, a service account on a remote volume, and an account
 * whose kind or context did not come in time included, counts as not.
 */
static int may_change(const beside_security *security, const unsigned char *account, int remote) {
    const unsigned char *owner = security_owner(security);
    int kind = static_kind(account), lets;
    PVOID context;
    if (trusted_account(account) || (owner && same_sid(account, owner))) return 1;
    if (kind != KIND_LOOK_UP && (kind != KIND_SERVICE || remote)) return carried_lets(security, account, kind, remote);
    if (authz_lock) sqlite3_mutex_enter(authz_lock);
    /* The context is the cache's: used under the lock that keeps it. */
    context = context_for(account, remote, &kind);
    /* No context (not one account, or not built in time): not a writer. */
    lets = carried_lets(security, account, kind, remote)
        || (context && !refusal_unmodelled(security, account, kind) && authz_lets(security, context));
    if (authz_lock) sqlite3_mutex_leave(authz_lock);
    return lets;
}

/* Whether the file open at handle is on a remote volume, by its own path
 * (final_path_of): a UNC one, or a drive the system does not call fixed,
 * removable, a CD or a RAM disk. A path that cannot be read counts as remote.
 * The VFS opens a database only by that path (path_refusal), so a drive
 * mapped to a share is never the one judged. */
static int handle_remote(HANDLE handle) {
    char *final = final_path_of(handle);
    int remote = 1;
    if (final && ((final[0] >= 'A' && final[0] <= 'Z') || (final[0] >= 'a' && final[0] <= 'z')) && final[1] == ':' && final[2] == '\\') {
        WCHAR root[4] = { (WCHAR) final[0], L':', L'\\', 0 };
        UINT kind = GetDriveTypeW(root);
        remote = !(kind == DRIVE_FIXED || kind == DRIVE_REMOVABLE || kind == DRIVE_CDROM || kind == DRIVE_RAMDISK);
    }
    sqlite3_free(final);
    return remote;
}

/* Whether owner may own a file beside the database open at handle, as that
 * database is now (may_change). 0 where the database cannot be looked at. */
static int database_lets(HANDLE handle, const unsigned char *owner) {
    beside_security security;
    int lets;
    if (!read_security(handle, &security)) return 0;
    lets = may_change(&security, owner, handle_remote(handle));
    sqlite3_free(security.bytes);
    return lets;
}

/*
 * Whether every account the list of a file beside a database (beside, read
 * from the file; its owner, owner) lets change it is one that may change the
 * database whose owner and list are security (may_change; remote as there):
 * an entry that allows any of CHANGES_THE_FILE and does not only pass on to
 * what is made inside, OWNER RIGHTS standing for the file's owner. A file
 * without a list lets every account change it, which the database must then
 * let everyone. A list that cannot be read lets no account in.
 */
static int beside_writers_let(const beside_security *beside, const unsigned char *owner, const beside_security *security, int remote) {
    const unsigned char *bytes = beside->bytes;
    unsigned long offset = little32(bytes + 16), end, at;
    unsigned count;
    if (!(bytes[2] & 0x04 /* SE_DACL_PRESENT */) || offset == 0) return may_change(security, sid_everyone, remote);
    if (offset > beside->length || beside->length - offset < 8) return 0;
    end = offset + little16(bytes + offset + 2);
    if (end > beside->length) return 0;
    count = little16(bytes + offset + 4);
    at = offset + 8;
    for (unsigned entry = 0; entry < count; entry++) {
        unsigned type, flags;
        unsigned long size;
        const unsigned char *sid, *account;
        if (at > end || end - at < 8) return 0;
        type = bytes[at];
        flags = bytes[at + 1];
        size = little16(bytes + at + 2);
        if (size < 8 || size > end - at) return 0;
        sid = bytes + at + 8;
        /* 0 and 9: allowed (plain, callback); 0x08: INHERIT_ONLY_ACE. */
        if ((type == 0 || type == 9) && !(flags & 0x08) && (little32(bytes + at + 4) & CHANGES_THE_FILE)) {
            if (!sid_length(sid, size - 8)) return 0;
            account = same_sid(sid, sid_owner_rights) ? owner : sid;
            if (!account || !may_change(security, account, remote)) return 0;
        }
        at += size;
    }
    return 1;
}

/*
 * Whether the list of a file beside database (its whole name; beside, read
 * from the file) lets an account change it that may not change the database
 * (beside_writers_let), judged beside each database open under that name
 * through this VFS to write; each must let every such account. Beside a
 * database open only to read, or not open here, or with no name (a
 * super-journal), the list is not judged. A database whose owner and list
 * cannot be read lets no account in.
 */
static int writers_refused(const beside_security *beside, const char *database) {
    const unsigned char *owner = security_owner(beside);
    int refused = 0;
    if (!database) return 0;
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    for (int slot = 0; slot < beside_database_room && !refused; slot++) {
        const struct beside_database *entry = &beside_databases[slot];
        beside_security security;
        if (!database_still_open(entry) || !entry->writable || !same_text(entry->name, database)) continue;
        if (!read_security(entry->handle, &security)) {
            refused = 1;
            continue;
        }
        refused = !beside_writers_let(beside, owner, &security, handle_remote(entry->handle));
        sqlite3_free(security.bytes);
    }
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
    return refused;
}

/* Whether owner may own a file beside database (its whole name; NULL: beside
 * any database this process has open). Where several open databases have
 * that name, each must let it; with NULL one is enough. A database not open
 * through this VFS is looked at by its name. */
static int owner_may_change(const unsigned char *owner, const char *database) {
    int found = 0, every = 1, some = 0;
    HANDLE handle;
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    for (int slot = 0; slot < beside_database_room; slot++) {
        const struct beside_database *entry = &beside_databases[slot];
        if (!database_still_open(entry) || (database && !same_text(entry->name, database))) continue;
        found = 1;
        if (database_lets(entry->handle, owner)) some = 1;
        else every = 0;
    }
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
    if (found) return database ? every : some;
    if (!database || (handle = open_to_look(database, READ_CONTROL, 0)) == INVALID_HANDLE_VALUE) return 0;
    found = database_lets(handle, owner);
    CloseHandle(handle);
    return found;
}

/* Whether accounts other than this one and the trusted ones can add files to
 * the folder of the file at name: another owns it, or its list lets another
 * add a file. A folder that cannot be looked at counts as one they can. */
static int others_add_files(const char *name) {
    int length = 0, slash = -1, others = 1;
    char *folder;
    HANDLE handle;
    beside_security security;
    for (; name[length]; length++) if (name[length] == '\\' || name[length] == '/') slash = length;
    if (slash <= 0 || !(folder = sqlite3_malloc(slash + 2))) return 1;
    for (int at = 0; at < slash; at++) folder[at] = name[at];
    /* "C:" alone names that drive's current folder; its root is "C:\". */
    if (slash == 2 && name[1] == ':') folder[slash++] = '\\';
    folder[slash] = 0;
    handle = open_to_look(folder, READ_CONTROL, 0);
    sqlite3_free(folder);
    if (handle == INVALID_HANDLE_VALUE) return 1;
    if (read_security(handle, &security)) {
        const unsigned char *owner = security_owner(&security);
        others = !owner || !trusted_account(owner) || list_has(&security, LIST_LETS, ADDS_A_FILE, owner);
        sqlite3_free(security.bytes);
    }
    CloseHandle(handle);
    return others;
}

/* Why the file beside a database open at handle, opened by name, is not
 * used, or 0. database as for owner_may_change. */
static int file_refusal(HANDLE handle, const char *name, const char *database) {
    FILE_STANDARD_INFO standard;
    DWORD volume = 0;
    beside_security security;
    const unsigned char *owner;
    int reason;
    if (handle == INVALID_HANDLE_VALUE || GetFileType(handle) != FILE_TYPE_DISK
        || !GetFileInformationByHandleEx(handle, FileStandardInfo, &standard, sizeof standard)) return REFUSED_UNCHECKED;
    if (standard.Directory) return REFUSED_NOT_FILE;
    if ((reason = name_refusal(handle, name)) != 0) return reason;
    /* A volume that keeps no lists (FAT, exFAT) lets every account change every file. */
    if (!GetVolumeInformationByHandleW(handle, 0, 0, 0, 0, &volume, 0, 0) || (volume & FILE_PERSISTENT_ACLS)) {
        if (!read_security(handle, &security)) return REFUSED_UNCHECKED;
        owner = security_owner(&security);
        reason = !owner ? REFUSED_UNCHECKED
            : !trusted_account(owner) && !owner_may_change(owner, database) ? REFUSED_OWNER
            : writers_refused(&security, database) ? REFUSED_WRITERS : 0;
        sqlite3_free(security.bytes);
        if (reason) return reason;
    }
    if (standard.NumberOfLinks > 1 && others_add_files(name)) return REFUSED_SECOND_NAME;
    return 0;
}

/* Closes a file this VFS does not hand on to SQLite. */
static void close_unused(sqlite3_file *file) {
    if (file->pMethods != 0) file->pMethods->xClose(file);
    file->pMethods = 0;
}

/* The last database on a remote volume opened without every folder on its way
 * held (sqlite_explorer_folders_unheld). */
static char unheld_name[1024];
static int unheld;

static void note_folders_unheld(const char *name) {
    int at = 0;
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    for (; name && name[at] && at < (int) sizeof unheld_name - 1; at++) unheld_name[at] = name[at];
    unheld_name[at] = 0;
    unheld = 1;
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
}

/* sqlite_explorer_folders_unheld(): the whole name of the last database on a
 * remote volume opened since the last call without every folder on its way
 * held, or NULL. */
static void folders_unheld(sqlite3_context *context, int argc, sqlite3_value **argv) {
    (void) argc;
    (void) argv;
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    if (unheld) sqlite3_result_text(context, unheld_name, -1, SQLITE_TRANSIENT);
    unheld = 0;
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
}

/* Folders held for the length of a save in this process: by
 * sqlite_explorer_hold_folders(path), until sqlite_explorer_let_folders_go()
 * or the end of the process. */
static HANDLE *save_holds;
static int save_held;

static HANDLE *hold_folders(const char *name, int *held, int *missed);

/* sqlite_explorer_hold_folders(path): on a remote volume, holds each folder
 * from the share's root down to the folder of path, as the VFS holds them for
 * a database open through it, then lets go of what it held before, and
 * answers 'held N missed M'; NULL on a local volume, where nothing is held. */
static void hold_folders_for(sqlite3_context *context, int argc, sqlite3_value **argv) {
    const char *name = (const char *) sqlite3_value_text(argv[0]);
    HANDLE *holds = 0, *before;
    int held = 0, missed = 0, had;
    char text[48];
    (void) argc;
    if (name) holds = hold_folders(name, &held, &missed);
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    before = save_holds;
    had = save_held;
    save_holds = holds;
    save_held = held;
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
    let_holds_go(before, had);
    if (!holds && !missed) return;
    sqlite3_snprintf(sizeof text, text, "held %d missed %d", held, missed);
    sqlite3_result_text(context, text, -1, SQLITE_TRANSIENT);
}

/* sqlite_explorer_let_folders_go(): lets go of the folders
 * sqlite_explorer_hold_folders held, and answers how many there were. */
static void let_folders_go(sqlite3_context *context, int argc, sqlite3_value **argv) {
    HANDLE *kept;
    int count;
    (void) argc;
    (void) argv;
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    kept = save_holds;
    count = save_held;
    save_holds = 0;
    save_held = 0;
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
    let_holds_go(kept, count);
    sqlite3_result_int(context, count);
}

/* One folder held: opened with list access, or traverse where list is
 * refused, shared for reading and writing but not for removal, never
 * through a link at its name. */
static HANDLE hold_folder(LPCWSTR folder) {
    static const DWORD rights[2] = { FILE_LIST_DIRECTORY, FILE_TRAVERSE };
    for (int at = 0; at < 2; at++) {
        HANDLE handle = CreateFileW(folder, rights[at], FILE_SHARE_READ | FILE_SHARE_WRITE, 0, OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, 0);
        if (handle != INVALID_HANDLE_VALUE) return handle;
        if (GetLastError() != ERROR_ACCESS_DENIED) break;
    }
    return INVALID_HANDLE_VALUE;
}

/*
 * The folders a database at name on a remote volume is found through, held
 * for as long as it is open: the share's root ("\\server\share\") and each
 * folder below it down to the database's own, or, for a drive letter the
 * system maps to a share, the drive's root and those below it. SQLite finds
 * the database's journal, log and log index by the database's name, and a
 * server does not rename or remove a folder another client has open without
 * sharing removal, so those files stay beside the database. Windows itself
 * does not rename a folder while a file under it is open; another server
 * (Samba unless "strict rename" is set) does. Each folder is opened by its
 * name, from the root down, before the database is: whatever path is there
 * then is the one held, and the database is opened through it. 0 on a local
 * volume; *missed is set where a folder on the way could not be held, and
 * the others are held all the same.
 */
static HANDLE *hold_folders(const char *name, int *held, int *missed) {
    WCHAR *wide = 0, *path = 0;
    HANDLE *holds = 0;
    int chars, length, from = 0, root = -1, last = -1, levels = 0, slash;
    *held = 0;
    *missed = 0;
    chars = MultiByteToWideChar(CP_UTF8, 0, name, -1, 0, 0);
    if (chars <= 1 || !(wide = sqlite3_malloc64((sqlite3_uint64) chars * sizeof(WCHAR)))
        || MultiByteToWideChar(CP_UTF8, 0, name, -1, wide, chars) != chars) {
        sqlite3_free(wide);
        return 0;
    }
    /* The long form, so that a deep path is not cut at MAX_PATH. */
    if (!(path = sqlite3_malloc64(((sqlite3_uint64) chars + 8) * sizeof(WCHAR)))) {
        sqlite3_free(wide);
        return 0;
    }
    if (wcsncmp(wide, L"\\\\?\\UNC\\", 8) == 0) {
        wcscpy(path, wide);
        from = 8;
    } else if (wide[0] == L'\\' && wide[1] == L'\\' && wide[2] != L'?' && wide[2] != L'.') {
        wcscpy(path, L"\\\\?\\UNC\\");
        wcscat(path, wide + 2);
        from = 8;
    } else if (wcsncmp(wide, L"\\\\?\\", 4) == 0 && wide[4] && wide[5] == L':' && wide[6] == L'\\') {
        wcscpy(path, wide);
    } else if (wide[0] && wide[1] == L':' && wide[2] == L'\\') {
        wcscpy(path, L"\\\\?\\");
        wcscat(path, wide);
    } else {
        path[0] = 0;
    }
    sqlite3_free(wide);
    length = (int) wcslen(path);
    if (from) {
        /* Past the server's name and the share's: the root is the share's. */
        int server = from;
        while (server < length && path[server] != L'\\') server++;
        root = server + 1;
        while (root < length && path[root] != L'\\') root++;
        if (server >= length || root >= length) root = -1;
    } else if (length > 6) {
        WCHAR drive[4] = { path[4], L':', L'\\', 0 };
        if (GetDriveTypeW(drive) == DRIVE_REMOTE) root = 6;
    }
    for (slash = length - 1; root >= 0 && slash > root; slash--) {
        if (path[slash] == L'\\') {
            last = slash;
            break;
        }
    }
    if (root >= 0 && last < 0) last = root;
    if (root >= 0) {
        for (int at = root; at <= last; at++) if (path[at] == L'\\') levels++;
    }
    if (levels > 0 && !(holds = sqlite3_malloc64((sqlite3_uint64) levels * sizeof *holds))) *missed = 1;
    if (holds) {
        for (int at = root; at <= last; at++) {
            WCHAR kept;
            HANDLE handle;
            int end;
            if (path[at] != L'\\') continue;
            /* The root keeps its backslash; a folder below it is named without one. */
            end = at == root ? at + 1 : at;
            kept = path[end];
            path[end] = 0;
            handle = hold_folder(path);
            path[end] = kept;
            if (handle == INVALID_HANDLE_VALUE) *missed = 1;
            else holds[(*held)++] = handle;
        }
        if (*held == 0) {
            sqlite3_free(holds);
            holds = 0;
        }
    } else if (levels > 0) {
        *missed = 1;
    }
    sqlite3_free(path);
    return holds;
}

/* The win32 VFS's methods for a database whose folders are held, with
 * xClose replaced (held_close), one copy for each set it hands out. */
static sqlite3_io_methods held_methods[2];
static const sqlite3_io_methods *held_from[2];

/* Closes the database, then lets go of the folders held for it. */
static int held_close(sqlite3_file *file) {
    const sqlite3_io_methods *original = 0;
    HANDLE handle = handle_of(file), *holds = 0;
    int held = 0;
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    for (int at = 0; at < 2; at++) if (file->pMethods == &held_methods[at]) original = held_from[at];
    for (int slot = 0; slot < beside_database_room && handle != INVALID_HANDLE_VALUE; slot++) {
        struct beside_database *entry = &beside_databases[slot];
        if (entry->held && entry->handle == handle) {
            holds = entry->holds;
            held = entry->held;
            entry->holds = 0;
            entry->held = 0;
        }
    }
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
    file->pMethods = original;
    {
        int rc = original ? original->xClose(file) : SQLITE_OK;
        let_holds_go(holds, held);
        return rc;
    }
}

/* Has the database open in file let go of its folders when it is closed;
 * 0 where it cannot. */
static int close_lets_go(sqlite3_file *file) {
    int slot = -1;
    if (!file->pMethods || !file->pMethods->xClose) return 0;
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    for (int at = 0; at < 2 && slot < 0; at++) if (held_from[at] == file->pMethods) slot = at;
    for (int at = 0; at < 2 && slot < 0; at++) {
        if (held_from[at]) continue;
        held_methods[at] = *file->pMethods;
        held_methods[at].xClose = held_close;
        held_from[at] = file->pMethods;
        slot = at;
    }
    if (slot >= 0) file->pMethods = &held_methods[slot];
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
    return slot >= 0;
}

/*
 * A file at the name of a database's journal or log that the beside rule does
 * not admit (another account's, a link, a second name where others can add
 * files) is replaced instead of refused when it holds nothing SQLite would
 * recover, so that it does not
 * stop the database's edits. Each one replaced is
 * named, with its owner, by sqlite_explorer_beside_replaced(). A journal or
 * log that holds what SQLite would recover stays refused, as does one another
 * process has open, one this account may not remove, and one the name no
 * longer leads to.
 */
static HANDLE WINAPI beside_create_file(LPCWSTR path, DWORD access, DWORD share, LPSECURITY_ATTRIBUTES attributes,
    DWORD disposition, DWORD how, HANDLE template_file);

/* The SID at sid as text (S-1-5-21-...), in room bytes of text. */
static void sid_text(const unsigned char *sid, char *text, int room) {
    sqlite3_uint64 authority = 0;
    int length = 0;
    if (!sid) {
        sqlite3_snprintf(room, text, "an owner that could not be read");
        return;
    }
    for (int byte = 2; byte < 8; byte++) authority = authority << 8 | sid[byte];
    sqlite3_snprintf(room, text, "S-%d-%llu", sid[0], authority);
    for (int at = 0; at < sid[1]; at++) {
        while (length < room - 1 && text[length]) length++;
        sqlite3_snprintf(room - length, text + length, "-%lu", little32(sid + 8 + 4 * at));
    }
}

/* A line for sqlite_explorer_beside_replaced: the whole name and the owner's SID. */
static void note_replaced(const char *name, const unsigned char *owner) {
    char owner_text[200];
    sid_text(owner, owner_text, sizeof owner_text);
    note_replaced_line(name, 0, owner_text);
}

/* length bytes at offset of the file open at handle, read without depending
 * on its file pointer; 1 where all were read. */
static int read_at(HANDLE handle, sqlite3_uint64 offset, void *into, DWORD length) {
    OVERLAPPED at;
    DWORD got = 0;
    for (unsigned at_byte = 0; at_byte < sizeof at; at_byte++) ((unsigned char *) &at)[at_byte] = 0;
    at.Offset = (DWORD) offset;
    at.OffsetHigh = (DWORD) (offset >> 32);
    return ReadFile(handle, into, length, &got, &at) && got == length;
}

/*
 * Whether the file open at handle holds what SQLite would recover from it:
 * a journal whose first byte is not 0 (pager hasHotJournal), a log whose
 * header and first frame both pass their checksums (walIndexRecover). A file
 * that cannot be read is taken to hold something.
 */
static int holds_recovery(HANDLE handle, int log) {
    unsigned char header[32], frame[24], *page;
    unsigned long sums[2] = { 0, 0 }, magic, size;
    LARGE_INTEGER length;
    int big, valid;
    if (!GetFileSizeEx(handle, &length)) return 1;
    if (!log) {
        if (length.QuadPart == 0) return 0;
        return !read_at(handle, 0, header, 1) || header[0] != 0;
    }
    if (length.QuadPart < 32 + 24) return 0;
    if (!read_at(handle, 0, header, 32)) return 1;
    magic = big32(header);
    size = big32(header + 8);
    if ((magic & ~1UL) != 0x377f0682UL || big32(header + 4) != 3007000UL || size < 512 || size > 65536 || (size & (size - 1))) return 0;
    big = (int) (magic & 1);
    log_checksum(big, header, 24, sums);
    if (sums[0] != big32(header + 24) || sums[1] != big32(header + 28)) return 0;
    if (length.QuadPart < 32 + 24 + (LONGLONG) size) return 0;
    if (!read_at(handle, 32, frame, 24)) return 1;
    if (big32(frame) == 0) return 0;
    for (int at = 0; at < 8; at++) if (frame[8 + at] != header[16 + at]) return 0;
    if (!(page = sqlite3_malloc((int) size))) return 1;
    if (!read_at(handle, 56, page, (DWORD) size)) {
        valid = 1;
    } else {
        log_checksum(big, frame, 8, sums);
        log_checksum(big, page, (unsigned) size, sums);
        valid = sums[0] == big32(frame + 16) && sums[1] == big32(frame + 20);
    }
    sqlite3_free(page);
    return valid;
}

/* Whether a file refused for reason, open at handle, may be replaced. */
static int replaceable(int reason, HANDLE handle, int log) {
    if (reason != REFUSED_OWNER && reason != REFUSED_SECOND_NAME && reason != REFUSED_LINK && reason != REFUSED_WRITERS
        && !(reason == REFUSED_NOT_FILE && on_a_link(handle))) return 0;
    return !holds_recovery(handle, log);
}

/*
 * Replaces the file at name that was judged open as the file numbered index
 * on the volume numbered serial: opened again by name, without following a
 * link, for removal; another process's handle on it that does not share its
 * removal refuses that open, and so leaves it as it is. Taken only where it
 * is the file judged, renamed through that handle to a name of its own beside
 * it, so that the name is free at once, and removed through it. 1 where the
 * name is free.
 */
static int replace_refused(const char *name, unsigned serial, sqlite3_uint64 index) {
    int chars = MultiByteToWideChar(CP_UTF8, 0, name, -1, 0, 0), replaced = 0;
    WCHAR *wide = chars > 1 ? sqlite3_malloc64((sqlite3_uint64) chars * sizeof(WCHAR)) : 0;
    HANDLE at = INVALID_HANDLE_VALUE;
    unsigned its_serial = 0;
    sqlite3_uint64 its_index = 0;
    if (!wide || MultiByteToWideChar(CP_UTF8, 0, name, -1, wide, chars) != chars || !real_create_file) {
        sqlite3_free(wide);
        return 0;
    }
    /* Through the same call the VFS makes files with. */
    at = real_create_file(wide, DELETE | FILE_READ_ATTRIBUTES | READ_CONTROL, FILE_SHARE_READ | FILE_SHARE_WRITE, 0,
        OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS, 0);
    if (at != INVALID_HANDLE_VALUE && read_file_index(at, &its_serial, &its_index) && its_serial == serial && its_index == index) {
        unsigned char random[8];
        DWORD size = (DWORD) (sizeof(FILE_RENAME_INFO) + ((sqlite3_uint64) chars + 40) * sizeof(WCHAR));
        FILE_RENAME_INFO *aside = sqlite3_malloc64(size);
        beside_security security;
        const unsigned char *owner = 0;
        int kept_security = read_security(at, &security);
        if (kept_security) owner = security_owner(&security);
        if (aside) {
            int length = 0;
            for (DWORD byte = 0; byte < size; byte++) ((unsigned char *) aside)[byte] = 0;
            sqlite3_randomness((int) sizeof random, random);
            for (; wide[length]; length++) aside->FileName[length] = wide[length];
            for (const char *suffix = ".sqlite-explorer-"; *suffix; suffix++) aside->FileName[length++] = (WCHAR) *suffix;
            for (int byte = 0; byte < 8; byte++) {
                aside->FileName[length++] = (WCHAR) "0123456789abcdef"[random[byte] >> 4];
                aside->FileName[length++] = (WCHAR) "0123456789abcdef"[random[byte] & 15];
            }
            for (const char *suffix = ".replaced"; *suffix; suffix++) aside->FileName[length++] = (WCHAR) *suffix;
            aside->FileNameLength = (DWORD) (length * sizeof(WCHAR));
            if (SetFileInformationByHandle(at, FileRenameInfo, aside, size)) {
                FILE_DISPOSITION_INFO gone = { TRUE };
                SetFileInformationByHandle(at, FileDispositionInfo, &gone, sizeof gone);
                note_replaced(name, owner);
                replaced = 1;
            }
            sqlite3_free(aside);
        }
        if (kept_security) sqlite3_free(security.bytes);
    }
    if (at != INVALID_HANDLE_VALUE) CloseHandle(at);
    sqlite3_free(wide);
    return replaced;
}

/* An empty journal at name, made as SQLite makes one (with its database's
 * list), where SQLite only looks at the name: so that it finds a journal of
 * this account's that holds nothing, as it would have found none. */
static void make_empty_beside(const char *name) {
    int chars = MultiByteToWideChar(CP_UTF8, 0, name, -1, 0, 0);
    WCHAR *wide = chars > 1 ? sqlite3_malloc64((sqlite3_uint64) chars * sizeof(WCHAR)) : 0;
    HANDLE made;
    if (wide && MultiByteToWideChar(CP_UTF8, 0, name, -1, wide, chars) == chars) {
        made = beside_create_file(wide, GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, 0, CREATE_NEW,
            FILE_ATTRIBUTE_NORMAL, 0);
        if (made != INVALID_HANDLE_VALUE) CloseHandle(made);
    }
    sqlite3_free(wide);
}

/*
 * The copy (sqlite_explorer_copy_open): the whole name of the database it
 * opened to copy into, for as long as that connection is open. SQLite
 * recovers from a journal beside it only as the extension host lets SQLite
 * recover from one (recovery_refused).
 */
static char *copy_database;

/* The thread whose open of that journal to recover from it is under way, or
 * 0; and the error of the last of its CreateFileW calls that failed. */
static volatile LONG recovery_thread;
static DWORD recovery_error;

/* Set for a thread while it opens a super-journal, or a journal one lists
 * (beside_open): a link at that name is then opened as itself, and refused. */
static DWORD opened_as_itself = TLS_OUT_OF_INDEXES;

static const unsigned char journal_magic[8] = { 0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7 };

/* Whether the length bytes at text are UTF-8 that a decoder reads back as the same bytes. */
static int plain_utf8(const unsigned char *text, unsigned long length) {
    unsigned long at = 0, need, code, least;
    while (at < length) {
        unsigned char lead = text[at];
        if (lead < 0x80) {
            at++;
            continue;
        }
        if (lead >= 0xc2 && lead <= 0xdf) need = 1, code = lead & 0x1f, least = 0x80;
        else if (lead >= 0xe0 && lead <= 0xef) need = 2, code = lead & 0x0f, least = 0x800;
        else if (lead >= 0xf0 && lead <= 0xf4) need = 3, code = lead & 0x07, least = 0x10000;
        else return 0;
        if (length - at - 1 < need) return 0;
        for (unsigned long more = 1; more <= need; more++) {
            if ((text[at + more] & 0xc0) != 0x80) return 0;
            code = code << 6 | (text[at + more] & 0x3f);
        }
        if (code < least || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return 0;
        at += need + 1;
    }
    return 1;
}

static int win32_separator(char c) {
    return c == '\\' || c == '/';
}

/* The length of the folder part of path, of length bytes, as Node's
 * path.win32.dirname gives it; 0 where it gives ".". */
static unsigned long win32_dirname(const char *path, unsigned long length) {
    long root_end = -1, offset = 0, end = -1;
    int matched_slash = 1;
    if (length == 0) return 0;
    if (length == 1) return win32_separator(path[0]) ? 1 : 0;
    if (win32_separator(path[0])) {
        root_end = offset = 1;
        if (win32_separator(path[1])) {
            unsigned long j = 2, last = 2;
            while (j < length && !win32_separator(path[j])) j++;
            if (j < length && j != last) {
                last = j;
                while (j < length && win32_separator(path[j])) j++;
                if (j < length && j != last) {
                    last = j;
                    while (j < length && !win32_separator(path[j])) j++;
                    if (j == length) return length;
                    if (j != last) root_end = offset = (long) j + 1;
                }
            }
        }
    } else if (((path[0] >= 'A' && path[0] <= 'Z') || (path[0] >= 'a' && path[0] <= 'z')) && path[1] == ':') {
        root_end = offset = length > 2 && win32_separator(path[2]) ? 3 : 2;
    }
    for (long at = (long) length - 1; at >= offset; at--) {
        if (win32_separator(path[at])) {
            if (!matched_slash) {
                end = at;
                break;
            }
        } else {
            matched_slash = 0;
        }
    }
    if (end == -1) {
        if (root_end == -1) return 0;
        end = root_end;
    }
    return (unsigned long) end;
}

static int hex_digit(char c) {
    return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
}

/*
 * Whether name, of length bytes, read from the journal beside the database
 * whose whole name is database, is a super-journal that a commit in the
 * database's own folder could have made and that is not there, as the
 * extension host tells (namesMissingSuperJournal in src/pagedWritableSave.ts):
 * its folder is the database's (path.win32.dirname of both, the database as
 * the host spells it, without the \\?\ path.toNamespacedPath adds), it ends
 * in "-mj", six hex digits, "9" and two hex digits, either case, and Node's
 * stat of it would fail with ENOENT (libuv's reading of these errors).
 */
static int missing_super_journal(const char *name, unsigned long length, const char *database) {
    char *spelled, *path = 0;
    unsigned long spelled_length = 0, folder, at;
    int unc, found = 0;
    WCHAR *wide = 0;
    HANDLE handle;
    DWORD error;
    for (at = 0; at < length; at++) if (!name[at]) return 0;
    if (length < 12 || name[length - 12] != '-' || (name[length - 11] | 0x20) != 'm' || (name[length - 10] | 0x20) != 'j'
        || name[length - 3] != '9') return 0;
    for (at = length - 9; at < length; at++) if (!hex_digit(name[at])) return 0;
    spelled = starts_with(database, "\\\\?\\UNC\\") ? sqlite3_mprintf("\\\\%s", database + 8)
        : sqlite3_mprintf("%s", starts_with(database, "\\\\?\\") ? database + 4 : database);
    if (!spelled) return 0;
    while (spelled[spelled_length]) spelled_length++;
    unc = spelled_length > 2 && spelled[0] == '\\' && spelled[1] == '\\';
    folder = win32_dirname(spelled, spelled_length);
    if (folder > (unc ? 2u : 0u) && win32_dirname(name, length) == folder) {
        for (at = 0; at < folder && name[at] == spelled[at]; at++) {}
        if (at == folder) {
            /* As path.toNamespacedPath spells what Node resolves the name to:
             * the folder, a separator, and what follows the name's last one. */
            for (at = length; at > 0 && !win32_separator(name[at - 1]); at--) {}
            path = sqlite3_mprintf(unc ? "\\\\?\\UNC\\%.*s%s%.*s" : "\\\\?\\%.*s%s%.*s",
                (int) (unc ? folder - 2 : folder), unc ? spelled + 2 : spelled,
                win32_separator(spelled[folder - 1]) ? "" : "\\", (int) (length - at), name + at);
        }
    }
    sqlite3_free(spelled);
    if (path) wide = wide_name(path);
    sqlite3_free(path);
    if (!wide) return 0;
    handle = real_create_file(wide, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, 0,
        OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, 0);
    error = GetLastError();
    sqlite3_free(wide);
    if (handle != INVALID_HANDLE_VALUE) {
        CloseHandle(handle);
        return 0;
    }
    switch (error) {
        case ERROR_BAD_PATHNAME: case ERROR_DIRECTORY: case ERROR_ENVVAR_NOT_FOUND: case ERROR_FILE_NOT_FOUND:
        case ERROR_INVALID_NAME: case ERROR_INVALID_DRIVE: case ERROR_INVALID_REPARSE_DATA: case ERROR_MOD_NOT_FOUND:
        case ERROR_PATH_NOT_FOUND:
            found = 1;
            break;
        default:
            break;
    }
    return found;
}

/*
 * Whether the journal open at handle, beside the database whose whole name is
 * database, holds what the extension host does not let SQLite recover from
 * (assertJournalRecoverable and superJournalRecordBeside in
 * src/pagedWritableSave.ts): in its last 16 bytes, a length that is not 0 and
 * fits in the file before them and SQLite's magic, unless the name before
 * them is at most 4096 bytes of UTF-8 and names a super-journal missing from
 * the database's folder (missing_super_journal). The record decides whatever
 * the file's first byte is by now: SQLite, which found it to be recovered
 * from at an open before this one, reads the record all the same.
 * The record's checksum is not read. A file that cannot be read up to its
 * record holds none; a name that cannot be read is refused.
 */
static int recovery_refused(HANDLE handle, const char *database) {
    LARGE_INTEGER size;
    unsigned char tail[16];
    unsigned long length;
    char *name;
    int refused = 1;
    if (!GetFileSizeEx(handle, &size) || size.QuadPart <= 16) return 0;
    if (!read_at(handle, (sqlite3_uint64) size.QuadPart - 16, tail, 16)) return 0;
    length = big32(tail);
    if (length == 0 || (LONGLONG) length > size.QuadPart - 16) return 0;
    for (int at = 0; at < 8; at++) if (tail[8 + at] != journal_magic[at]) return 0;
    if (length > 4096) return 1;
    if (!(name = sqlite3_malloc((int) length + 1))) return 1;
    if (read_at(handle, (sqlite3_uint64) size.QuadPart - 16 - length, name, length)) {
        name[length] = 0;
        refused = !plain_utf8((const unsigned char *) name, length) || !missing_super_journal(name, length, database);
    }
    sqlite3_free(name);
    return refused;
}

static int beside_open(sqlite3_vfs *vfs, sqlite3_filename name, sqlite3_file *file, int flags, int *out) {
    HANDLE *holds = 0;
    int held = 0, missed = 0, rc, reason;
    /* SQLite's open of the journal of the database a copy writes into, to recover from it (pagerSharedLock). */
    int recovering = name && copy_database && (flags & SQLITE_OPEN_MAIN_JOURNAL) && (flags & SQLITE_OPEN_READWRITE)
        && !(flags & SQLITE_OPEN_CREATE) && same_text(sqlite3_filename_database(name), copy_database);
    /* Before the database is opened, so that it is opened through them. */
    if (name && (flags & SQLITE_OPEN_MAIN_DB)) holds = hold_folders(name, &held, &missed);
    if (recovering) {
        recovery_error = 0;
        InterlockedExchange(&recovery_thread, (LONG) GetCurrentThreadId());
    }
    if (flags & SQLITE_OPEN_SUPER_JOURNAL) TlsSetValue(opened_as_itself, (void *) 1);
    rc = beside_base->xOpen(vfs, name, file, flags, out);
    if (flags & SQLITE_OPEN_SUPER_JOURNAL) TlsSetValue(opened_as_itself, 0);
    if (recovering) InterlockedExchange(&recovery_thread, 0);
    if (!name || !(flags & (SQLITE_OPEN_MAIN_DB | BESIDE_KINDS))) return rc;
    if (rc != SQLITE_OK) {
        let_holds_go(holds, held);
        /* The win32 VFS follows a link; one it could not open is named as one. */
        if ((flags & BESIDE_KINDS) && name_is_link(name)) note_refusal(REFUSED_LINK, name, 0);
        /* Another process has it open to write. */
        else if (recovering && recovery_error == ERROR_SHARING_VIOLATION) note_refusal(REFUSED_NOT_RECOVERED, name, 0);
        return rc;
    }
    if (flags & SQLITE_OPEN_MAIN_DB) {
        if (path_refusal(handle_of(file), name)) {
            close_unused(file);
            let_holds_go(holds, held);
            return SQLITE_CANTOPEN;
        }
        if (held && !close_lets_go(file)) {
            let_holds_go(holds, held);
            holds = 0;
            held = 0;
            missed = 1;
        }
        if (missed) note_folders_unheld(name);
        /* Without its entry the files beside it would go unchecked. */
        /* The win32 VFS opens a database it may not write read-only, and says so in *out. */
        const int writable = out ? (*out & SQLITE_OPEN_READWRITE) != 0 : (flags & SQLITE_OPEN_READWRITE) != 0;
        if ((rc = note_database(name, file, holds, held, writable)) != SQLITE_OK) {
            close_unused(file);
            let_holds_go(holds, held);
        }
        return rc;
    }
    reason = file_refusal(handle_of(file), name, flags & SQLITE_OPEN_SUPER_JOURNAL ? 0 : sqlite3_filename_database(name));
    if (!reason && recovering && recovery_refused(handle_of(file), copy_database)) {
        note_refusal(REFUSED_NOT_RECOVERED, name, 0);
        close_unused(file);
        return SQLITE_CANTOPEN;
    }
    if (!reason) return rc;
    if ((flags & (SQLITE_OPEN_MAIN_JOURNAL | SQLITE_OPEN_WAL)) && replaceable(reason, handle_of(file), (flags & SQLITE_OPEN_WAL) != 0)) {
        unsigned serial = 0;
        sqlite3_uint64 index = 0;
        int numbered = read_file_index(handle_of(file), &serial, &index);
        /* SQLite's handle shares no removal: closed before the file is replaced. */
        close_unused(file);
        if (numbered && replace_refused(name, serial, index)) {
            /* SQLite only looks at a journal it does not make (its check for one to recover). */
            if (!(flags & SQLITE_OPEN_CREATE)) make_empty_beside(name);
            if ((rc = beside_base->xOpen(vfs, name, file, flags, out)) != SQLITE_OK) return rc;
            reason = file_refusal(handle_of(file), name, sqlite3_filename_database(name));
            if (!reason) return rc;
        }
    }
    note_refusal(reason, name, 0);
    close_unused(file);
    return SQLITE_CANTOPEN;
}

/* path after its "\\?\", or a network path from its server's name on. */
static const char *after_prefix(const char *path, int *network) {
    *network = starts_with(path, "\\\\?\\UNC\\");
    if (*network) return path + 8;
    if (starts_with(path, "\\\\?\\")) return path + 4;
    *network = win32_separator(path[0]) && win32_separator(path[1]);
    return *network ? path + 2 : path;
}

/* The length of path up to its last separator and with it; 0 without one. */
static int folder_length(const char *path) {
    int length = 0;
    for (int at = 0; path[at]; at++) if (win32_separator(path[at])) length = at + 1;
    return length;
}

/*
 * What name is to the databases opened through this VFS: 2, the journal or
 * log of one; 1, another name in the folder of one, whichever the case of its
 * letters and the separator before the name; 0, neither.
 */
static int beside_known(const char *name) {
    int network, its_network, known = 0;
    const char *plain = after_prefix(name, &network);
    int folder = folder_length(plain);
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    for (int slot = 0; slot < beside_database_room && known < 2; slot++) {
        const char *database = beside_databases[slot].name, *its;
        int length = 0;
        if (!database) continue;
        while (database[length]) length++;
        its = after_prefix(database, &its_network);
        if (starts_with(name, database) && (same_text(name + length, "-journal") || same_text(name + length, "-wal"))) known = 2;
        else if (folder && folder == folder_length(its) && network == its_network && sqlite3_strnicmp(plain, its, folder - 1) == 0) known = 1;
    }
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
    return known;
}

/*
 * SQLite looks up the journal and the log of a database, the super-journal a
 * journal's record names and the journals a super-journal lists. Each belongs
 * in the folder of a database opened through this VFS, and none is a link:
 * another name is not looked up, and the statement that met it fails.
 */
static int beside_access(sqlite3_vfs *vfs, const char *name, int flags, int *out) {
    int known = name && flags == SQLITE_ACCESS_EXISTS ? beside_known(name) : 2;
    if (known == 2 || (known == 1 && !name_is_link(name))) return beside_base->xAccess(vfs, name, flags, out);
    note_refusal(REFUSED_ELSEWHERE, name, 0);
    return SQLITE_IOERR_ACCESS;
}

/* Whether database is the whole name of a database open through this VFS. */
static int database_known(const char *database) {
    int known = 0;
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    for (int slot = 0; slot < beside_database_room && !known; slot++) {
        known = database_still_open(&beside_databases[slot]) && same_text(beside_databases[slot].name, database);
    }
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
    return known;
}

/* The file at path, about to be made beside the database open through this
 * VFS whose whole name is database, made with that database's own list and
 * opened as SQLite asked (with the copy's functions below). */
static HANDLE give_database_list(LPCWSTR path, const char *database, DWORD access, DWORD share, DWORD how, int *outcome);

/* The length of "-journal", "-wal" or "-shm" where path, of length wide
 * characters, ends in one; else 0. */
static int beside_suffix(LPCWSTR path, int length) {
    static const char *const suffixes[] = { "-journal", "-wal", "-shm" };
    for (int kind = 0; kind < 3; kind++) {
        int size = 0, at = 0;
        while (suffixes[kind][size]) size++;
        if (length <= size) continue;
        while (at < size && path[length - size + at] == (WCHAR) suffixes[kind][at]) at++;
        if (at == size) return size;
    }
    return 0;
}

/*
 * The win32 VFS's "CreateFileW" while this VFS is registered. A journal, log
 * or log index SQLite is about to make beside a database open through this
 * VFS ("<whole name>-journal", "-wal", "-shm") holds that database's pages,
 * so it is made here with the database's own list, as a copy's are, and
 * SQLite gets that very file (give_database_list). Where the name is taken,
 * the file there is opened as it is: this open never makes the file itself,
 * so a name freed again is made once more with the list, and only
 * where the database has no list to give, or its list does not let this
 * account use the file as SQLite does, does SQLite make it with its folder's.
 * The log index is then checked as beside_open checks the journal; one not
 * used is closed, and the open fails with ERROR_ACCESS_DENIED, which the
 * shared-memory code reports as SQLITE_CANTOPEN.
 */
static HANDLE create_beside(LPCWSTR path, DWORD access, DWORD share, LPSECURITY_ATTRIBUTES attributes,
        DWORD disposition, DWORD how, HANDLE template_file, int *replaced) {
    HANDLE handle = INVALID_HANDLE_VALUE;
    char *name = 0, *database = 0;
    int length = 0, suffix = 0, index = 0, bytes, reason = 0, known = 0, making = 0, outcome = -1, closed = 0;
    if (path) {
        while (path[length]) length++;
        suffix = beside_suffix(path, length);
        index = suffix == 4 && path[length - 1] == L'm';
    }
    if (suffix) {
        bytes = WideCharToMultiByte(CP_UTF8, 0, path, -1, 0, 0, 0, 0);
        name = bytes > suffix + 1 ? sqlite3_malloc(bytes) : 0;
        database = bytes > suffix + 1 ? sqlite3_malloc(bytes) : 0;
        if (!name || !database || WideCharToMultiByte(CP_UTF8, 0, path, -1, name, bytes, 0, 0) != bytes) {
            /* Not told apart from a log index this VFS must check. */
            reason = -1;
        } else {
            for (int at = 0; at < bytes; at++) database[at] = name[at];
            database[bytes - 1 - suffix] = 0;
            known = database_known(database);
            /* SQLite asks for no security of its own; OPEN_EXISTING and TRUNCATE_EXISTING make nothing. */
            making = known && !attributes && disposition != OPEN_EXISTING && disposition != TRUNCATE_EXISTING;
        }
    }
    /* A link at the name of such a file is opened as itself, never followed:
     * the checks then name it, and nothing is made where it leads. */
    for (int attempt = 0; making && attempt < 4; attempt++) {
        handle = give_database_list(path, database, access, share, how, &outcome);
        if (outcome != 0) break;
        /* Taken: what is there is opened as it is, and never made by this open. */
        if (disposition == CREATE_NEW) {
            SetLastError(ERROR_FILE_EXISTS);
            break;
        }
        handle = real_create_file(path, access, share, attributes,
            disposition == CREATE_ALWAYS ? TRUNCATE_EXISTING : OPEN_EXISTING, how | FILE_FLAG_OPEN_REPARSE_POINT, template_file);
        if (handle != INVALID_HANDLE_VALUE || GetLastError() != ERROR_FILE_NOT_FOUND) break;
        /* Gone again before it was opened: SQLite tries the open again, as it does a shared one. */
        SetLastError(ERROR_SHARING_VIOLATION);
    }
    if (!making || outcome < 0) {
        handle = real_create_file(path, access, share, attributes, disposition,
            known ? how | FILE_FLAG_OPEN_REPARSE_POINT : how, template_file);
    }
    if (!index) {
        reason = 0;
    } else if (reason == 0 && known) {
        if (handle == INVALID_HANDLE_VALUE) {
            if (name_is_link(name)) note_refusal(REFUSED_LINK, database, "-shm");
        } else if ((reason = file_refusal(handle, name, database)) != 0) {
            unsigned serial = 0;
            sqlite3_uint64 number = 0;
            /* A log index holds nothing to recover; one another process has open stays. */
            if (replaced && (reason == REFUSED_OWNER || reason == REFUSED_SECOND_NAME || reason == REFUSED_LINK
                    || reason == REFUSED_WRITERS || (reason == REFUSED_NOT_FILE && on_a_link(handle)))
                && read_file_index(handle, &serial, &number)) {
                CloseHandle(handle);
                handle = INVALID_HANDLE_VALUE;
                closed = 1;
                if (replace_refused(name, serial, number)) {
                    *replaced = 1;
                    reason = 0;
                }
            }
            if (reason) note_refusal(reason, database, "-shm");
        }
    }
    sqlite3_free(name);
    sqlite3_free(database);
    if (reason && handle != INVALID_HANDLE_VALUE) {
        CloseHandle(handle);
        handle = INVALID_HANDLE_VALUE;
        closed = 1;
    }
    if (reason && closed) SetLastError(reason < 0 ? ERROR_NOT_ENOUGH_MEMORY : ERROR_ACCESS_DENIED);
    return handle;
}

static HANDLE WINAPI beside_create_file(LPCWSTR path, DWORD access, DWORD share, LPSECURITY_ATTRIBUTES attributes,
        DWORD disposition, DWORD how, HANDLE template_file) {
    int replaced = 0;
    /* A copy's journal opened to recover from it (beside_open) is shared with
     * no writer, so that what recovery_refused reads in it stays as read for
     * as long as SQLite has it open. */
    int recovering = recovery_thread != 0 && (DWORD) recovery_thread == GetCurrentThreadId();
    HANDLE handle;
    if (recovering) share &= ~(DWORD) FILE_SHARE_WRITE;
    if (TlsGetValue(opened_as_itself)) how |= FILE_FLAG_OPEN_REPARSE_POINT;
    handle = create_beside(path, access, share, attributes, disposition, how, template_file, &replaced);
    if (recovering && handle == INVALID_HANDLE_VALUE) {
        DWORD error = GetLastError();
        recovery_error = error;
        SetLastError(error);
    }
    /* A log index replaced: its name is free, and it is opened again as SQLite asked, once. */
    if (replaced) handle = create_beside(path, access, share, attributes, disposition, how, template_file, 0);
    return handle;
}

static void register_beside_vfs(void) {
    sqlite3_vfs *base = sqlite3_vfs_find(0);
    HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
    if (beside_base || !base || base == &beside_vfs || !base->zName || !starts_with(base->zName, "win32")
        || base->iVersion < 3 || !base->xGetSystemCall || !base->xSetSystemCall || !ntdll) return;
    real_create_file = (create_file_call) base->xGetSystemCall(base, "CreateFileW");
    security_of = (nt_security_call) (sqlite3_syscall_ptr) GetProcAddress(ntdll, "NtQuerySecurityObject");
    if (!real_create_file || !security_of) return;
    if (opened_as_itself == TLS_OUT_OF_INDEXES && (opened_as_itself = TlsAlloc()) == TLS_OUT_OF_INDEXES) return;
    /* A build without mutexes hands an extension none, and runs one thread. */
    folder_lock = sqlite3_api->mutex_alloc ? sqlite3_mutex_alloc(SQLITE_MUTEX_FAST) : 0;
    authz_lock = sqlite3_api->mutex_alloc ? sqlite3_mutex_alloc(SQLITE_MUTEX_FAST) : 0;
    if ((!folder_lock || !authz_lock) && sqlite3_api->xthreadsafe && sqlite3_threadsafe()) return;
    read_own_accounts(ntdll);
    /* Field by field, as register_folder_vfs does. */
    beside_vfs.iVersion = base->iVersion;
    beside_vfs.szOsFile = base->szOsFile;
    beside_vfs.mxPathname = base->mxPathname;
    beside_vfs.zName = "win32-sqlite-explorer";
    beside_vfs.pAppData = base->pAppData;
    beside_vfs.xOpen = beside_open;
    beside_vfs.xDelete = base->xDelete;
    beside_vfs.xAccess = beside_access;
    beside_vfs.xFullPathname = base->xFullPathname;
    beside_vfs.xDlOpen = base->xDlOpen;
    beside_vfs.xDlError = base->xDlError;
    beside_vfs.xDlSym = base->xDlSym;
    beside_vfs.xDlClose = base->xDlClose;
    beside_vfs.xRandomness = base->xRandomness;
    beside_vfs.xSleep = base->xSleep;
    beside_vfs.xCurrentTime = base->xCurrentTime;
    beside_vfs.xGetLastError = base->xGetLastError;
    beside_vfs.xCurrentTimeInt64 = base->xCurrentTimeInt64;
    beside_vfs.xSetSystemCall = base->xSetSystemCall;
    beside_vfs.xGetSystemCall = base->xGetSystemCall;
    beside_vfs.xNextSystemCall = base->xNextSystemCall;
    beside_base = base;
    if (sqlite3_vfs_register(&beside_vfs, 1) != SQLITE_OK) {
        beside_base = 0;
        return;
    }
    base->xSetSystemCall(base, "CreateFileW", (sqlite3_syscall_ptr) beside_create_file);
}
#endif

#if defined(_WIN32)
/*
 * sqlite_explorer_folder_where(was_at, serial, index): the path of the folder
 * whose identity was recorded as serial:index (as Node's stat gives it on
 * Windows: the volume's serial number and the 64-bit file index), wherever it
 * is on the volume was_at is on now; NULL where no folder with that identity
 * is there. was_at is the folder's path when it was recorded and need not
 * exist any longer: only its volume is used. The folder's handle is closed
 * before the answer is given, since an open handle keeps the folders above it
 * from being renamed. The caller checks the answer with a stat of its own.
 */
static void folder_where(sqlite3_context *context, int argc, sqlite3_value **argv) {
    WCHAR *wide, volume[1024], *found = 0, *shown;
    HANDLE hint, folder;
    BY_HANDLE_FILE_INFORMATION about;
    FILE_ID_DESCRIPTOR id;
    DWORD length, written;
    sqlite3_uint64 index;
    DWORD serial;
    char *text;
    int bytes, ok;
    (void) argc;
    if (sqlite3_value_type(argv[0]) != SQLITE_TEXT || sqlite3_value_type(argv[1]) != SQLITE_INTEGER
        || sqlite3_value_type(argv[2]) != SQLITE_INTEGER) {
        sqlite3_result_error(context, "sqlite_explorer_folder_where takes a path and two integers", -1);
        return;
    }
    serial = (DWORD) sqlite3_value_int64(argv[1]);
    index = (sqlite3_uint64) sqlite3_value_int64(argv[2]);
    wide = wide_name((const char *) sqlite3_value_text(argv[0]));
    if (!wide) {
        sqlite3_result_error_nomem(context);
        return;
    }
    ok = GetVolumePathNameW(wide, volume, sizeof volume / sizeof volume[0]);
    sqlite3_free(wide);
    if (!ok) return;
    hint = CreateFileW(volume, 0, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, 0, OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS, 0);
    if (hint == INVALID_HANDLE_VALUE) return;
    memset(&id, 0, sizeof id);
    id.dwSize = sizeof id;
    id.Type = FileIdType;
    id.FileId.QuadPart = (LONGLONG) index;
    folder = OpenFileById(hint, &id, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, 0,
        FILE_FLAG_BACKUP_SEMANTICS);
    CloseHandle(hint);
    if (folder == INVALID_HANDLE_VALUE) return;
    /* The same volume and file, and a folder. */
    ok = GetFileInformationByHandle(folder, &about) && about.dwVolumeSerialNumber == serial
        && (((sqlite3_uint64) about.nFileIndexHigh << 32) | about.nFileIndexLow) == index
        && (about.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
    length = ok ? GetFinalPathNameByHandleW(folder, 0, 0, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS) : 0;
    found = length > 0 ? sqlite3_malloc64((sqlite3_uint64) length * sizeof(WCHAR)) : 0;
    written = found ? GetFinalPathNameByHandleW(folder, found, length, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS) : 0;
    CloseHandle(folder);
    if (!found || written == 0 || written >= length) {
        sqlite3_free(found);
        if (ok && length > 0 && !found) sqlite3_result_error_nomem(context);
        return;
    }
    /* \\?\C:\... as C:\..., and \\?\UNC\server\share\... as \\server\share\... */
    shown = found;
    if (written >= 8 && found[0] == L'\\' && found[1] == L'\\' && found[2] == L'?' && found[3] == L'\\'
        && found[4] == L'U' && found[5] == L'N' && found[6] == L'C' && found[7] == L'\\') {
        shown = found + 6;
        shown[0] = L'\\';
    } else if (written >= 4 && found[0] == L'\\' && found[1] == L'\\' && found[2] == L'?' && found[3] == L'\\') {
        shown = found + 4;
    }
    bytes = WideCharToMultiByte(CP_UTF8, 0, shown, -1, 0, 0, 0, 0);
    text = bytes > 0 ? sqlite3_malloc(bytes) : 0;
    if (text && WideCharToMultiByte(CP_UTF8, 0, shown, -1, text, bytes, 0, 0) == bytes) {
        sqlite3_result_text(context, text, -1, sqlite3_free);
    } else {
        sqlite3_free(text);
        sqlite3_result_error_nomem(context);
    }
    sqlite3_free(found);
}
#endif

#ifdef _WIN32
__declspec(dllexport)
#endif
int sqlite3_sqliteexplorerfile_init(sqlite3 *db, char **error, const sqlite3_api_routines *api) {
    SQLITE_EXTENSION_INIT2(api);
    (void) error;
#if defined(_WIN32)
    register_beside_vfs();
#else
    register_folder_vfs();
#endif
    int rc = sqlite3_create_function_v2(db, "sqlite_explorer_opened_file", 0,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, opened_file_identity, 0, 0, 0);
#if defined(_WIN32)
    if (rc == SQLITE_OK && beside_base) rc = sqlite3_create_function_v2(db, "sqlite_explorer_refused_file", 0,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, refused_file, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_folder_where", 3,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, folder_where, 0, 0, 0);
    if (rc == SQLITE_OK && beside_base) rc = sqlite3_create_function_v2(db, "sqlite_explorer_folders_unheld", 0,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, folders_unheld, 0, 0, 0);
    if (rc == SQLITE_OK && beside_base) rc = sqlite3_create_function_v2(db, "sqlite_explorer_beside_replaced", 0,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, beside_replaced, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_hold_folders", 1,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, hold_folders_for, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_let_folders_go", 0,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, let_folders_go, 0, 0, 0);
#else
    if (rc == SQLITE_OK && folder_base) rc = register_beside_functions(db);
#endif
    if (rc == SQLITE_OK) rc = sqlite3_auto_extension((void (*)(void)) record_opened_file);
    /* The automatic extension stays registered, so the library stays loaded. */
    return rc == SQLITE_OK ? SQLITE_OK_LOAD_PERMANENTLY : rc;
}

/*
 * A copy into an existing database for a save (natives/write-lock.js), made
 * by this SQLite. sqlite_explorer_copy_open(path) opens the file read-write,
 * never creating it, and returns the file its handle is on as
 * sqlite_explorer_opened_file() does, before anything is read from it.
 * sqlite_explorer_copy_from(source) then copies the database at source into
 * it with SQLite's backup, in one step and so in one transaction on it, and
 * closes it. Only that script loads this entry point.
 */
static sqlite3 *copy_target;

static void copy_failed(sqlite3_context *context, sqlite3 *db, int rc) {
    sqlite3_result_error(context, db ? sqlite3_errmsg(db) : sqlite3_errstr(rc), -1);
    sqlite3_result_error_code(context, rc);
}

static void copy_open(sqlite3_context *context, int argc, sqlite3_value **argv) {
    const char *path = (const char *) sqlite3_value_text(argv[0]);
    int rc;
    (void) argc;
    sqlite3_close(copy_target);
    copy_target = 0;
#if defined(_WIN32)
    sqlite3_free(copy_database);
    copy_database = 0;
#endif
    if (!path) {
        sqlite3_result_error(context, "No database to copy into.", -1);
        return;
    }
    rc = sqlite3_open_v2(path, &copy_target, SQLITE_OPEN_READWRITE, 0);
#if defined(_WIN32)
    /* Its whole name, which the journal SQLite recovers from is beside (beside_open). */
    if (rc == SQLITE_OK && !(copy_database = copy_text(sqlite3_db_filename(copy_target, "main")))) {
        sqlite3_close(copy_target);
        copy_target = 0;
        sqlite3_result_error_nomem(context);
        return;
    }
#endif
    if (rc != SQLITE_OK) {
        copy_failed(context, copy_target, rc);
        sqlite3_close(copy_target);
        copy_target = 0;
        return;
    }
    if (read_opened_file(copy_target)) sqlite3_result_text(context, opened_file, -1, SQLITE_TRANSIENT);
}

#if defined(_WIN32)
/*
 * The files SQLite makes beside the target during the copy, its rollback
 * journal or, for a WAL database, its log and the log's index, hold the
 * database's pages, so they get the target's own access list: each one is
 * made here first with that list, cut off from what its folder hands down,
 * and SQLite then opens it as it is. Where that list does not let this
 * account remove the file, which SQLite does at the end, it gets one more
 * entry, first, that lets this account alone remove it. A name that is taken
 * is left as it is. Where a step fails SQLite makes the file itself, with
 * its folder's list.
 */
typedef LONG (WINAPI *security_query)(HANDLE, ULONG, void *, ULONG, ULONG *);

/* A file made here, by name and by identity. */
typedef struct {
    WCHAR *name;
    BY_HANDLE_FILE_INFORMATION identity;
} made_file;

/* 1 where the file at name was made with list, or with removable where list
 * does not let this account use it as SQLite does, or was there already. */
static int make_sidecar(const char *name, SECURITY_ATTRIBUTES *list, SECURITY_ATTRIBUTES *removable, made_file *kept) {
    int length = name ? MultiByteToWideChar(CP_UTF8, 0, name, -1, 0, 0) : 0;
    WCHAR *wide = length > 0 ? sqlite3_malloc64((sqlite3_uint64) length * sizeof(WCHAR)) : 0;
    HANDLE made, tried;
    int done = 0;
    if (!wide) return 0;
    if (MultiByteToWideChar(CP_UTF8, 0, name, -1, wide, length) != length) list = removable = 0;
    for (SECURITY_ATTRIBUTES *with = list; with && !done; with = with == list ? removable : 0) {
        /* A name that is taken, a link among them, is left as it is. */
        /* Through the same call the VFS makes files with. */
        made = (real_create_file ? real_create_file : CreateFileW)(wide, GENERIC_READ | GENERIC_WRITE | DELETE,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, with, CREATE_NEW,
            FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, 0);
        if (made == INVALID_HANDLE_VALUE) {
            done = GetLastError() == ERROR_FILE_EXISTS;
            break;
        }
        /* SQLite reads, writes and at last removes it; the list must let this account do all three. */
        tried = CreateFileW(wide, GENERIC_READ | GENERIC_WRITE | DELETE,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, 0, OPEN_EXISTING,
            FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, 0);
        /* And the file under the name is still the one made. */
        if (tried != INVALID_HANDLE_VALUE && !same_open_file(made, tried)) {
            CloseHandle(tried);
            tried = INVALID_HANDLE_VALUE;
        }
        if (tried != INVALID_HANDLE_VALUE) {
            CloseHandle(tried);
            done = 1;
            if (GetFileInformationByHandle(made, &kept->identity)) {
                kept->name = wide;
                wide = 0;
            }
        } else {
            /* Removed through the handle that made it, to be made again or by SQLite. */
            FILE_DISPOSITION_INFO gone = { TRUE };
            SetFileInformationByHandle(made, FileDispositionInfo, &gone, sizeof gone);
        }
        CloseHandle(made);
    }
    sqlite3_free(wide);
    return done;
}

/*
 * The list of descriptor (self-relative, its list only) with an entry first
 * that lets this account remove the file, which a list may not do where the
 * folder lets this account remove nothing: SQLite removes a journal, a log
 * and its index at the end. Nothing else is added. 0 where it cannot be made.
 */
static unsigned char *removable_by_this_account(const unsigned char *descriptor, unsigned long length) {
    unsigned long list = little32(descriptor + 16), size, entry = 8 + sid_length(own_account, SID_MOST), at = 0;
    unsigned char *made;
    if (entry == 8 || list < 20 || list > length || length - list < 8) return 0;
    size = little16(descriptor + list + 2);
    if (size < 8 || size > length - list || size + entry > 0xffff || little16(descriptor + list + 4) == 0xffff) return 0;
    if (!(made = sqlite3_malloc64(20 + size + entry))) return 0;
    /* The header, with no owner, group or audit list: the list follows it. */
    for (; at < 4; at++) made[at] = descriptor[at];
    made[2] &= (unsigned char) ~0x10; /* SE_SACL_PRESENT */
    for (; at < 20; at++) made[at] = 0;
    made[16] = 20;
    /* The list's header with its new size and count, then the entry, then the list's entries. */
    for (unsigned long byte = 0; byte < 8; byte++) made[20 + byte] = descriptor[list + byte];
    made[22] = (unsigned char) ((size + entry) & 0xff);
    made[23] = (unsigned char) ((size + entry) >> 8);
    made[24] = (unsigned char) ((little16(descriptor + list + 4) + 1) & 0xff);
    made[25] = (unsigned char) ((little16(descriptor + list + 4) + 1) >> 8);
    made[28] = 0; /* ACCESS_ALLOWED_ACE_TYPE */
    made[29] = 0;
    made[30] = (unsigned char) (entry & 0xff);
    made[31] = (unsigned char) (entry >> 8);
    made[32] = 0x00; made[33] = 0x00; made[34] = 0x01; made[35] = 0x00; /* DELETE */
    keep_sid(made + 36, own_account);
    for (unsigned long byte = 8; byte < size; byte++) made[20 + entry + byte] = descriptor[list + byte];
    return made;
}

/*
 * Removes a file made for the copy once the copy's connection is closed, if
 * it is still the same file, empty, and open nowhere else: SQLite opens these
 * files without letting them be removed, and a journal that holds anything is
 * left for SQLite. So a copy that failed before SQLite used them leaves none.
 */
static void remove_if_unused(made_file *kept) {
    BY_HANDLE_FILE_INFORMATION now;
    HANDLE file;
    if (!kept->name) return;
    file = CreateFileW(kept->name, DELETE | FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        0, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, 0);
    if (file != INVALID_HANDLE_VALUE) {
        if (GetFileInformationByHandle(file, &now)
            && now.dwVolumeSerialNumber == kept->identity.dwVolumeSerialNumber
            && now.nFileIndexHigh == kept->identity.nFileIndexHigh && now.nFileIndexLow == kept->identity.nFileIndexLow
            && now.nFileSizeHigh == 0 && now.nFileSizeLow == 0) {
            FILE_DISPOSITION_INFO gone = { TRUE };
            SetFileInformationByHandle(file, FileDispositionInfo, &gone, sizeof gone);
        }
        CloseHandle(file);
    }
    sqlite3_free(kept->name);
    kept->name = 0;
}

/*
 * The list of the database open at handle, for a file made beside it: in
 * list, self-relative and cut off from what its folder hands down, and in
 * removable the same with the entry removable_by_this_account adds (no
 * descriptor where that cannot be made). 1 where list was made, 2 where the
 * database has no list (it lets every account in, and a file beside it can
 * add nobody), 0 where it cannot be read. The caller frees both descriptors.
 */
static int database_lists(HANDLE handle, SECURITY_ATTRIBUTES *list, SECURITY_ATTRIBUTES *removable) {
    HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
    security_query query = ntdll ? (security_query) (sqlite3_syscall_ptr) GetProcAddress(ntdll, "NtQuerySecurityObject") : 0;
    unsigned char *descriptor = 0;
    ULONG needed = 0;
    list->lpSecurityDescriptor = removable->lpSecurityDescriptor = 0;
    if (!query || !handle || handle == INVALID_HANDLE_VALUE
        /* DACL_SECURITY_INFORMATION; the first call says how long it is. */
        || query(handle, 4, 0, 0, &needed) >= 0 || needed < 20
        || !(descriptor = sqlite3_malloc64(needed))
        || query(handle, 4, descriptor, needed, &needed) < 0
        /* A self-relative descriptor: its control word at 2, the list's offset at 16. */
        || !(descriptor[3] & 0x80 /* SE_SELF_RELATIVE */)) {
        sqlite3_free(descriptor);
        return 0;
    }
    if (!(descriptor[2] & 0x04 /* SE_DACL_PRESENT */)
        || (descriptor[16] | descriptor[17] | descriptor[18] | descriptor[19]) == 0) {
        sqlite3_free(descriptor);
        return 2;
    }
    descriptor[3] |= 0x10; /* SE_DACL_PROTECTED (0x1000): nothing from the folder is added. */
    list->nLength = sizeof *list;
    list->lpSecurityDescriptor = descriptor;
    list->bInheritHandle = FALSE;
    *removable = *list;
    removable->lpSecurityDescriptor = removable_by_this_account(descriptor, needed);
    return 1;
}

/* 1 where every file SQLite will make beside target has the target's list,
 * 0 where one will get its folder's. The files made are kept in made. */
static int make_sidecars(sqlite3 *target, made_file made[2]) {
    const char *database = sqlite3_db_filename(target, "main");
    HANDLE handle = INVALID_HANDLE_VALUE;
    sqlite3_file *file = 0;
    unsigned char header[20] = {0};
    SECURITY_ATTRIBUTES list, removable, *with_removal;
    int done = 0, lists;
    char *index;
    if (!database
        || sqlite3_file_control(target, "main", SQLITE_FCNTL_WIN32_GET_HANDLE, &handle) != SQLITE_OK
        || sqlite3_file_control(target, "main", SQLITE_FCNTL_FILE_POINTER, &file) != SQLITE_OK
        || !file || !file->pMethods) return 0;
    if ((lists = database_lists(handle, &list, &removable)) != 1) return lists == 2;
    with_removal = removable.lpSecurityDescriptor ? &removable : 0;
    /* Bytes 18 and 19 are 2 in a WAL database; a shorter file reads as zeros. */
    file->pMethods->xRead(file, header, sizeof header, 0);
    if (header[18] == 2 && header[19] == 2) {
        index = sqlite3_mprintf("%s-shm", database);
        done = make_sidecar(sqlite3_filename_wal(database), &list, with_removal, &made[0])
            && make_sidecar(index, &list, with_removal, &made[1]);
        sqlite3_free(index);
    } else {
        done = make_sidecar(sqlite3_filename_journal(database), &list, with_removal, &made[0]);
    }
    sqlite3_free(removable.lpSecurityDescriptor);
    sqlite3_free(list.lpSecurityDescriptor);
    return done;
}

/* Removes the file open at handle, which need not let it be removed itself. */
static void remove_through(HANDLE handle) {
    FILE_DISPOSITION_INFO gone = { TRUE };
    HANDLE removing = ReOpenFile(handle, DELETE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, FILE_FLAG_OPEN_REPARSE_POINT);
    if (removing == INVALID_HANDLE_VALUE) return;
    SetFileInformationByHandle(removing, FileDispositionInfo, &gone, sizeof gone);
    CloseHandle(removing);
}

/*
 * Makes the file at path with list, or with removable where list does not
 * let this account read, write and remove it as SQLite does, and returns the
 * file made opened as SQLite asked (access, share, the flags of how). That is
 * a reopen of the handle that made it, never an open by name, so SQLite
 * gets the file made. The
 * list is tried the same way, by a reopen that asks for what SQLite needs,
 * which Windows checks as it checks an open by name. *outcome: 1 made; 0 the
 * name is taken (or the making open failed);
 * -1 no list lets this account use
 * the file, the file made removed again.
 */
static HANDLE make_for_sqlite(LPCWSTR path, SECURITY_ATTRIBUTES *list, SECURITY_ATTRIBUTES *removable,
        DWORD access, DWORD share, DWORD how, int *outcome) {
    *outcome = 0;
    for (SECURITY_ATTRIBUTES *with = list; with; with = with == list ? removable : 0) {
        /* Never through a link at the name: CREATE_NEW then finds the name taken. */
        HANDLE made = real_create_file(path, GENERIC_READ | GENERIC_WRITE | DELETE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            with, CREATE_NEW, FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, 0);
        HANDLE used, keeping, handed;
        DWORD error;
        if (made == INVALID_HANDLE_VALUE) return INVALID_HANDLE_VALUE;
        used = ReOpenFile(made, GENERIC_READ | GENERIC_WRITE | DELETE,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, FILE_FLAG_OPEN_REPARSE_POINT);
        if (used == INVALID_HANDLE_VALUE) {
            FILE_DISPOSITION_INFO gone = { TRUE };
            SetFileInformationByHandle(made, FileDispositionInfo, &gone, sizeof gone);
            CloseHandle(made);
            continue;
        }
        CloseHandle(used);
        /* SQLite's own handle lets nobody remove or rename the file while it is
         * open, which no handle that may remove it allows beside it: one that
         * reads nothing keeps the file while the making handle is closed. */
        keeping = ReOpenFile(made, FILE_READ_ATTRIBUTES | SYNCHRONIZE,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, FILE_FLAG_OPEN_REPARSE_POINT);
        if (keeping == INVALID_HANDLE_VALUE) {
            error = GetLastError();
            FILE_DISPOSITION_INFO gone = { TRUE };
            SetFileInformationByHandle(made, FileDispositionInfo, &gone, sizeof gone);
            CloseHandle(made);
            SetLastError(error);
            return INVALID_HANDLE_VALUE;
        }
        CloseHandle(made);
        handed = ReOpenFile(keeping, access, share, (how & 0xfff00000) | FILE_FLAG_OPEN_REPARSE_POINT);
        error = GetLastError();
        if (handed == INVALID_HANDLE_VALUE) remove_through(keeping);
        CloseHandle(keeping);
        if (handed != INVALID_HANDLE_VALUE) *outcome = 1;
        SetLastError(error);
        return handed;
    }
    *outcome = -1;
    return INVALID_HANDLE_VALUE;
}

/*
 * A native edit's journal, and a WAL database's log and log index, hold the
 * database's pages as a copy's do. Each one SQLite makes beside a database
 * open through the beside VFS is made here, as make_sidecars makes a copy's,
 * with the database's own list, and SQLite gets the file made
 * (make_for_sqlite; beside_create_file calls this in place of SQLite's own
 * CreateFileW). *outcome as make_for_sqlite gives it, and -1 where the
 * database has no list to give (no list at all, or one that cannot be read).
 */
static HANDLE give_database_list(LPCWSTR path, const char *database, DWORD access, DWORD share, DWORD how, int *outcome) {
    HANDLE handle = INVALID_HANDLE_VALUE, open = INVALID_HANDLE_VALUE;
    SECURITY_ATTRIBUTES list, removable;
    DWORD error = ERROR_ACCESS_DENIED;
    *outcome = -1;
    if (folder_lock) sqlite3_mutex_enter(folder_lock);
    for (int slot = 0; slot < beside_database_room && open == INVALID_HANDLE_VALUE; slot++) {
        const struct beside_database *entry = &beside_databases[slot];
        if (database_still_open(entry) && same_text(entry->name, database)) open = entry->handle;
    }
    if (open != INVALID_HANDLE_VALUE && database_lists(open, &list, &removable) == 1) {
        handle = make_for_sqlite(path, &list, removable.lpSecurityDescriptor ? &removable : 0, access, share, how, outcome);
        error = GetLastError();
        sqlite3_free(removable.lpSecurityDescriptor);
        sqlite3_free(list.lpSecurityDescriptor);
    }
    if (folder_lock) sqlite3_mutex_leave(folder_lock);
    SetLastError(error);
    return handle;
}
#endif

static void copy_from(sqlite3_context *context, int argc, sqlite3_value **argv) {
    const char *path = (const char *) sqlite3_value_text(argv[0]);
    sqlite3 *target = copy_target, *source = 0;
    sqlite3_backup *backup;
    int rc;
#if defined(_WIN32)
    made_file made[2] = {{0}};
#endif
    (void) argc;
    copy_target = 0;
    if (!target || !path) {
        sqlite3_close(target);
#if defined(_WIN32)
        sqlite3_free(copy_database);
        copy_database = 0;
#endif
        sqlite3_result_error(context, "Nothing to copy.", -1);
        return;
    }
    /* Another connection's lock fails the copy at once; the host tries again. */
    sqlite3_busy_timeout(target, 0);
    /* Read-write: a database marked as a WAL database cannot be opened read-only. */
    rc = sqlite3_open_v2(path, &source, SQLITE_OPEN_READWRITE, 0);
    if (rc != SQLITE_OK) {
        copy_failed(context, source, rc);
    } else if (!(backup = sqlite3_backup_init(target, "main", source, "main"))) {
        copy_failed(context, target, sqlite3_extended_errcode(target));
    } else {
#if defined(_WIN32)
        /* 2: copied, with a sidecar SQLite made with its folder's list. */
        int copied = make_sidecars(target, made) ? 1 : 2;
#else
        unsigned misses = list_misses_now();
#endif
        rc = sqlite3_backup_step(backup, -1);
        /* Ends the transaction, and sets a failure on the target connection. */
        int finished = sqlite3_backup_finish(backup);
#if !defined(_WIN32)
        /* 2: copied, with a file beside the target made without its list. */
        int copied = list_misses_now() == misses ? 1 : 2;
#endif
        if (rc == SQLITE_DONE && finished == SQLITE_OK) sqlite3_result_int(context, copied);
        else copy_failed(context, target, rc == SQLITE_DONE ? finished : rc);
    }
    sqlite3_close(source);
    sqlite3_close(target);
#if defined(_WIN32)
    sqlite3_free(copy_database);
    copy_database = 0;
    remove_if_unused(&made[0]);
    remove_if_unused(&made[1]);
#endif
}

#ifdef _WIN32
__declspec(dllexport)
#endif
int sqlite3_sqliteexplorercopy_init(sqlite3 *db, char **error, const sqlite3_api_routines *api) {
    SQLITE_EXTENSION_INIT2(api);
    (void) error;
#if defined(_WIN32)
    register_beside_vfs();
#else
    register_folder_vfs();
#endif
    int rc = sqlite3_create_function_v2(db, "sqlite_explorer_copy_open", 1,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, copy_open, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_copy_from", 1,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, copy_from, 0, 0, 0);
#if defined(_WIN32)
    if (rc == SQLITE_OK && beside_base) rc = sqlite3_create_function_v2(db, "sqlite_explorer_refused_file", 0,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, refused_file, 0, 0, 0);
    if (rc == SQLITE_OK && beside_base) rc = sqlite3_create_function_v2(db, "sqlite_explorer_folders_unheld", 0,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, folders_unheld, 0, 0, 0);
    if (rc == SQLITE_OK && beside_base) rc = sqlite3_create_function_v2(db, "sqlite_explorer_beside_replaced", 0,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, beside_replaced, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_hold_folders", 1,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, hold_folders_for, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_let_folders_go", 0,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, let_folders_go, 0, 0, 0);
    /* The VFS it registered stays in use, so the library stays loaded. */
    if (rc == SQLITE_OK && beside_base) return SQLITE_OK_LOAD_PERMANENTLY;
#else
    if (rc == SQLITE_OK && folder_base) rc = register_beside_functions(db);
    /* The VFS it registered stays in use, so the library stays loaded. */
    if (rc == SQLITE_OK && folder_base) return SQLITE_OK_LOAD_PERMANENTLY;
#endif
    return rc;
}

#if defined(__APPLE__) || defined(__linux__)
/*
 * sqlite_explorer_directory_empty(fd): 1 where the directory open at fd has
 * no entry but "." and "..", and 0 where it has one, read through a copy of
 * that descriptor (fdopendir), never by name, so an entry on the
 * directory's access list does not keep it from being
 * read (natives/access-entries.js, `empty`). An error where it cannot be
 * read, a descriptor that only names it (Linux O_PATH) included.
 */
#if defined(__APPLE__)
#define DIRECTORY_ENTRY_NAME 21 /* struct dirent with 64-bit numbers: number, seek offset, length, name length, type */
#else
#define DIRECTORY_ENTRY_NAME 19 /* glibc struct dirent: number, offset, length, type */
#endif
static void directory_empty(sqlite3_context *context, int argc, sqlite3_value **argv) {
    sqlite3_vfs *vfs = sqlite3_vfs_find(0);
    void *program = vfs && vfs->xDlOpen && vfs->xDlSym ? vfs->xDlOpen(vfs, 0) : 0;
    int (*copy_fd)(int) = 0, (*close_fd)(int) = 0, (*close_dir)(void *) = 0;
    void *(*open_dir)(int) = 0, *(*read_dir)(void *) = 0;
    void (*rewind_dir)(void *) = 0;
    int *(*error)(void) = 0;
    void *directory;
    const unsigned char *entry;
    int copy, found = 0, failed = 0;
    (void) argc;
    if (program) {
#if defined(__APPLE__) && defined(__x86_64__)
        /* The calls with 64-bit numbers, as the entry's layout above; without them, no answer. */
        open_dir = (void *(*)(int)) vfs->xDlSym(vfs, program, "fdopendir$INODE64");
        read_dir = (void *(*)(void *)) vfs->xDlSym(vfs, program, "readdir$INODE64");
        rewind_dir = (void (*)(void *)) vfs->xDlSym(vfs, program, "rewinddir$INODE64");
#else
        open_dir = (void *(*)(int)) vfs->xDlSym(vfs, program, "fdopendir");
        read_dir = (void *(*)(void *)) vfs->xDlSym(vfs, program, "readdir");
        rewind_dir = (void (*)(void *)) vfs->xDlSym(vfs, program, "rewinddir");
#endif
        close_dir = (int (*)(void *)) vfs->xDlSym(vfs, program, "closedir");
        copy_fd = (int (*)(int)) vfs->xDlSym(vfs, program, "dup");
        close_fd = (int (*)(int)) vfs->xDlSym(vfs, program, "close");
#if defined(__APPLE__)
        error = (int *(*)(void)) vfs->xDlSym(vfs, program, "__error");
#else
        error = (int *(*)(void)) vfs->xDlSym(vfs, program, "__errno_location");
#endif
        if (vfs->xDlClose) vfs->xDlClose(vfs, program);
    }
    if (!open_dir || !read_dir || !rewind_dir || !close_dir || !copy_fd || !close_fd || !error) {
        sqlite3_result_error(context, "The system's calls for directories could not be found.", -1);
        return;
    }
    copy = copy_fd(sqlite3_value_int(argv[0]));
    if (copy < 0) {
        sqlite3_result_error(context, "The directory could not be read.", -1);
        return;
    }
    if (!(directory = open_dir(copy))) {
        close_fd(copy);
        sqlite3_result_error(context, "The directory could not be read.", -1);
        return;
    }
    /* The copy shares its place in the directory with the descriptor given, which a read before may have moved. */
    rewind_dir(directory);
    for (;;) {
        const char *name;
        *error() = 0;
        if (!(entry = read_dir(directory))) {
            failed = *error() != 0;
            break;
        }
        name = (const char *) entry + DIRECTORY_ENTRY_NAME;
        if (name[0] == '.' && (name[1] == 0 || (name[1] == '.' && name[2] == 0))) continue;
        found = 1;
        break;
    }
    close_dir(directory);
    if (failed) sqlite3_result_error(context, "The directory could not be read.", -1);
    else sqlite3_result_int(context, !found);
}
#endif

#if defined(__APPLE__)
/*
 * The stored access-control list of a file or directory, read and set through
 * its descriptor for a save (natives/access-entries.js): acl_get_fd_np and
 * acl_copy_ext_native read it in the system's external form, and
 * acl_copy_int_native and acl_set_fd_np set it from that form. The ids an
 * entry names a group and an account by come from mbr_gid_to_uuid and
 * mbr_uid_to_uuid. This library is built without the C library, so the calls
 * are looked up in the running program through SQLite's VFS. Only that script
 * loads this entry point.
 */
typedef void *entries_list;
typedef struct {
    entries_list (*get_fd)(int, int);
    int (*set_fd)(int, entries_list, int);
    long (*size)(entries_list);
    long (*copy_ext)(void *, entries_list, long);
    entries_list (*copy_int)(const void *);
    entries_list (*init)(int);
    int (*release)(void *);
    int *(*error)(void);
    int (*group_id)(unsigned, unsigned char *);
    int (*account_id)(unsigned, unsigned char *);
    int (*member)(const unsigned char *, const unsigned char *, int *);
} entries_calls;

#define ENTRIES_EXTENDED 0x100 /* ACL_TYPE_EXTENDED */
#define ENTRIES_MAGIC 0x012cc16du /* KAUTH_FILESEC_MAGIC, the external form's first word */
#define ENTRIES_HEAD 44 /* magic, two 16-byte ids, entry count, the list's flags */
#define ENTRIES_ENTRY 24 /* id, flags, rights */
#define ENTRIES_MOST 128 /* KAUTH_ACL_MAX_ENTRIES */

static int entries_find(sqlite3_context *context, entries_calls *calls) {
    sqlite3_vfs *vfs = sqlite3_vfs_find(0);
    void *program = vfs && vfs->xDlOpen && vfs->xDlSym ? vfs->xDlOpen(vfs, 0) : 0;
    if (!program) {
        if (context) sqlite3_result_error(context, "The system's calls for access lists could not be found.", -1);
        return 0;
    }
    calls->get_fd = (entries_list (*)(int, int)) vfs->xDlSym(vfs, program, "acl_get_fd_np");
    calls->set_fd = (int (*)(int, entries_list, int)) vfs->xDlSym(vfs, program, "acl_set_fd_np");
    calls->size = (long (*)(entries_list)) vfs->xDlSym(vfs, program, "acl_size");
    calls->copy_ext = (long (*)(void *, entries_list, long)) vfs->xDlSym(vfs, program, "acl_copy_ext_native");
    calls->copy_int = (entries_list (*)(const void *)) vfs->xDlSym(vfs, program, "acl_copy_int_native");
    calls->init = (entries_list (*)(int)) vfs->xDlSym(vfs, program, "acl_init");
    calls->release = (int (*)(void *)) vfs->xDlSym(vfs, program, "acl_free");
    calls->error = (int *(*)(void)) vfs->xDlSym(vfs, program, "__error");
    calls->group_id = (int (*)(unsigned, unsigned char *)) vfs->xDlSym(vfs, program, "mbr_gid_to_uuid");
    calls->account_id = (int (*)(unsigned, unsigned char *)) vfs->xDlSym(vfs, program, "mbr_uid_to_uuid");
    calls->member = (int (*)(const unsigned char *, const unsigned char *, int *)) vfs->xDlSym(vfs, program, "mbr_check_membership");
    if (vfs->xDlClose) vfs->xDlClose(vfs, program);
    if (!calls->get_fd || !calls->set_fd || !calls->size || !calls->copy_ext || !calls->copy_int || !calls->init
        || !calls->release || !calls->error || !calls->group_id || !calls->account_id || !calls->member) {
        if (context) sqlite3_result_error(context, "The system's calls for access lists could not be found.", -1);
        return 0;
    }
    return 1;
}

static unsigned entries_word(const unsigned char *at) {
    return (unsigned) at[0] | (unsigned) at[1] << 8 | (unsigned) at[2] << 16 | (unsigned) at[3] << 24;
}

/* Whether the entry's id is the account's, or that of a group the account is in. Every account is in
 * the group of everyone, as the kernel's check of a list takes it (kauth_cred_ismember_guid,
 * KAUTH_WKG_EVERYBODY), whatever mbr_check_membership answers about an account the directory does not
 * place at that moment: that it is in no group. */
static int names_account(const entries_calls *calls, const unsigned char *id, const unsigned char *account) {
    static const unsigned char everyone[16] = { 0xab, 0xcd, 0xef, 0xab, 0xcd, 0xef, 0xab, 0xcd, 0xef, 0xab, 0xcd, 0xef, 0, 0, 0, 0x0c };
    int is = 0, same = 1, all = 1;
    for (int at = 0; at < 16; at++) {
        same &= id[at] == account[at];
        all &= id[at] == everyone[at];
    }
    return same || all || (calls->member(account, id, &is) == 0 && is == 1);
}

/* An entry's rights, its generic ones as the rights they stand for
 * (KAUTH_ACE_GENERIC_ALL, KAUTH_ACE_GENERIC_WRITE). */
static unsigned list_rights(unsigned granted) {
    if (granted & (1u << 21)) granted |= LIST_WRITES;
    if (granted & (1u << 23)) granted |= LIST_WRITE_DATA | (1u << 12);
    return granted;
}

/*
 * The rights of `rights` (KAUTH rights bits) that the list on the file or
 * folder open at fd settles for `owner`, to *allowed and *denied: each by the
 * first entry, in order, that names that account, or a group it is in as
 * mbr_check_membership answers (the group of everyone among them), and grants
 * or refuses it. 0, or -1 when the list cannot be read. With
 * LIST_ANY_ACCOUNT, *allowed gets what any entry that allows grants, whomever
 * it names, as for foldersOthersMayChange in src/posixAccessEntries.ts. An
 * entry that only hands itself down does not count.
 */
#define LIST_ANY_ACCOUNT ((sqlite3_uint64) -1)
static int list_settles(int fd, unsigned rights, sqlite3_uint64 owner, unsigned *allowed, unsigned *denied) {
    entries_calls calls;
    entries_list list;
    long size, written;
    unsigned char *bytes, account[16];
    *allowed = *denied = 0;
    if (!entries_find(0, &calls)) return -1;
    /* An account the system has no id for is named by no entry. */
    if (owner != LIST_ANY_ACCOUNT && (owner > 0xffffffffu || calls.account_id((unsigned) owner, account) != 0)) return 0;
    list = calls.get_fd(fd, ENTRIES_EXTENDED);
    if (!list) return *calls.error() == 2 /* ENOENT: none */ ? 0 : -1;
    size = calls.size(list);
    bytes = size >= ENTRIES_HEAD ? sqlite3_malloc64((sqlite3_uint64) size) : 0;
    written = bytes ? calls.copy_ext(bytes, list, size) : -1;
    calls.release(list);
    if (written < ENTRIES_HEAD || written > size || entries_word(bytes) != ENTRIES_MAGIC) {
        sqlite3_free(bytes);
        return -1;
    }
    for (long at = ENTRIES_HEAD; at + ENTRIES_ENTRY <= written; at += ENTRIES_ENTRY) {
        unsigned flags = entries_word(bytes + at + 16), granted = entries_word(bytes + at + 20), here;
        /* Not KAUTH_ACE_ONLY_INHERIT. */
        if (flags & (1u << 8)) continue;
        if (owner == LIST_ANY_ACCOUNT) {
            /* KAUTH_ACE_PERMIT */
            if ((flags & 0xf) == 1) *allowed |= granted & rights;
            continue;
        }
        if (!names_account(&calls, bytes + at, account)) continue;
        here = list_rights(granted) & rights & ~(*allowed | *denied);
        /* KAUTH_ACE_PERMIT, KAUTH_ACE_DENY */
        if ((flags & 0xf) == 1) *allowed |= here;
        else if ((flags & 0xf) == 2) *denied |= here;
    }
    sqlite3_free(bytes);
    return 0;
}

static int list_allows(int fd, unsigned rights) {
    unsigned allowed, denied;
    return list_settles(fd, rights, LIST_ANY_ACCOUNT, &allowed, &denied) < 0 ? -1 : allowed != 0;
}


/* sqlite_explorer_entries(fd): the list in its external form, or NULL when the
 * file has none (ENOENT, also on a volume that keeps none). Any other failure,
 * a list the file refuses to show included, is an error. */
static void entries_read(sqlite3_context *context, int argc, sqlite3_value **argv) {
    entries_calls calls;
    entries_list list;
    long size, written;
    unsigned char *bytes;
    (void) argc;
    if (!entries_find(context, &calls)) return;
    list = calls.get_fd(sqlite3_value_int(argv[0]), ENTRIES_EXTENDED);
    if (!list) {
        if (*calls.error() == 2 /* ENOENT */) sqlite3_result_null(context);
        else sqlite3_result_error(context, "The access list could not be read.", -1);
        return;
    }
    size = calls.size(list);
    bytes = size >= ENTRIES_HEAD ? sqlite3_malloc64((sqlite3_uint64) size) : 0;
    written = bytes ? calls.copy_ext(bytes, list, size) : -1;
    calls.release(list);
    /* Exactly the layout the script reads, or no answer. */
    if (written < ENTRIES_HEAD || written > size || entries_word(bytes) != ENTRIES_MAGIC
        || (written - ENTRIES_HEAD) % ENTRIES_ENTRY != 0
        || entries_word(bytes + 36) != (unsigned) ((written - ENTRIES_HEAD) / ENTRIES_ENTRY)) {
        sqlite3_free(bytes);
        sqlite3_result_error(context, "The access list could not be read.", -1);
        return;
    }
    sqlite3_result_blob64(context, bytes, (sqlite3_uint64) written, sqlite3_free);
}

/* sqlite_explorer_set_entries(fd, list): sets the file's list to one in the
 * external form, or to none when list is NULL. A list whose count, length or
 * first word is not that form's is refused before the system reads it. A
 * change the system refuses because the volume keeps no lists has an error of
 * its own. */
static void entries_write(sqlite3_context *context, int argc, sqlite3_value **argv) {
    entries_calls calls;
    entries_list list;
    const unsigned char *given = sqlite3_value_blob(argv[1]);
    int length = sqlite3_value_bytes(argv[1]);
    unsigned char *bytes = 0;
    int rc, code;
    (void) argc;
    if (sqlite3_value_type(argv[1]) != SQLITE_NULL) {
        if (sqlite3_value_type(argv[1]) != SQLITE_BLOB || !given || length < ENTRIES_HEAD
            || (length - ENTRIES_HEAD) % ENTRIES_ENTRY != 0 || (length - ENTRIES_HEAD) / ENTRIES_ENTRY > ENTRIES_MOST
            || entries_word(given) != ENTRIES_MAGIC || entries_word(given + 36) != (unsigned) ((length - ENTRIES_HEAD) / ENTRIES_ENTRY)) {
            sqlite3_result_error(context, "Not an access list.", -1);
            return;
        }
        /* A copy of its own: the system's reader takes words where they lie. */
        if (!(bytes = sqlite3_malloc(length))) {
            sqlite3_result_error_nomem(context);
            return;
        }
        for (int at = 0; at < length; at++) bytes[at] = given[at];
    }
    if (!entries_find(context, &calls)) {
        sqlite3_free(bytes);
        return;
    }
    list = bytes ? calls.copy_int(bytes) : calls.init(0);
    sqlite3_free(bytes);
    if (!list) {
        sqlite3_result_error(context, "The access list could not be made.", -1);
        return;
    }
    rc = calls.set_fd(sqlite3_value_int(argv[0]), list, ENTRIES_EXTENDED);
    code = rc != 0 ? *calls.error() : 0;
    calls.release(list);
    /* ENOTSUP and EOPNOTSUPP: the volume keeps no lists (FAT, exFAT). */
    if (rc != 0 && (code == 45 || code == 102)) sqlite3_result_error(context, "This volume keeps no access lists.", -1);
    else if (rc != 0) sqlite3_result_error(context, "The access list could not be set.", -1);
    else sqlite3_result_int(context, 1);
}

/* sqlite_explorer_member_ids(gid, uid): the ids an entry names that group and
 * that account by, 16 bytes each, in that order. */
static void entries_ids(sqlite3_context *context, int argc, sqlite3_value **argv) {
    entries_calls calls;
    unsigned char ids[32];
    (void) argc;
    if (!entries_find(context, &calls)) return;
    if (calls.group_id((unsigned) sqlite3_value_int64(argv[0]), ids) != 0
        || calls.account_id((unsigned) sqlite3_value_int64(argv[1]), ids + 16) != 0) {
        sqlite3_result_error(context, "No id for that group or account.", -1);
        return;
    }
    sqlite3_result_blob(context, ids, (int) sizeof ids, SQLITE_TRANSIENT);
}

/*
 * sqlite_explorer_entries_at(fd, name, device, number): the stored list of
 * the file `name` in the folder open at fd, for a file this account cannot
 * open, read with getattrlistat without following a link at the name. The
 * same call gives the file's device, number, kind, owner, group and mode, so
 * the list is the one of the file those describe: "changed" where that is
 * not a regular file with the device and number given as decimal text (as
 * lstat read them), or where nothing is at the name. Otherwise 12 bytes (the
 * owner, the group and the mode, 32 bits each, low byte first) and then the
 * list in its external form as sqlite_explorer_entries gives it, or nothing
 * where the file has none.
 */
#define ENTRIES_AT_ASKED 0x8243800au /* RETURNED_ATTRS, DEVID, OBJTYPE, OWNERID, GRPID, ACCESSMASK, EXTENDED_SECURITY, FILEID */
#define ENTRIES_AT_NEEDED 0x0203800au /* all of those but RETURNED_ATTRS and EXTENDED_SECURITY */
#define ENTRIES_AT_SECURITY 0x00400000u
#define ENTRIES_AT_FIXED 60 /* length, returned set, then the attributes in that order */
#define ENTRIES_AT_ROOM (ENTRIES_AT_FIXED + ENTRIES_HEAD + ENTRIES_ENTRY * ENTRIES_MOST + 64)

static void entries_at(sqlite3_context *context, int argc, sqlite3_value **argv) {
    sqlite3_vfs *vfs = sqlite3_vfs_find(0);
    void *program = vfs && vfs->xDlOpen && vfs->xDlSym ? vfs->xDlOpen(vfs, 0) : 0;
    int (*attributes_at)(int, const char *, void *, void *, unsigned long, unsigned long) = 0;
    int *(*error)(void) = 0;
    const char *name = (const char *) sqlite3_value_text(argv[1]);
    struct { unsigned short count, reserved; unsigned common, volume, directory, file, fork; } asked = { 5, 0, ENTRIES_AT_ASKED, 0, 0, 0, 0 };
    sqlite3_uint64 device, inode, read_inode = 0;
    unsigned char *buffer, *answer;
    unsigned length, returned, count = 0, kind, at_offset, at_length;
    int code, has_list;
    (void) argc;
    if (sqlite3_value_type(argv[0]) != SQLITE_INTEGER || !name || !name[0] || !bare_name(name) || same_text(name, ".") || same_text(name, "..")
        || !decimal_text(argv[2], &device) || !decimal_text(argv[3], &inode)) {
        sqlite3_result_error(context, "sqlite_explorer_entries_at takes a folder's descriptor, a bare name, and the file's device and number as decimal text.", -1);
        return;
    }
    if (program) {
        attributes_at = (int (*)(int, const char *, void *, void *, unsigned long, unsigned long)) vfs->xDlSym(vfs, program, "getattrlistat");
        error = (int *(*)(void)) vfs->xDlSym(vfs, program, "__error");
        if (vfs->xDlClose) vfs->xDlClose(vfs, program);
    }
    if (!attributes_at || !error) {
        sqlite3_result_error(context, "The system's calls for access lists could not be found.", -1);
        return;
    }
    if (!(buffer = sqlite3_malloc(ENTRIES_AT_ROOM))) {
        sqlite3_result_error_nomem(context);
        return;
    }
    /* FSOPT_NOFOLLOW | FSOPT_PACK_INVAL_ATTRS: a link is read as itself, and every attribute has its place. */
    if (attributes_at(sqlite3_value_int(argv[0]), name, &asked, buffer, ENTRIES_AT_ROOM, 0x1 | 0x8) != 0) {
        code = *error();
        sqlite3_free(buffer);
        /* Nothing at the name, or a folder on the way that is not one: not the file. */
        if (code == 2 || code == 20) sqlite3_result_text(context, "changed", -1, SQLITE_STATIC);
        else sqlite3_result_error(context, "The access list could not be read.", -1);
        return;
    }
    length = entries_word(buffer);
    returned = entries_word(buffer + 4);
    if (length < ENTRIES_AT_FIXED || length > ENTRIES_AT_ROOM || (returned & ENTRIES_AT_NEEDED) != ENTRIES_AT_NEEDED) {
        sqlite3_free(buffer);
        sqlite3_result_error(context, "The access list could not be read.", -1);
        return;
    }
    for (int at = 7; at >= 0; at--) read_inode = read_inode << 8 | buffer[52 + at];
    kind = entries_word(buffer + 28);
    /* dev_t is 32 bits, taken with its sign as lstat gives it. */
    if (kind != 1 /* VREG */ || (sqlite3_uint64) (sqlite3_int64) (int) entries_word(buffer + 24) != device || read_inode != inode) {
        sqlite3_free(buffer);
        sqlite3_result_text(context, "changed", -1, SQLITE_STATIC);
        return;
    }
    /* The list: none where the volume keeps none, where the file has none, or where the system says so in its count. */
    at_offset = entries_word(buffer + 44);
    at_length = entries_word(buffer + 48);
    has_list = (returned & ENTRIES_AT_SECURITY) && at_length > 0;
    if (has_list) {
        if (at_length < ENTRIES_HEAD || (sqlite3_uint64) 44 + at_offset + at_length > length
            || entries_word(buffer + 44 + at_offset) != ENTRIES_MAGIC) {
            sqlite3_free(buffer);
            sqlite3_result_error(context, "The access list could not be read.", -1);
            return;
        }
        count = entries_word(buffer + 44 + at_offset + 36);
        if (count == 0xffffffffu) has_list = 0; /* KAUTH_FILESEC_NOACL */
        else if (count > ENTRIES_MOST || at_length < ENTRIES_HEAD + ENTRIES_ENTRY * count) {
            sqlite3_free(buffer);
            sqlite3_result_error(context, "The access list could not be read.", -1);
            return;
        }
    }
    if (!(answer = sqlite3_malloc(12 + (has_list ? ENTRIES_HEAD + ENTRIES_ENTRY * (int) count : 0)))) {
        sqlite3_free(buffer);
        sqlite3_result_error_nomem(context);
        return;
    }
    for (int at = 0; at < 4; at++) {
        answer[at] = buffer[32 + at];
        answer[4 + at] = buffer[36 + at];
        answer[8 + at] = buffer[40 + at];
    }
    if (has_list) {
        const unsigned char *list = buffer + 44 + at_offset;
        for (unsigned at = 0; at < ENTRIES_HEAD + ENTRIES_ENTRY * count; at++) answer[12 + at] = list[at];
        /* The two ids the external form leaves unused. */
        for (int at = 4; at < 36; at++) answer[12 + at] = 0;
    }
    sqlite3_free(buffer);
    sqlite3_result_blob(context, answer, 12 + (has_list ? ENTRIES_HEAD + ENTRIES_ENTRY * (int) count : 0), sqlite3_free);
}

/*
 * The kind of the volume a file or directory is on, read through its
 * descriptor with fstatfs64 (natives/access-entries.js), which fills the same
 * layout on both architectures (struct statfs64): counts, ids and the owner,
 * then the volume's flags at 64, its subtype, the name of its kind at 72 (16
 * bytes, NUL-terminated) and its mount point at 88. More room than the system
 * fills follows.
 */
typedef struct {
    unsigned char head[64];
    unsigned flags;
    unsigned subtype;
    char kind[16];
    char mounted[4096];
} volume_facts;

#define VOLUME_LOCAL 0x1000u /* MNT_LOCAL */

static int volume_name_byte(char c) {
    return (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_';
}

/* sqlite_explorer_volume_kind(fd): the name of that kind, a space, then 1
 * where the system marks the volume local and 0 where it does not. A name of
 * other bytes, one without its end, and a mount point that does not start
 * with '/' are errors: the layout was not the one above. */
static void volume_kind(sqlite3_context *context, int argc, sqlite3_value **argv) {
    sqlite3_vfs *vfs = sqlite3_vfs_find(0);
    void *program = vfs && vfs->xDlOpen && vfs->xDlSym ? vfs->xDlOpen(vfs, 0) : 0;
    int (*read_volume)(int, volume_facts *) = 0;
    volume_facts facts;
    int length = 0;
    char *answer;
    (void) argc;
    if (program) {
        read_volume = (int (*)(int, volume_facts *)) vfs->xDlSym(vfs, program, "fstatfs64");
        if (vfs->xDlClose) vfs->xDlClose(vfs, program);
    }
    if (!read_volume) {
        sqlite3_result_error(context, "The system's call for volumes could not be found.", -1);
        return;
    }
    if (read_volume(sqlite3_value_int(argv[0]), &facts) != 0) {
        sqlite3_result_error(context, "The volume could not be read.", -1);
        return;
    }
    while (length < (int) sizeof facts.kind && volume_name_byte(facts.kind[length])) length++;
    if (length == 0 || length == (int) sizeof facts.kind || facts.kind[length] != 0 || facts.mounted[0] != '/') {
        sqlite3_result_error(context, "The volume could not be read.", -1);
        return;
    }
    answer = sqlite3_mprintf("%.*s %d", length, facts.kind, (facts.flags & VOLUME_LOCAL) != 0);
    if (!answer) {
        sqlite3_result_error_nomem(context);
        return;
    }
    sqlite3_result_text(context, answer, -1, sqlite3_free);
}

#define VOLUME_OWNERS_IGNORED 0x00200000u /* MNT_IGNORE_OWNERSHIP */

/* sqlite_explorer_volume_owner(fd): the account that mounted the volume the
 * descriptor is on (statfs f_owner, the word at 56), a space, then 1 where
 * that volume ignores owners, so that every account that reaches it is the
 * owner of what is on it, and 0 where it does not. Errors as for
 * sqlite_explorer_volume_kind. */
static void volume_owner(sqlite3_context *context, int argc, sqlite3_value **argv) {
    sqlite3_vfs *vfs = sqlite3_vfs_find(0);
    void *program = vfs && vfs->xDlOpen && vfs->xDlSym ? vfs->xDlOpen(vfs, 0) : 0;
    int (*read_volume)(int, volume_facts *) = 0;
    volume_facts facts;
    unsigned owner;
    char *answer;
    (void) argc;
    if (program) {
        read_volume = (int (*)(int, volume_facts *)) vfs->xDlSym(vfs, program, "fstatfs64");
        if (vfs->xDlClose) vfs->xDlClose(vfs, program);
    }
    if (!read_volume) {
        sqlite3_result_error(context, "The system's call for volumes could not be found.", -1);
        return;
    }
    if (read_volume(sqlite3_value_int(argv[0]), &facts) != 0 || facts.mounted[0] != '/') {
        sqlite3_result_error(context, "The volume could not be read.", -1);
        return;
    }
    owner = facts.head[56] | (unsigned) facts.head[57] << 8 | (unsigned) facts.head[58] << 16 | (unsigned) facts.head[59] << 24;
    answer = sqlite3_mprintf("%u %d", owner, (facts.flags & VOLUME_OWNERS_IGNORED) != 0);
    if (!answer) {
        sqlite3_result_error_nomem(context);
        return;
    }
    sqlite3_result_text(context, answer, -1, sqlite3_free);
}

/*
 * sqlite_explorer_make_bare(fd, name, kind): makes `name` in the folder open
 * at fd with nothing that folder hands down: a directory of mode 0700 for
 * kind 'directory', an empty file of mode 0600 for kind 'file'. Each is
 * given, as it is made (mkdirx_np; openx_np with O_EXCL and O_NOFOLLOW), a
 * list of no entries that takes nothing from the folder, so an entry the
 * folder hands down is never on it, at any moment. The name is looked up
 * in that folder through the
 * calling thread's own working folder (pthread_fchdir_np), which is given
 * back before this returns; a link at the name is never followed. Answers
 * what is then at the name, opened without following a link, as a blob: its
 * device as lstat gives it (32 bits with their sign, widened to 64), its
 * number (64 bits) and its owner (32 bits), each low byte first, then its
 * list read through that descriptor in the external form
 * sqlite_explorer_entries gives, or nothing where it has none, so that a
 * volume whose server hands entries down whatever is asked is seen to;
 * "exists" where something was at the name already; the error "The system
 * refused it." where the system refuses this account the name there
 * (EACCES, EPERM); the error "What is at the name is not what was made."
 * where what it looks at is not this account's, of that mode and kind, and
 * for a file the only name of it (a file is looked at through the
 * descriptor that made it, never by its name again); the error "The
 * thread's working folder could not be given back." where it could not;
 * another error otherwise. For a save's own directory and
 * its copy (src/atomicDatabaseWrite.ts, src/pagedWritableSave.ts, through
 * natives/access-entries.js `bare`).
 */
#define BARE_LIST_WORDS 11 /* the external form's head: magic, owner and group (four words each), count, flags */
#define BARE_LIST_MAGIC 0x012cc16du /* KAUTH_FILESEC_MAGIC */
#define BARE_NOTHING_HANDED (1u << 17) /* ACL_FLAG_NO_INHERIT */
#define BARE_SECURITY_MODE 4 /* FILESEC_MODE */
#define BARE_SECURITY_LIST 5 /* FILESEC_ACL */
#define BARE_WRITE_ONLY 0x1 /* O_WRONLY */
#define BARE_LIST_KIND 0x100 /* ACL_TYPE_EXTENDED */
#define BARE_HEAD 20 /* device, number, owner */
static void make_bare(sqlite3_context *context, int argc, sqlite3_value **argv) {
    sqlite3_vfs *vfs = sqlite3_vfs_find(0);
    void *program = vfs && vfs->xDlOpen && vfs->xDlSym ? vfs->xDlOpen(vfs, 0) : 0;
    int (*thread_folder)(int) = 0, (*make_directory)(const char *, void *) = 0, (*open_with)(const char *, int, void *) = 0;
    int (*open_in)(int, const char *, int, ...) = 0, (*close_fd)(int) = 0, (*look)(int, opened_file_stat *) = 0;
    void *(*from_external)(const void *) = 0, *(*security_new)(void) = 0, *(*get_list)(int, int) = 0;
    int (*security_set)(void *, int, const void *) = 0, (*release)(void *) = 0;
    long (*list_size)(void *) = 0, (*to_external)(void *, void *, long) = 0;
    void (*security_free)(void *) = 0;
    int *(*error)(void) = 0;
    unsigned (*account)(void) = 0;
    const char *name = (const char *) sqlite3_value_text(argv[1]);
    const char *kind = (const char *) sqlite3_value_text(argv[2]);
    unsigned external[BARE_LIST_WORDS] = { BARE_LIST_MAGIC };
    file_mode mode;
    void *nothing = 0, *security = 0, *list;
    opened_file_stat stats;
    unsigned char *answer = 0;
    sqlite3_uint64 device, number;
    long size = 0;
    int folder, directory, made = -1, code = 0, fd, made_fd = -1, back = 1, at;
    (void) argc;
    if (sqlite3_value_type(argv[0]) != SQLITE_INTEGER || !name || !name[0] || !bare_name(name) || same_text(name, ".") || same_text(name, "..")
        || !kind || (!same_text(kind, "directory") && !same_text(kind, "file"))) {
        sqlite3_result_error(context, "sqlite_explorer_make_bare takes a folder's descriptor, a bare name, and 'directory' or 'file'.", -1);
        return;
    }
    folder = sqlite3_value_int(argv[0]);
    directory = same_text(kind, "directory");
    mode = directory ? 0700 : 0600;
    if (program) {
        thread_folder = (int (*)(int)) vfs->xDlSym(vfs, program, "pthread_fchdir_np");
        make_directory = (int (*)(const char *, void *)) vfs->xDlSym(vfs, program, "mkdirx_np");
        open_with = (int (*)(const char *, int, void *)) vfs->xDlSym(vfs, program, "openx_np");
        open_in = (int (*)(int, const char *, int, ...)) vfs->xDlSym(vfs, program, "openat");
        close_fd = (int (*)(int)) vfs->xDlSym(vfs, program, "close");
#if defined(__x86_64__)
        look = (int (*)(int, opened_file_stat *)) vfs->xDlSym(vfs, program, "fstat$INODE64");
#else
        look = (int (*)(int, opened_file_stat *)) vfs->xDlSym(vfs, program, "fstat");
#endif
        from_external = (void *(*)(const void *)) vfs->xDlSym(vfs, program, "acl_copy_int_native");
        release = (int (*)(void *)) vfs->xDlSym(vfs, program, "acl_free");
        get_list = (void *(*)(int, int)) vfs->xDlSym(vfs, program, "acl_get_fd_np");
        list_size = (long (*)(void *)) vfs->xDlSym(vfs, program, "acl_size");
        to_external = (long (*)(void *, void *, long)) vfs->xDlSym(vfs, program, "acl_copy_ext_native");
        security_new = (void *(*)(void)) vfs->xDlSym(vfs, program, "filesec_init");
        security_set = (int (*)(void *, int, const void *)) vfs->xDlSym(vfs, program, "filesec_set_property");
        security_free = (void (*)(void *)) vfs->xDlSym(vfs, program, "filesec_free");
        error = (int *(*)(void)) vfs->xDlSym(vfs, program, "__error");
        account = (unsigned (*)(void)) vfs->xDlSym(vfs, program, "geteuid");
        if (vfs->xDlClose) vfs->xDlClose(vfs, program);
    }
    if (!thread_folder || !make_directory || !open_with || !open_in || !close_fd || !look || !from_external || !release
        || !security_new || !security_set || !security_free || !error || !get_list || !list_size || !to_external || !account) {
        sqlite3_result_error(context, "The system's calls for access lists could not be found.", -1);
        return;
    }
    /* A list of no entries (count 0) that takes nothing from the folder. */
    external[10] = BARE_NOTHING_HANDED;
    nothing = from_external(external);
    security = nothing ? security_new() : 0;
    if (!security || security_set(security, BARE_SECURITY_MODE, &mode) != 0 || security_set(security, BARE_SECURITY_LIST, &nothing) != 0) {
        if (security) security_free(security);
        if (nothing) release(nothing);
        sqlite3_result_error_nomem(context);
        return;
    }
    if (thread_folder(folder) != 0) {
        code = *error();
    } else {
        if (directory) {
            made = make_directory(name, security);
        } else {
            /* Kept open: what is said is the file made, not what is at its name. */
            made_fd = open_with(name, BARE_WRITE_ONLY | OUTPUT_CREATE | OUTPUT_EXCLUSIVE | OUTPUT_NOFOLLOW | OUTPUT_CLOEXEC, security);
            made = made_fd < 0 ? -1 : 0;
        }
        if (made != 0) code = *error();
        /* Back to the process's working folder, for this thread too. */
        back = thread_folder(-1) == 0;
    }
    security_free(security);
    release(nothing);
    if (code == 0 && !back) {
        /* Nothing more runs with this thread in that folder. */
        if (made_fd >= 0) close_fd(made_fd);
        sqlite3_result_error(context, "The thread's working folder could not be given back.", -1);
        return;
    }
    if (code == 17 /* EEXIST */) {
        sqlite3_result_text(context, "exists", -1, SQLITE_STATIC);
        return;
    }
    if (code == 13 /* EACCES */ || code == 1 /* EPERM */) {
        sqlite3_result_error(context, "The system refused it.", -1);
        return;
    }
    if (code) {
        sqlite3_result_error(context, "It could not be made.", -1);
        return;
    }
    /* A directory gives no descriptor: opened by its name without following a
     * link. Only this account can make a directory this account owns, and no
     * directory has a second name. */
    fd = directory ? open_in(folder, name, OUTPUT_NOFOLLOW | OUTPUT_NONBLOCK | OUTPUT_CLOEXEC | OUTPUT_DIRECTORY) : made_fd;
    if (fd < 0 || look(fd, &stats) != 0) {
        if (fd >= 0) close_fd(fd);
        sqlite3_result_error(context, "It could not be looked at.", -1);
        return;
    }
    if ((stats.st_mode & 0170000) != (directory ? 0040000 : 0100000) || (stats.st_mode & 07777) != mode
        || (unsigned) stats.st_uid != (unsigned) account() || (!directory && stats.st_nlink != 1)) {
        close_fd(fd);
        sqlite3_result_error(context, "What is at the name is not what was made.", -1);
        return;
    }
    /* Its list as it is now, through the same descriptor: none is ENOENT. */
    list = get_list(fd, BARE_LIST_KIND);
    code = list ? 0 : *error();
    if (list) size = list_size(list);
    if ((!list && code != 2 /* ENOENT */) || (list && size < BARE_LIST_WORDS * 4)
        || !(answer = sqlite3_malloc(BARE_HEAD + (int) size))
        || (list && to_external(answer + BARE_HEAD, list, size) != size)) {
        sqlite3_free(answer);
        if (list) release(list);
        close_fd(fd);
        sqlite3_result_error(context, "Its access list could not be read.", -1);
        return;
    }
    if (list) release(list);
    close_fd(fd);
    device = (sqlite3_uint64) (sqlite3_int64) (int) stats.st_dev;
    number = (sqlite3_uint64) stats.st_ino;
    for (at = 0; at < 8; at++) {
        answer[at] = (unsigned char) (device >> (8 * at));
        answer[8 + at] = (unsigned char) (number >> (8 * at));
    }
    for (at = 0; at < 4; at++) answer[16 + at] = (unsigned char) ((unsigned) stats.st_uid >> (8 * at));
    sqlite3_result_blob(context, answer, BARE_HEAD + (int) size, sqlite3_free);
}

int sqlite3_sqliteexplorerentries_init(sqlite3 *db, char **error, const sqlite3_api_routines *api) {
    SQLITE_EXTENSION_INIT2(api);
    (void) error;
    int rc = sqlite3_create_function_v2(db, "sqlite_explorer_entries", 1,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, entries_read, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_set_entries", 2,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, entries_write, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_member_ids", 2,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, entries_ids, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_volume_kind", 1,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, volume_kind, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_volume_owner", 1,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, volume_owner, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_entries_at", 4,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, entries_at, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_directory_empty", 1,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, directory_empty, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_make_bare", 3,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, make_bare, 0, 0, 0);
    return rc;
}
#elif defined(__linux__)
/*
 * What a directory hands down to what is made in it, read through its
 * descriptor for a save (natives/access-entries.js): its default
 * access-control entries as the kernel gives them, the extended attribute
 * system.posix_acl_default read whole with fgetxattr. A file's own entries
 * are set the same way (sqlite_explorer_set_entries). This library is built
 * without the C library, so the calls are looked up in the running program
 * through SQLite's VFS. Only that script loads this entry point.
 */
#define DEFAULTS_HEAD 4 /* the form's version, 2, as a little-endian word */
#define DEFAULTS_ENTRY 8 /* tag and rights, 16 bits each, then the id */
#define DEFAULTS_BYTES 65536 /* XATTR_SIZE_MAX: the kernel keeps no longer value */
#define DEFAULTS_NO_DATA 61 /* ENODATA: the directory has none */
#define DEFAULTS_NOT_KEPT 95 /* EOPNOTSUPP: its filesystem keeps none */
#define DEFAULTS_NAME_ONLY 9 /* EBADF: also a descriptor that only names the directory (O_PATH) */

/* sqlite_explorer_handed_down(fd[, 'nfs4' | 'access']): the entries in the
 * kernel's form, or NULL where the directory has none or its filesystem keeps
 * none. With 'access', the entries the directory has for itself
 * (system.posix_acl_access), the same way; NULL where it has none past its
 * mode. With 'nfs4', the length of its NFSv4 access list (system.nfs4_acl, or
 * system.nfs4_acl_xdr as TrueNAS's ZFS names it), or NULL where it has none;
 * with 'nfs4 adds', whom that list lets change the directory besides its
 * owner, as nfs4_changes_folder says (a list not in its form as 2), or NULL
 * where it has none. A descriptor that only names the directory is read
 * through its name under /proc/self/fd. Any other failure, and entries not
 * in that form, are errors. */
static void handed_down(sqlite3_context *context, int argc, sqlite3_value **argv) {
    sqlite3_vfs *vfs = sqlite3_vfs_find(0);
    void *program = vfs && vfs->xDlOpen && vfs->xDlSym ? vfs->xDlOpen(vfs, 0) : 0;
    long (*read_attribute)(int, const char *, void *, unsigned long) = 0;
    long (*read_named)(const char *, const char *, void *, unsigned long) = 0;
    int *(*error)(void) = 0;
    const char *name = "system.posix_acl_default";
    int fd = sqlite3_value_int(argv[0]);
    int entries = 1, adds = 0, round;
    unsigned char *bytes;
    long length;
    int code = 0;
    if (argc == 2) {
        const char *which = (const char *) sqlite3_value_text(argv[1]);
        if (which && sqlite3_stricmp(which, "access") == 0) {
            name = "system.posix_acl_access";
        } else if (which && (sqlite3_stricmp(which, "nfs4") == 0 || sqlite3_stricmp(which, "nfs4 adds") == 0)) {
            name = "system.nfs4_acl";
            entries = 0;
            adds = which[4] != 0;
        } else {
            sqlite3_result_error(context, "No such list.", -1);
            return;
        }
    }
    if (program) {
        read_attribute = (long (*)(int, const char *, void *, unsigned long)) vfs->xDlSym(vfs, program, "fgetxattr");
        read_named = (long (*)(const char *, const char *, void *, unsigned long)) vfs->xDlSym(vfs, program, "getxattr");
        error = (int *(*)(void)) vfs->xDlSym(vfs, program, "__errno_location");
        if (vfs->xDlClose) vfs->xDlClose(vfs, program);
    }
    if (!read_attribute || !read_named || !error) {
        sqlite3_result_error(context, "The system's calls for access lists could not be found.", -1);
        return;
    }
    if (!(bytes = sqlite3_malloc(DEFAULTS_BYTES))) {
        sqlite3_result_error_nomem(context);
        return;
    }
    /* An NFSv4 list is only asked for its length, unless it is to be read. */
    for (round = 0; round < 2; round++) {
        length = read_attribute(fd, name, entries || adds ? bytes : 0, entries || adds ? DEFAULTS_BYTES : 0);
        if (length < 0 && *error() == DEFAULTS_NAME_ONLY) {
            char named[40];
            sqlite3_snprintf(sizeof named, named, "/proc/self/fd/%d", fd);
            length = read_named(named, name, entries || adds ? bytes : 0, entries || adds ? DEFAULTS_BYTES : 0);
        }
        code = length < 0 ? *error() : 0;
        if (entries || length >= 0 || (code != DEFAULTS_NO_DATA && code != DEFAULTS_NOT_KEPT)) break;
        name = "system.nfs4_acl_xdr";
    }
    if (!entries && length >= 0) {
        int verdict = adds ? nfs4_changes_folder(bytes, length, round, NFS4_CHANGES_A_FOLDER) : 0;
        sqlite3_free(bytes);
        if (adds) sqlite3_result_int(context, verdict < 0 ? 2 : verdict);
        else sqlite3_result_int64(context, length);
        return;
    }
    if (length < 0) {
        sqlite3_free(bytes);
        if (code == DEFAULTS_NO_DATA || code == DEFAULTS_NOT_KEPT) sqlite3_result_null(context);
        else sqlite3_result_error(context, "The access list could not be read.", -1);
        return;
    }
    if (length > DEFAULTS_BYTES || (entries && (length < DEFAULTS_HEAD || (length - DEFAULTS_HEAD) % DEFAULTS_ENTRY != 0
        || bytes[0] != 2 || bytes[1] != 0 || bytes[2] != 0 || bytes[3] != 0))) {
        sqlite3_free(bytes);
        sqlite3_result_error(context, "The access list could not be read.", -1);
        return;
    }
    sqlite3_result_blob64(context, bytes, (sqlite3_uint64) length, sqlite3_free);
}

/* Whether `bytes` are access-control entries in the kernel's form and
 * order: version 2, then the owner's entry, named accounts by rising id, the
 * group's entry, named groups by rising id, the mask (there where an entry
 * is named), everyone else's; each right read, write or run, and each of
 * the four unnamed entries once. */
static int kernel_entries_in_order(const unsigned char *bytes, int length) {
    static const unsigned tags[] = { 0x01, 0x02, 0x04, 0x08, 0x10, 0x20 };
    int previous = -1, seen = 0, named = 0;
    unsigned last = 0;
    if (length < DEFAULTS_HEAD + 3 * DEFAULTS_ENTRY || length > DEFAULTS_BYTES || (length - DEFAULTS_HEAD) % DEFAULTS_ENTRY != 0
        || bytes[0] != 2 || bytes[1] != 0 || bytes[2] != 0 || bytes[3] != 0) return 0;
    for (int at = DEFAULTS_HEAD; at < length; at += DEFAULTS_ENTRY) {
        unsigned tag = bytes[at] | (unsigned) bytes[at + 1] << 8;
        unsigned rights = bytes[at + 2] | (unsigned) bytes[at + 3] << 8;
        unsigned id = bytes[at + 4] | (unsigned) bytes[at + 5] << 8 | (unsigned) bytes[at + 6] << 16 | (unsigned) bytes[at + 7] << 24;
        int place = 0, by_name;
        while (place < 6 && tags[place] != tag) place++;
        if (place == 6 || rights > 7 || place < previous) return 0;
        by_name = tag == 0x02 || tag == 0x08;
        if (by_name && id == 0xffffffffu) return 0;
        if (place == previous && (!by_name || id <= last)) return 0;
        if (by_name) named = 1;
        last = id;
        previous = place;
        seen |= 1 << place;
    }
    if ((seen & 0x25) != 0x25) return 0;
    if (named && !(seen & 0x10)) return 0;
    return 1;
}

/* sqlite_explorer_set_entries(fd, entries): gives the file open at fd the
 * access-control entries `entries` for itself (system.posix_acl_access),
 * in the kernel's form and order, through its descriptor; a descriptor that
 * only names the file through its name under /proc/self/fd. NULL takes them
 * off, so that its mode alone decides, also where it has none. 1 when set.
 * Entries not in that form and order are refused before anything is changed;
 * "This volume keeps no access lists." where the filesystem keeps none; any
 * other failure is an error. */
static void entries_set(sqlite3_context *context, int argc, sqlite3_value **argv) {
    sqlite3_vfs *vfs = sqlite3_vfs_find(0);
    void *program = vfs && vfs->xDlOpen && vfs->xDlSym ? vfs->xDlOpen(vfs, 0) : 0;
    int (*set_attribute)(int, const char *, const void *, unsigned long, int) = 0;
    int (*set_named)(const char *, const char *, const void *, unsigned long, int) = 0;
    int (*remove_attribute)(int, const char *) = 0;
    int (*remove_named)(const char *, const char *) = 0;
    int *(*error)(void) = 0;
    const char *name = "system.posix_acl_access";
    const unsigned char *given = 0;
    int length = 0, fd = sqlite3_value_int(argv[0]), rc, code;
    (void) argc;
    if (sqlite3_value_type(argv[1]) != SQLITE_NULL) {
        given = sqlite3_value_blob(argv[1]);
        length = sqlite3_value_bytes(argv[1]);
        if (sqlite3_value_type(argv[1]) != SQLITE_BLOB || !given || !kernel_entries_in_order(given, length)) {
            sqlite3_result_error(context, "Not an access list.", -1);
            return;
        }
    }
    if (program) {
        set_attribute = (int (*)(int, const char *, const void *, unsigned long, int)) vfs->xDlSym(vfs, program, "fsetxattr");
        set_named = (int (*)(const char *, const char *, const void *, unsigned long, int)) vfs->xDlSym(vfs, program, "setxattr");
        remove_attribute = (int (*)(int, const char *)) vfs->xDlSym(vfs, program, "fremovexattr");
        remove_named = (int (*)(const char *, const char *)) vfs->xDlSym(vfs, program, "removexattr");
        error = (int *(*)(void)) vfs->xDlSym(vfs, program, "__errno_location");
        if (vfs->xDlClose) vfs->xDlClose(vfs, program);
    }
    if (!set_attribute || !set_named || !remove_attribute || !remove_named || !error) {
        sqlite3_result_error(context, "The system's calls for access lists could not be found.", -1);
        return;
    }
    rc = given ? set_attribute(fd, name, given, (unsigned long) length, 0) : remove_attribute(fd, name);
    if (rc != 0 && *error() == DEFAULTS_NAME_ONLY) {
        char named[40];
        sqlite3_snprintf(sizeof named, named, "/proc/self/fd/%d", fd);
        rc = given ? set_named(named, name, given, (unsigned long) length, 0) : remove_named(named, name);
    }
    code = rc != 0 ? *error() : 0;
    /* None to take off: its mode alone decides already. */
    if (rc != 0 && !given && code == DEFAULTS_NO_DATA) rc = 0;
    if (rc != 0 && code == DEFAULTS_NOT_KEPT) sqlite3_result_error(context, "This volume keeps no access lists.", -1);
    else if (rc != 0) sqlite3_result_error(context, "The access list could not be set.", -1);
    else sqlite3_result_int(context, 1);
}

/* sqlite_explorer_nfs4_copy(from, to): gives the file open at `to` the NFSv4
 * access list of the file open at `from` (system.nfs4_acl as the NFS client
 * gives it, or system.nfs4_acl_xdr as TrueNAS's ZFS names it), through their
 * descriptors, then reads the list of `to` back: 1 where it has the same
 * bytes, 0 where `from` has no such list or its filesystem keeps none, and
 * nothing is changed. A descriptor that only names a file is used through its
 * name under /proc/self/fd. A list that cannot be read or set, or that reads
 * back otherwise, is an error. */
static void nfs4_copy(sqlite3_context *context, int argc, sqlite3_value **argv) {
    static const char *const kinds[] = { "system.nfs4_acl", "system.nfs4_acl_xdr" };
    sqlite3_vfs *vfs = sqlite3_vfs_find(0);
    void *program = vfs && vfs->xDlOpen && vfs->xDlSym ? vfs->xDlOpen(vfs, 0) : 0;
    long (*get)(int, const char *, void *, unsigned long) = 0;
    long (*get_named)(const char *, const char *, void *, unsigned long) = 0;
    int (*set)(int, const char *, const void *, unsigned long, int) = 0;
    int (*set_named)(const char *, const char *, const void *, unsigned long, int) = 0;
    int *(*error)(void) = 0;
    int from = sqlite3_value_int(argv[0]), to = sqlite3_value_int(argv[1]);
    unsigned char *list = 0, *back = 0;
    char named[40];
    long length = -1, again;
    int kind, rc;
    (void) argc;
    if (program) {
        get = (long (*)(int, const char *, void *, unsigned long)) vfs->xDlSym(vfs, program, "fgetxattr");
        get_named = (long (*)(const char *, const char *, void *, unsigned long)) vfs->xDlSym(vfs, program, "getxattr");
        set = (int (*)(int, const char *, const void *, unsigned long, int)) vfs->xDlSym(vfs, program, "fsetxattr");
        set_named = (int (*)(const char *, const char *, const void *, unsigned long, int)) vfs->xDlSym(vfs, program, "setxattr");
        error = (int *(*)(void)) vfs->xDlSym(vfs, program, "__errno_location");
        if (vfs->xDlClose) vfs->xDlClose(vfs, program);
    }
    if (!get || !get_named || !set || !set_named || !error) {
        sqlite3_result_error(context, "The system's calls for access lists could not be found.", -1);
        return;
    }
    list = sqlite3_malloc(NFS4_LIST_BYTES);
    back = sqlite3_malloc(NFS4_LIST_BYTES);
    if (!list || !back) {
        sqlite3_result_error_nomem(context);
        goto done;
    }
    for (kind = 0; kind < 2; kind++) {
        if ((length = get(from, kinds[kind], list, NFS4_LIST_BYTES)) < 0 && *error() == DEFAULTS_NAME_ONLY) {
            sqlite3_snprintf(sizeof named, named, "/proc/self/fd/%d", from);
            length = get_named(named, kinds[kind], list, NFS4_LIST_BYTES);
        }
        if (length >= 0 || (*error() != DEFAULTS_NO_DATA && *error() != DEFAULTS_NOT_KEPT)) break;
    }
    if (length < 0 && kind == 2) {
        sqlite3_result_int(context, 0);
        goto done;
    }
    if (length < 0) {
        sqlite3_result_error(context, "The access list could not be read.", -1);
        goto done;
    }
    rc = set(to, kinds[kind], list, (unsigned long) length, 0);
    if (rc != 0 && *error() == DEFAULTS_NAME_ONLY) {
        sqlite3_snprintf(sizeof named, named, "/proc/self/fd/%d", to);
        rc = set_named(named, kinds[kind], list, (unsigned long) length, 0);
    }
    if (rc != 0) {
        sqlite3_result_error(context, "The access list could not be set.", -1);
        goto done;
    }
    again = get(to, kinds[kind], back, NFS4_LIST_BYTES);
    if (again < 0 && *error() == DEFAULTS_NAME_ONLY) {
        sqlite3_snprintf(sizeof named, named, "/proc/self/fd/%d", to);
        again = get_named(named, kinds[kind], back, NFS4_LIST_BYTES);
    }
    /* The server may keep another list than the one given. */
    for (rc = again == length ? 0 : 1; rc == 0 && again-- > 0;) rc = back[again] != list[again];
    if (rc != 0) sqlite3_result_error(context, "The access list was not kept.", -1);
    else sqlite3_result_int(context, 1);
done:
    sqlite3_free(list);
    sqlite3_free(back);
}

int sqlite3_sqliteexplorerentries_init(sqlite3 *db, char **error, const sqlite3_api_routines *api) {
    int rc;
    SQLITE_EXTENSION_INIT2(api);
    (void) error;
    rc = sqlite3_create_function_v2(db, "sqlite_explorer_handed_down", 1,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, handed_down, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_handed_down", 2,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, handed_down, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_set_entries", 2,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, entries_set, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_nfs4_copy", 2,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, nfs4_copy, 0, 0, 0);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "sqlite_explorer_directory_empty", 1,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, 0, directory_empty, 0, 0, 0);
    return rc;
}
#endif
#endif

#ifdef SQLITE_CORE
/* Emscripten calls this once before creating the first database. */
int sqlite_explorer_register_query_plan(void) {
    return sqlite3_auto_extension((void (*)(void)) sqlite3_sqliteexplorer_init);
}
#endif
