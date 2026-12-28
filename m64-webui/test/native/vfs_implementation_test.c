#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#define VFS_FRONTEND
#include <vfs/vfs_implementation.h>

/* RFILE_HINT_UNBUFFERED is private to vfs_implementation.c, but it is the
 * only way to select that file's fd-backed (unbuffered) local backend
 * through the public open function when HAVE_MMAP is not defined. */
#define TEST_UNBUFFERED_HINT (1u << 8)

static const uint8_t payload[] = {0x00, 0xff, 0x10, 'A', 0x00, 0x7f, '\n', 'z'};

/* All paths handed to retro_vfs_file_open_impl are well over the 10 bytes
 * of the "vfsonly://" prefix compared with memcmp, and live in buffers
 * far larger than the path, so that comparison never reads past the end
 * of a short string. */
static void make_tmp(char *path, size_t cap)
{
    const char *tmpl = "/tmp/m64_vfs_impl_test_XXXXXX";
    int fd;

    assert(cap > strlen(tmpl));
    strcpy(path, tmpl);
    fd = mkstemp(path);
    assert(fd >= 0);
    assert(close(fd) == 0);
}

static void suffix_path(char *dst, size_t cap, const char *base, const char *suffix)
{
    size_t len = strlen(base);

    assert(len + strlen(suffix) < cap);
    memcpy(dst, base, len);
    memcpy(dst + len, suffix, strlen(suffix) + 1);
}

/* Seed / verify scratch files with plain stdio, independent of the
 * implementation under test, so expectations are on-disk facts. */
static void seed_file(const char *path, const void *data, size_t len)
{
    FILE *fp = fopen(path, "wb");

    assert(fp != NULL);
    if (len > 0)
        assert(fwrite(data, 1, len, fp) == len);
    assert(fclose(fp) == 0);
}

static size_t read_file(const char *path, uint8_t *buf, size_t cap)
{
    FILE *fp = fopen(path, "rb");
    size_t got;

    assert(fp != NULL);
    got = fread(buf, 1, cap, fp);
    assert(ferror(fp) == 0);
    assert(fclose(fp) == 0);
    return got;
}

static void assert_file_bytes(const char *path, const void *expected, size_t len)
{
    uint8_t buf[512];

    assert(len < sizeof buf);
    assert(read_file(path, buf, sizeof buf) == len);
    assert(memcmp(buf, expected, len) == 0);
}

static void assert_missing(const char *path)
{
    assert(access(path, F_OK) != 0);
}

static void test_null_and_invalid_arguments(void)
{
    char path[512];
    char other[512];
    uint8_t buf[16];

    make_tmp(path, sizeof path);
    suffix_path(other, sizeof other, path, "_other");
    seed_file(path, payload, sizeof payload);

    /* NULL-stream guards of every operation that has one. */
    assert(retro_vfs_file_close_impl(NULL) == -1);
    assert(retro_vfs_file_size_impl(NULL) == 0);
    assert(retro_vfs_file_tell_impl(NULL) == -1);
    assert(retro_vfs_file_read_impl(NULL, buf, 1) == -1);
    assert(retro_vfs_file_write_impl(NULL, payload, 1) == -1);
    assert(retro_vfs_file_seek_impl(NULL, 0, RETRO_VFS_SEEK_POSITION_START) == -1);
    assert(retro_vfs_file_flush_impl(NULL) == -1);
    assert(retro_vfs_file_error_impl(NULL) == 0);
    /* retro_vfs_file_get_path_impl(NULL) is not called: it aborts by
     * design (left unchanged). */

    /* remove / rename argument validation: NULL and empty, each operand. */
    assert(retro_vfs_file_remove_impl(NULL) == -1);
    assert(retro_vfs_file_remove_impl("") == -1);
    assert(retro_vfs_file_remove_impl(other) == -1);
    assert(retro_vfs_file_rename_impl(NULL, other) == -1);
    assert(retro_vfs_file_rename_impl("", other) == -1);
    assert(retro_vfs_file_rename_impl(path, NULL) == -1);
    assert(retro_vfs_file_rename_impl(path, "") == -1);
    assert(retro_vfs_file_rename_impl(other, path) == -1);
    assert_missing(other);
    assert_file_bytes(path, payload, sizeof payload);

    /* Unknown open modes are rejected without touching the file. */
    assert(retro_vfs_file_open_impl(path, 0,
          RETRO_VFS_FILE_ACCESS_HINT_NONE) == NULL);
    assert(retro_vfs_file_open_impl(path,
          RETRO_VFS_FILE_ACCESS_READ | RETRO_VFS_FILE_ACCESS_UPDATE_EXISTING,
          RETRO_VFS_FILE_ACCESS_HINT_NONE) == NULL);
    assert_file_bytes(path, payload, sizeof payload);

    /* Buffered open failures: missing file for reading, and "r+b"
     * (update-existing) on a file that does not exist. */
    assert(retro_vfs_file_open_impl(other, RETRO_VFS_FILE_ACCESS_READ,
          RETRO_VFS_FILE_ACCESS_HINT_NONE) == NULL);
    assert(retro_vfs_file_open_impl(other,
          RETRO_VFS_FILE_ACCESS_WRITE | RETRO_VFS_FILE_ACCESS_UPDATE_EXISTING,
          RETRO_VFS_FILE_ACCESS_HINT_NONE) == NULL);
    assert_missing(other);

    unlink(path);
}

