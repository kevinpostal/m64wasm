#include <file/config_file.h>

#include <assert.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static char base_path[1024];
static char scratch_files[24][1024];
static unsigned scratch_count;

static void remember(const char *path)
{
    assert(scratch_count < sizeof(scratch_files) / sizeof(scratch_files[0]));
    snprintf(scratch_files[scratch_count++], sizeof(scratch_files[0]), "%s", path);
}

static void cleanup_files(void)
{
    unsigned i;
    for (i = 0; i < scratch_count; ++i)
        unlink(scratch_files[i]);
}

static void derived_path(char *out, size_t size, const char *suffix)
{
    snprintf(out, size, "%s%s", base_path, suffix);
    remember(out);
}

static void write_text(const char *path, const char *text)
{
    FILE *file = fopen(path, "w");
    assert(file);
    assert(fputs(text, file) >= 0);
    assert(fclose(file) == 0);
}

static void expect_string(config_file_t *conf, const char *key, const char *expected)
{
    char *value = NULL;
    assert(config_get_string(conf, key, &value));
    assert(value && strcmp(value, expected) == 0);
    free(value);
}

static void expect_missing(config_file_t *conf, const char *key)
{
    static char sentinel[] = "sentinel";
    char *value = sentinel;
    assert(!config_get_string(conf, key, &value));
    assert(value == sentinel);
    assert(!config_entry_exists(conf, key));
}

static void expect_order(config_file_t *conf, const char *const *keys,
        const char *const *values, unsigned count)
{
    struct config_file_entry entry;
    unsigned i = 0;

    if (count == 0) {
        assert(!config_get_entry_list_head(conf, &entry));
        return;
    }
    assert(config_get_entry_list_head(conf, &entry));
    do {
        assert(i < count);
        assert(strcmp(entry.key, keys[i]) == 0);
        assert(strcmp(entry.value, values[i]) == 0);
        ++i;
    } while (config_get_entry_list_next(&entry));
    assert(i == count);
}

static char *read_stream(FILE *file)
{
    char buffer[8192];
    size_t length;
    char *text;
    assert(fseek(file, 0, SEEK_SET) == 0);
    length = fread(buffer, 1, sizeof(buffer) - 1, file);
    assert(feof(file));
    buffer[length] = '\0';
    text = strdup(buffer);
    assert(text);
    return text;
}

static char *read_text(const char *path)
{
    FILE *file = fopen(path, "r");
    char *text;
    assert(file);
    text = read_stream(file);
    assert(fclose(file) == 0);
    return text;
}

static void test_string_parsing(void)
{
    config_file_t *conf = config_file_new_from_string(
        "# full line comment\r\n"
        "   # indented comment\n"
        "\n"
        "   \t\n"
        "plain = alpha\n"
        "  spaced\t=\tbeta gamma\n"
        "quoted = \"two words\"\n"
        "hashy = \"a # b\" # trailing comment\n"
        "equals = \"x=y\"\n"
        "unquoted_equals = p=q\n"
        "video.plugin-name_1 = glide64\n"
        "[video]\n"
        "video.driver = vulkan\n"
        "dup = first\n"
        "dup = second\n"
        "a-very-long-key-name-over-16-chars = longkey\n"
        "no_equals_sign here\n"
        "no_value =\n"
        "empty_quoted = \"\"\n"
        "after_bad = survived\n"
        "crlf = win\r\n"
        "last = tail-no-newline");
    struct config_file_entry entry;
    unsigned count = 0;

    assert(conf);
    expect_string(conf, "plain", "alpha");
    assert(config_entry_exists(conf, "plain"));
    expect_string(conf, "spaced", "beta");
    expect_string(conf, "quoted", "two words");
    expect_string(conf, "hashy", "a # b");
    expect_string(conf, "equals", "x=y");
    expect_string(conf, "unquoted_equals", "p=q");
    /* The format is flat key = value; dotted keys carry the grouping
     * and a bracketed heading is not itself an entry. */
    expect_string(conf, "video.plugin-name_1", "glide64");
    expect_string(conf, "video.driver", "vulkan");
    expect_missing(conf, "[video]");
    /* Duplicate keys are both retained in order; the first wins. */
    expect_string(conf, "dup", "first");
    expect_string(conf, "a-very-long-key-name-over-16-chars", "longkey");
    expect_missing(conf, "no_equals_sign");
    expect_missing(conf, "no_value");
    expect_missing(conf, "empty_quoted");
    expect_string(conf, "after_bad", "survived");
    expect_string(conf, "crlf", "win");
    expect_string(conf, "last", "tail-no-newline");
    expect_missing(conf, "absent");

    /* Returned strings are copies the caller may mutate and free. */
    {
        char *copy = NULL;
        assert(config_get_string(conf, "plain", &copy));
        copy[0] = 'X';
        free(copy);
    }
    expect_string(conf, "plain", "alpha");

    assert(config_get_entry_list_head(conf, &entry));
    do {
        ++count;
    } while (config_get_entry_list_next(&entry));
    assert(count == 14);

    config_file_free(conf);
}

