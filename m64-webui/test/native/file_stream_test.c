#include <assert.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <wchar.h>

#include <streams/file_stream.h>

#define VFS_FRONTEND
#include <vfs/vfs_implementation.h>

/* Allocation fault injection for file_stream.c only.
 *
 * The build defines malloc=test_malloc, realloc=test_realloc and
 * free=test_free for the file_stream target (not for this file and
 * not for vfs_implementation.c), following the sinc_resampler /
 * string_list convention. The stubs forward to the real allocator
 * except when armed, so pointers cross freely between the units
 * under test and this host (e.g. a getline() result freed here).
 *
 * malloc_fail_after is a countdown: -1 never fails, 0 fails the next
 * test_malloc call and auto-disarms, N>0 lets N calls succeed first.
 * The countdown lets a test fail filestream_read_file's content
 * allocation while its internal filestream_open still succeeds. */
static int malloc_fail_after = -1;
static int deny_realloc;

void *test_malloc(size_t size)
{
    if (malloc_fail_after == 0)
    {
        malloc_fail_after = -1;
        return NULL;
    }
    if (malloc_fail_after > 0)
        malloc_fail_after--;
    return malloc(size);
}

void *test_realloc(void *ptr, size_t size)
{
    if (deny_realloc)
        return NULL;
    return realloc(ptr, size);
}

void test_free(void *ptr)
{
    free(ptr);
}

/* All paths are underneath one mkstemp-created file per test phase.
 * Sibling paths (name + suffix) are derived from it for rename checks. */

static void make_path(char *path, size_t cap, const char *suffix)
{
    size_t len = strlen(path);

    assert(len + strlen(suffix) < cap);
    memcpy(path + len, suffix, strlen(suffix) + 1);
}

static void make_tmp(char *path, size_t cap)
{
    const char *tmpl = "/tmp/m64_filestream_test_XXXXXX";
    int fd;

    assert(cap > strlen(tmpl));
    strcpy(path, tmpl);
    fd = mkstemp(path);
    assert(fd >= 0);
    assert(close(fd) == 0);
}

static int printf_via(RFILE *stream, const char *format, ...)
{
    va_list args;
    int result;

    va_start(args, format);
    result = filestream_vprintf(stream, format, args);
    va_end(args);
    return result;
}