static void test_buffered_write_read_seek(void)
{
    char path[512];
    uint8_t buf[64];
    libretro_vfs_implementation_file *stream;

    make_tmp(path, sizeof path);

    stream = retro_vfs_file_open_impl(path, RETRO_VFS_FILE_ACCESS_WRITE,
          RETRO_VFS_FILE_ACCESS_HINT_NONE);
    assert(stream != NULL);
    assert(strcmp(retro_vfs_file_get_path_impl(stream), path) == 0);
    assert(retro_vfs_file_error_impl(stream) == 0);
    assert(retro_vfs_file_tell_impl(stream) == 0);
    assert(retro_vfs_file_size_impl(stream) == 0);

    assert(retro_vfs_file_write_impl(stream, payload,
          (uint64_t)sizeof payload) == (int64_t)sizeof payload);
    assert(retro_vfs_file_tell_impl(stream) == (int64_t)sizeof payload);
    assert(retro_vfs_file_flush_impl(stream) == 0);
    assert(retro_vfs_file_error_impl(stream) == 0);
    assert(retro_vfs_file_close_impl(stream) == 0);
    assert_file_bytes(path, payload, sizeof payload);

    /* Readback needs a read-capable mode; UPDATE_EXISTING keeps the
     * bytes just written. */
    stream = retro_vfs_file_open_impl(path,
          RETRO_VFS_FILE_ACCESS_READ_WRITE |
          RETRO_VFS_FILE_ACCESS_UPDATE_EXISTING,
          RETRO_VFS_FILE_ACCESS_HINT_NONE);
    assert(stream != NULL);
    assert(retro_vfs_file_size_impl(stream) == (int64_t)sizeof payload);

    assert(retro_vfs_file_seek_impl(stream, 2,
          RETRO_VFS_SEEK_POSITION_START) == 0);
    assert(retro_vfs_file_tell_impl(stream) == 2);
    memset(buf, 0, sizeof buf);
    assert(retro_vfs_file_read_impl(stream, buf, 3) == 3);
    assert(memcmp(buf, payload + 2, 3) == 0);
    assert(retro_vfs_file_tell_impl(stream) == 5);

    assert(retro_vfs_file_seek_impl(stream, -1,
          RETRO_VFS_SEEK_POSITION_CURRENT) == 0);
    assert(retro_vfs_file_read_impl(stream, buf, 1) == 1);
    assert(buf[0] == payload[4]);

    assert(retro_vfs_file_seek_impl(stream, -1,
          RETRO_VFS_SEEK_POSITION_END) == 0);
    assert(retro_vfs_file_tell_impl(stream) == (int64_t)sizeof payload - 1);
    assert(retro_vfs_file_read_impl(stream, buf, 1) == 1);
    assert(buf[0] == 'z');

    /* Unknown seek position fails and leaves the position unchanged. */
    assert(retro_vfs_file_seek_impl(stream, 0, 99) == -1);
    assert(retro_vfs_file_tell_impl(stream) == (int64_t)sizeof payload);

    /* Reading past the end yields only the remaining bytes, then zero,
     * with no stream error. A NULL data pointer is rejected. */
    assert(retro_vfs_file_read_impl(stream, NULL, 4) == -1);
    assert(retro_vfs_file_seek_impl(stream, 0,
          RETRO_VFS_SEEK_POSITION_START) == 0);
    memset(buf, 0, sizeof buf);
    assert(retro_vfs_file_read_impl(stream, buf, sizeof buf) ==
           (int64_t)sizeof payload);
    assert(memcmp(buf, payload, sizeof payload) == 0);
    assert(retro_vfs_file_error_impl(stream) == 0);
    assert(retro_vfs_file_read_impl(stream, buf, 4) == 0);

    assert(retro_vfs_file_close_impl(stream) == 0);
    assert_file_bytes(path, payload, sizeof payload);

    stream = retro_vfs_file_open_impl(path, RETRO_VFS_FILE_ACCESS_READ,
          RETRO_VFS_FILE_ACCESS_HINT_NONE);
    assert(stream != NULL);
    assert(retro_vfs_file_size_impl(stream) == (int64_t)sizeof payload);
    assert(retro_vfs_file_tell_impl(stream) == 0);
    /* Writing to a read-only buffered stream writes nothing. */
    assert(retro_vfs_file_write_impl(stream, payload, 2) == 0);
    memset(buf, 0, sizeof buf);
    assert(retro_vfs_file_read_impl(stream, buf, sizeof buf) ==
           (int64_t)sizeof payload);
    assert(memcmp(buf, payload, sizeof payload) == 0);
    assert(retro_vfs_file_close_impl(stream) == 0);
    assert_file_bytes(path, payload, sizeof payload);

    unlink(path);
}