static void test_typed_getters(void)
{
    config_file_t *conf = config_file_new_from_string(
        "int = -42\n"
        "hex_int = 0x10\n"
        "hex = ff\n"
        "overflow = 99999999999999999999999999\n"
        "unsigned = 42\n"
        "big = 18446744073709551615\n"
        "double = 1.5\n"
        "float = 0.5\n"
        "yes_true = true\n"
        "one = 1\n"
        "no_false = false\n"
        "zero = 0\n"
        "maybe = yes\n"
        "single = q\n"
        "multi = qq\n"
        "words = longvalue\n");
    int i = 777;
    unsigned u = 777;
    uint64_t u64 = 777;
    double d = 7.7;
    float f = 7.7f;
    bool b = true;
    char c = 'Z';
    char buf[16];

    assert(conf);
    assert(config_get_int(conf, "int", &i) && i == -42);
    assert(config_get_int(conf, "hex_int", &i) && i == 16);
    i = 777;
    assert(!config_get_int(conf, "overflow", &i) && i == 777);
    assert(config_get_uint(conf, "unsigned", &u) && u == 42);
    u = 777;
    assert(!config_get_uint(conf, "overflow", &u) && u == 777);
    assert(config_get_uint64(conf, "big", &u64) && u64 == UINT64_MAX);
    u64 = 777;
    assert(!config_get_uint64(conf, "overflow", &u64) && u64 == 777);
    assert(config_get_hex(conf, "hex", &u) && u == 255u);
    u = 777;
    assert(!config_get_hex(conf, "absent", &u) && u == 777);
    assert(!config_get_hex(conf, "overflow", &u) && u == 777);
    assert(config_get_double(conf, "double", &d) && d == 1.5);
    assert(config_get_float(conf, "float", &f) && f == 0.5f);
    assert(config_get_bool(conf, "yes_true", &b) && b);
    assert(config_get_bool(conf, "one", &b) && b);
    assert(config_get_bool(conf, "no_false", &b) && !b);
    assert(config_get_bool(conf, "zero", &b) && !b);
    b = true;
    assert(!config_get_bool(conf, "maybe", &b) && b);
    assert(config_get_char(conf, "single", &c) && c == 'q');
    c = 'Z';
    assert(!config_get_char(conf, "multi", &c) && c == 'Z');

    /* Missing keys leave the destination untouched. */
    i = 777;
    assert(!config_get_int(conf, "absent", &i) && i == 777);
    assert(!config_get_double(conf, "absent", &d));
    assert(!config_get_float(conf, "absent", &f));
    b = true;
    assert(!config_get_bool(conf, "absent", &b) && b);
    c = 'Z';
    assert(!config_get_char(conf, "absent", &c) && c == 'Z');

    memset(buf, 'X', sizeof(buf));
    assert(config_get_array(conf, "words", buf, sizeof(buf)));
    assert(strcmp(buf, "longvalue") == 0);
    memset(buf, 'X', sizeof(buf));
    assert(!config_get_array(conf, "words", buf, 4));
    assert(strcmp(buf, "lon") == 0);
    assert(!config_get_array(conf, "absent", buf, sizeof(buf)));
    memset(buf, 'X', sizeof(buf));
    assert(config_get_path(conf, "words", buf, sizeof(buf)));
    assert(strcmp(buf, "longvalue") == 0);
    assert(!config_get_path(conf, "absent", buf, sizeof(buf)));

    config_file_free(conf);
}

