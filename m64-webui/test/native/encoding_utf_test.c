#include <assert.h>
#include <locale.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>
#include <encodings/utf.h>

static bool deny_allocation;
static const char *conversion_locale;

void *test_malloc(size_t size)
{
    return deny_allocation ? NULL : malloc(size);
}

void *test_calloc(size_t count, size_t size)
{
    /* The two libc conversion passes can observe different locales. */
    if (conversion_locale) {
        assert(setlocale(LC_CTYPE, conversion_locale));
        conversion_locale = NULL;
    }
    return deny_allocation ? NULL : calloc(count, size);
}

char *test_strdup(const char *s)
{
    return deny_allocation ? NULL : strdup(s);
}

static void test_boundaries(void)
{
    const uint16_t units[] = {0, 0x7f, 0x80, 0x7ff, 0x800, 0xd7ff, 0xe000, 0xffff,
                              0xd800, 0xdc00, 0xdbff, 0xdfff};
    const char bytes[] = "\0\x7f\xc2\x80\xdf\xbf\xe0\xa0\x80\xed\x9f\xbf\xee\x80\x80"
                         "\xef\xbf\xbf\xf0\x90\x80\x80\xf4\x8f\xbf\xbf";
    const uint32_t points[] = {0, 0x7f, 0x80, 0x7ff, 0x800, 0xd7ff, 0xe000, 0xffff,
                               0x10000, 0x10ffff};
    const size_t unit_count = sizeof units / sizeof *units;
    const size_t point_count = sizeof points / sizeof *points;
    const size_t byte_count = sizeof bytes - 1;
    uint8_t encoded[sizeof bytes];
    size_t length = SIZE_MAX;
    assert(utf16_conv_utf8(NULL, &length, units, 0) && length == 0);
    assert(utf16_conv_utf8(NULL, &length, units, unit_count) && length == byte_count);
    memset(encoded, 0xaa, sizeof encoded);
    length = SIZE_MAX;
    assert(utf16_conv_utf8(encoded, &length, units, unit_count));
    assert(length == byte_count && !memcmp(encoded, bytes, byte_count));
    assert(encoded[byte_count] == 0xaa);

    uint32_t decoded[sizeof points / sizeof *points + 1];
    memset(decoded, 0xff, sizeof decoded);
    assert(utf8_conv_utf32(decoded, 0, bytes, byte_count) == 0);
    assert(utf8_conv_utf32(decoded, point_count, bytes, 0) == 0);
    assert(decoded[0] == UINT32_MAX);
    assert(utf8_conv_utf32(decoded, 3, bytes, byte_count) == 3);
    assert(!memcmp(decoded, points, 3 * sizeof *points) && decoded[3] == UINT32_MAX);
    assert(utf8_conv_utf32(decoded, point_count + 1, bytes, byte_count) == point_count);
    assert(!memcmp(decoded, points, sizeof points) && decoded[point_count] == UINT32_MAX);
}

static void test_invalid_sequences(void)
{
    const char *const invalid[] = {"A\x80", "A\xfe", "A\xf0\x90\x80"};
    for (size_t i = 0; i < sizeof invalid / sizeof *invalid; ++i) {
        uint32_t out[] = {0, UINT32_MAX};
        assert(utf8_conv_utf32(out, 2, invalid[i], strlen(invalid[i])) == 1);
        assert(out[0] == 'A' && out[1] == UINT32_MAX);
    }

    const uint16_t unpaired[][3] = {{'A', 0xdc00}, {'A', 0xd800},
                                    {'A', 0xd800, 0xdbff}, {'A', 0xdbff, 0xe000}};
    for (size_t i = 0; i < sizeof unpaired / sizeof *unpaired; ++i) {
        uint8_t out[10] = {0, 0xaa};
        size_t length = SIZE_MAX;
        assert(!utf16_conv_utf8(out, &length, unpaired[i], unpaired[i][2] ? 3 : 2));
        assert(length == 1 && out[0] == 'A' && out[1] == 0xaa);
    }
}

static const char sample[] = "A\xc2\xa2\xe2\x82\xac\xf0\x90\x8d\x88";

static void test_traversal(void)
{
    const uint32_t points[] = {'A', 0xa2, 0x20ac, 0x10348};
    const size_t offsets[] = {1, 3, 6, 10};
    const char *ptr = sample;
    assert(utf8len(NULL) == 0 && utf8len("") == 0 && utf8len(sample) == 4);
    assert(utf8skip(sample, 0) == sample);
    for (size_t i = 0; i < sizeof points / sizeof *points; ++i) {
        assert(utf8_walk(&ptr) == points[i]);
        assert(ptr == sample + offsets[i]);
        assert(utf8skip(sample, i + 1) == ptr);
    }
}

