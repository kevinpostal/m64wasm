#include <assert.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include <file/config_file.h>
#include <file/config_file_userdata.h>

static struct config_file_userdata *make_userdata(config_file_t *conf,
        const char *prefix0, const char *prefix1,
        struct config_file_userdata *usr)
{
    usr->conf = conf;
    usr->prefix[0] = prefix0;
    usr->prefix[1] = prefix1;
    return usr;
}

static config_file_t *parse_fixture(void)
{
    config_file_t *conf = config_file_new_from_string(
        "aa_gain = 1.5\n"
        "bb_gain = 2.5\n"
        "bb_fallback = -2.25\n"
        "aa_zero = 0\n"
        "aa_count = -7\n"
        "bb_count = 8\n"
        "bb_hex = 0x10\n"
        "aa_big = 99999999999999999999999\n"
        "bb_big = 42\n"
        "_level = 3\n"
        "aa_fnums = \"1.5 -2.25 0.5\"\n"
        "bb_fnums = \"9 9\"\n"
        "bb_fonly = \"25 0\"\n"
        "aa_nums = \"3 -4 5\"\n"
        "bb_nums = \"7 8\"\n"
        "bb_ionly = \"-5 6\"\n"
        "aa_trunc = \"1.9 -2.9\"\n"
        "aa_junkf = \"abc 1.5\"\n"
        "aa_spaces = \"1  2   3\"\n"
        "aa_single = \"42\"\n"
        "aa_name = \"hello world\"\n"
        "bb_name = second-choice\n"
        "bb_onlys = fallback-name\n");
    assert(conf);
    return conf;
}

static void test_float(void)
{
    config_file_t *conf = parse_fixture();
    struct config_file_userdata usr;
    float value = 777.0f;

    /* prefix[0] wins when both prefixes define the key. */
    assert(config_userdata_get_float(
               make_userdata(conf, "aa", "bb", &usr), "gain", &value, 99.0f) == 1);
    assert(value == 1.5f);

    /* prefix[1] is used when prefix[0] has no such key. */
    value = 777.0f;
    assert(config_userdata_get_float(
               make_userdata(conf, "aa", "bb", &usr), "fallback", &value, 99.0f) == 1);
    assert(value == -2.25f);

    /* A present zero is a hit, not the default. */
    value = 777.0f;
    assert(config_userdata_get_float(
               make_userdata(conf, "aa", "bb", &usr), "zero", &value, 99.0f) == 1);
    assert(value == 0.0f);

    /* Missing in both: default is stored and 0 is returned. */
    value = 777.0f;
    assert(config_userdata_get_float(
               make_userdata(conf, "aa", "bb", &usr), "absent", &value, 7.5f) == 0);
    assert(value == 7.5f);

    config_file_free(conf);
}

static void test_int(void)
{
    config_file_t *conf = parse_fixture();
    struct config_file_userdata usr;
    int value;

    value = 777;
    assert(config_userdata_get_int(
               make_userdata(conf, "aa", "bb", &usr), "count", &value, 99) == 1);
    assert(value == -7);

    /* config ints parse with base 0, so a hex literal in prefix[1] wins here. */
    value = 777;
    assert(config_userdata_get_int(
               make_userdata(conf, "aa", "bb", &usr), "hex", &value, 99) == 1);
    assert(value == 16);

    /* An overflowing prefix[0] value is not a hit; prefix[1] is tried. */
    value = 777;
    assert(config_userdata_get_int(
               make_userdata(conf, "aa", "bb", &usr), "big", &value, 99) == 1);
    assert(value == 42);

    /* Empty prefix[1] joins as "_key". */
    value = 777;
    assert(config_userdata_get_int(
               make_userdata(conf, "aa", "", &usr), "level", &value, 99) == 1);
    assert(value == 3);

    value = 777;
    assert(config_userdata_get_int(
               make_userdata(conf, "aa", "bb", &usr), "absent", &value, -13) == 0);
    assert(value == -13);

    config_file_free(conf);
}

static void test_long_key_truncation(void)
{
    config_file_t *conf = config_file_new(NULL);
    struct config_file_userdata usr;
    char prefix0[201];
    char key_str[101];
    char joined[256];
    int value = 777;

    assert(conf);
    memset(prefix0, 'p', 200);
    prefix0[200] = '\0';
    memset(key_str, 'k', 100);
    key_str[100] = '\0';

    /* The 256-byte join buffer keeps 200 prefix bytes, '_', and 54 key bytes. */
    memset(joined, 'p', 200);
    joined[200] = '_';
    memset(joined + 201, 'k', 54);
    joined[255] = '\0';
    assert(strlen(joined) == 255);
    config_set_string(conf, joined, "9");

    assert(config_userdata_get_int(
               make_userdata(conf, prefix0, "bb", &usr), key_str, &value, 99) == 1);
    assert(value == 9);

    config_file_free(conf);
}

