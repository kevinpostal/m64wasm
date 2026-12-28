/*
 * fopen_utf8.c's body is under #ifdef _WIN32; fopen_utf8.h maps
 * fopen_utf8 to plain fopen on every other platform. On Linux/macOS
 * this test therefore exercises the header's macro alias (libc
 * fopen) over a scratch file, and produces no hits in fopen_utf8.c;
 * the _WIN32 branch calls the real fopen_utf8 (UTF-16/_wfopen, or
 * the legacy/Xbox paths in the same file).
 */
#define _XOPEN_SOURCE 700
#define _POSIX_C_SOURCE 200809L
#define _DARWIN_C_SOURCE 1
#define _DEFAULT_SOURCE 1
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <compat/fopen_utf8.h>

#if !defined(_WIN32)
#include <unistd.h>
#else
#include <windows.h>
#endif

int main(void)
{
#if defined(_WIN32)
    /* GetTempFileNameA uniquely reserves (creates) the scratch file
     * in the temp directory; nothing preexisting is removed. */
    char winpath[MAX_PATH];
    char dir[MAX_PATH];
    char missing[MAX_PATH];
    DWORD got = GetTempPathA(sizeof(dir), dir);
    assert(got && got < sizeof(dir));
    assert(GetTempFileNameA(dir, "m64", 0, winpath) != 0);
    /* Missing-child path inside the same temp directory. */
    assert(strlen(winpath) + strlen("\\m64_no_such_dir_zz\\file.bin") < sizeof(missing));
    strcpy(missing, winpath);
    char *sep = strrchr(missing, '\\');
    assert(sep != NULL);
    strcpy(sep, "\\m64_no_such_dir_zz\\file.bin");
    FILE *f = (FILE *)fopen_utf8(winpath, "w+b");
    assert(f != NULL);
    assert(fwrite("hi\0\xff", 1, 4, f) == 4);
    assert(fclose(f) == 0);
    f = (FILE *)fopen_utf8(winpath, "rb");
    assert(f != NULL);
    unsigned char back[4];
    assert(fread(back, 1, sizeof(back), f) == 4);
    assert(back[0] == 'h' && back[1] == 'i' && back[2] == 0 && back[3] == 0xff);
    assert(fclose(f) == 0);
    assert(remove(winpath) == 0);
    /* Missing directory must fail. */
    assert(fopen_utf8(missing, "r") == NULL);
    return 0;
#else
    /* Private scratch directory; the test file is created inside it
     * by fopen_utf8 ("w+b"), never by unlinking a reserved name. */
    char dir[] = "/tmp/m64_fopen_utf8_test_XXXXXX";
    assert(mkdtemp(dir) != NULL);
    char path[sizeof(dir) + sizeof("/file.bin")];
    char missing[sizeof(dir) + sizeof("/m64_no_such_dir_zz/file.bin")];
    int path_len = snprintf(path, sizeof(path), "%s/file.bin", dir);
    assert(path_len >= 0 && path_len < (int)sizeof(path));
    int missing_len = snprintf(missing, sizeof(missing), "%s/m64_no_such_dir_zz/file.bin", dir);
    assert(missing_len >= 0 && missing_len < (int)sizeof(missing));

    static const unsigned char payload[] = { 0x00, 0xff, 'a', 0x7f, 0x80, '\n' };

    /* Create, write binary (including NUL and 0xff), read back. */
    FILE *f = fopen_utf8(path, "w+b");
    assert(f != NULL);
    assert(fwrite(payload, 1, sizeof(payload), f) == sizeof(payload));
    assert(fflush(f) == 0);
    assert(fseek(f, 0, SEEK_SET) == 0);
    unsigned char back[sizeof(payload)];
    assert(fread(back, 1, sizeof(back), f) == sizeof(back));
    assert(memcmp(back, payload, sizeof(payload)) == 0);
    assert(fclose(f) == 0);

    /* Read-only reopen sees the same bytes; EOF is exact. */
    f = fopen_utf8(path, "rb");
    assert(f != NULL);
    memset(back, 0, sizeof(back));
    assert(fread(back, 1, sizeof(back), f) == sizeof(back));
    assert(memcmp(back, payload, sizeof(payload)) == 0);
    assert(fgetc(f) == EOF);
    assert(fclose(f) == 0);

    /* Append mode adds at the end without truncating. */
    f = fopen_utf8(path, "ab");
    assert(f != NULL);
    assert(fwrite("Z", 1, 1, f) == 1);
    assert(fclose(f) == 0);
    f = fopen_utf8(path, "rb");
    assert(f != NULL);
    unsigned char grown[sizeof(payload) + 1];
    assert(fread(grown, 1, sizeof(grown), f) == sizeof(grown));
    assert(memcmp(grown, payload, sizeof(payload)) == 0 && grown[sizeof(payload)] == 'Z');
    assert(fclose(f) == 0);

    /* "w" truncates an existing file to empty. */
    f = fopen_utf8(path, "wb");
    assert(f != NULL);
    assert(fclose(f) == 0);
    f = fopen_utf8(path, "rb");
    assert(f != NULL);
    assert(fgetc(f) == EOF);
    assert(fclose(f) == 0);

    /* Missing file for reading, and path in a missing child
     * directory of the private scratch directory. */
    assert(remove(path) == 0);
    assert(fopen_utf8(path, "r") == NULL);
    assert(fopen_utf8(missing, "r") == NULL);
    assert(fopen_utf8(missing, "w") == NULL);
    assert(rmdir(dir) == 0);
    return 0;
#endif
}
