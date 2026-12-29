#define _XOPEN_SOURCE 700
#define _DARWIN_C_SOURCE 1
#define _DEFAULT_SOURCE 1

#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include <file/file_path.h>

static void expect_str(const char *actual, const char *expected)
{
    if (!actual || strcmp(actual, expected) != 0) {
        fprintf(stderr, "expected [%s], got [%s]\n",
                expected, actual ? actual : "(null)");
    }
    assert(actual != NULL);
    assert(strcmp(actual, expected) == 0);
}

static void make_file(const char *path, const char *contents)
{
    FILE *fp = fopen(path, "w");
    assert(fp != NULL);
    assert(fputs(contents, fp) >= 0);
    assert(fclose(fp) == 0);
}

int main(void)
{
    char buf[256];
    char out[256];

    /* --- path_get_archive_delim / path_contains_compressed_file --- */
    {
        const char *p = "/x/y.zip#inner";
        expect_str(path_get_archive_delim(p), "#inner");
        assert(path_get_archive_delim(p) == p + 8);
    }
    expect_str(path_get_archive_delim("/x/y.ZIP#in"), "#in");
    expect_str(path_get_archive_delim("/x/y.apk#in"), "#in");
    expect_str(path_get_archive_delim("/x/y.APK#in"), "#in");
    expect_str(path_get_archive_delim("/x/y.7z#in"), "#in");
    expect_str(path_get_archive_delim("/x/y.7Z#in"), "#in");
    /* Only the segment after the last slash is searched. */
    assert(path_get_archive_delim("/dir.zip/file") == NULL);
    assert(path_get_archive_delim("/x.zip#in/file.txt") == NULL);
    assert(path_get_archive_delim("file.zip#in") == NULL);
    assert(path_get_archive_delim("/x/y.tar#in") == NULL);
    assert(path_get_archive_delim("/x/y.zip") == NULL);
    assert(path_get_archive_delim("/x/y") == NULL);
    assert(path_get_archive_delim("") == NULL);
    assert(path_contains_compressed_file("/a/b.7z#game"));
    assert(!path_contains_compressed_file("/a/b.txt"));
    assert(!path_contains_compressed_file("/a/b.txt#frag"));

    /* --- path_get_extension / path_remove_extension --- */
    expect_str(path_get_extension("/a/b.c"), "c");
    expect_str(path_get_extension("/a/b.tar.gz"), "gz");
    expect_str(path_get_extension("rel.txt"), "txt");
    expect_str(path_get_extension("/a/b"), "");
    expect_str(path_get_extension("/a.b/c"), "");
    expect_str(path_get_extension("/a/.hidden"), "hidden");
    expect_str(path_get_extension("/a/b."), "");
    expect_str(path_get_extension("/a/b.c/"), "");
    expect_str(path_get_extension(""), "");
    expect_str(path_get_extension(NULL), "");

    strcpy(buf, "/a/b.c");
    assert(path_remove_extension(buf) == buf + 4);
    expect_str(buf, "/a/b");
    strcpy(buf, "/a/b.tar.gz");
    assert(path_remove_extension(buf) != NULL);
    expect_str(buf, "/a/b.tar");
    strcpy(buf, "/a/b.");
    assert(path_remove_extension(buf) != NULL);
    expect_str(buf, "/a/b");
    strcpy(buf, "/a/.hidden");
    assert(path_remove_extension(buf) == buf + 3);
    expect_str(buf, "/a/");
    strcpy(buf, "/a/b");
    assert(path_remove_extension(buf) == NULL);
    expect_str(buf, "/a/b");
    strcpy(buf, "/a.b/c");
    assert(path_remove_extension(buf) == NULL);
    expect_str(buf, "/a.b/c");
    strcpy(buf, "");
    assert(path_remove_extension(buf) == NULL);
    assert(path_remove_extension(NULL) == NULL);

    /* --- path_is_compressed_file --- */
    assert(path_is_compressed_file("/a/b.zip"));
    assert(path_is_compressed_file("/a/b.ZIP"));
    assert(path_is_compressed_file("/a/b.apk"));
    assert(path_is_compressed_file("/a/b.7z"));
    assert(path_is_compressed_file("/a/b.zipx"));
    assert(!path_is_compressed_file("/a/b.txt"));
    assert(!path_is_compressed_file("/a/b"));
    assert(!path_is_compressed_file("/a.zip/b"));
    assert(!path_is_compressed_file(""));
    assert(!path_is_compressed_file(NULL));

    /* --- fill_pathname / fill_pathname_noext --- */
    fill_pathname(out, "/foo/bar/boo.c", ".asm", sizeof(out));
    expect_str(out, "/foo/bar/boo.asm");
    fill_pathname(out, "/foo/bar/boo.c", "", sizeof(out));
    expect_str(out, "/foo/bar/boo");
    fill_pathname(out, "/foo/bar/boo", ".asm", sizeof(out));
    expect_str(out, "/foo/bar/boo.asm");
    /* A dot in a directory component is not an extension. */
    fill_pathname(out, "/a.b/c", ".asm", sizeof(out));
    expect_str(out, "/a.b/c.asm");
    fill_pathname(out, "/a/b.c", ".asm", 5);
    expect_str(out, "/a/b");

    fill_pathname_noext(out, "/a/b", ".asm", sizeof(out));
    expect_str(out, "/a/b.asm");
    /* fill_pathname_noext simply appends; it does not strip an extension. */
    fill_pathname_noext(out, "/a/b.c", ".asm", sizeof(out));
    expect_str(out, "/a/b.c.asm");
    fill_pathname_noext(out, "/a/b", "", sizeof(out));
    expect_str(out, "/a/b");

    /* --- find_last_slash / fill_pathname_slash --- */
    {
        const char *p = "/a/b/c";
        assert(find_last_slash(p) == p + 4);
        assert(find_last_slash("") == NULL);
        assert(find_last_slash("abc") == NULL);
        assert(find_last_slash("/") == find_last_slash("/"));
    }
    strcpy(buf, "/a/b");
    fill_pathname_slash(buf, sizeof(buf));
    expect_str(buf, "/a/b/");
    strcpy(buf, "/a/b/");
    fill_pathname_slash(buf, sizeof(buf));
    expect_str(buf, "/a/b/");
    strcpy(buf, "dir");
    fill_pathname_slash(buf, sizeof(buf));
    expect_str(buf, "dir/");
    strcpy(buf, "");
    fill_pathname_slash(buf, sizeof(buf));
    expect_str(buf, "/");
    strcpy(buf, "ab");
    fill_pathname_slash(buf, 4);
    expect_str(buf, "ab/");
    strcpy(buf, "ab");
    fill_pathname_slash(buf, 3);
    expect_str(buf, "ab");

    /* --- fill_pathname_dir --- */
    strcpy(buf, "/tmp/some_dir");
    fill_pathname_dir(buf, "/some_content/foo.c", ".asm", sizeof(buf));
    expect_str(buf, "/tmp/some_dir/foo.c.asm");
    strcpy(buf, "/tmp/some_dir/");
    fill_pathname_dir(buf, "foo.c", "", sizeof(buf));
    expect_str(buf, "/tmp/some_dir/foo.c");

    /* --- path_basename --- */
    expect_str(path_basename("/a/b.c"), "b.c");
    expect_str(path_basename("b.c"), "b.c");
    expect_str(path_basename("/a/"), "");
    expect_str(path_basename(""), "");
    expect_str(path_basename("/"), "");
    expect_str(path_basename("/a.zip#game"), "game");
    /* The archive search starts at the last slash, so a '.7z#' in an
     * earlier component does not count here. */
    expect_str(path_basename("/a.7z#dir/game.img"), "game.img");
    expect_str(path_basename("/a.txt#game"), "a.txt#game");
    expect_str(path_basename("/x.zip#in/nope.txt"), "nope.txt");
    expect_str(path_basename("/dir.zip/game"), "game");

    /* --- fill_pathname_base* --- */
    fill_pathname_base(out, "/a/b.c", sizeof(out));
    expect_str(out, "b.c");
    fill_pathname_base(out, "b.c", sizeof(out));
    expect_str(out, "b.c");
    fill_pathname_base(out, "/a/", sizeof(out));
    expect_str(out, "");
    fill_pathname_base(out, "", sizeof(out));
    expect_str(out, "");
    fill_pathname_base(out, "/a.7z#game.img", sizeof(out));
    expect_str(out, "game.img");

    fill_pathname_base_noext(out, "/a/b.tar.gz", sizeof(out));
    expect_str(out, "b.tar");
    fill_pathname_base_noext(out, "/a/b", sizeof(out));
    expect_str(out, "b");
    fill_pathname_base_noext(out, "/a/.hidden", sizeof(out));
    expect_str(out, "");

    fill_pathname_base_ext(out, "/a/b.tar.gz", ".bak", sizeof(out));
    expect_str(out, "b.tar.bak");
    fill_pathname_base_ext(out, "/a/b", ".bak", sizeof(out));
    expect_str(out, "b.bak");
    fill_pathname_base_ext(out, "/a/.hidden", ".bak", sizeof(out));
    expect_str(out, ".bak");

    /* --- path_basedir / path_parent_dir / wrapper --- */
    strcpy(buf, "/a/b.c");
    path_basedir(buf);
    expect_str(buf, "/a/");
    strcpy(buf, "file.c");
    path_basedir(buf);
    expect_str(buf, "./");
    strcpy(buf, "ab");
    path_basedir(buf);
    expect_str(buf, "./");
    strcpy(buf, "a");
    path_basedir(buf);
    expect_str(buf, "a");
    strcpy(buf, "");
    path_basedir(buf);
    expect_str(buf, "");
    strcpy(buf, "/ab");
    path_basedir(buf);
    expect_str(buf, "/");
    strcpy(buf, "/a/");
    path_basedir(buf);
    expect_str(buf, "/a/");

    strcpy(buf, "/a/b/");
    path_parent_dir(buf);
    expect_str(buf, "/a/");
    strcpy(buf, "/a/b");
    path_parent_dir(buf);
    expect_str(buf, "/a/");
    strcpy(buf, "a/b/");
    path_parent_dir(buf);
    expect_str(buf, "a/");
    strcpy(buf, "a/");
    path_parent_dir(buf);
    expect_str(buf, "a");
    strcpy(buf, "/");
    path_parent_dir(buf);
    expect_str(buf, "");
    strcpy(buf, "");
    path_parent_dir(buf);
    expect_str(buf, "");

    strcpy(buf, "/a/b.c");
    path_basedir_wrapper(buf);
    expect_str(buf, "/a/");
    strcpy(buf, "file.c");
    path_basedir_wrapper(buf);
    expect_str(buf, "./");
    strcpy(buf, "a");
    path_basedir_wrapper(buf);
    expect_str(buf, "a");
    /* No HAVE_COMPRESSION in this build: '#' gets no special handling. */
    strcpy(buf, "/a.7z#x/y");
    path_basedir_wrapper(buf);
    expect_str(buf, "/a.7z#x/");

    /* --- fill_pathname_basedir* / parent_dir* --- */
    fill_pathname_basedir(out, "/a/b.c", sizeof(out));
    expect_str(out, "/a/");
    fill_pathname_basedir(out, "file.c", sizeof(out));
    expect_str(out, "./");
    fill_pathname_basedir(out, "a", sizeof(out));
    expect_str(out, "a");
    fill_pathname_basedir(out, "", sizeof(out));
    expect_str(out, "");
    strcpy(buf, "/a/b.c");
    fill_pathname_basedir(buf, buf, sizeof(buf));
    expect_str(buf, "/a/");

    fill_pathname_basedir_noext(out, "/a.b/c.d", sizeof(out));
    expect_str(out, "/a.b/");
    fill_pathname_basedir_noext(out, "/abc/def.ghi", sizeof(out));
    expect_str(out, "/abc/");

    assert(fill_pathname_parent_dir_name(out, "/a/b/c/", sizeof(out)));
    expect_str(out, "c");
    assert(fill_pathname_parent_dir_name(out, "/a/b", sizeof(out)));
    expect_str(out, "a");
    assert(fill_pathname_parent_dir_name(out, "/a/b/c", sizeof(out)));
    expect_str(out, "b");
    strcpy(out, "sentinel");
    assert(!fill_pathname_parent_dir_name(out, "/a", sizeof(out)));
    expect_str(out, "sentinel");
    assert(!fill_pathname_parent_dir_name(out, "/", sizeof(out)));
    expect_str(out, "sentinel");
    assert(!fill_pathname_parent_dir_name(out, "a/b", sizeof(out)));
    expect_str(out, "sentinel");
    /* Regression: no slash at all must fail cleanly, not dereference NULL. */
    assert(!fill_pathname_parent_dir_name(out, "abc", sizeof(out)));
    expect_str(out, "sentinel");
    assert(!fill_pathname_parent_dir_name(out, "", sizeof(out)));
    expect_str(out, "sentinel");
    assert(!fill_pathname_parent_dir_name(out, "a", sizeof(out)));
    expect_str(out, "sentinel");
    assert(!fill_pathname_parent_dir_name(out, NULL, sizeof(out)));
    expect_str(out, "sentinel");
    /* size == 0: success is reported but nothing is written. */
    assert(fill_pathname_parent_dir_name(out, "/a/b/c/", 0));
    expect_str(out, "sentinel");
    /* Truncated copy is NUL-terminated within the advertised size. */
    assert(fill_pathname_parent_dir_name(out, "/ab/cd/", 2));
    expect_str(out, "c");
    assert(fill_pathname_parent_dir_name(out, "/ab/cd/", 1));
    expect_str(out, "");

    fill_pathname_parent_dir(out, "/a/b/", sizeof(out));
    expect_str(out, "/a/");
    fill_pathname_parent_dir(out, "/a/b", sizeof(out));
    expect_str(out, "/a/");
    fill_pathname_parent_dir(out, "/a/", sizeof(out));
    expect_str(out, "/");
    strcpy(buf, "/a/b/");
    fill_pathname_parent_dir(buf, buf, sizeof(buf));
    expect_str(buf, "/a/");

    /* --- path_is_absolute / path_resolve_realpath --- */
    assert(path_is_absolute("/x"));
    assert(path_is_absolute("/"));
    assert(!path_is_absolute("x"));
    assert(!path_is_absolute(""));
    assert(!path_is_absolute("./x"));
    assert(!path_is_absolute("../x"));

    /* Without RARCH_INTERNAL, path_resolve_realpath is a no-op. */
    strcpy(buf, "rel/path");
    path_resolve_realpath(buf, sizeof(buf));
    expect_str(buf, "rel/path");
    strcpy(buf, "/abs/path");
    path_resolve_realpath(buf, sizeof(buf));
    expect_str(buf, "/abs/path");

    /* --- fill_pathname_resolve_relative --- */
    fill_pathname_resolve_relative(out, "/foo/bar/baz.a", "foobar.cg", sizeof(out));
    expect_str(out, "/foo/bar/foobar.cg");
    fill_pathname_resolve_relative(out, "/foo/bar/baz.a", "/abs.cg", sizeof(out));
    expect_str(out, "/abs.cg");
    fill_pathname_resolve_relative(out, "baz.a", "x.cg", sizeof(out));
    expect_str(out, "./x.cg");
    fill_pathname_resolve_relative(out, "/baz.a", "x.cg", sizeof(out));
    expect_str(out, "/x.cg");

    /* --- fill_pathname_join family --- */
    fill_pathname_join(out, "/a", "b", sizeof(out));
    expect_str(out, "/a/b");
    fill_pathname_join(out, "/a/", "b", sizeof(out));
    expect_str(out, "/a/b");
    fill_pathname_join(out, "", "b", sizeof(out));
    expect_str(out, "b");
    fill_pathname_join(out, "/a", "/b", sizeof(out));
    expect_str(out, "/a//b");
    strcpy(buf, "/a");
    fill_pathname_join(buf, buf, "b", sizeof(buf));
    expect_str(buf, "/a/b");
    fill_pathname_join(out, "/abcd", "efgh", 5);
    expect_str(out, "/abc");

    fill_pathname_join_special_ext(out, "/a", "b", "c", ".d", sizeof(out));
    expect_str(out, "/a/b/c.d");
    fill_pathname_join_special_ext(out, "", "", "c", ".d", sizeof(out));
    expect_str(out, "c.d");

    /* Join-concat-noext appends with no slash insertion. */
    fill_pathname_join_concat_noext(out, "/a/", "b", ".bak", sizeof(out));
    expect_str(out, "/a/b.bak");
    fill_pathname_join_concat_noext(out, "/a", "b", ".bak", sizeof(out));
    expect_str(out, "/ab.bak");

    fill_pathname_join_concat(out, "/a", "b", ".bak", sizeof(out));
    expect_str(out, "/a/b.bak");
    fill_pathname_join_concat(out, "/a/", "b", ".bak", sizeof(out));
    expect_str(out, "/a/b.bak");

    fill_pathname_join_noext(out, "/a", "b.c", sizeof(out));
    expect_str(out, "/a/b");
    fill_pathname_join_noext(out, "/a", "b", sizeof(out));
    expect_str(out, "/a/b");
    fill_pathname_join_noext(out, "/a.b", "c", sizeof(out));
    expect_str(out, "/a.b/c");
    fill_pathname_join_noext(out, "/a", ".hidden", sizeof(out));
    expect_str(out, "/a/");

    fill_pathname_join_delim(out, "/a", "b", ':', sizeof(out));
    expect_str(out, "/a:b");
    fill_pathname_join_delim(out, "/a", "b", '/', sizeof(out));
    expect_str(out, "/a/b");
    fill_pathname_join_delim(out, "", "b", ':', sizeof(out));
    expect_str(out, ":b");

    /* Truncation regressions: strlcpy's untruncated return must never
     * be used as a write index. An adjacent canary catches any write
     * past the advertised 8-byte slot. */
    {
        struct join_slot { char buf[8]; char canary[8]; } slot;
        const char *dirs[] = {
            "123456",             /* length size-2: delim + NUL fit */
            "1234567",            /* length size-1: no room for delim */
            "123456789012345678"  /* length size+10: prefix truncates */
        };
        const char *want[] = { "123456:", "1234567", "1234567" };

        for (size_t i = 0; i < sizeof(dirs) / sizeof(dirs[0]); i++) {
            memset(&slot, 0x5a, sizeof(slot));
            fill_pathname_join_delim(slot.buf, dirs[i], "file", ':',
                                     sizeof(slot.buf));
            expect_str(slot.buf, want[i]);
            for (size_t j = 0; j < sizeof(slot.canary); j++)
                assert(slot.canary[j] == 0x5a);
        }

        /* size 0 and 1 write nothing past (or into) the slot. */
        memset(&slot, 0x5a, sizeof(slot));
        fill_pathname_join_delim(slot.buf, "dir", "file", ':', 0);
        for (size_t j = 0; j < sizeof(slot); j++)
            assert(((char *)&slot)[j] == 0x5a);
        fill_pathname_join_delim(slot.buf, "dir", "file", ':', 1);
        assert(slot.buf[0] == '\0');
        for (size_t j = 1; j < sizeof(slot); j++)
            assert(((char *)&slot)[j] == 0x5a);

        /* The concat variant inherits the same truncation. */
        memset(&slot, 0x5a, sizeof(slot));
        fill_pathname_join_delim_concat(slot.buf, "1234567", "file", ':',
                                        ".bak", sizeof(slot.buf));
        expect_str(slot.buf, "1234567");
        for (size_t j = 0; j < sizeof(slot.canary); j++)
            assert(slot.canary[j] == 0x5a);
    }

    fill_pathname_join_delim_concat(out, "/a", "b", ':', ".bak", sizeof(out));
    expect_str(out, "/a:b.bak");

    /* --- fill_short_pathname_representation* --- */
    /* The implementation strips the extension (fill_pathname with ""). */
    fill_short_pathname_representation(out, "/path/to/game.img", sizeof(out));
    expect_str(out, "game");
    fill_short_pathname_representation(out, "/path/to/game", sizeof(out));
    expect_str(out, "game");
    fill_short_pathname_representation(out, "/arc.7z#folder/game.img", sizeof(out));
    expect_str(out, "game");
    fill_short_pathname_representation_noext(out, "/a/b.tar.gz", sizeof(out));
    expect_str(out, "b");

    /* --- dated filenames: format only (values come from the clock) --- */
    fill_dated_filename(out, "txt", sizeof(out));
    assert(strncmp(out, "RetroArch-", 10) == 0);
    assert(strlen(out) == 22 + 3);
    for (int i = 10; i <= 13; i++)
        assert(out[i] >= '0' && out[i] <= '9');
    assert(out[14] == '-');
    for (int i = 15; i <= 20; i++)
        assert(out[i] >= '0' && out[i] <= '9');
    expect_str(out + 21, ".txt");
    fill_dated_filename(out, "", sizeof(out));
    assert(strlen(out) == 22 && out[21] == '.');

    fill_str_dated_filename(out, "Snap", "png", sizeof(out));
    assert(strncmp(out, "Snap-", 5) == 0);
    assert(strlen(out) == 22);
    for (int i = 5; i <= 10; i++)
        assert(out[i] >= '0' && out[i] <= '9');
    assert(out[11] == '-');
    for (int i = 12; i <= 17; i++)
        assert(out[i] >= '0' && out[i] <= '9');
    expect_str(out + 18, ".png");

    /* --- expand/abbreviate special ---
     * Without RARCH_INTERNAL both are plain copies and never read HOME;
     * pin that while controlling HOME in-process and restoring it. */
    {
        char *saved_home = getenv("HOME");
        char *saved_copy = saved_home ? strdup(saved_home) : NULL;
        assert(setenv("HOME", "/scratch-home", 1) == 0);
        fill_pathname_expand_special(out, "~/x", sizeof(out));
        expect_str(out, "~/x");
        fill_pathname_expand_special(out, ":/x", sizeof(out));
        expect_str(out, ":/x");
        fill_pathname_expand_special(out, "/plain/x", sizeof(out));
        expect_str(out, "/plain/x");
        fill_pathname_expand_special(out, "", sizeof(out));
        expect_str(out, "");
        fill_pathname_abbreviate_special(out, "/scratch-home/x", sizeof(out));
        expect_str(out, "/scratch-home/x");
        fill_pathname_abbreviate_special(out, "/plain/x", sizeof(out));
        expect_str(out, "/plain/x");

        assert(unsetenv("HOME") == 0);
        fill_pathname_expand_special(out, "~/x", sizeof(out));
        expect_str(out, "~/x");
        fill_pathname_abbreviate_special(out, "~/x", sizeof(out));
        expect_str(out, "~/x");
        if (saved_copy) {
            assert(setenv("HOME", saved_copy, 1) == 0);
            free(saved_copy);
        }
    }

    /* --- filesystem helpers, confined to a mkdtemp scratch dir --- */
    {
        char scratch[] = "/tmp/file_path_test_XXXXXX";
        char path_file[256], path_dir[256], path_a[256], path_nested[256];
        char path_deep[256], path_missing[256], path_under_file[256];

        assert(mkdtemp(scratch) != NULL);
        snprintf(path_file, sizeof(path_file), "%s/file.txt", scratch);
        snprintf(path_dir, sizeof(path_dir), "%s/subdir", scratch);
        snprintf(path_a, sizeof(path_a), "%s/a", scratch);
        snprintf(path_nested, sizeof(path_nested), "%s/a/b", scratch);
        snprintf(path_deep, sizeof(path_deep), "%s/a/b/c", scratch);
        snprintf(path_missing, sizeof(path_missing), "%s/nope", scratch);
        snprintf(path_under_file, sizeof(path_under_file), "%s/file.txt/sub", scratch);

        make_file(path_file, "hello");
        assert(mkdir(path_dir, 0750) == 0);

        assert(path_is_valid(path_file));
        assert(path_is_valid(path_dir));
        assert(!path_is_valid(path_missing));
        assert(path_is_directory(path_dir));
        assert(!path_is_directory(path_file));
        assert(!path_is_directory(path_missing));
        assert(!path_is_character_special(path_file));
        assert(!path_is_character_special(path_dir));
        assert(!path_is_character_special(path_missing));
        assert(path_is_character_special("/dev/null"));
        assert(path_is_valid("/dev/null"));
        assert(!path_is_directory("/dev/null"));
        assert(path_get_size(path_file) == 5);
        assert(path_get_size("/dev/null") == 0);
        assert(path_get_size(path_missing) == -1);
        assert(path_get_size(path_dir) >= 0);

        /* path_mkdir error cases that touch nothing. */
        assert(!path_mkdir(NULL));
        assert(!path_mkdir(""));
        assert(!path_mkdir("x"));
        assert(!path_mkdir("/"));

        /* Recursive creation, then EEXIST tolerance on the second call. */
        assert(path_mkdir(path_deep));
        assert(path_is_directory(path_deep));
        assert(path_mkdir(path_deep));
        assert(path_mkdir(scratch));

        /* A regular file is neither created over nor treated as a dir. */
        assert(!path_mkdir(path_file));
        assert(!path_mkdir(path_under_file));
        assert(path_get_size(path_file) == 5);

        /* Clean up everything created above, deepest first. */
        assert(rmdir(path_deep) == 0);
        assert(rmdir(path_nested) == 0);
        assert(rmdir(path_a) == 0);
        assert(rmdir(path_dir) == 0);
        assert(unlink(path_file) == 0);
        assert(rmdir(scratch) == 0);
    }
    return 0;
}