static void test_write_read_seek(void)
{
    char path[256];
    static const uint8_t payload[] = {0x00, 0xff, 0x10, 'A', 0x00, 0x7f, '\n', 'z'};
    uint8_t buf[64];
    RFILE *stream;

    make_tmp(path, sizeof path);

    /* READ_WRITE|UPDATE_EXISTING on the empty temp file: seeded size 0. */
    stream = filestream_open(path, RETRO_VFS_FILE_ACCESS_READ_WRITE |
          RETRO_VFS_FILE_ACCESS_UPDATE_EXISTING, RETRO_VFS_FILE_ACCESS_HINT_NONE);
    assert(stream != NULL);
    assert(strcmp(filestream_get_path(stream), path) == 0);
    assert(filestream_error(stream) == 0);
    assert(filestream_eof(stream) == 0);
    assert(filestream_tell(stream) == 0);

    assert(filestream_write(stream, payload, (int64_t)sizeof payload) ==
           (int64_t)sizeof payload);
    assert(filestream_tell(stream) == (int64_t)sizeof payload);
    assert(filestream_flush(stream) == 0);
    assert(filestream_error(stream) == 0);

    /* Seek from START / CURRENT / END and read individual-span data. */
    assert(filestream_seek(stream, 2, RETRO_VFS_SEEK_POSITION_START) == 0);
    assert(filestream_tell(stream) == 2);
    memset(buf, 0, sizeof buf);
    assert(filestream_read(stream, buf, 3) == 3);
    assert(memcmp(buf, payload + 2, 3) == 0);
    assert(filestream_tell(stream) == 5);
    assert(filestream_eof(stream) == 0);

    assert(filestream_seek(stream, -1, RETRO_VFS_SEEK_POSITION_CURRENT) == 0);
    assert(filestream_read(stream, buf, 1) == 1);
    assert(buf[0] == payload[4]);

    assert(filestream_seek(stream, -1, RETRO_VFS_SEEK_POSITION_END) == 0);
    assert(filestream_tell(stream) == (int64_t)sizeof payload - 1);
    assert(filestream_getc(stream) == 'z');

    /* Reading at EOF: short/zero read sets the eof flag; seek and
     * rewind both clear it. */
    assert(filestream_read(stream, buf, 4) == 0);
    assert(filestream_eof(stream) != 0);
    filestream_rewind(stream);
    assert(filestream_eof(stream) == 0);
    assert(filestream_tell(stream) == 0);
    assert(filestream_read(stream, buf, 2) == 2);
    assert(filestream_seek(stream, 0, RETRO_VFS_SEEK_POSITION_START) == 0);
    assert(filestream_read(stream, buf, (int64_t)sizeof payload) ==
           (int64_t)sizeof payload);
    assert(memcmp(buf, payload, sizeof payload) == 0);
    assert(filestream_eof(stream) == 0);

    /* A short read crossing EOF returns only the remaining bytes. */
    filestream_rewind(stream);
    memset(buf, 0, sizeof buf);
    assert(filestream_read(stream, buf, 32) == (int64_t)sizeof payload);
    assert(memcmp(buf, payload, sizeof payload) == 0);
    assert(filestream_eof(stream) != 0);

    assert(filestream_close(stream) == 0);

    /* Size is captured when a stream is opened, so verify it through a
     * fresh read stream (and re-verify the on-disk bytes). */
    stream = filestream_open(path, RETRO_VFS_FILE_ACCESS_READ,
          RETRO_VFS_FILE_ACCESS_HINT_NONE);
    assert(stream != NULL);
    assert(filestream_get_size(stream) == (int64_t)sizeof payload);
    filestream_rewind(stream);
    memset(buf, 0, sizeof buf);
    assert(filestream_read(stream, buf, sizeof buf) == (int64_t)sizeof payload);
    assert(memcmp(buf, payload, sizeof payload) == 0);
    /* Writing through a read-only stream writes nothing. */
    assert(filestream_write(stream, "X", 1) == 0);
    assert(filestream_close(stream) == 0);
    assert(filestream_exists(path));
    assert(unlink(path) == 0);
}

static void test_truncate_on_write_open(void)
{
    char path[256];
    void *buf = NULL;
    int64_t len = -2;
    RFILE *stream;

    make_tmp(path, sizeof path);
    assert(filestream_write_file(path, "longer-content", 14));
    stream = filestream_open(path, RETRO_VFS_FILE_ACCESS_READ,
          RETRO_VFS_FILE_ACCESS_HINT_NONE);
    assert(stream && filestream_get_size(stream) == 14);
    assert(filestream_close(stream) == 0);

    /* There is no truncate() in the public API: ACCESS_WRITE is the
     * truncating open ("wb"/O_TRUNC in the VFS backend). */
    assert(filestream_write_file(path, "x", 1));
    stream = filestream_open(path, RETRO_VFS_FILE_ACCESS_READ,
          RETRO_VFS_FILE_ACCESS_HINT_NONE);
    assert(stream && filestream_get_size(stream) == 1);
    assert(filestream_close(stream) == 0);

    assert(filestream_read_file(path, &buf, &len) == 1);
    assert(len == 1);
    assert(buf != NULL && ((char *)buf)[0] == 'x' && ((char *)buf)[1] == '\0');
    free(buf);
    assert(unlink(path) == 0);
}

