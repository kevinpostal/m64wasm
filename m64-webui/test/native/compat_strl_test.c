#include <assert.h>
#include <stdlib.h>
#include <compat/strl.h>

int main(void)
{
    char buf[8] = "1234567";
    assert(strlcpy(buf, "abc", 0) == 3);
    assert(memcmp(buf, "1234567", sizeof(buf)) == 0);
    assert(strlcpy(buf, "abc", 1) == 3);
    assert(memcmp(buf, "\0" "234567", sizeof(buf)) == 0);
    assert(strlcpy(buf, "abc", 3) == 3);
    assert(memcmp(buf, "ab\0" "4567", sizeof(buf)) == 0);
    assert(strlcat(buf, "cde", 5) == 5);
    assert(memcmp(buf, "abcd\0" "67", sizeof(buf)) == 0);
    assert(strlcat(buf, "ef", sizeof(buf)) == 6);
    assert(strcmp(buf, "abcdef") == 0);
    assert(strlcat(buf, "g", sizeof(buf)) == 7);
    assert(strcmp(buf, "abcdefg") == 0);
    // The backing array is terminated, but the advertised region is full.
    strlcat(buf, "x", 4);
    assert(memcmp(buf, "abcdefg", sizeof(buf)) == 0);

    char *copy = strldup(buf, sizeof(buf));
    buf[0] = '!';
    assert(copy && strcmp(copy, "abcdefg") == 0);
    free(copy);
    return 0;
}