static void test_copy(void)
{
    char out[sizeof sample + 1];
    memset(out, '!', sizeof out);
    assert(utf8cpy(out, sizeof out, NULL, 1) == 0 && out[0] == '!');
    assert(utf8cpy(out, 1, sample, 0) == 0 && out[0] == 0 && out[1] == '!');
    assert(utf8cpy(out, sizeof out, sample, 2) == 3);
    assert(!memcmp(out, "A\xc2\xa2", 4) && out[4] == '!');
    /* One byte short of fitting the final four-byte character plus NUL. */
    assert(utf8cpy(out, sizeof sample - 1, sample, 4) == 6);
    assert(!memcmp(out, "A\xc2\xa2\xe2\x82\xac", 7) && out[7] == '!');
    assert(utf8cpy(out, sizeof sample, sample, 5) == sizeof sample - 1);
    assert(!memcmp(out, sample, sizeof sample) && out[sizeof sample] == '!');

    const uint16_t units[] = {'A', 0xa2, 0x20ac, 0xd800, 0xdf48, 0};
    const uint16_t invalid[] = {'A', 0xd800, 0};
    memset(out, '!', sizeof out);
    assert(!utf16_to_char_string(invalid, out, sizeof out) && out[0] == '!');
    deny_allocation = true;
    assert(!utf16_to_char_string(units, out, sizeof out) && out[0] == '!');
    deny_allocation = false;
    utf16_to_char_string(units, out, 0);
    assert(out[0] == '!');
    /* Truncate on a character boundary, leaving room for the terminator. */
    utf16_to_char_string(units, out, 4);
    assert(!memcmp(out, "A\xc2\xa2", 4) && out[4] == '!');
    assert(utf16_to_char_string(units, out, sizeof sample));
    assert(!memcmp(out, sample, sizeof sample) && out[sizeof sample] == '!');
    assert(utf16_to_char_string((const uint16_t[]){0}, out, sizeof out) && out[0] == 0);
}

static void test_allocations(void)
{
    assert(!utf8_to_local_string_alloc(NULL) && !local_to_utf8_string_alloc(""));
    assert(!utf8_to_utf16_string_alloc(NULL) && !utf8_to_utf16_string_alloc(""));
    assert(!utf16_to_utf8_string_alloc(NULL) && !utf16_to_utf8_string_alloc(L""));

    char *local = utf8_to_local_string_alloc(sample);
    assert(local && local != sample && !strcmp(local, sample));
    char *copy = local_to_utf8_string_alloc(local);
    assert(copy && copy != local && !strcmp(copy, sample));
    free(copy);
    free(local);

    const wchar_t wide[] = L"A\u00a2\u20ac\U00010348";
    wchar_t *decoded = utf8_to_utf16_string_alloc(sample);
    assert(decoded && !wcscmp(decoded, wide));
    free(decoded);
    char *encoded = utf16_to_utf8_string_alloc(wide);
    assert(encoded && !strcmp(encoded, sample));
    free(encoded);

    deny_allocation = true;
    assert(!utf8_to_local_string_alloc(sample) && !local_to_utf8_string_alloc(sample));
    assert(!utf8_to_utf16_string_alloc(sample) && !utf16_to_utf8_string_alloc(wide));
    deny_allocation = false;
}

static void test_conversion_errors(const char *utf8_locale)
{
    assert(!utf8_to_utf16_string_alloc("\xff"));
    /* First fail after measuring in UTF-8, then during sizing in C. */
    conversion_locale = "C";
    assert(!utf16_to_utf8_string_alloc(L"\u20ac"));
    assert(!utf16_to_utf8_string_alloc(L"\u20ac"));

    /* Some C locales map all single bytes; others reject non-ASCII. */
    if (mbstowcs(NULL, "\xff", 0) != (size_t)-1) {
        conversion_locale = utf8_locale;
        assert(!utf8_to_utf16_string_alloc("\xff"));
    } else {
        assert(setlocale(LC_CTYPE, utf8_locale));
        conversion_locale = "C";
        assert(!utf8_to_utf16_string_alloc(sample));
    }
    assert(setlocale(LC_CTYPE, "C"));
}

int main(void)
{
    test_boundaries();
    test_invalid_sequences();
    test_traversal();
    test_copy();
    const char *utf8_locale = "C.UTF-8";
    if (!setlocale(LC_CTYPE, utf8_locale)) {
        utf8_locale = "en_US.UTF-8";
        assert(setlocale(LC_CTYPE, utf8_locale));
    }
    test_allocations();
    test_conversion_errors(utf8_locale);
    return 0;
}