static void test_open_mode_truncation_and_update(void)
{
    static const char seed[] = "0123456789";
    char path[512];
    char created[512];
    uint8_t buf[64];
    libretro_vfs_implementation_file *stream;

    make_tmp(path, sizeof path);
    suffix_path(created, sizeof created, path, "_created");

    /* WRITE truncates an existing file. */
    seed_file(path, seed, sizeof seed - 1);
    stream = retro_vfs_file_open_impl(path, RETRO_VFS_FILE_ACCESS_WRITE,
          RETRO_VFS_FILE_ACCESS_HINT_NONE);
    assert(stream != NULL);
    assert(retro_vfs_file_close_impl(stream) == 0);
    stream = retro_vfs_file_open_impl(path, RETRO_VFS_FILE_ACCESS_READ,
          RETRO_VFS_FILE_ACCESS_HINT_NONE);
    assert(stream != NULL);
    assert(retro_vfs_file_size_impl(stream) == 0);
    assert(retro_vfs_file_close_impl(stream) == 0);

    /* READ_WRITE also truncates. */
    seed_file(path, seed, sizeof seed - 1);
    stream = retro_vfs_file_open_impl(path,
          RETRO_VFS_FILE_ACCESS_READ_WRITE,
          RETRO_VFS_FILE_ACCESS_HINT_NONE);
    assert(stream != NULL);
    assert(retro_vfs_file_close_impl(stream) == 0);
    assert_file_bytes(path, "", 0);

    /* READ_WRITE|UPDATE_EXISTING keeps and exposes the old contents. */
    seed_file(path, seed, sizeof seed - 1);
    stream = retro_vfs_file_open_impl(path,
          RETRO_VFS_FILE_ACCESS_READ_WRITE |
          RETRO_VFS_FILE_ACCESS_UPDATE_EXISTING,
          RETRO_VFS_FILE_ACCESS_HINT_NONE);
    assert(stream != NULL);
    assert(retro_vfs_file_size_impl(stream) == (int64_t)sizeof seed - 1);
    memset(buf, 0, sizeof buf);
    assert(retro_vfs_file_read_impl(stream, buf, 4) == 4);
    assert(memcmp(buf, "0123", 4) == 0);
    assert(retro_vfs_file_seek_impl(stream, 0,
          RETRO_VFS_SEEK_POSITION_END) == 0);
    assert(retro_vfs_file_write_impl(stream, "AB", 2) == 2);
    assert(retro_vfs_file_close_impl(stream) == 0);
    assert_file_bytes(path, "0123456789AB", 12);

    /* WRITE|UPDATE_EXISTING keeps the old contents too. */
    seed_file(path, seed, sizeof seed - 1);
    stream = retro_vfs_file_open_impl(path,
          RETRO_VFS_FILE_ACCESS_WRITE |
          RETRO_VFS_FILE_ACCESS_UPDATE_EXISTING,
          RETRO_VFS_FILE_ACCESS_HINT_NONE);
    assert(stream != NULL);
    assert(retro_vfs_file_size_impl(stream) == (int64_t)sizeof seed - 1);
    assert(retro_vfs_file_write_impl(stream, "XY", 2) == 2);
    assert(retro_vfs_file_close_impl(stream) == 0);
    assert_file_bytes(path, "XY23456789", 10);

    /* READ_WRITE creates a path that does not exist yet. */
    assert_missing(created);
    stream = retro_vfs_file_open_impl(created,
          RETRO_VFS_FILE_ACCESS_READ_WRITE,
          RETRO_VFS_FILE_ACCESS_HINT_NONE);
    assert(stream != NULL);
    assert(retro_vfs_file_write_impl(stream, "new", 3) == 3);
    assert(retro_vfs_file_close_impl(stream) == 0);
    assert_file_bytes(created, "new", 3);

    unlink(created);
    unlink(path);
}

