#include <assert.h>
#include <stdlib.h>
#include <string.h>
#include <lists/string_list.h>

static int fail_calloc, fail_malloc, fail_realloc;
static unsigned fail_copy;

void *test_calloc(size_t n, size_t size)
{
    return fail_calloc ? NULL : calloc(n, size);
}

void *test_malloc(size_t size)
{
    return fail_malloc ? NULL : malloc(size);
}

void *test_realloc(void *p, size_t size)
{
    return fail_realloc ? NULL : realloc(p, size);
}

char *test_strdup(const char *s)
{
    return fail_copy && !--fail_copy ? NULL : strdup(s);
}

static void test_growth(int bounded)
{
    const union string_list_elem_attr attr = {.i = 17};
    struct string_list *list = string_list_new();
    assert(list);
    const size_t capacity = list->cap;
    for (size_t i = 0; i < capacity; ++i)
        assert(string_list_append(list, "original", attr));
    fail_realloc = 1;
    if (bounded)
        assert(!string_list_append_n(list, "added", 3, attr));
    else
        assert(!string_list_append(list, "added", attr));
    assert(list->size == capacity && !strcmp(list->elems[0].data, "original"));
    fail_realloc = 0;
    if (bounded)
        assert(string_list_append_n(list, "added", 3, attr));
    else
        assert(string_list_append(list, "added", attr));
    assert(list->elems[capacity].attr.i == 17);
    assert(!strcmp(list->elems[capacity].data, bounded ? "add" : "added"));
    string_list_free(list);
}

int main(void)
{
    assert(!string_list_find_elem(NULL, "x"));
    assert(!string_list_find_elem_prefix(NULL, ".", "x"));
    fail_calloc = 1;
    assert(!string_split("a,b", ","));
    fail_calloc = 0;
    fail_realloc = 1;
    assert(!string_list_new());
    fail_realloc = 0;
    /* Fail the working copy, then a token after one successful append. */
    fail_copy = 1;
    assert(!string_split("a,b", ","));
    fail_copy = 3;
    assert(!string_split("a,b", ","));

    struct string_list *list = string_split(".zip,,N64;raw", ",;");
    assert(list && list->size == 3);
    const char *stored = list->elems[1].data;
    assert(string_list_find_elem(list, stored) == 2);
    assert(string_list_find_elem(list, "n64") == 2);
    assert(!string_list_find_elem(list, "zip"));
    assert(string_list_find_elem_prefix(list, ".", stored));
    assert(string_list_find_elem_prefix(list, ".", "ZIP"));
    assert(!string_list_find_elem_prefix(list, ".", "n6"));
    string_list_set(list, 2, "z64");
    char buffer[24] = "files:";
    string_list_join_concat(buffer, sizeof(buffer), list, "/");
    assert(!strcmp(buffer, "files:.zip/N64/z64"));
    fail_malloc = 1;
    assert(!string_list_append_n(list, "saved", 4, (union string_list_elem_attr){0}));
    assert(list->size == 3);
    fail_malloc = 0;
    string_list_free(list);
    test_growth(0);
    test_growth(1);
    return 0;
}