static void test_float_array(void)
{
    config_file_t *conf = parse_fixture();
    struct config_file_userdata usr;
    const float defaults[2] = {7.5f, -8.5f};
    float *values = NULL;
    unsigned num = 777;

    /* prefix[0] string, split on spaces; defaults are ignored. */
    assert(config_userdata_get_float_array(
               make_userdata(conf, "aa", "bb", &usr), "fnums",
               &values, &num, defaults, 2) == 1);
    assert(values && num == 3);
    assert(values[0] == 1.5f && values[1] == -2.25f && values[2] == 0.5f);
    free(values);

    /* prefix[1] fallback. */
    values = NULL;
    num = 777;
    assert(config_userdata_get_float_array(
               make_userdata(conf, "aa", "bb", &usr), "fonly",
               &values, &num, defaults, 2) == 1);
    assert(values && num == 2);
    assert(values[0] == 25.0f && values[1] == 0.0f);
    free(values);

    /* A non-numeric token converts to 0, like strtod. */
    values = NULL;
    num = 777;
    assert(config_userdata_get_float_array(
               make_userdata(conf, "aa", "bb", &usr), "junkf",
               &values, &num, defaults, 2) == 1);
    assert(values && num == 2);
    assert(values[0] == 0.0f && values[1] == 1.5f);
    free(values);

    /* Single element. */
    values = NULL;
    num = 777;
    assert(config_userdata_get_float_array(
               make_userdata(conf, "aa", "bb", &usr), "single",
               &values, &num, defaults, 2) == 1);
    assert(values && num == 1 && values[0] == 42.0f);
    free(values);

    /* Missing: an independent copy of the defaults, and 0 is returned. */
    values = NULL;
    num = 777;
    assert(config_userdata_get_float_array(
               make_userdata(conf, "aa", "bb", &usr), "absent",
               &values, &num, defaults, 2) == 0);
    assert(values && values != defaults && num == 2);
    assert(values[0] == 7.5f && values[1] == -8.5f);
    values[0] = 0.0f;
    assert(defaults[0] == 7.5f);
    free(values);

    /* Missing with zero defaults: count is zero. */
    {
        const float dummy = 0.0f;
        values = NULL;
        num = 777;
        assert(config_userdata_get_float_array(
                   make_userdata(conf, "aa", "bb", &usr), "absent",
                   &values, &num, &dummy, 0) == 0);
        assert(num == 0);
        free(values);
    }

    config_file_free(conf);
}

static void test_int_array(void)
{
    config_file_t *conf = parse_fixture();
    struct config_file_userdata usr;
    const int defaults[3] = {10, -20, 30};
    int *values = NULL;
    unsigned num = 777;

    assert(config_userdata_get_int_array(
               make_userdata(conf, "aa", "bb", &usr), "nums",
               &values, &num, defaults, 3) == 1);
    assert(values && num == 3);
    assert(values[0] == 3 && values[1] == -4 && values[2] == 5);
    free(values);

    /* prefix[1] fallback when prefix[0] has no such key. */
    values = NULL;
    num = 777;
    assert(config_userdata_get_int_array(
               make_userdata(conf, "aa", "bb", &usr), "ionly",
               &values, &num, defaults, 3) == 1);
    assert(values && num == 2);
    assert(values[0] == -5 && values[1] == 6);
    free(values);

    /* Runs of spaces collapse (strtok-style split), yielding three items. */
    values = NULL;
    num = 777;
    assert(config_userdata_get_int_array(
               make_userdata(conf, "aa", "bb", &usr), "spaces",
               &values, &num, defaults, 3) == 1);
    assert(values && num == 3);
    assert(values[0] == 1 && values[1] == 2 && values[2] == 3);
    free(values);

    /* Fractional tokens truncate toward zero through strtod + cast. */
    values = NULL;
    num = 777;
    assert(config_userdata_get_int_array(
               make_userdata(conf, "aa", "bb", &usr), "trunc",
               &values, &num, defaults, 3) == 1);
    assert(values && num == 2);
    assert(values[0] == 1 && values[1] == -2);
    free(values);

    /* Missing: independent copy of the defaults, and 0 is returned. */
    values = NULL;
    num = 777;
    assert(config_userdata_get_int_array(
               make_userdata(conf, "aa", "bb", &usr), "absent",
               &values, &num, defaults, 3) == 0);
    assert(values && values != defaults && num == 3);
    assert(values[0] == 10 && values[1] == -20 && values[2] == 30);
    values[1] = 0;
    assert(defaults[1] == -20);
    free(values);

    config_file_free(conf);
}

static void test_string(void)
{
    config_file_t *conf = parse_fixture();
    struct config_file_userdata usr;
    char *output = NULL;

    /* prefix[0] wins; the result is a heap copy the caller may mutate. */
    assert(config_userdata_get_string(
               make_userdata(conf, "aa", "bb", &usr), "name",
               &output, "fallback") == 1);
    assert(output && strcmp(output, "hello world") == 0);
    output[0] = 'X';
    free(output);
    output = NULL;
    assert(config_userdata_get_string(
               make_userdata(conf, "aa", "bb", &usr), "name",
               &output, "fallback") == 1);
    assert(output && strcmp(output, "hello world") == 0);
    free(output);

    /* prefix[1] fallback. */
    output = NULL;
    assert(config_userdata_get_string(
               make_userdata(conf, "aa", "bb", &usr), "onlys",
               &output, "fallback") == 1);
    assert(output && strcmp(output, "fallback-name") == 0);
    free(output);

    /* Missing: a fresh copy of the default, and 0 is returned. */
    {
        char default_buf[] = "fallback";
        output = NULL;
        assert(config_userdata_get_string(
                   make_userdata(conf, "aa", "bb", &usr), "absent",
                   &output, default_buf) == 0);
        assert(output && output != default_buf);
        assert(strcmp(output, "fallback") == 0);
        output[0] = 'X';
        assert(default_buf[0] == 'f');
        free(output);
    }

    config_file_free(conf);
}