static void test_setters_and_unset(void)
{
    config_file_t *conf = config_file_new_from_string("keep = old\ngone = bye\n");
    int i = 0;
    unsigned u = 0;
    uint64_t u64 = 0;
    double d = 0;
    float f = 0;
    bool b = false;
    char c = '\0';

    assert(conf);
    config_set_string(conf, "keep", "new");
    expect_string(conf, "keep", "new");
    config_set_string(conf, "added", "fresh");
    expect_string(conf, "added", "fresh");
    config_set_string(conf, "absent", NULL);
    expect_missing(conf, "absent");
    /* A NULL value on an existing key must not mutate it. */
    config_set_string(conf, "keep", NULL);
    expect_string(conf, "keep", "new");

    config_set_int(conf, "int", -7);
    assert(config_get_int(conf, "int", &i) && i == -7);
    config_set_hex(conf, "hex", 0xdeadbeefu);
    assert(config_get_hex(conf, "hex", &u) && u == 0xdeadbeefu);
    config_set_uint64(conf, "big", UINT64_MAX);
    assert(config_get_uint64(conf, "big", &u64) && u64 == UINT64_MAX);
    config_set_double(conf, "double", 1.5);
    assert(config_get_double(conf, "double", &d) && d == 1.5);
    config_set_float(conf, "float", 0.5f);
    assert(config_get_float(conf, "float", &f) && f == 0.5f);
    config_set_bool(conf, "flag", true);
    assert(config_get_bool(conf, "flag", &b) && b);
    config_set_bool(conf, "flag", false);
    assert(config_get_bool(conf, "flag", &b) && !b);
    config_set_char(conf, "letter", 'x');
    assert(config_get_char(conf, "letter", &c) && c == 'x');
    config_set_path(conf, "path", "some/where.cfg");
    expect_string(conf, "path", "some/where.cfg");

    config_unset(conf, "gone");
    expect_missing(conf, "gone");
    expect_string(conf, "keep", "new");
    config_unset(conf, "never_there");
    expect_string(conf, "keep", "new");
    config_set_string(conf, "gone", "back");
    expect_string(conf, "gone", "back");

    config_file_free(conf);

    /* Unset removes the node wherever it sits: neighbours, order and
     * later tail appends stay intact, and no storage is left behind. */
    conf = config_file_new_from_string("head = 1\nmid = 2\ntailk = 3\n");
    assert(conf);
    config_unset(conf, "head");
    expect_missing(conf, "head");
    expect_order(conf,
        (const char *[]){"mid", "tailk"},
        (const char *[]){"2", "3"}, 2);
    config_unset(conf, "tailk");
    expect_missing(conf, "tailk");
    config_set_string(conf, "newtail", "4");
    expect_order(conf,
        (const char *[]){"mid", "newtail"},
        (const char *[]){"2", "4"}, 2);
    config_unset(conf, "mid");
    config_unset(conf, "newtail");
    expect_order(conf, NULL, NULL, 0);
    config_set_string(conf, "again", "x");
    expect_string(conf, "again", "x");
    config_file_free(conf);

    /* With duplicates, unset removes only the first entry. */
    conf = config_file_new_from_string("dup = first\ndup = second\nz = 9\n");
    assert(conf);
    config_unset(conf, "dup");
    expect_string(conf, "dup", "second");
    expect_string(conf, "z", "9");
    config_unset(conf, "dup");
    expect_missing(conf, "dup");
    config_file_free(conf);

    /* An initially empty config accepts new entries in order. */
    conf = config_file_new(NULL);
    assert(conf);
    assert(!config_get_entry_list_head(conf, &(struct config_file_entry){0}));
    config_set_string(conf, "first_created", "1");
    config_set_int(conf, "second_created", 2);
    expect_string(conf, "first_created", "1");
    assert(config_get_int(conf, "second_created", &i) && i == 2);
    config_file_free(conf);

    /* Empty path also yields an empty, usable config. */
    conf = config_file_new("");
    assert(conf);
    expect_missing(conf, "anything");
    config_file_free(conf);

    assert(config_file_new_from_string(NULL) == NULL);

    conf = config_file_new_from_string("");
    assert(conf);
    expect_missing(conf, "anything");
    config_file_free(conf);
    config_file_free(NULL);
}

static void test_file_loading(void)
{
    char main_path[1024];
    char missing_path[1024];
    char buf[1024];
    config_file_t *conf;

    derived_path(main_path, sizeof(main_path), "_main.cfg");
    derived_path(missing_path, sizeof(missing_path), "_missing.cfg");
    write_text(main_path,
        "filekey = from_file\r\n"
        "number = 9\n");

    assert(config_file_exists(main_path));
    assert(!config_file_exists(missing_path));
    assert(!config_file_exists("."));
    assert(config_file_new(".") == NULL);
    assert(config_file_new(missing_path) == NULL);

    conf = config_file_new(main_path);
    assert(conf);
    expect_string(conf, "filekey", "from_file");
    expect_string(conf, "number", "9");
    assert(config_get_config_path(conf, buf, sizeof(buf)));
    assert(strcmp(buf, main_path) == 0);
    assert(!config_get_config_path(conf, NULL, sizeof(buf)));
    config_file_free(conf);

    assert(!config_get_config_path(NULL, buf, sizeof(buf)));

    /* Pathless configs have no path to copy and stay untouched. */
    conf = config_file_new_from_string("x = 1\n");
    assert(conf);
    strcpy(buf, "sentinel");
    assert(!config_get_config_path(conf, buf, sizeof(buf)));
    assert(strcmp(buf, "sentinel") == 0);
    config_file_free(conf);

    conf = config_file_new(NULL);
    assert(conf);
    strcpy(buf, "sentinel");
    assert(!config_get_config_path(conf, buf, sizeof(buf)));
    assert(strcmp(buf, "sentinel") == 0);
    config_file_free(conf);
}

