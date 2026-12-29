/*
 * compat_snprintf.c is MSVC-only: its entire body (c99_snprintf_retro__
 * and c99_vsnprintf_retro__) is under #ifdef _MSC_VER, and msvc.h only
 * remaps snprintf/vsnprintf for _MSC_VER < 1900 / < 1600. On
 * Linux/macOS the translation unit is empty, so there are no
 * production points to hit here; the non-MSVC branch verifies the
 * C99 snprintf/vsnprintf contract (would-be length return, NUL
 * termination on truncation, size-0 measurement) that the retro
 * wrappers exist to reproduce, while the _MSC_VER branch exercises
 * the real implementations.
 */
#include <assert.h>
#include <stdarg.h>
#include <stdio.h>
#include <string.h>

#if defined(_MSC_VER)
/* Defined in compat_snprintf.c for every _MSC_VER, but only declared
 * by msvc.h for very old compilers; declare them directly here. */
int c99_snprintf_retro__(char *outBuf, size_t size, const char *format, ...);
int c99_vsnprintf_retro__(char *outBuf, size_t size, const char *format, va_list ap);

static int call_vsnprintf(char *buf, size_t size, const char *format, ...)
{
    va_list ap;
    int ret;
    va_start(ap, format);
    ret = c99_vsnprintf_retro__(buf, size, format, ap);
    va_end(ap);
    return ret;
}

static void test_snprintf(void)
{
    char buf[32];

    /* "abc42" is 5 chars: return is the would-be length. */
    memset(buf, 'X', sizeof(buf));
    assert(c99_snprintf_retro__(buf, sizeof(buf), "abc%d", 42) == 5);
    assert(strcmp(buf, "abc42") == 0);

    /* Truncation: buffer holds the NUL-terminated prefix only. */
    memset(buf, 'X', sizeof(buf));
    assert(c99_snprintf_retro__(buf, 4, "abc%d", 42) == 5);
    assert(memcmp(buf, "abc\0", 4) == 0 && buf[4] == 'X');

    /* Size 1: only the terminator is written. */
    memset(buf, 'X', sizeof(buf));
    assert(c99_snprintf_retro__(buf, 1, "abc%d", 42) == 5);
    assert(buf[0] == '\0' && buf[1] == 'X');

    /* Size 0: nothing written (NULL allowed), length still returned. */
    memset(buf, 'X', sizeof(buf));
    assert(c99_snprintf_retro__(buf, 0, "abc%d", 42) == 5);
    assert(buf[0] == 'X');
    assert(c99_snprintf_retro__(NULL, 0, "abc%d", 42) == 5);

    assert(c99_snprintf_retro__(buf, sizeof(buf), "") == 0);
    assert(buf[0] == '\0');
    assert(c99_snprintf_retro__(buf, sizeof(buf), "%s=%03d", "id", 7) == 6);
    assert(strcmp(buf, "id=007") == 0);
    assert(c99_snprintf_retro__(buf, sizeof(buf), "%c", 'z') == 1);
    assert(strcmp(buf, "z") == 0);

    /* vsnprintf entry point behaves identically. */
    memset(buf, 'X', sizeof(buf));
    assert(call_vsnprintf(buf, 4, "abc%d", 42) == 5);
    assert(memcmp(buf, "abc\0", 4) == 0 && buf[4] == 'X');
    assert(call_vsnprintf(buf, sizeof(buf), "abc%d", 42) == 5);
    assert(strcmp(buf, "abc42") == 0);
    assert(call_vsnprintf(NULL, 0, "abc%d", 42) == 5);
}
#else
static int call_vsnprintf(char *buf, size_t size, const char *format, ...)
{
    va_list ap;
    int ret;
    va_start(ap, format);
    ret = vsnprintf(buf, size, format, ap);
    va_end(ap);
    return ret;
}

#if defined(__clang__)
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wformat-truncation"
#endif
static void test_c99_contract(void)
{
    char buf[32];

    /* "abc42" is 5 chars: return is the would-be length. */
    memset(buf, 'X', sizeof(buf));
    assert(snprintf(buf, sizeof(buf), "abc%d", 42) == 5);
    assert(strcmp(buf, "abc42") == 0);

    /* Truncation: buffer holds the NUL-terminated prefix only. */
    memset(buf, 'X', sizeof(buf));
    assert(snprintf(buf, 4, "abc%d", 42) == 5);
    assert(memcmp(buf, "abc\0", 4) == 0 && buf[4] == 'X');

    /* Size 1: only the terminator is written. */
    memset(buf, 'X', sizeof(buf));
    assert(snprintf(buf, 1, "abc%d", 42) == 5);
    assert(buf[0] == '\0' && buf[1] == 'X');

    /* Size 0: nothing written (NULL allowed), length still returned. */
    memset(buf, 'X', sizeof(buf));
    assert(snprintf(buf, 0, "abc%d", 42) == 5);
    assert(buf[0] == 'X');
    assert(snprintf(NULL, 0, "abc%d", 42) == 5);

    assert(snprintf(buf, sizeof(buf), "") == 0);
    assert(buf[0] == '\0');
    assert(snprintf(buf, sizeof(buf), "%s=%03d", "id", 7) == 6);
    assert(strcmp(buf, "id=007") == 0);
    assert(snprintf(buf, sizeof(buf), "%c", 'z') == 1);
    assert(strcmp(buf, "z") == 0);

    /* vsnprintf entry point behaves identically. */
    memset(buf, 'X', sizeof(buf));
    assert(call_vsnprintf(buf, 4, "abc%d", 42) == 5);
    assert(memcmp(buf, "abc\0", 4) == 0 && buf[4] == 'X');
    assert(call_vsnprintf(buf, sizeof(buf), "abc%d", 42) == 5);
    assert(strcmp(buf, "abc42") == 0);
    assert(call_vsnprintf(NULL, 0, "abc%d", 42) == 5);
}
#if defined(__clang__)
#pragma clang diagnostic pop
#endif
#endif

int main(void)
{
#if defined(_MSC_VER)
    test_snprintf();
#else
    test_c99_contract();
#endif
    return 0;
}
