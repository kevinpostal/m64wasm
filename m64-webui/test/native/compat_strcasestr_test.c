#include <assert.h>
#include <compat/strcasestr.h>
#include <locale.h>

int main(void)
{
    const char text[] = "aABaBBc";
    const char bytes[] = { (char)0xff, 'A', 0 };
    assert(setlocale(LC_CTYPE, "C"));
    assert(strcasestr(text, "") == text);
    assert(strcasestr(text, "aabaBBC") == text);
    assert(strcasestr(text, "ab") == text + 1);
    assert(strcasestr(text, "BbC") == text + 4);
    assert(strcasestr(text, "abd") == NULL);
    assert(strcasestr(text, "aababbcd") == NULL);
    assert(strcasestr(bytes, "\xff" "a") == bytes);
    assert(strcasestr(bytes, "\xfe" "a") == NULL);
    return 0;
}