static void test_unbuffered_backend(void)
{
    char path[512];
    char created[512];
    uint8_t buf[64];
    libretro_vfs_implementation_file *stream;

    make_tmp(path, sizeof path);
    suffix_path(created, sizeof created, path, "_unbuffered_new");
    seed_file(path, payload, sizeof payload);

    /* fd-backed open of a missing file fails. */
    assert(retro_vfs_file_open_impl(created, RETRO_VFS_FILE_ACCESS_READ,
          TEST_UNBUFFERED_HINT) == NULL);

    stream = retro_vfs_file_open_impl(path, RETRO_VFS_FILE_ACCESS_READ,
          TEST_UNBUFFERED_HINT);
    assert(stream != NULL);
    assert(strcmp(retro_vfs_file_get_path_impl(stream), path) == 0);
    assert(retro_vfs_file_size_impl(stream) == (int64_t)sizeof payload);
    assert(retro_vfs_file_tell_impl(stream) == 0);
    /* Nothing is buffered on this backend, so flush/error are no-ops. */
    assert(retro_vfs_file_flush_impl(stream) == 0);
    assert(retro_vfs_file_error_impl(stream) == 0);

    assert(retro_vfs_file_seek_impl(stream, 2,
          RETRO_VFS_SEEK_POSITION_START) == 0);
    assert(retro_vfs_file_tell_impl(stream) == 2);
    memset(buf, 0, sizeof buf);
    assert(retro_vfs_file_read_impl(stream, buf, 3) == 3);
    assert(memcmp(buf, payload + 2, 3) == 0);
    assert(retro_vfs_file_tell_impl(stream) == 5);

    assert(retro_vfs_file_seek_impl(stream, -1,
          RETRO_VFS_SEEK_POSITION_CURRENT) == 0);
    assert(retro_vfs_file_tell_impl(stream) == 4);
    assert(retro_vfs_file_read_impl(stream, buf, 1) == 1);
    assert(buf[0] == payload[4]);

    assert(retro_vfs_file_seek_impl(stream, -2,
          RETRO_VFS_SEEK_POSITION_END) == 0);
    assert(retro_vfs_file_tell_impl(stream) ==
           (int64_t)sizeof payload - 2);
    memset(buf, 0, sizeof buf);
    assert(retro_vfs_file_read_impl(stream, buf, 2) == 2);
    assert(memcmp(buf, payload + sizeof payload - 2, 2) == 0);
    assert(retro_vfs_file_tell_impl(stream) == (int64_t)sizeof payload);

    /* Failed seeks (invalid position; negative SEEK_SET offset) leave
     * the position untouched: the next read is the first byte again. */
    assert(retro_vfs_file_seek_impl(stream, 0,
          RETRO_VFS_SEEK_POSITION_START) == 0);
    assert(retro_vfs_file_seek_impl(stream, 0, 99) == -1);
    assert(retro_vfs_file_tell_impl(stream) == 0);
    assert(retro_vfs_file_seek_impl(stream, -5,
          RETRO_VFS_SEEK_POSITION_START) == -1);
    assert(retro_vfs_file_tell_impl(stream) == 0);
    assert(retro_vfs_file_read_impl(stream, buf, 1) == 1);
    assert(buf[0] == payload[0]);

    /* Reading at EOF returns zero; writing to a read-only fd fails. */
    assert(retro_vfs_file_seek_impl(stream, 0,
          RETRO_VFS_SEEK_POSITION_END) == 0);
    assert(retro_vfs_file_read_impl(stream, buf, 4) == 0);
    assert(retro_vfs_file_write_impl(stream, payload, 2) == -1);
    assert(retro_vfs_file_flush_impl(stream) == 0);
    assert(retro_vfs_file_error_impl(stream) == 0);

    assert(retro_vfs_file_close_impl(stream) == 0);
    assert_file_bytes(path, payload, sizeof payload);

    /* fd-backed WRITE creates a previously absent file (permission
     * bits are the open mode argument, not part of flags); reading
     * that write-only fd fails. */
    assert_missing(created);
    stream = retro_vfs_file_open_impl(created, RETRO_VFS_FILE_ACCESS_WRITE,
          TEST_UNBUFFERED_HINT);
    assert(stream != NULL);
    assert(retro_vfs_file_size_impl(stream) == 0);
    assert(retro_vfs_file_tell_impl(stream) == 0);
    assert(retro_vfs_file_write_impl(stream, payload,
          (uint64_t)sizeof payload) == (int64_t)sizeof payload);
    assert(retro_vfs_file_tell_impl(stream) == (int64_t)sizeof payload);
    assert(retro_vfs_file_seek_impl(stream, 0,
          RETRO_VFS_SEEK_POSITION_START) == 0);
    assert(retro_vfs_file_tell_impl(stream) == 0);
    assert(retro_vfs_file_read_impl(stream, buf, 4) == -1);
    assert(retro_vfs_file_flush_impl(stream) == 0);
    assert(retro_vfs_file_error_impl(stream) == 0);
    assert(retro_vfs_file_close_impl(stream) == 0);
    {
        struct stat st;

        assert(stat(created, &st) == 0);
        assert((st.st_mode & S_IRUSR) != 0);
        assert((st.st_mode & S_IWUSR) != 0);
    }
    assert_file_bytes(created, payload, sizeof payload);

    /* Reopened unbuffered, the created file reports its real size
     * and exact positions. */
    stream = retro_vfs_file_open_impl(created, RETRO_VFS_FILE_ACCESS_READ,
          TEST_UNBUFFERED_HINT);
    assert(stream != NULL);
    assert(retro_vfs_file_size_impl(stream) == (int64_t)sizeof payload);
    memset(buf, 0, sizeof buf);
    assert(retro_vfs_file_read_impl(stream, buf, sizeof payload) ==
           (int64_t)sizeof payload);
    assert(memcmp(buf, payload, sizeof payload) == 0);
    assert(retro_vfs_file_tell_impl(stream) == (int64_t)sizeof payload);
    assert(retro_vfs_file_close_impl(stream) == 0);

    unlink(created);
    unlink(path);
}