static void test_update_existing_preserves(void)
{
    char path[256];
    void *buf = NULL;
    int64_t len = -2;
    RFILE *stream;

    make_tmp(path, sizeof path);
    assert(filestream_write_file(path, "abcdef", 6));

    /* READ_WRITE|UPDATE_EXISTING ("r+b") must not discard contents:
     * overwrite one byte in place and keep the length. */
    stream = filestream_open(path, RETRO_VFS_FILE_ACCESS_READ_WRITE |
          RETRO_VFS_FILE_ACCESS_UPDATE_EXISTING, RETRO_VFS_FILE_ACCESS_HINT_NONE);
    assert(stream != NULL);
    assert(filestream_get_size(stream) == 6);
    assert(filestream_seek(stream, 3, RETRO_VFS_SEEK_POSITION_START) == 0);
    assert(filestream_write(stream, "XY", 2) == 2);
    assert(filestream_close(stream) == 0);

    assert(filestream_read_file(path, &buf, &len) == 1);
    assert(len == 6 && memcmp(buf, "abcXYf", 6) == 0);
    free(buf);
    assert(unlink(path) == 0);
}

static void test_text_and_formatted_io(void)
{
    char path[256];
    static const char line[] = "0123456789ABCDEFGHIJ"; /* 20 chars, >8 grow step */
    char text[128];
    char *got;
    RFILE *stream;

    make_tmp(path, sizeof path);
    stream = filestream_open(path, RETRO_VFS_FILE_ACCESS_READ_WRITE |
          RETRO_VFS_FILE_ACCESS_UPDATE_EXISTING, RETRO_VFS_FILE_ACCESS_HINT_NONE);
    assert(stream != NULL);

    assert(filestream_putc(stream, 'h') == 'h');
    assert(printf_via(stream, "i %d %s", 42, "there") == 10);
    assert(filestream_printf(stream, "\n") == 1);
    assert(filestream_write(stream, line, 20) == 20);
    assert(filestream_putc(stream, '\n') == '\n');
    assert(filestream_write(stream, "tail", 4) == 4); /* no trailing newline */
    assert(filestream_flush(stream) == 0);
    assert(filestream_close(stream) == 0);

    stream = filestream_open(path, RETRO_VFS_FILE_ACCESS_READ,
          RETRO_VFS_FILE_ACCESS_HINT_NONE);
    assert(stream != NULL);

    /* gets() stops after a newline and includes it; a small buffer
     * returns len-1 chunks that resume mid-line. */
    memset(text, 0, sizeof text);
    assert(filestream_gets(stream, text, 4) == text);
    assert(strcmp(text, "hi ") == 0);
    assert(filestream_gets(stream, text, sizeof text) == text);
    assert(strcmp(text, "42 there\n") == 0);

    /* getline() returns the newline-free line, growing past its
     * initial 8-byte allocation on the 20-char line. */
    got = filestream_getline(stream);
    assert(got != NULL && strcmp(got, line) == 0);
    free(got);

    /* Final unterminated line, then EOF. */
    got = filestream_getline(stream);
    assert(got != NULL && strcmp(got, "tail") == 0);
    free(got);
    got = filestream_getline(stream);
    assert(got != NULL && got[0] == '\0');
    free(got);

    /* gets() at EOF reports NULL. */
    assert(filestream_gets(stream, text, sizeof text) == NULL);
    assert(filestream_getc(stream) == EOF);

    filestream_rewind(stream);
    assert(filestream_getc(stream) == 'h');

    /* Empty formatted write produces no bytes. */
    assert(filestream_printf(stream, "") == 0);
    assert(filestream_close(stream) == 0);
    assert(unlink(path) == 0);
}

