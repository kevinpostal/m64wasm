#include <assert.h>
#include <stdlib.h>
#include <string.h>

#include <string/stdstring.h>

static void expect_upper(const char *input, const char *expected)
{
    char buf[128];
    assert(strlen(input) < sizeof(buf));
    strcpy(buf, input);
    assert(string_to_upper(buf) == buf);
    assert(strcmp(buf, expected) == 0);
}

static void expect_lower(const char *input, const char *expected)
{
    char buf[128];
    assert(strlen(input) < sizeof(buf));
    strcpy(buf, input);
    assert(string_to_lower(buf) == buf);
    assert(strcmp(buf, expected) == 0);
}

static void expect_ucwords(const char *input, const char *expected)
{
    char buf[128];
    assert(strlen(input) < sizeof(buf));
    strcpy(buf, input);
    assert(string_ucwords(buf) == buf);
    assert(strcmp(buf, expected) == 0);
}

static void expect_trim(char *(*fn)(char *), const char *input,
        const char *expected)
{
    char buf[128];
    assert(strlen(input) < sizeof(buf));
    strcpy(buf, input);
    assert(fn(buf) == buf);
    assert(strcmp(buf, expected) == 0);
}

static void expect_replace(const char *input, const char *pattern,
        const char *replacement, const char *expected)
{
    char *out = string_replace_substring(input, pattern, replacement);
    assert(out);
    assert(out != input);
    assert(strcmp(out, expected) == 0);
    free(out);
}

static void expect_wrap(const char *input, int width, bool unicode,
        const char *expected)
{
    char buf[256];
    memset(buf, 'X', sizeof(buf));
    assert(string_is_empty(input) || strlen(input) < sizeof(buf));
    assert(word_wrap(buf, input, width, unicode) == buf);
    assert(strcmp(buf, expected) == 0);
}

static void test_case_and_ucwords(void)
{
    expect_upper("", "");
    expect_upper("aBc9!z", "ABC9!Z");
    expect_upper("ALREADY UPPER", "ALREADY UPPER");
    expect_upper("123 !?", "123 !?");

    expect_lower("", "");
    expect_lower("AbC9!Z", "abc9!z");
    expect_lower("already lower", "already lower");

    expect_ucwords("", "");
    expect_ucwords("a", "A");
    expect_ucwords("hello world", "Hello World");
    expect_ucwords("hello  world", "Hello  World");
    expect_ucwords("a b c", "A B C");
    expect_ucwords("HELLO WORLD", "HELLO WORLD");
    expect_ucwords("123 abc def", "123 Abc Def");
    expect_ucwords(" hello", " Hello");
    expect_ucwords("ab ", "Ab ");
    expect_ucwords(" x y ", " X Y ");
}

static void test_trim(void)
{
    /* NULL is passed through untouched by every trim entry point. */
    assert(string_trim_whitespace_left(NULL) == NULL);
    assert(string_trim_whitespace_right(NULL) == NULL);
    assert(string_trim_whitespace(NULL) == NULL);

    expect_trim(string_trim_whitespace_left, "", "");
    expect_trim(string_trim_whitespace_left, "abc", "abc");
    expect_trim(string_trim_whitespace_left, "  abc", "abc");
    expect_trim(string_trim_whitespace_left, "\t\n abc \t", "abc \t");
    expect_trim(string_trim_whitespace_left, "   ", "");
    expect_trim(string_trim_whitespace_left, " a", "a");

    expect_trim(string_trim_whitespace_right, "", "");
    expect_trim(string_trim_whitespace_right, "abc", "abc");
    expect_trim(string_trim_whitespace_right, "abc  ", "abc");
    expect_trim(string_trim_whitespace_right, "abc \t\n", "abc");
    expect_trim(string_trim_whitespace_right, "   ", "");
    expect_trim(string_trim_whitespace_right, "a ", "a");
    expect_trim(string_trim_whitespace_right, " a ", " a");

    expect_trim(string_trim_whitespace, "", "");
    expect_trim(string_trim_whitespace, "abc", "abc");
    expect_trim(string_trim_whitespace, "  abc  ", "abc");
    expect_trim(string_trim_whitespace, "\t x y \n", "x y");
    expect_trim(string_trim_whitespace, "   ", "");
    expect_trim(string_trim_whitespace, " ", "");
}

static void test_replace(void)
{
    /* NULL pattern / replacement duplicate the input. */
    expect_replace("abc", NULL, "x", "abc");
    expect_replace("abc", "a", NULL, "abc");
    expect_replace("abc", NULL, NULL, "abc");
    expect_replace("", NULL, "x", "");

    expect_replace("abc", "x", "y", "abc");
    expect_replace("", "x", "y", "");
    expect_replace("ab", "abc", "x", "ab");

    expect_replace("abc", "b", "XYZ", "aXYZc");
    expect_replace("aXYZb", "XYZ", "q", "aqb");
    expect_replace("abc", "b", "z", "azc");
    expect_replace("aXbXc", "X", "", "abc");

    expect_replace("aa aa aa", "aa", "b", "b b b");
    expect_replace("xxxx", "xx", "y", "yy");
    expect_replace("abc", "abc", "z", "z");
    expect_replace("abc", "a", "z", "zbc");
    expect_replace("abc", "c", "z", "abz");

    /* Matches are non-overlapping and replacement text is not rescanned. */
    expect_replace("aaaa", "aa", "b", "bb");
    expect_replace("ababab", "aba", "X", "Xbab");
    expect_replace("aaa", "a", "aa", "aaaaaa");

    /* Empty pattern returns an unchanged copy (like NULL pattern). */
    expect_replace("abc", "", "x", "abc");
    expect_replace("abc", "", "", "abc");
    expect_replace("", "", "x", "");

    /* No-match and match-then-end exits of both replacement scans. */
    expect_replace("zzz", "a", "b", "zzz");
    expect_replace("zza", "a", "b", "zzb");
}