static void test_vfsonly_prefix(void)
{
    char path[512];
    char created[512];
    char prefixed[512];
    uint8_t buf[16];
    libretro_vfs_implementation_file *stream;

    make_tmp(path, sizeof path);
    suffix_path(created, sizeof created, path, "_vfsonly_new");
    seed_file(path, payload, sizeof payload);

    strcpy(prefixed, "vfsonly://");
    strcat(prefixed, created);
    stream = retro_vfs_file_open_impl(prefixed, RETRO_VFS_FILE_ACCESS_WRITE,
          RETRO_VFS_FILE_ACCESS_HINT_NONE);
    assert(stream != NULL);
    /* The stored path is the prefix-stripped one. */
    assert(strcmp(retro_vfs_file_get_path_impl(stream), created) == 0);
    assert(retro_vfs_file_write_impl(stream, "vs", 2) == 2);
    assert(retro_vfs_file_close_impl(stream) == 0);
    assert_file_bytes(created, "vs", 2);

    strcpy(prefixed, "vfsonly://");
    strcat(prefixed, path);
    stream = retro_vfs_file_open_impl(prefixed, RETRO_VFS_FILE_ACCESS_READ,
          RETRO_VFS_FILE_ACCESS_HINT_NONE);
    assert(stream != NULL);
    assert(strcmp(retro_vfs_file_get_path_impl(stream), path) == 0);
    memset(buf, 0, sizeof buf);
    assert(retro_vfs_file_read_impl(stream, buf, 4) == 4);
    assert(memcmp(buf, payload, 4) == 0);
    assert(retro_vfs_file_close_impl(stream) == 0);

    unlink(created);
    unlink(path);
}