static void test_error_paths(void)
{
    char path[256];
    char other[256];
    char child[256];
    void *buf = (void *)0x1;
    int64_t len = 123;
    RFILE *stream;

    make_tmp(path, sizeof path);
    strcpy(other, path);
    make_path(other, sizeof other, "_renamed");
    assert(access(other, F_OK) == -1); /* does not exist yet */

    /* Missing file: open/read_file/write_file/exists all fail cleanly. */
    assert(filestream_open(other, RETRO_VFS_FILE_ACCESS_READ,
          RETRO_VFS_FILE_ACCESS_HINT_NONE) == NULL);
    assert(!filestream_exists(other));
    assert(filestream_read_file(other, &buf, &len) == 0);
    assert(buf == NULL && len == -1);
    /* Writing below a regular file fails with ENOTDIR (deterministic:
     * `path` is the mkstemp file, never a directory) and cannot
     * truncate or create anything at a fixed shared pathname. */
    strcpy(child, path);
    make_path(child, sizeof child, "/child");
    assert(!filestream_write_file(child, "x", 1));
    assert(!filestream_exists(other));

    /* Invalid opens and existence probes. */
    assert(filestream_open(path, 0, RETRO_VFS_FILE_ACCESS_HINT_NONE) == NULL);
    assert(!filestream_exists(NULL));
    assert(!filestream_exists(""));

    /* NULL-stream helpers that are defined to tolerate NULL. */
    assert(filestream_getc(NULL) == 0);
    assert(filestream_gets(NULL, (char[4]){0}, 4) == NULL);
    assert(filestream_putc(NULL, 'a') == EOF);
    assert(filestream_getline(NULL) == NULL);
    assert(filestream_error(NULL) == 0);
    filestream_rewind(NULL); /* must not crash */

    stream = filestream_open(path, RETRO_VFS_FILE_ACCESS_READ_WRITE |
          RETRO_VFS_FILE_ACCESS_UPDATE_EXISTING, RETRO_VFS_FILE_ACCESS_HINT_NONE);
    assert(stream != NULL);
    assert(filestream_write(stream, "abc", 3) == 3);

    /* Failed seeks: before START and an unknown seek position both
     * return -1 via the VFS backend and raise the error flag.
     * rewind() clears the flag again. */
    assert(filestream_seek(stream, -1, RETRO_VFS_SEEK_POSITION_START) == -1);
    assert(filestream_error(stream) != 0);
    assert(filestream_eof(stream) == 0);
    filestream_rewind(stream);
    assert(filestream_error(stream) == 0);
    assert(filestream_seek(stream, 0, 99) == -1);
    assert(filestream_error(stream) != 0);
    filestream_rewind(stream);
    assert(filestream_error(stream) == 0);
    assert(filestream_close(stream) == 0);

    /* Rename: success moves the file; missing source and empty paths fail. */
    assert(filestream_rename(path, other) == 0);
    assert(!filestream_exists(path));
    assert(filestream_exists(other));
    assert(filestream_rename(path, path) == -1);
    assert(filestream_rename("", other) == -1);
    assert(filestream_rename(other, "") == -1);

    /* Delete: success removes it; deleting again and empty path fail. */
    assert(filestream_delete(other) == 0);
    assert(!filestream_exists(other));
    assert(filestream_delete(other) == -1);
    assert(filestream_delete("") == -1);
    assert(filestream_delete(NULL) == -1);
}

/* A real VFS whose v1 callbacks forward to the shipped
 * vfs_implementation.c functions, plus failing stubs for the
 * error-return branches. This is the only way the callback (as opposed
 * to fallback) paths in file_stream.c are reachable. */
static struct retro_vfs_interface forwarding_vfs =
{
    .get_path = retro_vfs_file_get_path_impl,
    .open = retro_vfs_file_open_impl,
    .close = retro_vfs_file_close_impl,
    .size = retro_vfs_file_size_impl,
    .tell = retro_vfs_file_tell_impl,
    .seek = retro_vfs_file_seek_impl,
    .read = retro_vfs_file_read_impl,
    .write = retro_vfs_file_write_impl,
    .flush = retro_vfs_file_flush_impl,
    .remove = retro_vfs_file_remove_impl,
    .rename = retro_vfs_file_rename_impl,
};

static int64_t fail64(struct retro_vfs_file_handle *stream)
{
    (void)stream;
    return -1;
}

static int64_t fail_seek(struct retro_vfs_file_handle *stream,
      int64_t offset, int seek_position)
{
    (void)stream; (void)offset; (void)seek_position;
    return -1;
}

static int64_t fail_read(struct retro_vfs_file_handle *stream,
      void *data, uint64_t len)
{
    (void)stream; (void)data; (void)len;
    return -1;
}

