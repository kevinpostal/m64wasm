#include <assert.h>
#include <compat/strcasestr.h>

int main(void)
{
    const char text[] = "aABaBBc";
    assert(strcasestr(text, "") == text);
    assert(strcasestr(text, "aabaBBC") == text);
    assert(strcasestr(text, "ab") == text + 1);
    assert(strcasestr(text, "BbC") == text + 4);
    assert(strcasestr(text, "abd") == NULL);
    assert(strcasestr(text, "aababbcd") == NULL);
    return 0;
}