static void test_remove_and_rename(void)
{
    char path[512];
    char moved[512];
    char absent[512];

    make_tmp(path, sizeof path);
    suffix_path(moved, sizeof moved, path, "_moved");
    suffix_path(absent, sizeof absent, path, "_absent");
    seed_file(path, payload, sizeof payload);

    assert(retro_vfs_file_rename_impl(path, moved) == 0);
    assert_missing(path);
    assert_file_bytes(moved, payload, sizeof payload);

    assert(retro_vfs_file_rename_impl(absent, path) == -1);
    assert_missing(path);

    assert(retro_vfs_file_remove_impl(moved) == 0);
    assert_missing(moved);
    assert(retro_vfs_file_remove_impl(moved) == -1);
}

#ifdef HAVE_MMAP
static void test_mmap_frequent_access_read(void)
{
    char path[512];
    uint8_t buf[64];
    libretro_vfs_implementation_file *stream;

    make_tmp(path, sizeof path);
    seed_file(path, payload, sizeof payload);

    /* The mmap backend reports positions from its mapping: seek
     * returns the new map position and tell mirrors it. */
    stream = retro_vfs_file_open_impl(path, RETRO_VFS_FILE_ACCESS_READ,
          RETRO_VFS_FILE_ACCESS_HINT_FREQUENT_ACCESS);
    assert(stream != NULL);
    assert(retro_vfs_file_size_impl(stream) == (int64_t)sizeof payload);
    assert(retro_vfs_file_seek_impl(stream, 2,
          RETRO_VFS_SEEK_POSITION_START) == 2);
    assert(retro_vfs_file_tell_impl(stream) == 2);
    memset(buf, 0, sizeof buf);
    assert(retro_vfs_file_read_impl(stream, buf, 3) == 3);
    assert(memcmp(buf, payload + 2, 3) == 0);

    assert(retro_vfs_file_seek_impl(stream, -1,
          RETRO_VFS_SEEK_POSITION_CURRENT) == 4);
    assert(retro_vfs_file_read_impl(stream, buf, 1) == 1);
    assert(buf[0] == payload[4]);

    /* SEEK_END lands on the last byte with offset -1, and at EOF with
     * offset 0. */
    assert(retro_vfs_file_seek_impl(stream, 0,
          RETRO_VFS_SEEK_POSITION_END) == (int64_t)sizeof payload);
    assert(retro_vfs_file_seek_impl(stream, -1,
          RETRO_VFS_SEEK_POSITION_END) == (int64_t)sizeof payload - 1);
    assert(retro_vfs_file_tell_impl(stream) == (int64_t)sizeof payload - 1);
    /* Reads are clamped to the mapping: only the last byte remains. */
    assert(retro_vfs_file_read_impl(stream, buf, 16) == 1);
    assert(buf[0] == 'z');
    assert(retro_vfs_file_read_impl(stream, buf, 4) == 0);

    /* Writes to a frequent-access read stream are rejected. */
    assert(retro_vfs_file_write_impl(stream, payload, 1) == -1);
    assert(retro_vfs_file_flush_impl(stream) == 0);
    assert(retro_vfs_file_error_impl(stream) == 0);

    /* Seeking beyond EOF is remembered; reading there fails. */
    assert(retro_vfs_file_seek_impl(stream, 100,
          RETRO_VFS_SEEK_POSITION_START) == 100);
    assert(retro_vfs_file_read_impl(stream, buf, 1) == -1);

    /* Negative and underflowing seeks fail and keep the position. */
    assert(retro_vfs_file_seek_impl(stream, -1,
          RETRO_VFS_SEEK_POSITION_START) == -1);
    assert(retro_vfs_file_seek_impl(stream, -200,
          RETRO_VFS_SEEK_POSITION_CURRENT) == -1);
    assert(retro_vfs_file_tell_impl(stream) == 100);

    /* SEEK_END before the start of the file is rejected and leaves
     * the position unchanged. */
    assert(retro_vfs_file_seek_impl(stream, -16,
          RETRO_VFS_SEEK_POSITION_END) == -1);
    assert(retro_vfs_file_tell_impl(stream) == 100);
    /* Positions above INT64_MAX cannot be reported through the
     * int64_t seek/tell results (they would read back negative), so
     * seeks landing there are rejected with the position unchanged:
     * park at INT64_MAX itself, then try to step past it by SEEK_CUR
     * and by SEEK_END. */
    assert(retro_vfs_file_seek_impl(stream, INT64_MAX,
          RETRO_VFS_SEEK_POSITION_START) == INT64_MAX);
    assert(retro_vfs_file_tell_impl(stream) == INT64_MAX);
    assert(retro_vfs_file_seek_impl(stream, INT64_MAX,
          RETRO_VFS_SEEK_POSITION_CURRENT) == -1);
    assert(retro_vfs_file_tell_impl(stream) == INT64_MAX);
    assert(retro_vfs_file_seek_impl(stream, 1,
          RETRO_VFS_SEEK_POSITION_CURRENT) == -1);
    assert(retro_vfs_file_seek_impl(stream, INT64_MAX,
          RETRO_VFS_SEEK_POSITION_END) == -1);
    assert(retro_vfs_file_tell_impl(stream) == INT64_MAX);
    assert(retro_vfs_file_seek_impl(stream, 0,
          RETRO_VFS_SEEK_POSITION_START) == 0);
    assert(retro_vfs_file_read_impl(stream, buf, 1) == 1);
    assert(buf[0] == payload[0]);

    /* An unknown seek position falls through the mmap switch and
     * reports the unchanged position. */
    assert(retro_vfs_file_seek_impl(stream, 0, 99) == 1);
    assert(retro_vfs_file_tell_impl(stream) == 1);
    assert(retro_vfs_file_close_impl(stream) == 0);

    /* Empty file: mapping fails, the hint is dropped and reads fall
     * back to the descriptor, still returning zero at EOF. */
    seed_file(path, "", 0);
    stream = retro_vfs_file_open_impl(path, RETRO_VFS_FILE_ACCESS_READ,
          RETRO_VFS_FILE_ACCESS_HINT_FREQUENT_ACCESS);
    assert(stream != NULL);
    assert(retro_vfs_file_seek_impl(stream, 0,
          RETRO_VFS_SEEK_POSITION_START) == 0);
    assert(retro_vfs_file_tell_impl(stream) >= 0);
    assert(retro_vfs_file_read_impl(stream, buf, 4) == 0);
    assert(retro_vfs_file_close_impl(stream) == 0);

    /* FREQUENT_ACCESS with a write mode does not select the mmap
     * backend: the file is truncated and written through stdio. */
    seed_file(path, payload, sizeof payload);
    stream = retro_vfs_file_open_impl(path, RETRO_VFS_FILE_ACCESS_WRITE,
          RETRO_VFS_FILE_ACCESS_HINT_FREQUENT_ACCESS);
    assert(stream != NULL);
    assert(retro_vfs_file_write_impl(stream, "zz", 2) == 2);
    assert(retro_vfs_file_close_impl(stream) == 0);
    assert_file_bytes(path, "zz", 2);

    unlink(path);
}
#endif

int main(void)
{
    test_null_and_invalid_arguments();
    test_buffered_write_read_seek();
    test_open_mode_truncation_and_update();
    test_unbuffered_backend();
    test_vfsonly_prefix();
    test_remove_and_rename();
#ifdef HAVE_MMAP
    test_mmap_frequent_access_read();
#endif
    return 0;
}