static void test_round_trip_and_free(void)
{
    char path[] = "/tmp/m64_userdata_XXXXXX";
    struct config_file_userdata usr;
    struct config_file_userdata *heap;
    config_file_t *conf;
    config_file_t *reloaded;
    int fd;
    int ivalue = 777;
    float fvalue = 777.0f;
    char *output = NULL;
    float *fvalues = NULL;
    int *ivalues = NULL;
    unsigned num = 777;
    const float fdefaults[1] = {9.0f};
    const int idefaults[1] = {9};

    fd = mkstemp(path);
    assert(fd >= 0);
    close(fd);

    /* Build scratch config data through the public setters. */
    conf = config_file_new(NULL);
    assert(conf);
    config_set_float(conf, "aa_gain", 1.5f);
    config_set_float(conf, "bb_fallback", -2.25f);
    config_set_int(conf, "aa_count", -42);
    config_set_string(conf, "aa_name", "hello world");
    config_set_string(conf, "bb_onlys", "second");
    config_set_string(conf, "aa_fnums", "1.5 -2.25 0.5");
    config_set_string(conf, "aa_nums", "3 -4 5");
    config_set_string(conf, "aa_empty", "");

    /* An explicitly set empty string is present (before any file round trip). */
    assert(config_userdata_get_string(
               make_userdata(conf, "aa", "bb", &usr), "empty",
               &output, "fallback") == 1);
    assert(output && output[0] == '\0');
    free(output);
    output = NULL;

    /* An explicitly set empty array string yields zero elements. */
    assert(config_userdata_get_int_array(
               make_userdata(conf, "aa", "bb", &usr), "empty",
               &ivalues, &num, idefaults, 1) == 1);
    assert(num == 0);
    free(ivalues);
    ivalues = NULL;

    /* Serialize to the scratch file, then parse it back. */
    assert(config_file_write(conf, path));
    config_file_free(conf);

    reloaded = config_file_new(path);
    assert(reloaded);
    assert(unlink(path) == 0);

    assert(config_userdata_get_float(
               make_userdata(reloaded, "aa", "bb", &usr), "gain",
               &fvalue, 99.0f) == 1);
    assert(fvalue == 1.5f);
    fvalue = 777.0f;
    assert(config_userdata_get_float(
               make_userdata(reloaded, "aa", "bb", &usr), "fallback",
               &fvalue, 99.0f) == 1);
    assert(fvalue == -2.25f);
    assert(config_userdata_get_int(
               make_userdata(reloaded, "aa", "bb", &usr), "count",
               &ivalue, 99) == 1);
    assert(ivalue == -42);

    num = 777;
    assert(config_userdata_get_float_array(
               make_userdata(reloaded, "aa", "bb", &usr), "fnums",
               &fvalues, &num, fdefaults, 1) == 1);
    assert(fvalues && num == 3);
    assert(fvalues[0] == 1.5f && fvalues[1] == -2.25f && fvalues[2] == 0.5f);
    free(fvalues);

    num = 777;
    assert(config_userdata_get_int_array(
               make_userdata(reloaded, "aa", "bb", &usr), "nums",
               &ivalues, &num, idefaults, 1) == 1);
    assert(ivalues && num == 3);
    assert(ivalues[0] == 3 && ivalues[1] == -4 && ivalues[2] == 5);
    free(ivalues);

    assert(config_userdata_get_string(
               make_userdata(reloaded, "aa", "bb", &usr), "name",
               &output, "fallback") == 1);
    assert(output && strcmp(output, "hello world") == 0);
    free(output);
    output = NULL;
    assert(config_userdata_get_string(
               make_userdata(reloaded, "aa", "bb", &usr), "onlys",
               &output, "fallback") == 1);
    assert(output && strcmp(output, "second") == 0);
    free(output);

    /* config_userdata_free releases only the userdata struct, not conf. */
    config_userdata_free(NULL);
    heap = malloc(sizeof(*heap));
    assert(heap);
    heap->conf = reloaded;
    heap->prefix[0] = "aa";
    heap->prefix[1] = "bb";
    config_userdata_free(heap);

    ivalue = 777;
    assert(config_userdata_get_int(
               make_userdata(reloaded, "aa", "bb", &usr), "count",
               &ivalue, 99) == 1);
    assert(ivalue == -42);

    config_file_free(reloaded);
}

int main(void)
{
    test_float();
    test_int();
    test_long_key_truncation();
    test_float_array();
    test_int_array();
    test_string();
    test_round_trip_and_free();
    return 0;
}
