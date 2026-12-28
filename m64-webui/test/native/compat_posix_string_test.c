/*
 * compat_posix_string.c is Windows-only: its entire body is under
 * #ifdef _WIN32, and posix_string.h only remaps names under _WIN32
 * (strtok_r) / _MSC_VER (strcasecmp, strdup, and isblank pre-2013).
 * On Linux/macOS the translation unit is empty, so there are no
 * production points to hit here; the POSIX branch below verifies the
 * system-provided contract the header leaves in place (it must not
 * macro-remap these names), while the _WIN32 branch exercises the
 * real retro_*__ implementations. There is no strndup in this tree.
 */
#include <assert.h>
#include <stdlib.h>
#include <string.h>

#include <compat/posix_string.h>

#if defined(_WIN32)
/* Defined in compat_posix_string.c; retro_*__ names are not declared
 * by posix_string.h (only the macro aliases are). */
char *retro_strdup__(const char *orig);
int retro_strcasecmp__(const char *a, const char *b);
int retro_isblank__(int c);
char *retro_strtok_r__(char *str, const char *delim, char **saveptr);

static void test_strdup(void)
{
    const char *src = "hello";
    char *copy = retro_strdup__(src);
    assert(copy && copy != src && strcmp(copy, "hello") == 0);
    copy[0] = 'J';
    assert(strcmp(src, "hello") == 0 && strcmp(copy, "Jello") == 0);
    free(copy);

    copy = retro_strdup__("");
    assert(copy && copy[0] == '\0');
    free(copy);
}

static void test_strcasecmp(void)
{
    assert(retro_strcasecmp__("AbC", "aBc") == 0);
    assert(retro_strcasecmp__("", "") == 0);
    assert(retro_strcasecmp__("a", "B") < 0);
    assert(retro_strcasecmp__("B", "a") > 0);
    assert(retro_strcasecmp__("ab", "a") > 0);
    assert(retro_strcasecmp__("a", "ab") < 0);
    assert(retro_strcasecmp__("", "a") < 0);
    assert(retro_strcasecmp__("a", "") > 0);
    /* Exact lowered-difference contract of the implementation. */
    assert(retro_strcasecmp__("a", "B") == 'a' - 'b');
    assert(retro_strcasecmp__("ab", "a") == 'b');
}

static void test_isblank(void)
{
    assert(retro_isblank__(' '));
    assert(retro_isblank__('\t'));
    assert(!retro_isblank__('\n'));
    assert(!retro_isblank__('\r'));
    assert(!retro_isblank__('a'));
    assert(!retro_isblank__('\0'));
    assert(!retro_isblank__(EOF));
}

static void test_strtok_r(void)
{
    char buf[] = ",,one two,,three,";
    char *saveptr = NULL;
    char *tok = retro_strtok_r__(buf, " ,\t", &saveptr);
    assert(tok && strcmp(tok, "one") == 0);
    tok = retro_strtok_r__(NULL, " ,\t", &saveptr);
    assert(tok && strcmp(tok, "two") == 0);
    tok = retro_strtok_r__(NULL, " ,\t", &saveptr);
    assert(tok && strcmp(tok, "three") == 0);
    assert(retro_strtok_r__(NULL, " ,\t", &saveptr) == NULL);
    assert(retro_strtok_r__(NULL, " ,\t", &saveptr) == NULL);

    char single[] = "x";
    saveptr = NULL;
    tok = retro_strtok_r__(single, ",", &saveptr);
    assert(tok && strcmp(tok, "x") == 0);
    assert(retro_strtok_r__(NULL, ",", &saveptr) == NULL);

    char only_delims[] = ",,,";
    saveptr = NULL;
    assert(retro_strtok_r__(only_delims, ",", &saveptr) == NULL);

    char empty[] = "";
    saveptr = NULL;
    assert(retro_strtok_r__(empty, ",", &saveptr) == NULL);

    /* Rejected arguments. */
    saveptr = NULL;
    assert(retro_strtok_r__(single, NULL, &saveptr) == NULL);
    assert(retro_strtok_r__(single, ",", NULL) == NULL);
}
#else
#include <ctype.h>
#include <strings.h>

static void test_posix_contract(void)
{
    /* No macro remapping on this platform: the libc functions are
     * used directly (strdup/strcasecmp/strtok_r/isblank). */
    const char *src = "hello";
    char *copy = strdup(src);
    assert(copy && copy != src && strcmp(copy, "hello") == 0);
    copy[0] = 'J';
    assert(strcmp(src, "hello") == 0);
    free(copy);

    assert(strcasecmp("AbC", "aBc") == 0);
    assert(strcasecmp("a", "B") < 0);
    assert(strcasecmp("B", "a") > 0);
    assert(strcasecmp("ab", "a") > 0);
    assert(strcasecmp("", "a") < 0);

    assert(isblank(' ') && isblank('\t'));
    assert(!isblank('\n') && !isblank('a'));

    char buf[] = ",,one two,,three,";
    char *saveptr = NULL;
    char *tok = strtok_r(buf, " ,\t", &saveptr);
    assert(tok && strcmp(tok, "one") == 0);
    tok = strtok_r(NULL, " ,\t", &saveptr);
    assert(tok && strcmp(tok, "two") == 0);
    tok = strtok_r(NULL, " ,\t", &saveptr);
    assert(tok && strcmp(tok, "three") == 0);
    assert(strtok_r(NULL, " ,\t", &saveptr) == NULL);
}
#endif

int main(void)
{
#if defined(_WIN32)
    test_strdup();
    test_strcasecmp();
    test_isblank();
    test_strtok_r();
#else
    test_posix_contract();
#endif
    return 0;
}