static void test_includes(void)
{
    char inc_path[1024], main_path[1024], self_path[1024], tilde_inc[1024];
    char tilde_main[1024], text[4096], *home;
    config_file_t *conf;

    derived_path(inc_path, sizeof(inc_path), "_inc.cfg");
    derived_path(main_path, sizeof(main_path), "_with_inc.cfg");
    derived_path(self_path, sizeof(self_path), "_self.cfg");
    derived_path(tilde_inc, sizeof(tilde_inc), "_tilde_inc.cfg");
    derived_path(tilde_main, sizeof(tilde_main), "_tilde_main.cfg");

    write_text(inc_path, "inc_only = included\nshared = include_val\n");
    {
        const char *slash = strrchr(inc_path, '/');
        assert(slash);
        snprintf(text, sizeof(text),
            "shared = main_val\n"
            "pre2 = before_include\n"
            "#include \"%s\"\n"
            "#include \"%s_missing\"\n"
            "#include \"\"\n"
            "after = yes\n"
            "#include \"also_missing.cfg\"\n"
            "tail = ok\n", inc_path, inc_path);
        write_text(main_path, text);
        (void)slash;
    }

    conf = config_file_new(main_path);
    assert(conf);
    /* Entries before the include win; included and following ones load. */
    expect_string(conf, "shared", "main_val");
    expect_string(conf, "pre2", "before_include");
    expect_string(conf, "inc_only", "included");
    expect_string(conf, "after", "yes");
    expect_string(conf, "tail", "ok");

    /* Dumping a loaded config lists includes but not their entries. */
    {
        FILE *file = fopen(base_path, "w+");
        char *dumped;
        assert(file);
        config_file_dump(conf, file);
        dumped = read_stream(file);
        assert(strstr(dumped, "#include \"") != NULL);
        assert(strstr(dumped, "inc_only =") == NULL);
        assert(strstr(dumped, "shared = \"main_val\"") != NULL);
        free(dumped);
        assert(fclose(file) == 0);
    }

    /* Included entries are read-only: attempting to overwrite one
     * changes nothing, truncates nothing, and later appends land
     * at the tail. */
    config_set_string(conf, "inc_only", "hacked");
    expect_string(conf, "inc_only", "included");
    expect_order(conf,
        (const char *[]){"shared", "pre2", "inc_only", "shared", "after", "tail"},
        (const char *[]){"main_val", "before_include", "included",
                         "include_val", "yes", "ok"}, 6);
    config_set_string(conf, "brand_new", "N");
    expect_string(conf, "brand_new", "N");
    expect_order(conf,
        (const char *[]){"shared", "pre2", "inc_only", "shared", "after", "tail", "brand_new"},
        (const char *[]){"main_val", "before_include", "included",
                         "include_val", "yes", "ok", "N"}, 7);
    /* Writable entries still update in place after the attempt. */
    config_set_string(conf, "shared", "main2");
    expect_string(conf, "shared", "main2");
    config_file_free(conf);

    /* Relative include resolves next to the including file. */
    {
        char rel_inc[1024], rel_main[1024];
        const char *slash;
        derived_path(rel_inc, sizeof(rel_inc), "_rel_inc.cfg");
        derived_path(rel_main, sizeof(rel_main), "_rel_main.cfg");
        write_text(rel_inc, "rel = R\n");
        slash = strrchr(rel_inc, '/');
        assert(slash);
        snprintf(text, sizeof(text), "#include %s\n", slash + 1);
        write_text(rel_main, text);
        conf = config_file_new(rel_main);
        assert(conf);
        expect_string(conf, "rel", "R");
        config_file_free(conf);
    }

    /* Tilde include expands against $HOME. */
    home = getenv("HOME");
    home = home ? strdup(home) : NULL;
    write_text(tilde_inc, "tilde = T\n");
    {
        const char *slash = strrchr(tilde_inc, '/');
        assert(slash);
        snprintf(text, sizeof(text), "#include ~%s\n", slash);
        write_text(tilde_main, text);
    }
    {
        char cwd[1024];
        char *dir;
        assert(getcwd(cwd, sizeof(cwd)));
        dir = strdup(cwd);
        assert(dir);
        /* tilde_inc lives directly in the cwd */
        assert(setenv("HOME", dir, 1) == 0);
        free(dir);
    }
    conf = config_file_new(tilde_main);
    assert(conf);
    expect_string(conf, "tilde", "T");
    config_file_free(conf);
    if (home) {
        assert(setenv("HOME", home, 1) == 0);
        free(home);
    } else
        unsetenv("HOME");

    /* A file including itself stops at the include depth limit and
     * still yields its own entries. */
    snprintf(text, sizeof(text), "selfkey = v\n#include \"%s\"\n", self_path);
    write_text(self_path, text);
    conf = config_file_new(self_path);
    assert(conf);
    expect_string(conf, "selfkey", "v");
    config_file_free(conf);

    /* Includes inside a string-loaded config load nothing but do not
     * disturb neighbouring entries. */
    conf = config_file_new_from_string(
        "#include \"no_such_file.cfg\"\nbefore = b\nafter_str = a\n");
    assert(conf);
    expect_string(conf, "before", "b");
    expect_string(conf, "after_str", "a");
    config_file_free(conf);
}