static int64_t fail_write(struct retro_vfs_file_handle *stream,
      const void *data, uint64_t len)
{
    (void)stream; (void)data; (void)len;
    return -1;
}

static int fail_flush(struct retro_vfs_file_handle *stream)
{
    (void)stream;
    return -1;
}

/* Reports failure without releasing the handle, so the caller can
 * retry the close through the real backend afterwards. */
static int fail_close(struct retro_vfs_file_handle *stream)
{
    (void)stream;
    return -1;
}

static void install_vfs(struct retro_vfs_interface *iface, uint32_t required)
{
    struct retro_vfs_interface_info info;

    info.required_interface_version = required;
    info.iface = iface;
    filestream_vfs_init(&info);
}

static void test_vfs_callbacks(void)
{
    char path[256];
    char other[256];
    uint8_t buf[16];
    RFILE *stream;

    make_tmp(path, sizeof path);
    strcpy(other, path);
    make_path(other, sizeof other, "_vfs_renamed");

    /* Too-old required version and a NULL interface both leave the
     * fallback implementation in place (callbacks cleared). */
    install_vfs(&forwarding_vfs, 0);
    install_vfs(NULL, FILESTREAM_REQUIRED_VFS_VERSION);

    /* Install the forwarding VFS and exercise every v1 callback. */
    install_vfs(&forwarding_vfs, FILESTREAM_REQUIRED_VFS_VERSION);
    stream = filestream_open(path, RETRO_VFS_FILE_ACCESS_READ_WRITE |
          RETRO_VFS_FILE_ACCESS_UPDATE_EXISTING, RETRO_VFS_FILE_ACCESS_HINT_NONE);
    assert(stream != NULL);
    assert(strcmp(filestream_get_path(stream), path) == 0);
    assert(filestream_get_size(stream) == 0); /* empty temp file at open */
    assert(filestream_write(stream, "vfs-data", 8) == 8);
    assert(filestream_flush(stream) == 0);
    filestream_rewind(stream);
    assert(filestream_tell(stream) == 0);
    memset(buf, 0, sizeof buf);
    assert(filestream_read(stream, buf, 8) == 8);
    assert(memcmp(buf, "vfs-data", 8) == 0);

    /* Failing callbacks surface as -1 returns with the error flag set.
     * filestream_vfs_init copies the pointers, so reinstall after
     * every swap. */
    forwarding_vfs.size = fail64;
    forwarding_vfs.tell = fail64;
    install_vfs(&forwarding_vfs, FILESTREAM_REQUIRED_VFS_VERSION);
    assert(filestream_get_size(stream) == -1);
    assert(filestream_error(stream) != 0);
    assert(filestream_tell(stream) == -1);
    forwarding_vfs.size = retro_vfs_file_size_impl;
    forwarding_vfs.tell = retro_vfs_file_tell_impl;
    install_vfs(&forwarding_vfs, FILESTREAM_REQUIRED_VFS_VERSION);

    forwarding_vfs.seek = fail_seek;
    install_vfs(&forwarding_vfs, FILESTREAM_REQUIRED_VFS_VERSION);
    assert(filestream_seek(stream, 0, RETRO_VFS_SEEK_POSITION_START) == -1);
    assert(filestream_error(stream) != 0);
    forwarding_vfs.seek = retro_vfs_file_seek_impl;
    install_vfs(&forwarding_vfs, FILESTREAM_REQUIRED_VFS_VERSION);

    forwarding_vfs.read = fail_read;
    install_vfs(&forwarding_vfs, FILESTREAM_REQUIRED_VFS_VERSION);
    assert(filestream_read(stream, buf, 1) == -1);
    assert(filestream_error(stream) != 0);
    forwarding_vfs.read = retro_vfs_file_read_impl;
    install_vfs(&forwarding_vfs, FILESTREAM_REQUIRED_VFS_VERSION);

    forwarding_vfs.write = fail_write;
    install_vfs(&forwarding_vfs, FILESTREAM_REQUIRED_VFS_VERSION);
    assert(filestream_write(stream, "x", 1) == -1);
    assert(filestream_putc(stream, 'x') == EOF);
    forwarding_vfs.write = retro_vfs_file_write_impl;
    install_vfs(&forwarding_vfs, FILESTREAM_REQUIRED_VFS_VERSION);

    forwarding_vfs.flush = fail_flush;
    install_vfs(&forwarding_vfs, FILESTREAM_REQUIRED_VFS_VERSION);
    assert(filestream_flush(stream) == -1);
    assert(filestream_error(stream) != 0);
    forwarding_vfs.flush = retro_vfs_file_flush_impl;
    install_vfs(&forwarding_vfs, FILESTREAM_REQUIRED_VFS_VERSION);

    assert(filestream_close(stream) == 0);

    /* remove/rename/exists also go through the installed callbacks. */
    assert(filestream_exists(path));
    assert(filestream_rename(path, other) == 0);
    assert(filestream_exists(other));
    assert(filestream_delete(other) == 0);
    assert(!filestream_exists(other));

    /* Re-initializing with an old version clears the callbacks again;
     * the fallback implementation takes over. */
    install_vfs(&forwarding_vfs, 0);
    assert(filestream_write_file(path, "back", 4));
    assert(filestream_exists(path));
    assert(filestream_delete(path) == 0);
}