static void test_word_wrap(void)
{
    expect_wrap("", 5, true, "");
    expect_wrap("hello", 10, true, "hello");
    expect_wrap("abc", 3, true, "abc");
    expect_wrap("ab c", 2, true, "ab\nc");
    expect_wrap("ab cde", 4, true, "ab\ncde");
    /* Regression: post-space segment exactly filling the width used
     * to rewind to the same space forever. */
    expect_wrap("ab cd", 2, true, "ab\ncd");
    expect_wrap("ab cd ef", 2, true, "ab\ncd\nef");
    expect_wrap("ab cdef", 2, true, "ab\ncdef");
    expect_wrap("abcdefgh", 3, true, "abcdefgh");
    expect_wrap("ab", 1, true, "ab");
    expect_wrap("one two three", 20, true, "one two three");

    /* Embedded newline is preserved when no wrapping is needed. */
    expect_wrap("ab\ncd ef", 10, true, "ab\ncd ef");
    expect_wrap("\nab", 10, true, "\nab");

    /* Multibyte characters: "éé éé" (each é is two bytes). */
    expect_wrap("\xc3\xa9\xc3\xa9 \xc3\xa9\xc3\xa9", 3, true,
            "\xc3\xa9\xc3\xa9\n\xc3\xa9\xc3\xa9");
    expect_wrap("caf\xc3\xa9", 20, false, "caf\xc3\xa9");
    expect_wrap("caf\xc3\xa9", 20, true, "caf\xc3\xa9");
    /* Regression: multibyte segment exactly filling/overshooting the
     * width in byte-counting mode. */
    expect_wrap("\xc3\xa9\xc3\xa9 \xc3\xa9\xc3\xa9", 3, false,
            "\xc3\xa9\xc3\xa9\n\xc3\xa9\xc3\xa9");
}

static void test_header_helpers(void)
{
    char same[] = "AbC";
    char buf[32];

    assert(string_is_empty(NULL));
    assert(string_is_empty(""));
    assert(!string_is_empty("x"));

    assert(string_is_equal("abc", "abc"));
    assert(string_is_equal("", ""));
    assert(!string_is_equal("abc", "abd"));
    assert(!string_is_equal("abc", "ab"));
    assert(!string_is_equal("Abc", "abc"));
    assert(!string_is_equal(NULL, "x"));
    assert(!string_is_equal("x", NULL));
    assert(!string_is_equal(NULL, NULL));
    assert(string_is_not_equal("abc", "abd"));
    assert(!string_is_not_equal("abc", "abc"));
    assert(string_is_not_equal(NULL, "x"));

    assert(string_is_equal_case_insensitive("AbC", "aBc"));
    assert(string_is_equal_case_insensitive(same, same));
    assert(string_is_equal_case_insensitive("", ""));
    assert(!string_is_equal_case_insensitive("abc", "abd"));
    assert(!string_is_equal_case_insensitive("ab", "abc"));
    assert(!string_is_equal_case_insensitive("abc", "ab"));
    assert(!string_is_equal_case_insensitive("", "a"));
    assert(!string_is_equal_case_insensitive(NULL, "x"));
    assert(!string_is_equal_case_insensitive("x", NULL));
    assert(string_is_equal_noncase("AbC", "aBc"));
    assert(!string_is_equal_noncase("abc", "abd"));

    assert(string_is_equal_fast("abc", "abc", 3));
    assert(string_is_equal_fast("abc", "abd", 2));
    assert(string_is_equal_fast("abc", "xyz", 0));
    assert(!string_is_equal_fast("abc", "abd", 3));
    assert(string_is_not_equal_fast("abc", "abd", 3));
    assert(!string_is_not_equal_fast("abc", "abd", 2));

    buf[0] = '\0';
    string_add_between_pairs(buf, "mid", sizeof(buf));
    assert(strcmp(buf, " (mid)") == 0);
    string_add_colon(buf, sizeof(buf));
    string_add_single_quote(buf, sizeof(buf));
    string_add_quote(buf, sizeof(buf));
    string_add_bracket_open(buf, sizeof(buf));
    string_add_bracket_close(buf, sizeof(buf));
    string_add_glob_open(buf, sizeof(buf));
    string_add_glob_close(buf, sizeof(buf));
    assert(strcmp(buf, " (mid):'\"{}glob('**')") == 0);
}

int main(void)
{
    test_case_and_ucwords();
    test_trim();
    test_replace();
    test_word_wrap();
    test_header_helpers();
    return 0;
}