static void test_append_and_write(void)
{
    char append_path[1024], empty_path[1024], out_path[1024], stdout_path[1024];
    config_file_t *conf;
    char *text;
    int saved, fd;

    derived_path(append_path, sizeof(append_path), "_append.cfg");
    derived_path(empty_path, sizeof(empty_path), "_append_empty.cfg");
    derived_path(out_path, sizeof(out_path), "_written.cfg");
    derived_path(stdout_path, sizeof(stdout_path), "_stdout.cfg");
    write_text(append_path, "shared = appended\nonly_appended = A\n");
    write_text(empty_path, "");

    conf = config_file_new_from_string("shared = orig\n");
    assert(conf);
    assert(config_append_file(conf, append_path));
    expect_string(conf, "shared", "appended");
    expect_string(conf, "only_appended", "A");
    {
        char missing_append[1024];
        derived_path(missing_append, sizeof(missing_append), "_append_missing.cfg");
        assert(!config_append_file(conf, missing_append));
    }
    assert(config_append_file(conf, empty_path));
    expect_string(conf, "shared", "appended");
    config_file_free(conf);

    conf = config_file_new_from_string("alpha = 1\n");
    assert(conf);
    config_set_string(conf, "beta", "two words");
    assert(config_file_write(conf, out_path));
    assert(!config_file_write(conf, "."));
    {
        config_file_t *reloaded = config_file_new(out_path);
        assert(reloaded);
        expect_string(reloaded, "alpha", "1");
        expect_string(reloaded, "beta", "two words");
        config_file_free(reloaded);
    }

    /* An empty path dumps to stdout. */
    fflush(stdout);
    saved = dup(STDOUT_FILENO);
    assert(saved >= 0);
    fd = open(stdout_path, O_WRONLY | O_CREAT | O_TRUNC, 0600);
    assert(fd >= 0);
    assert(dup2(fd, STDOUT_FILENO) >= 0);
    assert(config_file_write(conf, ""));
    fflush(stdout);
    assert(dup2(saved, STDOUT_FILENO) >= 0);
    close(saved);
    close(fd);
    text = read_text(stdout_path);
    assert(strstr(text, "alpha = \"1\"") != NULL);
    assert(strstr(text, "beta = \"two words\"") != NULL);
    free(text);

    config_file_free(conf);
}

int main(void)
{
    char cwd[1024];
    char tmpl[1024];
    int fd;

    assert(getcwd(cwd, sizeof(cwd)));
    snprintf(tmpl, sizeof(tmpl), "%s/config_file_test_XXXXXX", cwd);
    fd = mkstemp(tmpl);
    assert(fd >= 0);
    close(fd);
    /* The mkstemp file is only a name source; derived names are used. */
    remember(tmpl);
    snprintf(base_path, sizeof(base_path), "%s", tmpl);

    test_string_parsing();
    test_typed_getters();
    test_setters_and_unset();
    test_file_loading();
    test_includes();
    test_append_and_write();

    cleanup_files();
    return 0;
}