/* Fault paths that need a failing allocator or a failing VFS
 * callback mid-operation. Runs last: test_vfs_callbacks leaves the
 * forwarding VFS cleared, so this starts on the fallback backend. */
static void test_fault_paths(void)
{
    static const char content[] = "0123456789ABCDEF\nsecond";
    static const wchar_t snowman[] = {0x2603, 0};
    char path[256];
    char *got;
    void *buf;
    int64_t len;
    RFILE *stream;

    make_tmp(path, sizeof path);
    assert(filestream_write_file(path, content, (int64_t)strlen(content)));

    /* getline(): initial-malloc failure returns NULL without
     * consuming input; realloc failure on the growth past 8 bytes
     * frees the partial line and also returns NULL. Clearing the
     * faults and rewinding reads the full line again. */
    stream = filestream_open(path, RETRO_VFS_FILE_ACCESS_READ,
          RETRO_VFS_FILE_ACCESS_HINT_NONE);
    assert(stream != NULL);
    /* gets() with len 1 runs zero iterations: p == s but c is still
     * the initial 0 (not EOF), so it returns the empty string and
     * consumes nothing. */
    {
        char one[2] = {'x', 'x'};
        assert(filestream_gets(stream, one, 1) == one);
        assert(one[0] == '\0');
    }
    malloc_fail_after = 0;
    assert(filestream_getline(stream) == NULL);
    assert(malloc_fail_after == -1); /* consumed exactly once */
    deny_realloc = 1;
    assert(filestream_getline(stream) == NULL);
    deny_realloc = 0;
    filestream_rewind(stream);
    got = filestream_getline(stream);
    assert(got != NULL && strcmp(got, "0123456789ABCDEF") == 0);
    free(got);
    assert(filestream_close(stream) == 0);

    /* filestream_open(): a failed RFILE allocation must fail the
     * open (closing the just-opened VFS handle), not dereference
     * NULL -- under both the callback and fallback backends. */
    install_vfs(&forwarding_vfs, FILESTREAM_REQUIRED_VFS_VERSION);
    malloc_fail_after = 0;
    assert(filestream_open(path, RETRO_VFS_FILE_ACCESS_READ,
          RETRO_VFS_FILE_ACCESS_HINT_NONE) == NULL);
    install_vfs(&forwarding_vfs, 0);
    malloc_fail_after = 0;
    assert(filestream_open(path, RETRO_VFS_FILE_ACCESS_READ,
          RETRO_VFS_FILE_ACCESS_HINT_NONE) == NULL);
    assert(filestream_exists(path)); /* file itself untouched */

    /* vprintf(): both negative returns.
     *  - vsprintf() itself fails (-1) on an encoding error: the
     *    process never calls setlocale, so in the "C" locale the
     *    wide snowman cannot be encoded (%ls -> EILSEQ). Nothing
     *    is written. This is the num_chars < 0 branch.
     *  - the write backend fails: the formatted text is produced
     *    but filestream_write returns -1, which vprintf propagates
     *    and the error flag is raised. */
    stream = filestream_open(path, RETRO_VFS_FILE_ACCESS_READ_WRITE |
          RETRO_VFS_FILE_ACCESS_UPDATE_EXISTING, RETRO_VFS_FILE_ACCESS_HINT_NONE);
    assert(stream != NULL);
    assert(printf_via(stream, "%ls", snowman) == -1);
    assert(filestream_tell(stream) == 0);
    forwarding_vfs.write = fail_write;
    install_vfs(&forwarding_vfs, FILESTREAM_REQUIRED_VFS_VERSION);
    assert(printf_via(stream, "x=%d", 7) == -1);
    assert(filestream_error(stream) != 0);
    forwarding_vfs.write = retro_vfs_file_write_impl;
    install_vfs(&forwarding_vfs, FILESTREAM_REQUIRED_VFS_VERSION);
    assert(filestream_close(stream) == 0);

    /* read_file(): size failure, read failure and content-malloc
     * failure all return 0 with *buf NULL and *len -1, and leave
     * the file readable afterwards. The malloc countdown (1)
     * allows filestream_open's RFILE allocation inside read_file
     * and fails the content_buf allocation that follows it. */
    forwarding_vfs.size = fail64;
    install_vfs(&forwarding_vfs, FILESTREAM_REQUIRED_VFS_VERSION);
    buf = (void *)0x1;
    len = 99;
    assert(filestream_read_file(path, &buf, &len) == 0);
    assert(buf == NULL && len == -1);
    /* Same size failure with no len out-param: error path taken
     * with len == NULL. */
    buf = (void *)0x1;
    assert(filestream_read_file(path, &buf, NULL) == 0);
    assert(buf == NULL);
    forwarding_vfs.size = retro_vfs_file_size_impl;
    install_vfs(&forwarding_vfs, FILESTREAM_REQUIRED_VFS_VERSION);

    forwarding_vfs.read = fail_read;
    install_vfs(&forwarding_vfs, FILESTREAM_REQUIRED_VFS_VERSION);
    buf = (void *)0x1;
    len = 99;
    assert(filestream_read_file(path, &buf, &len) == 0);
    assert(buf == NULL && len == -1);
    forwarding_vfs.read = retro_vfs_file_read_impl;
    install_vfs(&forwarding_vfs, FILESTREAM_REQUIRED_VFS_VERSION);

    malloc_fail_after = 1;
    buf = (void *)0x1;
    len = 99;
    assert(filestream_read_file(path, &buf, &len) == 0);
    assert(buf == NULL && len == -1);
    assert(malloc_fail_after == -1); /* exactly the content alloc failed */

    buf = NULL;
    len = -2;
    assert(filestream_read_file(path, &buf, &len) == 1);
    assert(len == (int64_t)strlen(content));
    assert(buf != NULL && memcmp(buf, content, (size_t)len) == 0);
    free(buf);

    /* A successful read_file with no len out-param. */
    buf = NULL;
    assert(filestream_read_file(path, &buf, NULL) == 1);
    assert(buf != NULL && memcmp(buf, content, strlen(content)) == 0);
    free(buf);

    /* write_file(): a backend short/error write (ret != size)
     * reports false. Last, because the truncating open has
     * already emptied the file by then. */
    forwarding_vfs.write = fail_write;
    install_vfs(&forwarding_vfs, FILESTREAM_REQUIRED_VFS_VERSION);
    assert(!filestream_write_file(path, "zz", 2));
    forwarding_vfs.write = retro_vfs_file_write_impl;
    install_vfs(&forwarding_vfs, FILESTREAM_REQUIRED_VFS_VERSION);

    /* close(): a failing close returns its error and does not
     * free the stream; retrying through the real backend then
     * succeeds and releases everything. */
    stream = filestream_open(path, RETRO_VFS_FILE_ACCESS_READ,
          RETRO_VFS_FILE_ACCESS_HINT_NONE);
    assert(stream != NULL);
    forwarding_vfs.close = fail_close;
    install_vfs(&forwarding_vfs, FILESTREAM_REQUIRED_VFS_VERSION);
    assert(filestream_close(stream) == -1);
    forwarding_vfs.close = retro_vfs_file_close_impl;
    install_vfs(&forwarding_vfs, FILESTREAM_REQUIRED_VFS_VERSION);
    assert(filestream_close(stream) == 0);

    /* Leave the fallback backend installed, as at entry. */
    install_vfs(&forwarding_vfs, 0);
    assert(unlink(path) == 0);
}

