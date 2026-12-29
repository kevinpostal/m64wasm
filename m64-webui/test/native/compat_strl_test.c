#include <assert.h>
#include <stdlib.h>
#include <compat/strl.h>

static int reject_allocation;

void *test_malloc(size_t size)
{
    return reject_allocation ? NULL : malloc(size);
}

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
    assert(strlcat(buf, "x", 4) == 5);
    assert(memcmp(buf, "abcdefg", sizeof(buf)) == 0);
    char full[3] = { 'x', 'y', 'z' };
    assert(strlcat(full, "q", sizeof(full)) == 4);
    assert(!memcmp(full, "xyz", sizeof(full)));
    assert(strlcat(buf, "x", 0) == 1);

    char *copy = strldup(buf, sizeof(buf));
    buf[0] = '!';
    assert(copy && strcmp(copy, "abcdefg") == 0);
    free(copy);
    copy = strldup("x", 0);
    assert(copy && !strcmp(copy, ""));
    free(copy);
    reject_allocation = 1;
    assert(strldup("x", 2) == NULL);
    return 0;
}