/* sha1_calculate (hash/rhash.c) is declared in <rhash.h>; the
 * prototype is spelled out here because this target does not link
 * rhash.c yet. It needs one CMake line (reported to the CMake owner):
 *   target_sources(file_stream_test PRIVATE
 *       "${src}/libretro-common/hash/rhash.c")
 * plus the endian_bindings force-include rhash.c uses, e.g.
 *   target_compile_options(file_stream_test PRIVATE
 *       -include "${CMAKE_CURRENT_SOURCE_DIR}/endian_bindings.h")
 * (the latter only if the platform build of rhash.c requires it). */
int sha1_calculate(const char *path, char *result);

/* A buffered fread() on a directory fails (EISDIR) yet returns 0,
 * exactly like EOF. filestream_read must surface that as -1 with
 * the error flag set and without the EOF flag, so consumers such
 * as sha1_calculate report an error instead of an empty digest.
 * Plain EOF (short/zero read with no stream error) still returns
 * the short count / 0 with the EOF flag, on both the fallback and
 * callback paths. */
static void test_read_directory_error(void)
{
    char dirpath[] = "/tmp/m64_filestream_dir_XXXXXX";
    char path[256];
    uint8_t buf[64];
    char digest[41];
    RFILE *stream;

    assert(mkdtemp(dirpath) != NULL);

    stream = filestream_open(dirpath, RETRO_VFS_FILE_ACCESS_READ,
          RETRO_VFS_FILE_ACCESS_HINT_NONE);
    assert(stream != NULL);
    assert(filestream_read(stream, buf, sizeof buf) == -1);
    assert(filestream_error(stream) != 0);
    assert(filestream_eof(stream) == 0);
    assert(filestream_close(stream) == 0);

    memset(digest, 'x', sizeof digest);
    assert(sha1_calculate(dirpath, digest) == -1);

    /* Callback-path short read at EOF is still EOF, not an error:
     * with a VFS callback installed the wrapper must not consult
     * the implementation handle's ferror state. */
    make_tmp(path, sizeof path);
    assert(filestream_write_file(path, "data", 4));
    install_vfs(&forwarding_vfs, FILESTREAM_REQUIRED_VFS_VERSION);
    stream = filestream_open(path, RETRO_VFS_FILE_ACCESS_READ,
          RETRO_VFS_FILE_ACCESS_HINT_NONE);
    assert(stream != NULL);
    memset(buf, 0, sizeof buf);
    assert(filestream_read(stream, buf, 32) == 4);
    assert(memcmp(buf, "data", 4) == 0);
    assert(filestream_eof(stream) != 0);
    assert(filestream_error(stream) == 0);
    assert(filestream_close(stream) == 0);
    install_vfs(&forwarding_vfs, 0);

    assert(unlink(path) == 0);
    assert(rmdir(dirpath) == 0);
}

int main(void)
{
    test_write_read_seek();
    test_truncate_on_write_open();
    test_update_existing_preserves();
    test_text_and_formatted_io();
    test_error_paths();
    test_vfs_callbacks();
    test_fault_paths();
    test_read_directory_error();
    return 0;
}
